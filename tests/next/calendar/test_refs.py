"""References to events that keep up with the event (aird/next/calendar/refs.py).

``POST /api/next/calendar/refs/changed``: which names the caller minted for an
event, then the shared copies follow the event (``movedFrom`` once it moved),
chips get the new title, and the people who see them are told. ``POST
/api/next/calendar/refs/people``: guest addresses that are Aird people.
Everything runs against a temporary database (tests/next/refs/support.py).
"""

from __future__ import annotations

import json
import secrets

import pytest
import tornado.testing
import tornado.web

from aird.next.calendar import refs, routes
from aird.next.core.http import ApiError
from aird.next.refs import registry, uses
from aird.next.refs.schema import now_ms, ready
from tests.next.refs.support import XSRF, World

RID = "2026-12-21T09:00:00"
FIRST = {
    "title": "Standup",
    "start": "2026-12-14T09:00:00.000Z",
    "end": "2026-12-14T09:15:00.000Z",
    "timeZone": "UTC",
    "location": "Room 4",
    "description": "",
    "attendees": [{"name": "Ben", "email": "ben@example.com", "status": "accepted"}],
}


@pytest.fixture
def world():
    w = World()
    w.start()
    yield w
    w.stop()


@pytest.fixture
def conn(world):
    c = world.connect()
    yield c
    c.close()


def mint(conn, target: str, owner: str = "ana", title: str = "Standup", account: str = "a1") -> str:
    return registry.mint(conn, kind="event", target_id=target, account_id=account, owner=owner, title=title)


def share(conn, name: str, snapshot: dict, *, owner: str = "ana", place: tuple[str, str] = ("calendar.event", "uid-1")) -> str:
    """A shared copy as POST /api/refs/shares leaves it (written directly: no storage charge needed here)."""
    share_id = "rs_" + secrets.token_hex(10)
    ready(conn).execute(
        "INSERT INTO ref_shares (id, kind, name, owner, place_kind, place_id, snapshot_json, blob_dir, bytes, created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        (share_id, "event", name, owner, place[0], place[1], json.dumps(snapshot), "", 0, now_ms()),
    )
    conn.commit()
    return share_id


def snapshot_of(conn, share_id: str) -> dict:
    row = conn.execute("SELECT snapshot_json FROM ref_shares WHERE id = ?", (share_id,)).fetchone()
    return json.loads(row[0])


def title_of(conn, name: str) -> str:
    return str(conn.execute("SELECT title FROM ref_names WHERE kind = 'event' AND name = ?", (name,)).fetchone()[0])


def test_targets_are_only_the_callers_names_for_that_event(conn):
    mint(conn, "e1")
    mint(conn, f"e1/{RID}", title="Standup (Mon 21 Dec)")
    mint(conn, "e1", owner="ben")  # ben's own name for his copy
    mint(conn, "e10")  # another event whose id starts the same
    mint(conn, "e1", account="a2")  # the same id in another account
    assert refs.changed("ana", {"id": "e1", "accountId": "a1"}) == {"targets": ["e1", f"e1/{RID}"], "updated": 0, "retitled": 0}
    assert refs.changed("ana", {"id": "e1"})["targets"] == ["e1", f"e1/{RID}"]
    assert refs.changed("cleo", {"id": "e1"})["targets"] == []
    assert refs.changed("ana", {"id": "e2"})["targets"] == []


def test_a_moved_event_keeps_its_first_start_and_moving_back_forgets_it(conn, world):
    name = mint(conn, "e1")
    copy = share(conn, name, FIRST)
    uses.set_uses(conn, place_kind="calendar.event", place_id="uid-1", place_title="Standup", author="ana", audience=["ben", "cleo"], text_or_tokens=[("event", name)])
    world.published.clear()
    moved = {**FIRST, "start": "2026-12-18T09:00:00.000Z", "end": "2026-12-18T09:15:00.000Z"}
    reply = refs.changed("ana", {"id": "e1", "accountId": "a1", "snapshots": {"e1": moved}, "titles": {"e1": "Standup"}})
    assert reply == {"targets": ["e1"], "updated": 1, "retitled": 1}
    assert snapshot_of(conn, copy) == {**moved, "movedFrom": FIRST["start"]}
    # The people of the place (and the owner) resolve their chips again.
    assert {user for user, topic, _ in world.published if topic == "refs"} == {"ana", "ben", "cleo"}
    # Moved again: still "moved from" the first time.
    later = {**FIRST, "start": "2026-12-19T09:00:00.000Z", "end": "2026-12-19T09:15:00.000Z"}
    refs.changed("ana", {"id": "e1", "snapshots": {"e1": later}})
    assert snapshot_of(conn, copy)["movedFrom"] == FIRST["start"]
    # Back where it was: not moved any more. The same time written another way is the same time.
    refs.changed("ana", {"id": "e1", "snapshots": {"e1": {**FIRST, "start": "2026-12-14T09:00:00Z"}}})
    assert "movedFrom" not in snapshot_of(conn, copy)


def test_unchanged_copies_are_left_alone(conn, world):
    name = mint(conn, "e1")
    share(conn, name, FIRST)
    world.published.clear()
    assert refs.changed("ana", {"id": "e1", "snapshots": {"e1": FIRST}})["updated"] == 0
    assert world.published == []


