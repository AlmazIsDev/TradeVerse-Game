"""Дополнительные миры: изолированные БД с ускоренным временем.

Мир = отдельная Mongo-база (tradeverse_world_<N>) + запись в коллекции
``worlds`` основной базы. Время в мире идёт в scale раз быстрее реального:

    game_now = virtual_anchor + (real_now - real_anchor) * scale

Якоря хранятся в документе мира, поэтому виртуальные часы стабильны между
рестартами сервера. Вся длительная игровая логика (рост культур, аренда,
кредиты, рынки) берёт «сейчас» из timeutil.now_utc(), куда прокидывается
масштаб через ContextVar — модулям знать о мирах не нужно.

Граница миров односторонняя: деньги выводятся в основной мир с курсом
1:scale (коэффициент = скорость времени), ввод запрещён.
"""
from __future__ import annotations

import logging
from contextlib import contextmanager

from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel

from admin_perms import require_admin
from auth import (
    create_access_token,
    create_refresh_token,
    get_current_user,
    hash_password,
    username_pattern,
    username_taken,
    verify_password,
)
from database import get_db
from ledger import CAT_SYSTEM, CAT_TRANSFER, INCOME, adjust_balance, record_transaction
from timeutil import now_utc, reset_active_world, set_active_world

logger = logging.getLogger("tradeverse.worlds")

router = APIRouter(prefix="/api/worlds", tags=["worlds"])
admin_router = APIRouter(prefix="/api/admin/worlds", tags=["worlds-admin"])

# ── Хранилище миров: коллекции с префиксом в ОСНОВНОЙ базе ───────────────────
# Прод-Mongo выдаёт права на одну базу: создание tradeverse_world_<N> падало
# с code 13 «not authorized». Поэтому мир N = набор коллекций world_<N>__users,
# world_<N>__stocks, ... в основной базе. WorldDB подменяет имена коллекций —
# остальной код (роутеры, шедулер, init_db) работает с ним как с обычной БД.
WORLD_COLL_PREFIX = "world_"


class WorldDB(AsyncIOMotorDatabase):
    """Срез основной базы: коллекции с префиксом world_<N>__.

    Наследование вместо wrapper-объекта: Motor-коллекции создаются от database
    (AgnosticCollection(self, name)), а issubclass-проверки в типах остаются честными.
    """

    def __init__(self, main_db: AsyncIOMotorDatabase, number: int):
        super().__init__(main_db.client, main_db.name)
        self._main_db = main_db
        self._prefix = f"{WORLD_COLL_PREFIX}{number}__"

    def __getitem__(self, name: str):
        return self._main_db[self._prefix + name]

    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)
        return self._main_db[self._prefix + name]

    def world_number(self) -> int:
        return int(self._prefix[len(WORLD_COLL_PREFIX):].rstrip("_"))


def world_db(number: int) -> AsyncIOMotorDatabase:
    from database import get_db
    return WorldDB(get_db(), number)

# ── Контекст запроса/тика: активный мир ──────────────────────────────────────
# None = основной мир (реальное время, основная БД). Ставится middleware по
# claim "world" из JWT и шедулером на время прогона тика по базе мира.
# ContextVar живёт в timeutil — оттуда его читает now_utc().

# Кэш документов миров: {number: (doc, ts)}. TTL короткий: документ может
# поменяться в другом процессе (второй uvicorn, скрипт) — без TTL «прилипает»
# устаревший/удалённый мир и вход ломается («мир не найден» при верном номере).
_CACHE_TTL_S = 10.0
_cache: dict[int, tuple[dict, float]] = {}


def invalidate_cache(number: int | None = None) -> None:
    if number is None:
        _cache.clear()
    else:
        _cache.pop(number, None)


async def world_doc(main_db: AsyncIOMotorDatabase, number: int) -> dict | None:
    import time as _time
    hit = _cache.get(number)
    if hit is not None and _time.monotonic() - hit[1] < _CACHE_TTL_S:
        return hit[0]
    doc = await main_db.worlds.find_one({"number": number})
    if doc is not None:
        _cache[number] = (doc, _time.monotonic())
    else:
        _cache.pop(number, None)
    return doc


