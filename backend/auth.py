"""Аутентификация и общие зависимости; вынесены из main.py, чтобы роутеры
не тянули циклические импорты."""
from __future__ import annotations

import hashlib
import logging
import os
import re
import secrets

import bcrypt
import jwt
from bson import ObjectId
from datetime import datetime, timedelta, timezone
from pymongo.errors import DuplicateKeyError

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from motor.motor_asyncio import AsyncIOMotorDatabase

from database import get_db

logger = logging.getLogger("tradeverse.auth")

_JWT_DEFAULT_SECRET = "tradeverse-dev-secret-change-in-prod"
JWT_SECRET = os.getenv("JWT_SECRET", _JWT_DEFAULT_SECRET)
JWT_ALGORITHM = "HS256"

# Access — короткоживущий; долгую сессию держит refresh со скользящим окном.
ACCESS_TOKEN_EXPIRE_MINUTES = int(os.getenv("ACCESS_TOKEN_EXPIRE_MINUTES", "30"))
REFRESH_TOKEN_EXPIRE_DAYS = int(os.getenv("REFRESH_TOKEN_EXPIRE_DAYS", "30"))

if JWT_SECRET == _JWT_DEFAULT_SECRET:
    # В production небезопасный дефолтный секрет недопустим: с ним можно подделать
    # JWT (в т.ч. sub существующего админа) и получить полный доступ. Разрешаем
    # его ТОЛЬКО в явном dev-окружении, иначе приложение не должно стартовать.
    _env = os.getenv("TRADEVERSE_ENV", os.getenv("ENV", "development")).lower()
    if _env in ("production", "prod"):
        raise RuntimeError(
            "JWT_SECRET не задан в production. Установите переменную окружения "
            "JWT_SECRET перед запуском (иначе возможна подделка токенов)."
        )
    logger.warning(
        "JWT_SECRET не задан — используется небезопасное значение по умолчанию. "
        "Установите переменную окружения JWT_SECRET перед деплоем в production."
    )

security = HTTPBearer(auto_error=False)


def hash_password(password: str) -> str:
    salt = bcrypt.gensalt()
    return bcrypt.hashpw(password.encode("utf-8"), salt).decode("utf-8")


def verify_password(password: str, hashed: str) -> bool:
    return bcrypt.checkpw(password.encode("utf-8"), hashed.encode("utf-8"))


def username_pattern(username: str) -> str:
    return f"^{re.escape(username)}$"


async def username_taken(
    db: AsyncIOMotorDatabase, username: str, exclude_id: str | ObjectId | None = None
) -> bool:
    query: dict = {"username": {"$regex": username_pattern(username), "$options": "i"}}
    if exclude_id is not None:
        query["_id"] = {"$ne": ObjectId(exclude_id)}
    return await db.users.find_one(query) is not None


def create_access_token(data: dict) -> str:
    to_encode = data.copy()
    expire = datetime.now(timezone.utc) + timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update({"exp": expire})
    return jwt.encode(to_encode, JWT_SECRET, algorithm=JWT_ALGORITHM)


def decode_access_token(token: str) -> dict:
    return jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])


# ── Refresh-токены ────────────────────────────────────────────────────────────
# Непрозрачная случайная строка (не JWT); в БД только SHA-256-хеш. Скользящее
# окно: при ротации 30-дневный срок отсчитывается заново — активный пользователь
# не разлогинивается, неактивный >30 дней входит заново.


def _hash_refresh_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


WORLD_REFRESH_PREFIX = "w"

async def create_refresh_token(
    db: AsyncIOMotorDatabase, user_id: ObjectId, _max_attempts: int = 5,
    world_number: int | None = None,
) -> str:
    """Возвращает сырой токен (в БД — только хеш). token_hash уникален: при
    коллизии повторяем с новым токеном, а не падаем с 500.
    Мировые токены (world_number) получают префикс "w<N>_" и живут в базе мира —
    по префиксу /api/auth/refresh и /logout понимают, где их искать."""
    now = datetime.now(timezone.utc)
    prefix = f"{WORLD_REFRESH_PREFIX}{world_number}_" if world_number else ""
    for _ in range(_max_attempts):
        raw_token = prefix + secrets.token_urlsafe(48)
        try:
            await db.refresh_tokens.insert_one({
                "token_hash": _hash_refresh_token(raw_token),
                "user_id": user_id,
                "expires_at": now + timedelta(days=REFRESH_TOKEN_EXPIRE_DAYS),
                "created_at": now,
            })
            return raw_token
        except DuplicateKeyError:
            continue
    raise RuntimeError("Не удалось сгенерировать уникальный refresh-токен")