def test_one_time_of_a_repeat_and_the_title_chips_show(conn):
    whole = mint(conn, "e1")
    once = mint(conn, f"e1/{RID}", title="Standup (Mon 21 Dec)")
    one_copy = share(conn, once, {**FIRST, "start": "2026-12-21T09:00:00.000Z", "end": "2026-12-21T09:15:00.000Z"})
    reply = refs.changed(
        "ana",
        {
            "id": "e1",
            "snapshots": {f"e1/{RID}": {**FIRST, "title": "Daily", "start": "2026-12-22T09:00:00.000Z", "end": "2026-12-22T09:15:00.000Z"}},
            "titles": {"e1": "Daily", f"e1/{RID}": "Daily (Tue 22 Dec)"},
        },
    )
    assert reply == {"targets": ["e1", f"e1/{RID}"], "updated": 1, "retitled": 2}
    assert snapshot_of(conn, one_copy)["movedFrom"] == "2026-12-21T09:00:00.000Z"
    assert (title_of(conn, whole), title_of(conn, once)) == ("Daily", "Daily (Tue 22 Dec)")


def test_only_the_callers_copies_and_names_change(conn):
    mine = mint(conn, "e1")
    bens = mint(conn, "e1", owner="ben", title="Ben's standup")
    my_copy = share(conn, mine, FIRST)
    ben_copy = share(conn, bens, FIRST, owner="ben")
    moved = {**FIRST, "start": "2026-12-18T09:00:00.000Z"}
    refs.changed("ana", {"id": "e1", "snapshots": {"e1": moved}, "titles": {"e1": "Renamed"}})
    assert snapshot_of(conn, my_copy)["start"] == moved["start"]
    assert snapshot_of(conn, ben_copy) == FIRST
    assert title_of(conn, bens) == "Ben's standup"


def test_snapshots_are_cleaned_like_shares(conn):
    name = mint(conn, "e1")
    copy = share(conn, name, FIRST)
    refs.changed("ana", {"id": "e1", "snapshots": {"e1": {**FIRST, "secret": "x", "title": "T" * 900}}})
    stored = snapshot_of(conn, copy)
    assert "secret" not in stored
    assert len(stored["title"]) == 500


@pytest.mark.parametrize(
    "body, field",
    [
        ({}, "id"),
        ({"id": "a/b"}, "id"),
        ({"id": "e1", "accountId": "x y"}, "accountId"),
        ({"id": "e1", "snapshots": []}, "snapshots"),
        ({"id": "e1", "snapshots": {"e2": FIRST}}, "snapshots"),
        ({"id": "e1", "snapshots": {"e1/tomorrow": FIRST}}, "snapshots"),
        ({"id": "e1", "snapshots": {"e1": "text"}}, "snapshots"),
        ({"id": "e1", "titles": {"e1": 5}}, "titles"),
        ({"id": "e1", "titles": {f"e1/{n:04}-01-01T00:00:00": "x" for n in range(60)}}, "titles"),
    ],
)
def test_bad_requests(world, body, field):
    with pytest.raises(ApiError) as caught:
        refs.changed("ana", body)
    assert (caught.value.status_code, caught.value.detail) == (400, field)


def test_nothing_when_references_are_off(conn, world):
    mint(conn, "e1")
    world.flags_on.discard("references")
    assert refs.changed("ana", {"id": "e1"})["targets"] == []


def test_people_are_aird_users_with_that_address(conn):
    from aird.mail.store import save_mailbox

    save_mailbox(conn, "ben", "Ben@Example.com", "b1")
    save_mailbox(conn, "cleo", "cleo@example.com", "c1")
    save_mailbox(conn, "eve", "eve@example.com", "e1")  # her account is switched off
    conn.commit()
    asked = {"addresses": ["ben@example.com", "CLEO@example.com", "eve@example.com", "stranger@example.com", "ben@example.com"]}
    assert refs.people(asked) == {"people": {"ben@example.com": "ben", "cleo@example.com": "cleo"}}
    assert refs.people({"addresses": []}) == {"people": {}}
    for bad in ({}, {"addresses": "ben@example.com"}, {"addresses": ["not an address"]}, {"addresses": ["a@b.c"] * 101}):
        with pytest.raises(ApiError):
            refs.people(bad)


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class RefsHttpTest(tornado.testing.AsyncHTTPTestCase):
    """The two routes over HTTP: flag, sign-in and XSRF as for the rest of the calendar server."""

    def setUp(self):
        self.world = World()
        self.world.start()
        self.world.flags_on.add("calendar")
        self.addCleanup(self.world.stop)
        self.db = self.world.connect()
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {}), *rest) for pattern, handler, *rest in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def post(self, path, body, user="ana"):
        headers = {"Accept": "application/json", "Cookie": f"_xsrf={XSRF}", "X-XSRFToken": XSRF}
        if user:
            headers["X-Test-User"] = user
        response = self.fetch(path, method="POST", body=json.dumps(body), headers=headers, raise_error=False)
        return response.code, json.loads(response.body) if response.body else None

    def test_changed_and_people(self):
        mint(self.db, "e1")
        assert self.post("/api/next/calendar/refs/changed", {"id": "e1"}) == (200, {"targets": ["e1"], "updated": 0, "retitled": 0})
        assert self.post("/api/next/calendar/refs/people", {"addresses": []}) == (200, {"people": {}})
        code, body = self.post("/api/next/calendar/refs/changed", {"id": "a/b"})
        assert (code, body["detail"]) == (400, "id")
        assert self.post("/api/next/calendar/refs/changed", {"id": "e1"}, user=None)[0] in (401, 403)
        self.world.flags_on.discard("calendar")
        assert self.post("/api/next/calendar/refs/changed", {"id": "e1"})[0] == 404