def current_world() -> dict | None:
    from timeutil import _active_world
    return _active_world.get()


# worlds_middleware (main.py) вызывает это до/после каждого запроса.
async def enter_request_world(main_db, number: int | None):
    """Возвращает (token, db): токен для сброса контекста, БД мира/основная.

    Замороженный мир пропускается (timeutil вернёт якорь — время стоит), 404
    только для удалённого: вход НОВЫХ сессий в замороженный режет _enter_world."""
    if number is None:
        return None, main_db
    doc = await world_doc(main_db, number)
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    return set_active_world(doc), world_db(number)


@contextmanager
def world_scope(world: dict | None):
    token = set_active_world(world)
    try:
        yield
    finally:
        reset_active_world(token)


async def db_for_world(main_db: AsyncIOMotorDatabase, number: int | None) -> AsyncIOMotorDatabase:
    """БД по номеру мира; None → основная БД. Контекст не трогает (см. scope-хелперы)."""
    if number is None:
        return main_db
    doc = await world_doc(main_db, number)
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    return world_db(number)


async def provision_world_db(number: int) -> None:
    """Готовит хранилище нового мира: индексы, сид акций/конфига — как основная,
    но без админ-аккаунта (админы живут только в основной базе). Уникальные
    индексы refresh_tokens/crypto_holdings обычно ставит lifespan основной базы —
    мировые коллекции он не трогает, поэтому дублируем здесь."""
    from init_db import init
    wdb = world_db(number)
    await init(wdb, seed_admin=False)
    await wdb.refresh_tokens.create_index("token_hash", unique=True)
    await wdb.refresh_tokens.create_index("expires_at", expireAfterSeconds=0)
    await wdb.crypto_holdings.create_index([("userId", 1), ("symbol", 1)], unique=True)
    await wdb.crypto_assets.create_index("symbol", unique=True)
    await wdb.user_assets.create_index("userId")
    await wdb.user_assets.create_index([("userId", 1), ("companyId", 1)])
    await wdb.user_assets.create_index([("userId", 1), ("type", 1)])
    await wdb.transactions.create_index("userId")
    await wdb.transactions.create_index([("userId", 1), ("timestamp", -1)])
    await wdb.mining_farms.create_index("userId")
    await wdb.mining_farms.create_index("status")
    # Слот подвала = одна ферма (антагонист двойного клика в create_farm).
    await wdb.mining_farms.create_index(
        [("houseId", 1), ("slotIndex", 1)], unique=True,
        partialFilterExpression={"houseId": {"$type": "objectId"}},
    )
    await wdb.user_hardware.create_index([("userId", 1), ("farmId", 1)])


# ── Публичные эндпоинты ──────────────────────────────────────────────────────


class WorldCredentials(BaseModel):
    username: str
    password: str


async def _unique_card_number(users) -> str:
    """Номер карты для копии аккаунта в мире (тот же формат, что main.py):
    проверка против индекса мира, а не основной базы."""
    import random
    while True:
        card = "-".join(str(random.randint(1000, 9999)) for _ in range(3)) + "-" + str(random.randint(10000, 99999))
        if not await users.find_one({"card_number": card}):
            return card


