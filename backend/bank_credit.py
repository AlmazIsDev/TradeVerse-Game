"""Кредиты и депозиты банка.

- Кредит: до 1 млрд и не более 5× капитала игрока. Выдаётся только если на
  счёте государства есть деньги. Проценты кредита уходят на счёт государства.
  Срок — loan_term_days (по умолчанию 7 суток). Просрочка → списание с баланса;
  не хватило → заморозка активов и компании, имущество изымается и продаётся
  на аукционе банка (см. _process_credit_seizures).
- Депозит: вклад из основного счёта, проценты (ставка deposit_rate в сутки)
  выплачиваются со счёта государства. Если там нет денег — начисление пропускается.

Ставки читаются из econ.get_econ, поэтому админка меняет их без перезапуска.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from bson import ObjectId
from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel, field_validator

from admin_perms import get_current_user, require_allowed
from database import get_db
from econ import get_econ
from ledger import EXPENSE, INCOME, adjust_balance, record_transaction
from networth import compute_net_worth
from notifications import push_notification
from state_bank import credit_state, debit_state, get_state_balance

router = APIRouter(prefix="/api/bank", tags=["bank"])

LOAN_MAX_AMOUNT = 1_000_000_000.0
LOAN_MAX_CAPITAL_MULT = 5.0
CAT_CREDIT = "credit"
CAT_DEPOSIT = "deposit"

# Взыскание по просроченным кредитам.
DEFAULT_LOAN_TERM_DAYS = 7
LOAN_DUE_REMIND = timedelta(hours=24)   # уведомление за сутки до срока
SEIZE_GRACE = timedelta(hours=24)       # пауза между заморозкой и изъятием / между изъятиями
AUCTION_DURATION = timedelta(hours=24)
AUCTION_REPRICE = 0.8                   # без ставок стартовая цена снижается на 20%
AUCTION_MIN_RATIO = 0.1                 # но не ниже 10% базовой стоимости
BID_STEP = 1.01                         # следующая ставка минимум на 1% выше
BANK_USER_ID = "__bank__"               # владелец изъятых активов до продажи
COMPANY_RELIST_MAX = 3                  # сколько циклов компания может не продаваться до списания долга


class AmountIn(BaseModel):
    amount: float

    @field_validator("amount")
    @classmethod
    def amount_positive(cls, v):
        if v is None or v <= 0:
            raise ValueError("Сумма должна быть положительной")
        return round(float(v), 2)


async def _active_loans(db: AsyncIOMotorDatabase, user_id: str) -> list[dict]:
    return await db.bank_loans.find({"userId": user_id, "status": "active"}).to_list(length=None)


async def _active_deposits(db: AsyncIOMotorDatabase, user_id: str) -> list[dict]:
    return await db.bank_deposits.find({"userId": user_id, "status": "open"}).to_list(length=None)


async def _loan_overview(db: AsyncIOMotorDatabase, user_id: str) -> dict:
    econ = await get_econ(db)
    capital = await compute_net_worth(db, user_id)
    limit = min(LOAN_MAX_AMOUNT, capital * LOAN_MAX_CAPITAL_MULT)
    loans = await _active_loans(db, user_id)
    debt = round(sum(l["amount"] + l["interest"] - l.get("recovered", 0.0) for l in loans), 2)
    return {
        "capital": capital,
        "loanLimit": round(max(0.0, limit - debt), 2),
        "loanRate": econ["loan_rate"],
        "loanTermDays": int(econ.get("loan_term_days", DEFAULT_LOAN_TERM_DAYS)),
        "debt": debt,
        "loans": [{
            "id": str(l["_id"]), "amount": l["amount"], "interest": l["interest"],
            "recovered": l.get("recovered", 0.0),
            "dueAt": l["dueAt"].isoformat() if l.get("dueAt") else None,
            "frozen": l["status"] == "frozen",
            "createdAt": l["createdAt"].isoformat(),
        } for l in loans],
    }


@router.get("/credit/overview")
async def credit_overview(
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    user_id = str(current_user["_id"])
    overview = await _loan_overview(db, user_id)
    overview["stateBalance"] = await get_state_balance(db)
    overview["depositRate"] = (await get_econ(db))["deposit_rate"]
    deposits = await _active_deposits(db, user_id)
    overview["deposits"] = [{"id": str(d["_id"]), "amount": d["amount"], "rate": d["rate"],
                             "accrued": round(d.get("accrued", 0.0), 2),
                             "openedAt": d["openedAt"].isoformat()} for d in deposits]
    return overview


@router.post("/credit/take", status_code=status.HTTP_201_CREATED)
async def take_loan(
    payload: AmountIn,
    current_user: dict = Depends(require_allowed("transfer")),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    user_id = str(current_user["_id"])
    overview = await _loan_overview(db, user_id)
    if payload.amount > overview["loanLimit"]:
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            f"Лимит кредита: {overview['loanLimit']:.2f} $")
    frozen = await _credit_frozen_count(db, user_id)
    if frozen:
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "Погасите просроченный кредит: активы заморожены")

    interest = round(payload.amount * overview["loanRate"], 2)
    # Сначала резерв в банке государства: без денег на счёте выдача запрещена.
    if not await debit_state(db, payload.amount, CAT_CREDIT):
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "В банке государства недостаточно средств для выдачи кредита")

    new_balance = await adjust_balance(db, user_id, payload.amount)
    if new_balance is None:
        await credit_state(db, payload.amount, CAT_CREDIT)
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Не удалось зачислить кредит")

    now = datetime.now(timezone.utc)
    term_days = int(overview.get("loanTermDays", DEFAULT_LOAN_TERM_DAYS))
    loan = {
        "userId": user_id, "amount": payload.amount, "interest": interest,
        "recovered": 0.0, "status": "active", "createdAt": now,
        "dueAt": now + timedelta(days=term_days),
        "notifiedDue": False, "lastSeizureAt": None,
    }
    result = await db.bank_loans.insert_one(loan)
    await record_transaction(
        db, user_id, INCOME, payload.amount, CAT_CREDIT,
        f"Кредит (проценты {interest:.2f} $, срок {term_days} дн.)", balance_after=new_balance,
        meta={"loanId": str(result.inserted_id), "interest": interest},
    )
    await push_notification(
        db, user_id, "system", "Кредит выдан",
        f"Кредит {payload.amount:,.2f} $ выдан. К погашению "
        f"{payload.amount + interest:,.2f} $ до {loan['dueAt'].strftime('%d.%m')}.",
        {"loanId": str(result.inserted_id)},
    )
    return {"balance": new_balance, "loanId": str(result.inserted_id), "interest": interest}


@router.post("/credit/repay/{loan_id}")
async def repay_loan(
    loan_id: str,
    current_user: dict = Depends(require_allowed("transfer")),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    if not ObjectId.is_valid(loan_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Кредит не найден")
    user_id = str(current_user["_id"])
    loan = await db.bank_loans.find_one({"_id": ObjectId(loan_id), "userId": user_id,
                                         "status": {"$in": ["active", "frozen"]}})
    if not loan:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Кредит не найден")

    total = round(loan["amount"] + loan["interest"] - loan.get("recovered", 0.0), 2)
    new_balance = await adjust_balance(db, user_id, -total)
    if new_balance is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Недостаточно средств для погашения")

    # Проценты уходят государству; основной долг возвращается в банк государства.
    await credit_state(db, total, CAT_CREDIT)
    await db.bank_loans.update_one({"_id": loan["_id"]}, {"$set": {"status": "repaid"}})
    await _cancel_credit_auctions(db, str(loan["_id"]))
    await _unfreeze_after_credit(db, user_id)
    await record_transaction(
        db, user_id, EXPENSE, total, CAT_CREDIT, "Погашение кредита",
        balance_after=new_balance, meta={"loanId": loan_id},
    )
    return {"balance": new_balance, "repaid": total}


@router.get("/credit/auctions")
async def list_credit_auctions(
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Открытые аукционы изъятого за долги имущества и компаний."""
    me = str(current_user["_id"])
    docs = await db.bank_credit_auctions.find({"status": "open"}).sort("_id", -1).to_list(200)

    def ser(d: dict) -> dict:
        has_bids = bool(d.get("topBidderId"))
        current = float(d["currentPrice"])
        return {
            "id": str(d["_id"]),
            "kind": d.get("kind", "asset"),
            "name": d.get("name"),
            "slug": d.get("slug"),
            "level": d.get("level", 1),
            "startPrice": d.get("startPrice"),
            "currentPrice": current,
            "hasBids": has_bids,
            "topBidderName": d.get("topBidderName"),
            "debtorId": d.get("debtorId"),
            "isMine": d.get("topBidderId") == me,
            "isDebtor": d.get("debtorId") == me,
            "minNextBid": round(current * BID_STEP, 2) if has_bids else current,
            "endsAt": d["endsAt"].isoformat() if d.get("endsAt") else None,
        }

    return {"auctions": [ser(d) for d in docs]}


