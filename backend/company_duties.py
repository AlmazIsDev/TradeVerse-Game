"""Смысловые обязанности сотрудников компании (duty).

clerk — «делопроизводитель»: раз в смену (SHIFT_HOURS) получает документ-сверку,
поля которого снимены с реальных цифр игры (бюджет компании, склады её активов).
Верно заполнил — смена сдана; ошибка или пропуск — бонус роли в staff_factor
режется вдвое до следующей сданной смены (см. company._staff_factor).

procurement — «закупщик»: закупает ресурсы по базовым ценам из бюджета компании
на склады её активов, с дневным лимитом на сотрудника.

Деньги — только через ledger; закупка пишется от лица сотрудника с meta.kind.
"""
from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone
from typing import Optional

from bson import ObjectId
from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel, field_validator

from admin_perms import get_current_user, require_allowed
from database import get_db
from ledger import EXPENSE, CAT_COMPANY, record_transaction
from resources import RESOURCES_BY_ID
from econ import get_econ

router = APIRouter(prefix="/api/company", tags=["company"])

DUTIES = ["clerk", "procurement"]
SHIFT_HOURS = 4
# Пропущенная/заваленная смена не обнуляет вклад сотрудника, а режет его вдвое:
# увольнять молча нечестно, а полный ноль делает наём бессмысленным.
DUTY_MISS_FACTOR = 0.5
# Дневной лимит закупщика на одного сотрудника (защита бюджета от разового слива).
PROCURE_DAILY_LIMIT = 200_000.0
# Допуск сверки: 2% от снятого значения (бюджет меняется между снимком и сдачей —
# требовать точного совпадения нечестно).
TOLERANCE_PCT = 0.02


def _now() -> datetime:
    from timeutil import now_utc
    return now_utc()


def duty_factor(member: dict) -> float:
    """Множитель вклада сотрудника в staff_factor по состоянию смены."""
    if member.get("duty") and not member.get("duty_ok", True):
        return DUTY_MISS_FACTOR
    return 1.0


def _round_value(v: float) -> float:
    return round(float(v), 2)


async def _snapshot_fields(db: AsyncIOMotorDatabase, company: dict) -> list[dict]:
    """Три поля документа: бюджет, число активов, случайный склад актива."""
    cid = str(company["_id"])
    fields = [{"key": "budget", "label": "budget", "value": _round_value(company.get("budget", 0.0))}]
    assets = [a async for a in db.user_assets.find({"companyId": cid})]
    fields.append({"key": "assets", "label": "assets", "value": float(len(assets))})
    stocked = []
    for a in assets:
        if a.get("type") == "warehouse":
            store = a.get("storage") or {}
        else:
            store = (a.get("prod") or {}).get("storage") or {}
        total = sum(float(v) for v in store.values())
        if total > 0:
            stocked.append((a, total))
    if stocked:
        asset, total = random.choice(stocked)
        fields.append({
            "key": "stock",
            "label": "stock",
            "value": _round_value(total),
            "asset": asset.get("name") or "",
        })
    return fields


def _value_ok(given: float, snapshot: float) -> bool:
    tol = max(1.0, abs(snapshot) * TOLERANCE_PCT)
    return abs(float(given) - float(snapshot)) <= tol


async def _my_member_and_company(db, user_id: str):
    """Компания читателя: как владельца, так и как сотрудника (зеркалит company.py)."""
    company = await db.companies.find_one({"ownerId": user_id})
    member = None
    if not company:
        member = await db.company_members.find_one({"userId": user_id})
        if member and ObjectId.is_valid(member["companyId"]):
            company = await db.companies.find_one({"_id": ObjectId(member["companyId"])})
    if not company:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "У вас нет компании")
    return company, member


# ── Документы-сверки (clerk) ──────────────────────────────────────────────────