async def _enter_world(
    main_db: AsyncIOMotorDatabase, number: int, username: str, password: str
) -> dict:
    """Вход в мир: основной аккаунт должен существовать (пароль проверяется по
    нему), в базе мира заводится локальная копия со стартовым капиталом.
    Токен несёт claim world=N — по нему middleware включает мир."""
    doc = await world_doc(main_db, number)
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    if doc.get("frozen"):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Мир заморожен")

    main_user = await main_db.users.find_one(
        {"username": {"$regex": username_pattern(username), "$options": "i"}}
    )
    if main_user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Основной аккаунт с таким именем не найден",
        )
    if not verify_password(password, main_user["hashed_password"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Неверное имя пользователя или пароль",
        )

    wdb = world_db(number)
    is_main_admin = main_user.get("role") == "admin"
    local = await wdb.users.find_one({"username": main_user["username"]})
    # Приватный мир: вход только для тех, кого админ одобрил (world_status
    # в копии аккаунта). "pending" — заявка уже подана; копии нет — можно подать.
    # Админы основного мира входят в приватные свободно (для просмотра транзакций).
    if doc.get("private") and not is_main_admin:
        status_local = (local or {}).get("world_status")
        if status_local not in ("member",):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=(
                    "Заявка на доступ уже отправлена — жди одобрения админа"
                    if status_local == "pending"
                    else "Мир приватный — доступ только по одобренной заявке"
                ),
            )
    if local is None:
        # Гонка двух первых входов: уникальный индекс users.username, который
        # ставит provision_world_db, ловит второй insert — повторяем поиск.
        # Роль переносится из основного мира: админ видит админку и в мире.
        try:
            new_copy = {
                "username": main_user["username"],
                "hashed_password": main_user["hashed_password"],
                "role": main_user.get("role", "user"),
            }
            if main_user.get("admin_level") is not None:
                new_copy["admin_level"] = main_user["admin_level"]
            res = await wdb.users.insert_one({**new_copy,
                "balance": float(doc.get("starting_balance", 15000.0)),
                "tokens": 0,
                "card_number": await _unique_card_number(wdb.users),
                "card_visible": True,
                "world_number": number,
                "world_status": "member" if (doc.get("private") and is_main_admin) or not doc.get("private") else "pending",
                "created_at": now_utc(),
            })
            local = await wdb.users.find_one({"_id": res.inserted_id})
        except Exception:
            local = await wdb.users.find_one({"username": main_user["username"]})
    elif is_main_admin and (local.get("role") != main_user.get("role") or local.get("admin_level") != main_user.get("admin_level")):
        # Роль/уровень админа назначили позже — синхронизируем в уже существующей копии.
        patch = {"role": main_user["role"]}
        if main_user.get("admin_level") is not None:
            patch["admin_level"] = main_user["admin_level"]
        await wdb.users.update_one({"_id": local["_id"]}, {"$set": patch})
        local.update(patch)

    token = create_access_token({
        "sub": str(local["_id"]),
        "username": local["username"],
        "role": local.get("role", "user"),
        "world": number,
    })
    # Refresh-токен живёт в базе мира — сессия мира обновляется автономно
    # и не связана с основной сессией (мир можно заморозить, основную — нет).
    world_refresh = await create_refresh_token(wdb, local["_id"], world_number=number)
    return {
        "id": str(local["_id"]),
        "username": local["username"],
        "role": local.get("role", "user"),
        "world": number,
        "world_name": doc.get("name", f"Мир {number}"),
        "scale": float(doc.get("scale", 1.0)),
        "card_number": local.get("card_number"),
        "card_visible": bool(local.get("card_visible", True)),
        "balance": local.get("balance", 0.0),
        "token": token,
        "refresh_token": world_refresh,
    }


@router.post("/{number}/enter")
async def enter_world(number: int, creds: WorldCredentials):
    return await _enter_world(get_db(), number, creds.username, creds.password)


@router.post("/{number}/register", status_code=status.HTTP_201_CREATED)
async def register_into_world(number: int, creds: WorldCredentials):
    """Регистрация «с нуля» прямо из мира: создаёт основной аккаунт и локальную
    копию одним вызовом (школьный сценарий: класс садится и регистрируется)."""
    main_db = get_db()
    if await username_taken(main_db, creds.username):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Пользователь с таким именем уже существует",
        )
    res = await main_db.users.insert_one({
        "username": creds.username,
        "hashed_password": hash_password(creds.password),
        "role": "user",
        "balance": 0.0,
        "tokens": 0,
        "created_at": now_utc(),
    })
    try:
        return await _enter_world(main_db, number, creds.username, creds.password)
    except HTTPException as exc:
        # Приватный мир: аккаунт оставляем — заявка на доступ подастся тем же
        # логином/паролем. Удаляем только при «мёртвых» ошибках (нет/заморожен).
        if exc.status_code == status.HTTP_403_FORBIDDEN:
            try:
                await request_world_access(number, creds)
            except HTTPException:
                pass
            raise
        await main_db.users.delete_one({"_id": res.inserted_id})
        raise


