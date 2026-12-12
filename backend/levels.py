"""Уровни игрока: XP за торговлю, порог перехода lvl -> lvl+1 = lvl*400 XP,
лимит владения недвижимостью растёт с уровнем."""
import math
from bson import ObjectId
from motor.motor_asyncio import AsyncIOMotorDatabase

XP_PER_LEVEL_STEP = 400
# XP за сделку = K * log10(1 + volume/T). Убывающая отдача: сделка на 1 млрд
# даёт лишь ~5x XP сделки на 1 млн — кит не выкупает уровни одним ордером.
# Калибровка («Средний»): lvl 100 ≈ 50M суммарного оборота или ~5k сделок по 10k.
TRADE_XP_K = 200.0
TRADE_XP_T = 100.0
# Сделки меньше этого порога считаются «мелкими» (отдельное достижение).
SMALL_TRADE_LIMIT = 100.0
# Уровни не имеют верхнего потолка: после 100-го XP продолжает переводить
# игрока на следующие уровни. Ограничения владения активами отдельно имеют
# собственные hard cap'ы.
MAX_LEVEL = None
# Переводы: отправлять можно с 3 уровня, получать — с 8 (против передачи
# свежесозданным аккаунтам на первых сделках).
TRANSFER_SEND_MIN_LEVEL = 3
TRANSFER_RECEIVE_MIN_LEVEL = 8
# Лимит недвижимости: BASE + level * PER_LEVEL, не выше REALESTATE_HARD_CAP.
# Уровень 1: 3 объекта, к 37-му — кап 40.
REALESTATE_LIMIT_BASE = 3
REALESTATE_LIMIT_PER_LEVEL = 1
REALESTATE_HARD_CAP = 40


def xp_for_level(level: int) -> int:
    """Суммарный XP, нужный для достижения уровня (lvl -> lvl+1 стоит lvl*400)."""
    return XP_PER_LEVEL_STEP * (level - 1) * level // 2


def level_from_xp(xp: int) -> int:
    """Возвращает уровень для XP без искусственного ограничения после 100."""
    xp = max(0, int(xp))
    # Решаем квадратное неравенство cumulative XP = 400*n*(n-1)/2.
    # Формула даёт близкую оценку, затем корректируем границы из-за округления.
    level = max(1, int((1 + (1 + 8 * xp / XP_PER_LEVEL_STEP) ** 0.5) / 2))
    while xp >= xp_for_level(level + 1):
        level += 1
    while level > 1 and xp < xp_for_level(level):
        level -= 1
    return level


def realestate_limit(level: int) -> int:
    return min(REALESTATE_HARD_CAP, REALESTATE_LIMIT_BASE + level * REALESTATE_LIMIT_PER_LEVEL)


async def record_trade(db: AsyncIOMotorDatabase, user_id: str, volume: float, is_crypto: bool) -> list[dict]:
    """Учитывает сделку (XP, счётчики, максимум) и возвращает новые достижения."""
    volume = abs(float(volume))
    inc: dict = {
        "xp": int(TRADE_XP_K * math.log10(1 + volume / TRADE_XP_T)),
        "trade_count": 1,
        "trade_volume": volume,
    }
    if volume < SMALL_TRADE_LIMIT:
        inc["small_trades"] = 1
    if is_crypto:
        inc["crypto_trades"] = 1
        inc["crypto_volume"] = volume

    doc = await db.users.find_one_and_update(
        {"_id": ObjectId(user_id)},
        {"$inc": inc, "$max": {"trade_max": volume}},
        return_document=True,
        projection={"xp": 1, "level": 1},
    )
    if not doc:
        return []
    level = level_from_xp(int(doc.get("xp", 0)))
    if level != doc.get("level", 1):
        await db.users.update_one({"_id": ObjectId(user_id)}, {"$set": {"level": level}})

    from achievements import check_achievements
    return await check_achievements(db, user_id)