@router.get("/tasks")
async def my_tasks(
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Открытый документ сотрудника (значения скрыты) + последние результаты."""
    uid = str(current_user["_id"])
    company, member = await _my_member_and_company(db, uid)
    cid = str(company["_id"])
    open_task = await db.company_tasks.find_one(
        {"companyId": cid, "userId": uid, "status": "open"})
    history = []
    async for t in db.company_tasks.find(
            {"companyId": cid, "userId": uid, "status": {"$ne": "open"}}
    ).sort("created_at", -1).limit(5):
        history.append({
            "status": t["status"],
            "createdAt": t["created_at"].isoformat() if isinstance(t.get("created_at"), datetime) else None,
        })
    out = None
    if open_task:
        out = {
            "id": str(open_task["_id"]),
            "fields": [
                {"key": f["key"], "label": f["label"], "asset": f.get("asset")}
                for f in open_task["fields"]
            ],
            "expiresAt": open_task["expires_at"].isoformat() if isinstance(open_task.get("expires_at"), datetime) else None,
        }
    duty = (member or {}).get("duty")
    return {"task": out, "history": history, "duty": duty,
            "dutyOk": bool((member or {}).get("duty_ok", True)),
            "streak": int((member or {}).get("duty_streak", 0)),
            "shiftHours": SHIFT_HOURS}


class TaskSubmitBody(BaseModel):
    values: list[float]

    @field_validator("values")
    @classmethod
    def values_ok(cls, v):
        vals = [float(x) for x in v]
        if not vals or len(vals) > 5 or any(x < 0 for x in vals):
            raise ValueError("Заполните все поля документа неотрицательными числами")
        return vals


@router.post("/tasks/{task_id}/submit")
async def submit_task(
    task_id: str,
    payload: TaskSubmitBody,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Сдать заполненный документ: сверка с реальными цифрами, снятыми при генерации."""
    uid = str(current_user["_id"])
    if not ObjectId.is_valid(task_id):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Некорректный ID")
    task = await db.company_tasks.find_one({"_id": ObjectId(task_id)})
    if not task or task.get("userId") != uid or task.get("status") != "open":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Документ не найден или уже сдан")
    fields = task["fields"]
    if len(payload.values) != len(fields):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Заполните все поля документа")
    ok = all(_value_ok(g, f["value"]) for g, f in zip(payload.values, fields))
    new_status = "done" if ok else "failed"
    await db.company_tasks.update_one(
        {"_id": task["_id"]},
        {"$set": {"status": new_status, "answered_at": _now(),
                  "answers": [round(v, 2) for v in payload.values]}})
    inc: dict = {"duty_streak": 1} if ok else {}
    await db.company_members.update_one(
        {"companyId": task["companyId"], "userId": uid},
        {"$set": {"duty_ok": ok}, "$inc": inc})
    return {"ok": ok, "status": new_status}


# ── Закупки из бюджета (procurement) ─────────────────────────────────────────


def _resource_price(res: str, econ: dict) -> float:
    rec = RESOURCES_BY_ID.get(str(res or ""))
    if not rec:
        return 0.0
    return round(float(rec["base_price"]) * float(econ.get("economy_mult", 1.0)), 2)


def _procure_day_key() -> str:
    return _now().strftime("%Y-%m-%d")


def _spent_today(member: dict) -> float:
    if (member or {}).get("procure_day") != _procure_day_key():
        return 0.0
    return float((member or {}).get("procure_spent", 0.0))


@router.get("/procurement")
async def procurement_info(
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Что может закупить сотрудник: цены ресурсов, склады компании, остаток лимита."""
    uid = str(current_user["_id"])
    company, member = await _my_member_and_company(db, uid)
    if (member or {}).get("duty") != "procurement":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Закупки доступны сотруднику с обязанностью «закупщик»")
    econ = await get_econ(db)
    prices = {rid: _resource_price(rid, econ) for rid in RESOURCES_BY_ID}
    units = []
    cid = str(company["_id"])
    async for a in db.user_assets.find({"companyId": cid}):
        if a.get("type") == "warehouse":
            store = a.get("storage") or {}
            cap = float((a.get("meta") or {}).get("storageCap") or 0)
        else:
            store = (a.get("prod") or {}).get("storage") or {}
            cap = float((a.get("meta") or {}).get("capacity") or 0)
        if cap <= 0:
            continue
        used = sum(float(v) for v in store.values())
        units.append({"id": str(a["_id"]), "name": a.get("name"),
                      "type": a.get("type"), "cap": cap,
                      "free": round(max(0.0, cap - used), 2)})
    return {"prices": prices, "units": units,
            "limit": PROCURE_DAILY_LIMIT,
            "spentToday": round(_spent_today(member), 2),
            "leftToday": round(max(0.0, PROCURE_DAILY_LIMIT - _spent_today(member)), 2)}


class ProcureBody(BaseModel):
    resource: str
    qty: float
    unitId: str

    @field_validator("resource")
    @classmethod
    def res_ok(cls, v):
        if str(v or "") not in RESOURCES_BY_ID:
            raise ValueError("Неизвестный ресурс")
        return str(v)

    @field_validator("qty")
    @classmethod
    def qty_ok(cls, v):
        if v <= 0 or v > 100_000:
            raise ValueError("Количество: 1..100000")
        return round(float(v), 2)

    @field_validator("unitId")
    @classmethod
    def unit_ok(cls, v):
        if not ObjectId.is_valid(v or ""):
            raise ValueError("Некорректный ID склада")
        return v


@router.post("/procurement")
async def procure(
    payload: ProcureBody,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Закупка ресурса из бюджета компании на склад её актива (дuty=procurement)."""
    uid = str(current_user["_id"])
    company, member = await _my_member_and_company(db, uid)
    if (member or {}).get("duty") != "procurement":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Закупки доступны сотруднику с обязанностью «закупщик»")
    if not company.get("frozen") is False and company.get("frozen"):
        raise HTTPException(status.HTTP_403_FORBIDDEN,
                            "Компания заморожена банком: погасите кредит владельца")

    unit = await db.user_assets.find_one(
        {"_id": ObjectId(payload.unitId), "companyId": str(company["_id"])})
    if not unit:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Склад компании не найден")
    if unit.get("type") == "warehouse":
        prefix, cap = "storage", float((unit.get("meta") or {}).get("storageCap") or 0)
        store = dict(unit.get("storage") or {})
    else:
        prefix, cap = "prod.storage", float((unit.get("meta") or {}).get("capacity") or 0)
        store = dict((unit.get("prod") or {}).get("storage") or {})
    if cap <= 0:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "У этого актива нет склада")
    used = sum(float(v) for v in store.values())
    take = min(payload.qty, max(0.0, cap - used))
    if take <= 0:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "На складе нет места")

    econ = await get_econ(db)
    unit_price = _resource_price(payload.resource, econ)
    total = round(unit_price * take, 2)
    if total <= 0:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Ресурс не продаётся")

    spent = _spent_today(member)
    if spent + total > PROCURE_DAILY_LIMIT:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"Дневной лимит закупок: ${PROCURE_DAILY_LIMIT:,.0f} "
            f"(израсходовано ${spent:,.0f})")

    # Бюджет списывается атомарно с проверкой остатка (как withdraw в company.py);
    # параллельная трата бюджета не уйдёт в минус.
    paid = await db.companies.find_one_and_update(
        {"_id": company["_id"], "budget": {"$gte": total}},
        {"$inc": {"budget": -total}},
        return_document=True,
    )
    if not paid:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Недостаточно средств в бюджете компании")

    # Склад с защитой от переполнения ($expr: сумма склада + приём ≤ ёмкости).
    cur_sum = {"$reduce": {
        "input": {"$objectToArray": {"$ifNull": [f"${prefix}", {}]}},
        "initialValue": 0,
        "in": {"$add": ["$$value", "$$this.v"]},
    }}
    r = await db.user_assets.update_one(
        {"_id": unit["_id"], "$expr": {"$lte": [{"$add": [cur_sum, take]}, cap + 0.005]}},
        {"$inc": {f"{prefix}.{payload.resource}": take}},
    )
    if r.modified_count != 1:
        # Склад заполнился параллельной поставкой — бюджет возвращаем.
        await db.companies.update_one({"_id": company["_id"]}, {"$inc": {"budget": total}})
        raise HTTPException(status.HTTP_409_CONFLICT, "Склад изменился — обновите данные и повторите")

    day = _procure_day_key()
    await db.company_members.update_one(
        {"_id": member["_id"]},
        [{"$set": {
            "procure_day": day,
            "procure_spent": {
                "$cond": [{"$eq": ["$procure_day", day]},
                          {"$add": [{"$ifNull": ["$procure_spent", 0.0]}, total]},
                          total]},
        }}])
    await record_transaction(
        db, uid, EXPENSE, total, CAT_COMPANY,
        f"Закупка {RESOURCES_BY_ID[payload.resource]['name']} ×{take:g} → {unit.get('name')}",
        balance_after=None,
        meta={"companyId": str(company["_id"]), "kind": "procurement",
              "unitId": str(unit["_id"]), "resource": payload.resource,
              "qty": take, "unitPrice": unit_price},
    )
    return {"ok": True, "qty": take, "unitPrice": unit_price, "total": total,
            "budget": round(paid["budget"], 2),
            "spentToday": round(spent + total, 2)}