@router.post("/{number}/request-access")
async def request_world_access(number: int, creds: WorldCredentials):
    """Заявка на доступ к приватному миру. Пароль проверяется по основному
    аккаунту (или он создаётся, если его нет), копия в мире помечается
    "pending" — войти до одобрения админа нельзя."""
    main_db = get_db()
    doc = await world_doc(main_db, number)
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    if doc.get("frozen"):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Мир заморожен")
    if not doc.get("private"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Мир не приватный")

    main_user = await main_db.users.find_one(
        {"username": {"$regex": username_pattern(creds.username), "$options": "i"}}
    )
    if main_user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Основной аккаунт с таким именем не найден",
        )
    if not verify_password(creds.password, main_user["hashed_password"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Неверное имя пользователя или пароль",
        )

    wdb = world_db(number)
    local = await wdb.users.find_one({"username": main_user["username"]})
    if local is not None and local.get("world_status") == "member":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Доступ уже одобрен")

    now = now_utc()
    if local is None:
        try:
            await wdb.users.insert_one({
                "username": main_user["username"],
                "hashed_password": main_user["hashed_password"],
                "role": "user",
                "balance": 0.0,
                "tokens": 0,
                "card_number": await _unique_card_number(wdb.users),
                "card_visible": True,
                "world_number": number,
                "world_status": "pending",
                "created_at": now,
            })
        except Exception:
            pass  # гонка: копию создал параллельный запрос — она уже pending
    else:
        await wdb.users.update_one(
            {"_id": local["_id"], "world_status": {"$ne": "member"}},
            {"$set": {"world_status": "pending"}},
        )

    await main_db.world_access.update_one(
        {"world": number, "username": main_user["username"]},
        {"$set": {
            "world": number,
            "username": main_user["username"],
            "user_id": main_user["_id"],
            "status": "pending",
            "requested_at": now,
        }},
        upsert=True,
    )
    return {"ok": True, "status": "pending"}


class WithdrawBody(BaseModel):
    amount: float


async def _withdrawable_amount(wdb, user_id: str, starting: float) -> float:
    """Сколько можно вывести: заработанное (income без переводов) минус стартовый капитал."""
    rows = await wdb.transactions.aggregate([
        {"$match": {"userId": str(user_id), "direction": INCOME, "category": {"$ne": CAT_TRANSFER}}},
        {"$group": {"_id": None, "total": {"$sum": "$amount"}}},
    ]).to_list(1)
    earned = round(float(rows[0]["total"]) if rows else 0.0, 2)
    return max(0.0, round(earned - starting, 2))


@router.get("/{number}/withdrawable")
async def withdrawable_in_world(number: int, user: dict = Depends(get_current_user)):
    """Лимит вывода для плашки в шапке: earned − стартовый капитал."""
    main_db = get_db()
    doc = await world_doc(main_db, number)
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    active = current_world()
    if not active or active.get("number") != number:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Вы не в этом мире")
    wdb = world_db(number)
    return {
        "withdrawable": await _withdrawable_amount(wdb, user["_id"], float(doc.get("starting_balance", 15000.0))),
    }


@router.post("/{number}/withdraw")
async def withdraw_from_world(number: int, body: WithdrawBody, user: dict = Depends(get_current_user)):
    """Вывод указанной суммы в основной мир по курсу 1:scale.
    Целевой аккаунт — тот же ник в основной базе. Повторный вывод разрешён."""
    main_db = get_db()
    doc = await world_doc(main_db, number)
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    active = current_world()
    if not active or active.get("number") != number:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Вы не в этом мире")

    scale = float(doc.get("scale") or 1.0)
    amount = round(float(body.amount), 2)
    if amount <= 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Нечего выводить")

    main_user = await main_db.users.find_one({"username": user["username"]})
    if main_user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Основной аккаунт не найден")

    wdb = world_db(number)
    # Выводить можно только ЗАРАБОТАННОЕ: income-транзакции мира минус
    # стартовый капитал и переводы. Иначе копия создаётся с starting_balance
    # и её можно сразу вывести в основной мир — каждый вход в новый мир
    # печатал бы main-деньги из воздуха (starting_balance / scale). Переводы
    # исключены: сообщник мог бы перекидывать стартовый капитал, «создавая» income.
    withdrawable = await _withdrawable_amount(wdb, user["_id"], float(doc.get("starting_balance", 15000.0)))
    if amount > withdrawable:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Вывести можно только заработанное: ${withdrawable:.2f} (стартовый капитал не выводится)",
        )

    # Списание атомарно по условию: без гонки двойного вывода и без ухода в минус.
    drained = await wdb.users.find_one_and_update(
        {"_id": user["_id"], "balance": {"$gte": amount}},
        [{"$set": {"balance": {"$round": [{"$subtract": ["$balance", amount]}, 2]}}}],
        return_document=True,
    )
    if drained is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Недостаточно средств в мире")

    payout = round(amount / scale, 2)
    await adjust_balance(main_db, str(main_user["_id"]), payout)
    await record_transaction(
        main_db, str(main_user["_id"]), "income", payout, CAT_SYSTEM,
        f"Вывод из мира №{number} ({amount:g} / {scale:g})",
    )
    return {"withdrawn": amount, "payout": payout, "scale": scale}


