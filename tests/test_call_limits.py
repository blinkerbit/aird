"""The once-a-minute call check: 24 hours at most, and an hour alone (docs/meetings-plan.md)."""

from __future__ import annotations

import sqlite3
from unittest.mock import patch

import pytest

from aird.plugins.calls import limits
from aird.plugins.calls import livekit_admin as lk
from aird.plugins.collab import meet_db
from aird.plugins.collab.schema import ensure_collab_schema

NOW = 1_800_000_000.0


class FakeLiveKit:
    def __init__(self, rooms: dict[str, tuple[float, list[str]]]):
        self.rooms = rooms
        self.deleted: list[str] = []

    def list_rooms(self):
        return [{"name": name, "created": created, "people": len(people)} for name, (created, people) in self.rooms.items()]

    def list_people(self, room):
        _created, people = self.rooms.get(room, (0, []))
        return [{"identity": f"{p}:abcd1234", "username": p, "joined": 0} for p in people]

    def delete_room(self, room):
        self.deleted.append(room)
        self.rooms.pop(room, None)
        return True


@pytest.fixture
def db(tmp_path):
    path = tmp_path / "aird.db"
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    ensure_collab_schema(conn)
    conn.close()

    def connect():
        c = sqlite3.connect(path)
        c.row_factory = sqlite3.Row
        ensure_collab_schema(c)
        return c

    with patch("aird.constants.DB_PATH", str(path)), patch("aird.plugins.collab.schema.collab_conn", connect):
        yield connect


def test_a_call_gets_a_warning_then_closes_at_24_hours(db):
    api = FakeLiveKit({"aird-call-c1": (NOW - (24 * 3600 - 300), ["ana", "bo"])})
    out = limits.check_once(api, NOW)
    assert out.frames == [(["ana", "bo"], {
        "type": "call_limit", "room": "aird-call-c1", "reason": "max_length",
        "ends_at": limits._iso(NOW - (24 * 3600 - 300) + 24 * 3600),
    })]
    assert limits.check_once(api, NOW + 60).frames == []  # warned once
    out = limits.check_once(api, NOW + 301)
    assert api.deleted == ["aird-call-c1"]
    assert out.frames == [(["ana", "bo"], {"type": "call_closed", "room": "aird-call-c1", "reason": "max_length"})]


def test_a_person_alone_for_65_minutes_is_closed(db):
    api = FakeLiveKit({"aird-meet-m1": (NOW, ["ana"]), "other-room": (NOW - 999999, ["x"])})
    assert limits.check_once(api, NOW).closed == []
    assert limits.check_once(api, NOW + 64 * 60).closed == []
    out = limits.check_once(api, NOW + 65 * 60)
    assert out.closed == [("aird-meet-m1", "alone")]
    assert out.frames == [(["ana"], {"type": "call_closed", "room": "aird-meet-m1", "reason": "alone"})]
    assert "other-room" not in api.deleted  # not Aird's


def test_company_resets_the_alone_clock(db):
    api = FakeLiveKit({"aird-call-c2": (NOW, ["ana"])})
    limits.check_once(api, NOW)
    api.rooms["aird-call-c2"] = (NOW, ["ana", "bo"])
    limits.check_once(api, NOW + 30 * 60)
    api.rooms["aird-call-c2"] = (NOW, ["ana"])
    limits.check_once(api, NOW + 40 * 60)
    assert limits.check_once(api, NOW + 100 * 60).closed == []
    assert limits.check_once(api, NOW + 105 * 60).closed == [("aird-call-c2", "alone")]


def test_still_here_starts_the_hour_again(db):
    api = FakeLiveKit({"aird-call-c3": (NOW, ["ana"])})
    with patch("time.time", return_value=NOW):
        limits.check_once(api, NOW)
    assert limits.still_here("aird-call-c3", "bo", api) is False  # not in the call
    assert limits.still_here("not-aird", "ana", api) is False
    with patch("time.time", return_value=NOW + 60 * 60):
        assert limits.still_here("aird-call-c3", "ana", api) is True
    assert limits.check_once(api, NOW + 66 * 60).closed == []
    assert limits.check_once(api, NOW + 125 * 60).closed == [("aird-call-c3", "alone")]


def test_meeting_rooms_are_marked_in_a_call_and_stopped(db):
    conn = db()
    room = meet_db.create_meet(conn, organizer="ana", title="Now", visibility="public")
    conn.close()
    api = FakeLiveKit({room["livekit_room"]: (NOW, ["ana", "bo"])})
    out = limits.check_once(api, NOW)
    assert out.changed_meets == [room["id"]]
    conn = db()
    got = meet_db.get_meet(conn, room["id"])
    assert got["in_call"] and got["people_in_call"] == 2
    conn.close()
    api.rooms.clear()
    out = limits.check_once(api, NOW + 60)
    assert out.changed_meets == [room["id"]]
    conn = db()
    assert not meet_db.get_meet(conn, room["id"])["in_call"]
    conn.close()


def test_livekit_down_changes_nothing(db):
    class Down(FakeLiveKit):
        def list_rooms(self):
            raise lk.LiveKitError("down")

    out = limits.check_once(Down({}), NOW)
    assert out.frames == [] and out.closed == [] and out.changed_meets == []


def test_admin_token_and_base(monkeypatch):
    import base64
    import json

    monkeypatch.setenv("LIVEKIT_URL", "wss://example.net/livekit")
    monkeypatch.delenv("LIVEKIT_API_URL", raising=False)
    assert lk.api_base() == "https://example.net/livekit"
    monkeypatch.setenv("LIVEKIT_API_URL", "http://127.0.0.1:8899/")
    assert lk.api_base() == "http://127.0.0.1:8899"
    with patch.object(lk, "livekit_api_key", return_value="key"), patch.object(lk, "livekit_api_secret", return_value="x" * 32):
        token = lk.admin_token("aird-call-1")
    body = token.split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    assert claims["iss"] == "key" and claims["video"] == {"roomList": True, "roomAdmin": True, "roomCreate": True, "room": "aird-call-1"}