# ── Тик планировщика: генерация и просрочка смен ──────────────────────────────


async def sweep_duty_tasks(db: AsyncIOMotorDatabase) -> None:
    """Просроченные документы → failed (бонус режется); у clerk без открытого
    документа и с прошедшей сменой — новый документ со свежим снимком цифр."""
    now = _now()
    async for task in db.company_tasks.find({"status": "open", "expires_at": {"$lte": now}}):
        await db.company_tasks.update_one(
            {"_id": task["_id"]}, {"$set": {"status": "failed", "answered_at": now}})
        await db.company_members.update_one(
            {"companyId": task["companyId"], "userId": task["userId"]},
            {"$set": {"duty_ok": False}})
    cutoff = now - timedelta(hours=SHIFT_HOURS)
    async for m in db.company_members.find({"duty": "clerk"}):
        open_task = await db.company_tasks.find_one(
            {"companyId": m["companyId"], "userId": m["userId"], "status": "open"})
        if open_task:
            continue
        last = await db.company_tasks.find_one(
            {"companyId": m["companyId"], "userId": m["userId"]},
            sort=[("created_at", -1)])
        if last and isinstance(last.get("created_at"), datetime) and last["created_at"] < cutoff:
            continue
        company = await db.companies.find_one(
            {"_id": ObjectId(m["companyId"])}, {"budget": 1, "name": 1})
        if not company:
            continue
        fields = await _snapshot_fields(db, company)
        await db.company_tasks.insert_one({
            "companyId": m["companyId"], "userId": m["userId"],
            "fields": fields, "status": "open",
            "created_at": now, "expires_at": now + timedelta(hours=SHIFT_HOURS),
        })


# ── Self-check ────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    assert duty_factor({"duty": None}) == 1.0
    assert duty_factor({"duty": "clerk", "duty_ok": True}) == 1.0
    assert duty_factor({"duty": "clerk"}) == 1.0  # duty_ok отсутствует → штраф не раньше первой смены
    assert duty_factor({"duty": "procurement", "duty_ok": False}) == DUTY_MISS_FACTOR
    assert _value_ok(1000, 1000) and _value_ok(1019, 1000) and not _value_ok(1021, 1000)
    assert _value_ok(1, 0) and not _value_ok(2, 0)  # при нулевом значении допуск ±1
    assert _spent_today({}) == 0.0
    assert _spent_today({"procure_day": "2000-01-01", "procure_spent": 5000.0}) == 0.0
    assert _spent_today({"procure_day": _procure_day_key(), "procure_spent": 5000.0}) == 5000.0
    print("company_duties self-check OK")
