"""Signed manage/confirm links and the rate-limit counters."""

from __future__ import annotations

import pytest

from aird.next.booking import limits, tokens
from tests.next.booking import fakes


@pytest.fixture(autouse=True)
def _secret(monkeypatch):
    monkeypatch.setenv("AIRD_COOKIE_SECRET", fakes.SECRET)


def test_tokens_verify_only_for_their_purpose_and_nonce():
    nonce = tokens.new_nonce()
    token = tokens.sign(tokens.MANAGE, "bk_abcdefgh", nonce)
    assert tokens.booking_id_of(token) == "bk_abcdefgh"
    assert tokens.verify(tokens.MANAGE, token, nonce)
    assert not tokens.verify(tokens.CONFIRM, token, nonce)
    assert not tokens.verify(tokens.MANAGE, token, tokens.new_nonce())
    assert not tokens.verify(tokens.MANAGE, token, None)
    assert not tokens.verify(tokens.MANAGE, token.replace("bk_abcdefgh", "bk_abcdefgi"), nonce)
    forged = token[:-1] + ("A" if token[-1] != "A" else "B")
    assert not tokens.verify(tokens.MANAGE, forged, nonce)


def test_tokens_depend_on_the_server_secret(monkeypatch):
    nonce = tokens.new_nonce()
    token = tokens.sign(tokens.MANAGE, "bk_abcdefgh", nonce)
    monkeypatch.setenv("AIRD_COOKIE_SECRET", "another-secret-of-enough-length")
    assert not tokens.verify(tokens.MANAGE, token, nonce)
    monkeypatch.setenv("AIRD_COOKIE_SECRET", "short")
    with pytest.raises(tokens.NoSigningKey):
        tokens.sign(tokens.MANAGE, "bk_abcdefgh", nonce)


@pytest.mark.parametrize("token", ["", "bk_x", "bk_abcdefgh.", "bk_abcdefgh." + "a" * 31, "../../x." + "a" * 32, None])
def test_malformed_tokens(token):
    assert tokens.booking_id_of(token) is None
    assert not tokens.verify(tokens.MANAGE, token, "nonce")


def test_rate_buckets_do_not_store_addresses():
    first = limits.limits_for("book_email", "Bo@Guest.example")
    assert first == limits.limits_for("book_email", " bo@guest.example ")
    assert all("guest" not in limit.bucket for limit in first)
    assert limits.limits_for("book_page", "pg_1", hashed=False)[0].bucket == "book_page:pg_1"


def test_consume_counts_every_window_and_refuses_when_one_is_full(conn):
    wanted = [limits.Limit("t:a", 2, 3600), limits.Limit("t:b", 5, 86400)]
    now = 1_800_000_000.0
    assert limits.consume(conn, wanted, now=now) is None
    assert limits.consume(conn, wanted, now=now + 1) is None
    wait = limits.consume(conn, wanted, now=now + 2)
    assert wait is not None and 0 < wait <= 3600
    # A refused request counts nowhere.
    counts = dict(conn.execute("SELECT bucket, count FROM booking_rate").fetchall())
    assert counts == {"t:a": 2, "t:b": 2}
    # The next hour has room again.
    assert limits.consume(conn, wanted, now=now + 3600) is None


def test_an_hour_and_a_day_starting_together_are_counted_apart(conn):
    midnight = 1_800_057_600.0  # 00:00 UTC: the hour and the day windows start at the same second
    assert midnight % 86400 == 0
    wanted = [limits.Limit("t:a", 2, 3600), limits.Limit("t:a", 3, 86400)]
    assert limits.consume(conn, wanted, now=midnight) is None
    assert limits.consume(conn, wanted, now=midnight + 1) is None
    assert limits.consume(conn, wanted, now=midnight + 2) is not None  # the hour is full, not the day
    rows = conn.execute("SELECT window_s, count FROM booking_rate ORDER BY window_s").fetchall()
    assert [tuple(r) for r in rows] == [(3600, 2), (86400, 2)]
    assert limits.consume(conn, wanted, now=midnight + 3600) is None
    assert limits.consume(conn, wanted, now=midnight + 3601) is not None  # now the day is


def test_prune_drops_old_windows(conn):
    now = 1_800_000_000.0
    limits.consume(conn, [limits.Limit("t:a", 9, 3600)], now=now - 3 * 86400)
    limits.consume(conn, [limits.Limit("t:a", 9, 3600)], now=now)
    assert limits.prune(conn, now=now) == 1
    assert conn.execute("SELECT COUNT(*) FROM booking_rate").fetchone()[0] == 1