@router.get("/active")
async def list_joinable_worlds():
    """Открытые миры для экрана входа (без авторизации — только витрина)."""
    main_db = get_db()
    cursor = main_db.worlds.find(
        {"frozen": {"$ne": True}},
        {"_id": 0, "number": 1, "name": 1, "scale": 1},
    ).sort("number", 1)
    return [d async for d in cursor]


# ── Админка ──────────────────────────────────────────────────────────────────


class WorldCreate(BaseModel):
    name: str | None = None
    scale: float = 10.0
    starting_balance: float = 15000.0
    number: int | None = None  # явный номер (иначе auto = max+1)
    private: bool = False


class WorldUpdate(BaseModel):
    name: str | None = None
    scale: float | None = None
    starting_balance: float | None = None
    frozen: bool | None = None
    private: bool | None = None


@admin_router.get("")
async def list_worlds(_: dict = Depends(require_admin())):
    main_db = get_db()
    cursor = main_db.worlds.find({}).sort("number", 1)
    out = []
    async for d in cursor:
        d["id"] = str(d.pop("_id"))
        out.append(d)
    return out


@admin_router.post("", status_code=status.HTTP_201_CREATED)
async def create_world(body: WorldCreate, _: dict = Depends(require_admin())):
    if body.scale <= 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="scale должен быть > 0")
    main_db = get_db()
    if body.number is not None:
        number = body.number
        if await main_db.worlds.find_one({"number": number}):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Номер занят")
    else:
        top = await main_db.worlds.find_one({}, sort=[("number", -1)])
        number = (top["number"] + 1) if top else 1
    now = now_utc()
    await main_db.worlds.insert_one({
        "number": number,
        "name": body.name or f"Мир {number}",
        "scale": body.scale,
        "starting_balance": body.starting_balance,
        "private": bool(body.private),
        "frozen": False,
        "real_anchor": now,
        "virtual_anchor": now,
        "created_at": now,
    })
    invalidate_cache(number)
    await provision_world_db(number)
    return {"number": number}