def refresh_token_world(raw_token: str) -> int | None:
    """Номер мира из префикса токена ("w3_..." → 3), None — не мировой."""
    if raw_token.startswith(WORLD_REFRESH_PREFIX):
        rest = raw_token[len(WORLD_REFRESH_PREFIX):]
        head = rest.split("_", 1)[0]
        if head.isdigit():
            return int(head)
    return None


async def use_refresh_token(
    db: AsyncIOMotorDatabase, raw_token: str
) -> dict | None:
    """Атомарно находит и удаляет действующий токен: find_one_and_delete не даёт
    двум параллельным ротациям одного токена пройти обе. TTL-индекс чистит
    просроченные не мгновенно — срок проверяем вручную."""
    doc = await db.refresh_tokens.find_one_and_delete(
        {"token_hash": _hash_refresh_token(raw_token)}
    )
    if not doc:
        return None
    expires_at = doc.get("expires_at")
    # Mongo возвращает naive-UTC datetime — приводим к tz-aware для сравнения.
    if isinstance(expires_at, datetime) and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if not isinstance(expires_at, datetime) or expires_at <= datetime.now(timezone.utc):
        return None
    return doc


async def delete_refresh_token(db: AsyncIOMotorDatabase, raw_token: str) -> bool:
    result = await db.refresh_tokens.delete_one(
        {"token_hash": _hash_refresh_token(raw_token)}
    )
    return result.deleted_count > 0


async def _load_user_from_token(credentials, db) -> dict:
    if credentials is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Требуется авторизация",
        )
    try:
        payload = decode_access_token(credentials.credentials)
    except jwt.ExpiredSignatureError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Токен истёк",
        )
    except jwt.InvalidTokenError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Недействительный токен",
        )

    user_id = payload.get("sub")
    if not user_id or not ObjectId.is_valid(user_id):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Недействительный токен",
        )

    user = await db.users.find_one({"_id": ObjectId(user_id)})
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Пользователь не найден",
        )
    return user


async def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(security),
    db: AsyncIOMotorDatabase = Depends(get_db),
) -> dict:
    """Dependency: извлекает текущего пользователя из JWT-токена."""
    user = await _load_user_from_token(credentials, db)
    # Полный бан проверяется здесь — единая точка для JWT и refresh.
    # Баны отдельных функций проверяет require_allowed (admin_perms.py).
    detail = account_ban_detail(user)
    if detail:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)
    return user


def account_ban_detail(user: dict) -> str | None:
    """Текст блокировки, если у аккаунта активен полный бан (bans.account)."""
    ban = (user.get("bans") or {}).get("account")
    if not ban:
        return None
    until = ban.get("until")
    if until:
        if isinstance(until, str):
            try:
                until = datetime.fromisoformat(until)
            except ValueError:
                until = None
        if isinstance(until, datetime):
            if until.tzinfo is None:
                until = until.replace(tzinfo=timezone.utc)
            if until <= datetime.now(timezone.utc):
                return None
    return "Аккаунт заблокирован администрацией" + (f": {ban['reason']}" if ban.get("reason") else "")


async def get_user_ignoring_account_ban(
    credentials: HTTPAuthorizationCredentials = Depends(security),
    db: AsyncIOMotorDatabase = Depends(get_db),
) -> dict:
    """Как get_current_user, но без проверки полного бана: для поддержки,
    чтобы заблокированный игрок мог оспорить бан."""
    return await _load_user_from_token(credentials, db)


if __name__ == "__main__":
    # username_pattern экранирует спецсимволы regex — ник с точкой не матчит похожие имена.
    assert username_pattern("nick.name") == r"^nick\.name$"
    assert re.match(username_pattern("nick.name"), "nick.name", re.IGNORECASE)
    assert not re.match(username_pattern("nick.name"), "nickXname", re.IGNORECASE)
    assert re.match(username_pattern("Vasya"), "vasya", re.IGNORECASE)
    print("auth self-check OK")