class CreditBidIn(BaseModel):
    amount: float


@router.post("/credit/auctions/{auction_id}/bid")
async def bid_credit_auction(
    auction_id: str,
    payload: CreditBidIn,
    current_user: dict = Depends(require_allowed("transfer")),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    """Ставка на изъятое имущество. Деньги списываются сразу; предыдущему лидеру возвращаются."""
    if not ObjectId.is_valid(auction_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Аукцион не найден")
    me = str(current_user["_id"])
    now = datetime.now(timezone.utc)
    auction = await db.bank_credit_auctions.find_one({"_id": ObjectId(auction_id), "status": "open"})
    if not auction:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Аукцион не найден или уже завершён")
    if auction.get("debtorId") == me:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Нельзя участвовать в аукционе собственного долга")
    ends = auction.get("endsAt")
    if ends and ends.tzinfo is None:
        ends = ends.replace(tzinfo=timezone.utc)
    if ends and ends <= now:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Аукцион завершён")
    if auction.get("topBidderId") == me:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Ваша ставка уже лидирует")

    amount = round(float(payload.amount), 2)
    current = float(auction["currentPrice"])
    prev_bidder = auction.get("topBidderId")
    min_bid = round(current * BID_STEP, 2) if prev_bidder else current
    if amount < min_bid:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Минимальная ставка {min_bid:,.2f} $")

    prev_doc = await db.bank_credit_auctions.find_one_and_update(
        {"_id": auction["_id"], "status": "open",
         "currentPrice": current, "topBidderId": prev_bidder},
        {"$set": {"currentPrice": amount, "topBidderId": me,
                  "topBidderName": current_user.get("username")}},
        return_document=True,
    )
    if not prev_doc:
        raise HTTPException(status.HTTP_409_CONFLICT, "Ставка устарела, обновите список")

    new_balance = await adjust_balance(db, me, -amount)
    if new_balance is None:
        await db.bank_credit_auctions.update_one(
            {"_id": auction["_id"], "status": "open", "topBidderId": me},
            {"$set": {"currentPrice": current, "topBidderId": prev_bidder,
                      "topBidderName": (prev_doc or {}).get("topBidderName")}})
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Недостаточно средств для ставки")

    await record_transaction(db, me, EXPENSE, amount, CAT_CREDIT, "Ставка на аукционе",
                             balance_after=new_balance, meta={"auctionId": auction_id})
    if prev_bidder:
        refund = current
        prev_balance = await adjust_balance(db, prev_bidder, refund)
        if prev_balance is not None:
            await record_transaction(db, prev_bidder, INCOME, refund, CAT_CREDIT,
                                     "Возврат ставки на аукционе", balance_after=prev_balance,
                                     meta={"auctionId": auction_id})
    return {"balance": new_balance, "currentPrice": amount}


@router.post("/deposit/open", status_code=status.HTTP_201_CREATED)
async def open_deposit(
    payload: AmountIn,
    current_user: dict = Depends(require_allowed("transfer")),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    user_id = str(current_user["_id"])
    econ = await get_econ(db)
    new_balance = await adjust_balance(db, user_id, -payload.amount)
    if new_balance is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Недостаточно средств")

    deposit = {
        "userId": user_id, "amount": payload.amount, "rate": econ["deposit_rate"],
        "status": "open", "openedAt": datetime.now(timezone.utc), "lastAccrual": datetime.now(timezone.utc),
    }
    result = await db.bank_deposits.insert_one(deposit)
    await credit_state(db, payload.amount, CAT_DEPOSIT)
    await record_transaction(
        db, user_id, EXPENSE, payload.amount, CAT_DEPOSIT, "Открытие депозита",
        balance_after=new_balance, meta={"depositId": str(result.inserted_id)},
    )
    return {"balance": new_balance, "depositId": str(result.inserted_id)}


@router.post("/deposit/close/{deposit_id}")
async def close_deposit(
    deposit_id: str,
    current_user: dict = Depends(require_allowed("transfer")),
    db: AsyncIOMotorDatabase = Depends(get_db),
):
    if not ObjectId.is_valid(deposit_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Депозит не найден")
    user_id = str(current_user["_id"])
    dep = await db.bank_deposits.find_one({"_id": ObjectId(deposit_id), "userId": user_id, "status": "open"})
    if not dep:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Депозит не найден")

    await accrue_deposit(db, dep)
    dep = await db.bank_deposits.find_one({"_id": dep["_id"]})
    principal = round(dep["amount"], 2)
    payout = round(principal + dep.get("accrued", 0.0), 2)
    # Тело вклада уже лежало у государства; проценты списаны при начислении.
    if not await debit_state(db, principal, CAT_DEPOSIT):
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "В банке государства недостаточно средств для закрытия депозита")
    new_balance = await adjust_balance(db, user_id, payout)
    if new_balance is None:
        await credit_state(db, principal, CAT_DEPOSIT)
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Не удалось вернуть депозит")
    await db.bank_deposits.update_one({"_id": dep["_id"]}, {"$set": {"status": "closed"}})
    await record_transaction(
        db, user_id, INCOME, payout, CAT_DEPOSIT, "Закрытие депозита",
        balance_after=new_balance, meta={"depositId": deposit_id},
    )
    return {"balance": new_balance, "payout": payout}


async def accrue_all_deposits(db: AsyncIOMotorDatabase) -> None:
    """Суточное начисление по всем открытым депозитам; вызывается планировщиком."""
    async for dep in db.bank_deposits.find({"status": "open"}):
        await accrue_deposit(db, dep)


async def accrue_deposit(db: AsyncIOMotorDatabase, dep: dict) -> float:
    """Начисляет проценты по депозиту за прошедшие сутки; выплата — со счёта государства."""
    now = datetime.now(timezone.utc)
    last = dep.get("lastAccrual") or dep["openedAt"]
    days = int((now - last).total_seconds() // 86400)
    if days <= 0:
        return 0.0
    interest = round(dep["amount"] * dep["rate"] * days, 2)
    if interest <= 0:
        return 0.0
    if not await debit_state(db, interest, CAT_DEPOSIT):
        return 0.0
    await db.bank_deposits.update_one(
        {"_id": dep["_id"]},
        {"$inc": {"accrued": interest}, "$set": {"lastAccrual": now}},
    )
    return interest


# ── Взыскание по просроченным кредитам ────────────────────────────────────────


def _loan_total(loan: dict) -> float:
    return round(loan["amount"] + loan["interest"], 2)


def _loan_due(loan: dict) -> float:
    """Остаток долга с учётом уже покрытого аукционами."""
    return round(max(0.0, _loan_total(loan) - loan.get("recovered", 0.0)), 2)


def _asset_base_value(asset: dict) -> float:
    return round(float(asset.get("price", 0)) * (1 + 0.35 * (asset.get("level", 1) - 1)), 2)


async def _credit_frozen_count(db: AsyncIOMotorDatabase, user_id: str) -> int:
    return await db.bank_loans.count_documents({"userId": user_id, "status": "frozen"})


async def _notify_frozen(db: AsyncIOMotorDatabase, user_id: str, due: float) -> None:
    await push_notification(
        db, user_id, "system", "Кредит просрочен",
        f"Долг {due:,.2f} $ не списан — активы и компания заморожены. "
        "Имущество будет изыматься и продаваться на аукционе банка.",
    )


async def _freeze_credit(db: AsyncIOMotorDatabase, user_id: str, due: float) -> None:
    await db.user_assets.update_many({"userId": user_id}, {"$set": {"frozen": True}})
    # Заморозка компании: сбор дохода/пополнение/вывод блокируются проверкой
    # companies.frozen в company.py; уведомление сотрудникам — ниже.
    company = await db.companies.find_one({"ownerId": user_id})
    if company:
        cid = str(company["_id"])
        await db.companies.update_one({"_id": company["_id"]}, {"$set": {"frozen": True}})
        async for m in db.company_members.find({"companyId": cid}):
            await push_notification(
                db, m["userId"], "company", "Компания заморожена",
                f"Компания «{company['name']}» заморожена банком из-за долга владельца.",
                {"companyId": cid},
            )
    await _notify_frozen(db, user_id, due)


async def _unfreeze_after_credit(db: AsyncIOMotorDatabase, user_id: str) -> None:
    still = await db.bank_loans.count_documents({"userId": user_id, "status": "frozen"})
    if still == 0:
        await db.user_assets.update_many({"userId": user_id}, {"$set": {"frozen": False}})
        await db.companies.update_one({"ownerId": user_id, "frozen": True}, {"$set": {"frozen": False}})


async def _cancel_credit_auctions(db: AsyncIOMotorDatabase, loan_id: str) -> None:
    """Долг закрыт: открытые аукционы по кредиту отменяются, активы возвращаются."""
    async for auction in db.bank_credit_auctions.find({"loanId": loan_id, "status": "open"}):
        if auction.get("topBidderId"):
            refund = float(auction["currentPrice"])
            bal = await adjust_balance(db, auction["topBidderId"], refund)
            if bal is not None:
                await record_transaction(db, auction["topBidderId"], INCOME, refund, CAT_CREDIT,
                                         "Возврат ставки на аукционе", balance_after=bal,
                                         meta={"auctionId": str(auction["_id"])})
        await db.bank_credit_auctions.update_one(
            {"_id": auction["_id"]}, {"$set": {"status": "cancelled"}})
        if auction.get("kind") == "company":
            # Компания возвращается должнику, долг снова активен.
            await db.companies.update_one(
                {"_id": ObjectId(auction["companyId"])},
                {"$set": {"ownerId": auction["debtorId"]}})
            await db.bank_loans.update_one(
                {"_id": ObjectId(loan_id)}, {"$set": {"status": "frozen"}})
        else:
            await db.user_assets.update_one(
                {"_id": ObjectId(auction["assetId"]), "userId": BANK_USER_ID},
                {"$set": {"userId": auction["debtorId"], "frozen": True},
                 "$unset": {"seizedFrom": "", "seizedLoanId": ""}})


async def _seize_next(db: AsyncIOMotorDatabase, loan: dict, now: datetime) -> bool:
    """Изымает следующую единицу: личный актив → актив компании → сама компания."""
    user_id = loan["userId"]
    asset = await db.user_assets.find_one(
        {"userId": user_id, "frozen": True, "companyId": None},
        sort=[("price", -1)],
    )
    if asset:
        base = _asset_base_value(asset)
        await db.user_assets.update_one(
            {"_id": asset["_id"]},
            {"$set": {"userId": BANK_USER_ID, "seizedFrom": user_id,
                      "seizedLoanId": str(loan["_id"]), "frozen": False}},
        )
        await db.market_lots.update_many(
            {"kind": "asset", "itemId": str(asset["_id"]), "status": "active"},
            {"$set": {"status": "cancelled"}},
        )
        await _open_credit_auction(db, loan, asset_id=str(asset["_id"]),
                                   name=asset.get("name") or asset.get("slug"),
                                   slug=asset.get("slug"), level=asset.get("level", 1),
                                   base=base, now=now)
        return True

    company = await db.companies.find_one({"ownerId": user_id})
    if company:
        cid = str(company["_id"])
        # Сначала активы компании (у них ownerId-компании нет — они с companyId).
        comp_asset = await db.user_assets.find_one(
            {"companyId": cid}, sort=[("price", -1)],
        )
        if comp_asset:
            base = _asset_base_value(comp_asset)
            await db.user_assets.update_one(
                {"_id": comp_asset["_id"]},
                {"$set": {"companyId": None, "userId": BANK_USER_ID,
                          "seizedFrom": user_id, "seizedLoanId": str(loan["_id"]),
                          "frozen": False}},
            )
            await db.market_lots.update_many(
                {"kind": "asset", "itemId": str(comp_asset["_id"]), "status": "active"},
                {"$set": {"status": "cancelled"}},
            )
            await _open_credit_auction(db, loan, asset_id=str(comp_asset["_id"]),
                                       name=comp_asset.get("name") or comp_asset.get("slug"),
                                       slug=comp_asset.get("slug"),
                                       level=comp_asset.get("level", 1),
                                       base=base, now=now)
            await push_notification(
                db, user_id, "system", "Имущество компании изъято",
                f"«{comp_asset.get('name') or comp_asset.get('slug')}» изъято у компании "
                f"«{company['name']}» и выставлено на аукцион банка.",
            )
            return True

        # Активов нет — на аукцион выставляется сама компания.
        relist = loan.get("companyRelistCount", 0)
        if relist >= COMPANY_RELIST_MAX:
            await _write_off_credit(db, loan, company)
            return False
        budget = round(float(company.get("budget", 0.0)), 2)
        await _open_credit_auction(db, loan, company_id=cid,
                                   name=f"Компания «{company['name']}»",
                                   slug=None, level=1,
                                   base=round(budget + sum(
                                       _asset_base_value(a) for a in
                                       await db.user_assets.find({"companyId": cid}).to_list(500)
                                   ), 2),
                                   now=now)
        await db.bank_loans.update_one(
            {"_id": loan["_id"]}, {"$set": {"companyRelistCount": relist + 1}})
        await push_notification(
            db, user_id, "system", "Компания выставлена на аукцион",
            f"Компания «{company['name']}» выставлена на аукцион банка. Если её "
            "никто не купит за 3 цикла, долг будет списан, компания останется вам.",
        )
        return True
    # Изымать нечего: долг списывается, активы размораживаются.
    await _write_off_credit(db, loan, None)
    return False


async def _open_credit_auction(db: AsyncIOMotorDatabase, loan: dict, *, now: datetime,
                               asset_id: str | None = None, company_id: str | None = None,
                               name: str, slug, level: int, base: float) -> None:
    await db.bank_credit_auctions.insert_one({
        "loanId": str(loan["_id"]),
        "debtorId": loan["userId"],
        "assetId": asset_id,
        "companyId": company_id,
        "kind": "company" if company_id else "asset",
        "name": name,
        "slug": slug,
        "level": level,
        "startPrice": base,
        "minPrice": round(base * AUCTION_MIN_RATIO, 2),
        "currentPrice": base,
        "topBidderId": None,
        "topBidderName": None,
        "status": "open",
        "createdAt": now,
        "endsAt": now + AUCTION_DURATION,
    })


async def _write_off_credit(db: AsyncIOMotorDatabase, loan: dict, company: dict | None) -> None:
    """Изымать больше нечего (или компания не продалась): долг списывается,
    компания и активы размораживаются."""
    user_id = loan["userId"]
    await db.bank_loans.update_one(
        {"_id": loan["_id"]},
        {"$set": {"status": "defaulted", "recovered": 0.0}})
    await db.user_assets.update_many({"userId": user_id}, {"$set": {"frozen": False}})
    if company:
        await db.companies.update_one({"_id": company["_id"]}, {"$set": {"frozen": False}})
    else:
        await db.companies.update_one({"ownerId": user_id, "frozen": True},
                                      {"$set": {"frozen": False}})
    await push_notification(
        db, user_id, "system", "Кредит списан",
        f"Долг {_loan_due(loan):,.2f} $ списан: имущество исчерпано, компания не продана. "
        "Активы и компания разморожены.",
    )


async def process_credit_recovery(db: AsyncIOMotorDatabase) -> None:
    """Суточный проход по кредитам: напоминание, авто-списание, заморозка, изъятие,
    аукционы. Вызывается из scheduler._tick."""
    now = datetime.now(timezone.utc)
    async for loan in db.bank_loans.find({"status": {"$in": ["active", "frozen"]}}):
        if _loan_due(loan) <= 0:
            continue
        due_at = loan.get("dueAt")
        if not due_at:
            continue
        if due_at.tzinfo is None:
            due_at = due_at.replace(tzinfo=timezone.utc)

        if now < due_at:
            # Напоминание за сутки до срока.
            if (not loan.get("notifiedDue") and now >= due_at - LOAN_DUE_REMIND):
                await db.bank_loans.update_one(
                    {"_id": loan["_id"], "notifiedDue": False},
                    {"$set": {"notifiedDue": True}})
                await push_notification(
                    db, loan["userId"], "system", "Скоро срок кредита",
                    f"До {due_at.strftime('%d.%m')} нужно погасить "
                    f"{_loan_due(loan):,.2f} $, иначе активы будут заморожены.",
                    {"loanId": str(loan["_id"])},
                )
            continue

        if loan["status"] == "active":
            # Срок вышел: сначала авто-списание с баланса.
            due = _loan_due(loan)
            bal = await adjust_balance(db, loan["userId"], -due)
            if bal is not None:
                await credit_state(db, due, CAT_CREDIT)
                await db.bank_loans.update_one(
                    {"_id": loan["_id"]}, {"$set": {"status": "repaid"}})
                await record_transaction(
                    db, loan["userId"], EXPENSE, due, CAT_CREDIT, "Автопогашение кредита",
                    balance_after=bal, meta={"loanId": str(loan["_id"])})
                await push_notification(
                    db, loan["userId"], "system", "Кредит погашен автоматически",
                    f"Долг {due:,.2f} $ списан с баланса.",
                    {"loanId": str(loan["_id"])},
                )
            else:
                await db.bank_loans.update_one(
                    {"_id": loan["_id"]},
                    {"$set": {"status": "frozen", "frozenAt": now, "lastSeizureAt": now}})
                await _freeze_credit(db, loan["userId"], due)
            continue

        # frozen: пауза 24 ч, затем изъятие следующей единицы (если нет открытого аукциона).
        if await db.bank_credit_auctions.count_documents(
                {"loanId": str(loan["_id"]), "status": "open"}):
            continue
        last = loan.get("lastSeizureAt") or loan.get("frozenAt")
        if last is None:
            await db.bank_loans.update_one({"_id": loan["_id"]}, {"$set": {"lastSeizureAt": now}})
            continue
        if last.tzinfo is None:
            last = last.replace(tzinfo=timezone.utc)
        if now - last < SEIZE_GRACE:
            continue
        await _seize_next(db, loan, now)
        await db.bank_loans.update_one({"_id": loan["_id"]}, {"$set": {"lastSeizureAt": now}})

    await _resolve_credit_auctions(db, now)


async def _resolve_credit_auctions(db: AsyncIOMotorDatabase, now: datetime) -> None:
    docs = await db.bank_credit_auctions.find({"status": "open", "endsAt": {"$lte": now}}).to_list(500)
    for auction in docs:
        loan = await db.bank_loans.find_one({"_id": ObjectId(auction["loanId"])})
        if not loan or loan["status"] != "frozen":
            continue
        if not auction.get("topBidderId"):
            new_price = max(round(float(auction["currentPrice"]) * AUCTION_REPRICE, 2),
                            float(auction.get("minPrice", 0)))
            await db.bank_credit_auctions.update_one(
                {"_id": auction["_id"]},
                {"$set": {"currentPrice": new_price, "endsAt": now + AUCTION_DURATION}},
            )
            continue

        bid = float(auction["currentPrice"])
        total = _loan_due(loan)
        to_state = round(min(bid, total), 2)
        excess = round(bid - to_state, 2)
        debtor = loan["userId"]

        await credit_state(db, to_state, CAT_CREDIT)
        if excess > 0:
            bal = await adjust_balance(db, debtor, excess)
            await record_transaction(db, debtor, INCOME, excess, CAT_CREDIT,
                                     "Остаток от аукциона после погашения долга",
                                     balance_after=bal,
                                     meta={"loanId": str(loan["_id"]),
                                           "auctionId": str(auction["_id"])})

        if auction.get("kind") == "company":
            await db.companies.update_one(
                {"_id": ObjectId(auction["companyId"])},
                {"$set": {"ownerId": auction["topBidderId"], "frozen": False}})
            # Новому владельцу могут мешать сотрудники/лимиты — сотрудники остаются,
            # они в игре переносились и в admin_transfer_company.
            await db.company_members.delete_one(
                {"companyId": auction["companyId"], "userId": debtor})
        else:
            await db.user_assets.update_one(
                {"_id": ObjectId(auction["assetId"])},
                {"$set": {"userId": auction["topBidderId"], "frozen": False},
                 "$unset": {"seizedFrom": "", "seizedLoanId": ""}})
        await db.bank_credit_auctions.update_one(
            {"_id": auction["_id"]},
            {"$set": {"status": "sold", "soldTo": auction["topBidderId"], "soldFor": bid}})
        await push_notification(
            db, debtor, "system", "Имущество продано на аукционе",
            f"«{auction.get('name')}» продано за {bid:,.2f} $. В счёт долга — "
            f"{to_state:,.2f} $.",
            {"loanId": str(loan["_id"])},
        )
        await db.bank_loans.update_one(
            {"_id": loan["_id"]}, {"$inc": {"recovered": to_state}})

        if auction.get("kind") == "company":
            # Компания продана: остаток долга списывается (company_transfer уже случился).
            remaining = round(total - to_state, 2)
            if remaining > 0:
                await db.bank_loans.update_one(
                    {"_id": loan["_id"]}, {"$set": {"status": "defaulted"}})
            await _unfreeze_after_credit(db, debtor)
            continue
        remaining = round(total - to_state, 2)
        if remaining <= 0:
            await db.bank_loans.update_one(
                {"_id": loan["_id"]}, {"$set": {"status": "repaid"}})
            await _unfreeze_after_credit(db, debtor)
        else:
            await db.bank_loans.update_one(
                {"_id": loan["_id"]}, {"$set": {"lastSeizureAt": now - SEIZE_GRACE}})