@admin_router.patch("/{number}")
async def update_world(number: int, body: WorldUpdate, _: dict = Depends(require_admin())):
    main_db = get_db()
    doc = await main_db.worlds.find_one({"number": number})
    if doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    patch: dict = {}
    if body.name is not None:
        patch["name"] = body.name
    if body.starting_balance is not None:
        patch["starting_balance"] = body.starting_balance
    if body.frozen is not None:
        patch["frozen"] = body.frozen
    if body.private is not None:
        patch["private"] = body.private
    if body.scale is not None:
        if body.scale <= 0:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="scale должен быть > 0")
        # Смена масштаба перепривязывает якорь: виртуальное время не скачет,
        # дальше просто течёт с новой скоростью.
        patch["scale"] = body.scale
        patch["real_anchor"] = now_utc()
        with world_scope(doc):
            patch["virtual_anchor"] = now_utc()
    if patch:
        await main_db.worlds.update_one({"_id": doc["_id"]}, {"$set": patch})
        invalidate_cache(number)
    return {"ok": True}


@admin_router.delete("/{number}")
async def delete_world(number: int, _: dict = Depends(require_admin())):
    main_db = get_db()
    res = await main_db.worlds.delete_one({"number": number})
    if res.deleted_count == 0:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Мир не найден")
    invalidate_cache(number)
    # Мир = коллекции world_<N>__* в основной базе — дропаем по префиксу
    # (drop_database недоступен: права прод-Mongo ограничены одной базой).
    prefix = f"{WORLD_COLL_PREFIX}{number}__"
    names = await main_db.list_collection_names()
    for name in names:
        if name.startswith(prefix):
            await main_db.drop_collection(name)
    return {"ok": True}


# ── Админка: заявки доступа в приватные миры ─────────────────────────────────


@admin_router.get("/{number}/access-requests")
async def list_access_requests(number: int, _: dict = Depends(require_admin())):
    main_db = get_db()
    cursor = main_db.world_access.find(
        {"world": number, "status": "pending"},
        {"user_id": 0},  # ObjectId не сериализуется FastAPI — наружу не отдаём
    ).sort("requested_at", -1)
    out = []
    async for d in cursor:
        d["id"] = str(d.pop("_id"))
        out.append(d)
    return out


@admin_router.post("/{number}/access-requests/{username}/approve")
async def approve_access_request(number: int, username: str, _: dict = Depends(require_admin())):
    main_db = get_db()
    req_doc = await main_db.world_access.find_one_and_update(
        {"world": number, "username": username, "status": "pending"},
        {"$set": {"status": "approved", "decided_at": now_utc()}},
    )
    if req_doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Заявка не найдена")
    wdb = world_db(number)
    # Копии может не быть (заявка без входа) — создаём сразу member со стартовым капиталом.
    doc = await world_doc(main_db, number)
    local = await wdb.users.find_one({"username": username})
    if local is None:
        main_user = await main_db.users.find_one({"username": {"$regex": username_pattern(username), "$options": "i"}})
        await wdb.users.insert_one({
            "username": username,
            "hashed_password": (main_user or {}).get("hashed_password", ""),
            "role": "user",
            "balance": float((doc or {}).get("starting_balance", 15000.0)),
            "tokens": 0,
            "card_number": await _unique_card_number(wdb.users),
            "card_visible": True,
            "world_number": number,
            "world_status": "member",
            "created_at": now_utc(),
        })
    else:
        await wdb.users.update_one(
            {"_id": local["_id"]},
            {"$set": {"world_status": "member", "balance": float(local.get("balance") or 0) or float((doc or {}).get("starting_balance", 15000.0))}},
        )
    return {"ok": True}


@admin_router.post("/{number}/access-requests/{username}/deny")
async def deny_access_request(number: int, username: str, _: dict = Depends(require_admin())):
    main_db = get_db()
    req_doc = await main_db.world_access.find_one_and_update(
        {"world": number, "username": username, "status": "pending"},
        {"$set": {"status": "denied", "decided_at": now_utc()}},
    )
    if req_doc is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Заявка не найдена")
    wdb = world_db(number)
    # Отказ: копию аккаунта в мире удаляем — заявитель сможет подать заявку заново.
    await wdb.users.delete_one({"username": {"$regex": username_pattern(username), "$options": "i"}, "world_status": {"$ne": "member"}})
    return {"ok": True}
