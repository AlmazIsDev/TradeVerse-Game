"""Общие хелперы работы с временем (UTC-aware datetime).

Вынесены сюда, чтобы не дублировать идентичные ``_now``/``_aware`` в
нескольких модулях (см. assets.py, cityroof.py).

Доп-миры (worlds.py): активный мир ставится в _active_world на время запроса
или тика шедулера; now_utc() тогда возвращает ускоренное игровое время.
Вне миров — реальное время. Все длительные механики (аренда, культуры,
кредиты, рынки) берут «сейчас» только через now_utc().
"""
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone

# Документ активного мира (с real_anchor/virtual_anchor/scale) или None.
_active_world: ContextVar[dict | None] = ContextVar("active_world", default=None)


def now_utc() -> datetime:
    world = _active_world.get()
    if world is None:
        return datetime.now(timezone.utc)
    if world.get("frozen"):
        return world["virtual_anchor"]
    scale = float(world.get("scale") or 1.0)
    real_anchor: datetime = world["real_anchor"]
    virtual_anchor: datetime = world["virtual_anchor"]
    if real_anchor.tzinfo is None:
        real_anchor = real_anchor.replace(tzinfo=timezone.utc)
    if virtual_anchor.tzinfo is None:
        virtual_anchor = virtual_anchor.replace(tzinfo=timezone.utc)
    elapsed = (datetime.now(timezone.utc) - real_anchor).total_seconds()
    return virtual_anchor + timedelta(seconds=elapsed * scale)


def set_active_world(world: dict | None):
    """Возвращает token для ContextVar.reset (использует worlds.world_scope)."""
    return _active_world.set(world)


def reset_active_world(token) -> None:
    _active_world.reset(token)


def to_aware(dt):
    """Добавляет UTC tzinfo к naive datetime; прочие значения не трогает."""
    if isinstance(dt, datetime) and dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt
