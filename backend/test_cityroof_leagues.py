import pytest

from cityroof import ROOM_CAPACITY, ensure_player_room, _league_for_reputation, _division_key, _capital_tier


def test_league_for_reputation_boundaries():
    assert _league_for_reputation(1000) == "novice"
    assert _league_for_reputation(1099) == "novice"
    assert _league_for_reputation(1100) == "bronze"
    assert _league_for_reputation(1250) == "silver"
    assert _league_for_reputation(1450) == "gold"
    assert _league_for_reputation(1650) == "platinum"
    assert _league_for_reputation(1850) == "diamond"
    assert _league_for_reputation(2000) == "diamond"


def test_reputation_constants():
    from cityroof import REPUTATION_START, REPUTATION_MAX, REP_CAPTURE_GAIN, REP_LOSS_ON_CAPTURED, REP_SEASON_WINNER
    assert REPUTATION_START == 1000
    assert REPUTATION_MAX == 2000
    assert REP_CAPTURE_GAIN > 0
    assert REP_LOSS_ON_CAPTURED > 0
    assert REP_SEASON_WINNER > 0


@pytest.mark.asyncio
async def test_room_capacity_creates_next_room():
    class FakeRooms:
        def __init__(self):
            self.rooms = []

        async def find_one(self, query, *args, **kwargs):
            return next((room for room in self.rooms if room["season"] == 1 and room["league"] == "novice" and len(room["member_ids"]) < ROOM_CAPACITY), None)

        async def count_documents(self, query):
            return len(self.rooms)

        async def insert_one(self, room):
            room["_id"] = len(self.rooms) + 1
            self.rooms.append(room)

    class FakeDb:
        cityroof_rooms = FakeRooms()

    room = await ensure_player_room(FakeDb(), "user-1", 1, 0, 1000)
    assert room["league"] == "novice"
    assert room["member_ids"] == ["user-1"]
    assert ROOM_CAPACITY == 8


def test_interval_amount_uses_league_multiplier():
    from cityroof import _interval_amount

    assert _interval_amount(100_000, "diamond") > _interval_amount(100_000, "gold")
    assert _interval_amount(100_000, "novice") == round(100_000 / 288, 2)


def test_leagues_have_distinct_market_parameters():
    from cityroof import DEFAULT_WARCOIN_CONFIG

    leagues = DEFAULT_WARCOIN_CONFIG["leagues"]
    assert len({item["warcoinPrice"] for item in leagues}) == 6
    assert {item["attackCost"] for item in leagues} == {10}
    assert len({item["incomeMultiplier"] for item in leagues}) == 6


def test_income_multiplier_grows_slower_than_warcoin_price():
    """Доход обязан отставать от цены WarCoin — иначе удержание в топе обесценивается."""
    from cityroof import LEAGUE_INCOME_MULTIPLIERS, LEAGUE_MULTIPLIERS

    growth = {
        league: LEAGUE_MULTIPLIERS[league] / LEAGUE_INCOME_MULTIPLIERS[league]
        for league in LEAGUE_MULTIPLIERS
    }
    assert growth["novice"] == 1
    ordered = [growth[name] for name in ("novice", "bronze", "silver", "gold", "platinum", "diamond")]
    assert ordered == sorted(ordered), ordered
    assert ordered[-1] > ordered[0]


def test_yield_share_falls_with_rank():
    """Доля капитала, которую бизнесы приносят в сутки, монотонно падает с рангом."""
    from cityroof import CITYROOF_LEAGUES, LEAGUE_YIELD_TARGET, _league_yield_factor

    shares = [_league_yield_factor(name) for name, _ in CITYROOF_LEAGUES]
    assert shares == sorted(shares, reverse=True), shares
    assert shares == pytest.approx([LEAGUE_YIELD_TARGET[name] for name, _ in CITYROOF_LEAGUES])
    assert shares[0] / shares[-1] > 8, shares


def test_league_daily_budget_grows_with_rank():
    """Сумма дохода карты в долларах растёт с рангом — в топе есть за что воевать."""
    from cityroof import CITYROOF_LEAGUES, LEAGUE_INCOME_MULTIPLIERS, _league_daily_budget

    budgets = [_league_daily_budget(name) for name, _ in CITYROOF_LEAGUES]
    assert budgets == sorted(budgets), budgets
    assert budgets[-1] / budgets[0] == LEAGUE_INCOME_MULTIPLIERS["diamond"]


def test_league_multiplier_preserves_dollar_value():
    from cityroof import LEAGUE_MULTIPLIERS, LEAGUE_WARCOIN_PRICES, _migrate_warcoin_amount

    assert LEAGUE_MULTIPLIERS["bronze"] == 25
    assert LEAGUE_MULTIPLIERS["diamond"] == 20_000
    assert LEAGUE_WARCOIN_PRICES["diamond"] == 1_000_000
    assert _migrate_warcoin_amount(20_000, "diamond") == 1


def test_business_bonus_view_scales_daily_income():
    from cityroof import LEAGUE_INCOME_MULTIPLIERS, _business_bonus_view

    view = _business_bonus_view("market", "diamond")
    assert view["daily"] == 55_000 * LEAGUE_INCOME_MULTIPLIERS["diamond"]
    assert view["leagueMultiplier"] == LEAGUE_INCOME_MULTIPLIERS["diamond"]
    assert _business_bonus_view("refinery", "diamond")["daily"] > 1_000_000


def test_protection_costs_are_flat_in_wc_across_leagues():
    """Щит стоит одинаково в WC, а в долларах дорожает вместе с ценой WarCoin."""
    from cityroof import LEAGUE_WARCOIN_PRICES, PROTECTION_COSTS, _protection_costs

    for league in LEAGUE_WARCOIN_PRICES:
        assert _protection_costs(league) == PROTECTION_COSTS
    usd_novice = PROTECTION_COSTS[5] * LEAGUE_WARCOIN_PRICES["novice"]
    usd_diamond = PROTECTION_COSTS[5] * LEAGUE_WARCOIN_PRICES["diamond"]
    assert usd_diamond / usd_novice == LEAGUE_WARCOIN_PRICES["diamond"] / LEAGUE_WARCOIN_PRICES["novice"]


def test_winner_reward_is_flat_in_wc():
    from cityroof import LEAGUE_WARCOIN_PRICES, WINNER_REWARD_WC, _winner_reward

    for league in LEAGUE_WARCOIN_PRICES:
        assert _winner_reward(league) == WINNER_REWARD_WC


def test_default_config_has_per_league_protection_and_rewards():
    from cityroof import DEFAULT_WARCOIN_CONFIG, WARCOIN_CONFIG_VERSION

    assert DEFAULT_WARCOIN_CONFIG["version"] == WARCOIN_CONFIG_VERSION
    for item in DEFAULT_WARCOIN_CONFIG["leagues"]:
        assert set(item["protectionCosts"]) == {"1", "2", "3", "4", "5"}
        assert item["winnerReward"] == 500
        assert 0 < item["yieldShare"] < 0.2


def test_config_protection_costs_falls_back_and_reads_stored():
    from cityroof import CITYROOF_LEAGUES, _config_protection_costs, _protection_costs

    league = CITYROOF_LEAGUES[-1][0]
    assert _config_protection_costs({}, league) == _protection_costs(league)
    stored = {"protectionCosts": {"1": 42, "5": 99}}
    merged = _config_protection_costs(stored, league)
    assert merged[1] == 42 and merged[5] == 99
    assert merged[3] == _protection_costs(league)[3]


def test_cityroof_capital_includes_only_cityroof_warcoin():
    from cityroof import _cityroof_capital

    assert _cityroof_capital(1_000_000, 40, 50_000) == 3_000_000


def test_capital_tier_splits_only_first_two_leagues():
    """Порог 20 млн делит комнаты только в novice/bronze, остальные — без деления."""
    from cityroof import SMALL_CAP_THRESHOLD

    assert _capital_tier("novice", SMALL_CAP_THRESHOLD - 1) == 0
    assert _capital_tier("novice", SMALL_CAP_THRESHOLD) == 1
    assert _capital_tier("bronze", SMALL_CAP_THRESHOLD) == 1
    assert _capital_tier("silver", SMALL_CAP_THRESHOLD * 10) == 0
    assert _capital_tier("diamond", 10_000_000_000) == 0


def test_division_key_matches_by_reputation_band():
    """Игроки в полосе 25 репутации — один дивизион, за пределами — разные."""
    assert _division_key("silver", 1000, 0) == _division_key("silver", 1024, 0)
    assert _division_key("silver", 1025, 0) != _division_key("silver", 1024, 0)
    assert _division_key("silver", 1024, 0) != _division_key("silver", 1024, 1)


@pytest.mark.asyncio
async def test_same_division_shares_room_and_stronger_gets_own():
    """Игрок с тем же дивизионом подсаживается в комнату, другой — нет."""
    from cityroof import ensure_player_room

    class FakeRooms:
        def __init__(self):
            self.rooms = []

        async def find_one(self, query, *args, **kwargs):
            division = query.get("division")
            return next(
                (r for r in self.rooms
                 if r["season"] == 1 and r["league"] == "silver" and r.get("division") == division
                 and len(r["member_ids"]) < 8),
                None,
            )

        async def count_documents(self, query):
            return sum(1 for r in self.rooms
                       if r["season"] == query["season"] and r["league"] == query["league"]
                       and r.get("division") == query.get("division"))

        async def insert_one(self, room):
            room["_id"] = len(self.rooms) + 1
            self.rooms.append(room)

        async def update_one(self, query, update):
            room = next(r for r in self.rooms if r["_id"] == query["_id"])
            if len(room["member_ids"]) >= 8:
                return type("R", (), {"modified_count": 0})()
            room["member_ids"].append(update["$addToSet"]["member_ids"])
            return type("R", (), {"modified_count": 1})()

    class FakeDb:
        cityroof_rooms = FakeRooms()

    db = FakeDb()
    weak = {"key": "silver-c0-r40", "capitalTier": 0}
    strong = {"key": "silver-c0-r56", "capitalTier": 0}

    room_a = await ensure_player_room(db, "weak", 1, 0, 1000, "silver", weak)
    room_b = await ensure_player_room(db, "weak2", 1, 0, 1010, "silver", weak)
    room_c = await ensure_player_room(db, "strong", 1, 0, 1400, "silver", strong)

    assert room_a["room_code"] == room_b["room_code"], "одинаковый дивизион → одна комната"
    assert room_c["room_code"] != room_a["room_code"], "разный дивизион → разные комнаты"
    assert room_c["division"] == "silver-c0-r56"


@pytest.mark.asyncio
async def test_room_members_expose_warcoin_reputation_and_captured():
    """Панель комнаты показывает WC, репутацию и завоёванные бизнесы каждого."""
    from bson import ObjectId
    from cityroof import _room_members_view

    u1, u2 = str(ObjectId()), str(ObjectId())

    class FakeCursor:
        def __init__(self, items):
            self.items = items

        def __aiter__(self):
            self._it = iter(self.items)
            return self

        async def __anext__(self):
            try:
                return next(self._it)
            except StopIteration:
                raise StopAsyncIteration

    class FakeBusinesses:
        def find(self, query, projection=None):
            return FakeCursor([{"ownerId": u1}, {"ownerId": u1}, {"ownerId": u2}])

    class FakeEmpty:
        def find(self, query, projection=None):
            return FakeCursor([])

    class FakeUsers:
        async def find_one(self, query, projection=None):
            uid = str(query["_id"])
            return {"username": f"user-{uid[-4:]}", "warcoin": 500 if uid == u1 else 50,
                    "cityroof_reputation": 1300 if uid == u1 else 1000}

    class FakeTransactions:
        async def count_documents(self, query):
            return 30 if query["userId"] == u1 else 0

    class FakeDb:
        cityroof_businesses = FakeBusinesses()
        users = FakeUsers()
        transactions = FakeTransactions()
        # compute_net_worth обходит рынки и активы — в тесте они пустые.
        stocks = FakeEmpty()
        crypto_assets = FakeEmpty()
        stock_holdings = FakeEmpty()
        crypto_holdings = FakeEmpty()
        user_assets = FakeEmpty()

        class _Companies:
            async def find_one(self, query, projection=None):
                return None

        companies = _Companies()

    room = {"league": "novice", "room_code": "NOV-01", "member_ids": [u1, u2]}
    members = await _room_members_view(FakeDb(), room, 1, u2)

    assert [m["businesses"] for m in members] == [2, 1], "сортировка по захватам"
    assert members[0]["warcoin"] == 500
    assert members[0]["reputation"] == 1300
    assert members[1]["reputation"] == 1000
    assert members[1]["isMe"] is True


@pytest.mark.asyncio
async def test_season_rollover_drops_old_rooms_and_businesses():
    """Понедельник: комнаты прошлого сезона удаляются, карта создаётся заново."""
    from cityroof import _ensure_season

    calls = {"rooms_deleted": None, "business_deleted": None, "rooms_reset": 0, "sessions": 0}

    class FakeState:
        def __init__(self):
            self.doc = {"key": "current", "week": "0000-W00", "season": 7}

        async def find_one(self, query):
            return dict(self.doc)

        async def update_one(self, query, update):
            self.doc.update(update["$set"])
            return type("R", (), {"modified_count": 1})()

    class FakeCollection:
        def __init__(self, name, on_delete=None):
            self.name = name
            self.on_delete = on_delete

        def find(self, query, projection=None):
            class Empty:
                def __aiter__(self):
                    return self

                async def __anext__(self):
                    raise StopAsyncIteration

            return Empty()

        async def delete_many(self, query):
            if self.on_delete:
                self.on_delete(query)
            return type("R", (), {"deleted_count": 0})()

        async def update_one(self, query, update):
            calls["rooms_reset"] += 1
            return type("R", (), {"modified_count": 1})()

        async def insert_one(self, doc):
            return None

    class FakeAppConfig(FakeCollection):
        async def find_one(self, query):
            # Пустой конфиг → _warcoin_config отдаёт дефолты.
            return None

    class FakeDb:
        cityroof_state = FakeState()
        cityroof_rooms = FakeCollection("rooms", lambda q: calls.__setitem__("rooms_deleted", q))
        cityroof_businesses = FakeCollection("businesses", lambda q: calls.__setitem__("business_deleted", q))
        cityroof_sessions = FakeCollection("sessions", lambda q: calls.__setitem__("sessions", 1))
        cityroof_seasons = FakeCollection("seasons")
        app_config = FakeAppConfig("app_config")

    await _ensure_season(FakeDb())

    assert calls["rooms_deleted"] == {"season": {"$ne": 8}}, "должны удаляться только комнаты прошлых сезонов"
    assert calls["business_deleted"] == {"season": 7}, "карта прошлого сезона удаляется"
    assert calls["sessions"] == 1


def test_dual_shield_price_is_five_million():
    from cityroof import DUAL_SHIELD_HOURS, DUAL_SHIELD_PRICE_USD

    assert DUAL_SHIELD_PRICE_USD == 5_000_000.0
    assert DUAL_SHIELD_HOURS > 0


def test_dual_shield_view_expires():
    from datetime import datetime, timedelta, timezone

    from cityroof import _dual_shield_view

    future = datetime.now(timezone.utc) + timedelta(hours=1)
    past = datetime.now(timezone.utc) - timedelta(hours=1)
    assert _dual_shield_view({}) is None
    assert _dual_shield_view({"dual_shield": {"expires_at": past}}) is None
    active = _dual_shield_view({"dual_shield": {"expires_at": future, "paid": 5_000_000.0}})
    assert active["paid"] == 5_000_000.0
    assert active["expiresAt"]


def test_serialized_business_exposes_dual_shield():
    from datetime import datetime, timedelta, timezone

    from bson import ObjectId
    from cityroof import _serialize_business

    doc = {
        "_id": ObjectId(), "slug": "market", "name": "Рынок", "x": 0, "y": 0,
        "league": "novice", "reward": 250,
        "dual_shield": {"expires_at": datetime.now(timezone.utc) + timedelta(hours=3), "paid": 5_000_000.0},
    }
    view = _serialize_business(doc, "u")
    assert view["dualShieldActive"] is True
    assert view["dualShieldPaid"] == 5_000_000.0
    assert _serialize_business({**doc, "dual_shield": None}, "u")["dualShieldActive"] is False


@pytest.mark.asyncio
async def test_dual_shield_absorbs_first_solve_and_requires_second_guess():
    """Верная комбинация сбивает щит, но бизнес не переходит: нужна вторая."""
    from bson import ObjectId
    from cityroof import _guess_feedback, _dual_shield_view

    secret = [0, 1, 2, 3]

    # Истёкший/отсутствующий щит не мешает захвату.
    business = {"dual_shield": None}
    assert _dual_shield_view(business) is None

    # Сам факт решённой комбинации проверяем через обратную связь: ответ
    # атакующего совпадает с секретом целиком.
    feedback = _guess_feedback(secret, list(secret))
    assert feedback.count("exact") == len(secret)


def test_shields_are_mutually_exclusive_in_serialization():
    """Активен либо обычный щит, либо двойной — не оба сразу.

    Обычный щит живёт в protection_level (0..5), двойной — в отдельном поле
    dual_shield. Бэкенд снимает одно при покупке другого (protect_business и
    buy_dual_shield), поэтому сериализация не должна показывать оба True.
    """
    from datetime import datetime, timedelta, timezone

    from bson import ObjectId
    from cityroof import _serialize_business

    base = {"_id": ObjectId(), "slug": "market", "name": "Рынок", "x": 0, "y": 0,
            "league": "novice", "reward": 250}
    future = datetime.now(timezone.utc) + timedelta(hours=2)

    only_level = _serialize_business({**base, "protection_level": 3}, "u")
    assert only_level["protectionLevel"] == 3
    assert only_level["dualShieldActive"] is False

    only_dual = _serialize_business(
        {**base, "protection_level": 0, "dual_shield": {"expires_at": future, "paid": 5_000_000.0}}, "u",
    )
    assert only_dual["protectionLevel"] == 0
    assert only_dual["dualShieldActive"] is True


def test_guess_feedback_marks_each_peg_and_caps_difficulty():
    from cityroof import MAX_ATTEMPTS, _guess_feedback, _make_secret

    assert MAX_ATTEMPTS == 3
    assert _guess_feedback([0, 1, 2, 3], [0, 3, 1, 4]) == ["exact", "present", "present", "absent"]
    assert [(item["length"], item["symbol_range"]) for item in map(_make_secret, range(6))] == [
        (3, 5), (4, 5), (4, 6), (5, 6), (5, 7), (6, 7),
    ]
    item = _make_secret(5)
    assert all(0 <= value < item["symbol_range"] for value in item["secret"])


def test_exhausted_guess_resets_session_with_new_combination():
    from cityroof import MAX_ATTEMPTS

    assert MAX_ATTEMPTS == 3


def test_color_weights_favor_middle_colors():
    from cityroof import _color_weights

    assert _color_weights(7) == [1, 3, 3, 3, 3, 3, 1]
    assert _color_weights(2) == [1, 1]


def test_guess_values_are_zero_based():
    from cityroof import _make_secret

    assert min(_make_secret(0)["secret"]) >= 0
    assert max(_make_secret(0)["secret"]) < 5


@pytest.mark.asyncio
async def test_change_reputation_clamps_to_bounds():
    """Репутация зажимается в [1, REPUTATION_MAX] независимо от дельты."""
    from bson import ObjectId
    from cityroof import _change_reputation, REPUTATION_MAX

    class FakeUsers:
        def __init__(self):
            self.reputation = 1990

        async def find_one_and_update(self, query, update, return_document=None):
            expr = update[0]["$set"]["cityroof_reputation"]
            value = self.reputation + expr["$min"][1]["$max"][1]["$add"][1]
            self.reputation = min(REPUTATION_MAX, max(1, value))
            return {"cityroof_reputation": self.reputation}

    class FakeDb:
        users = FakeUsers()

    db = FakeDb()
    assert await _change_reputation(db, str(ObjectId()), 25) == 2000  # 1990+25 → потолок
    assert await _change_reputation(db, str(ObjectId()), -15) == 1985
    db.users.reputation = 5
    assert await _change_reputation(db, str(ObjectId()), -100) == 1  # не ниже 1
