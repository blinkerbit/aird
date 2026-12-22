"""Meetings end to end (docs/build-notes/e2ee-built-G.md "Meetings"): space meet:<id>, sealed titles, random names,
"Aird meeting" in calendars, sealed notifications, the old app's marker, the migration, and flag off unchanged."""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from aird.next import flags
from aird.plugins.collab import meet_db
from aird.plugins.collab.schema import ensure_collab_schema
from aird.plugins.meet import audit, calendar_link
from aird.plugins.meet import e2ee as meet_e2ee
from aird.plugins.meet import e2ee_handlers
from aird.plugins.meet import handlers as meet_handlers
from tests.handler_helpers import authenticate, patch_db_conn, prepare_handler

SEALED = "e2e1.1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBBBBBB"
SEALED_2 = "e2e1.1.CCCCCCCCCCCCCCCC.DDDDDDDDDDDDDDDDDDDDDDDDDDDD"


def push_for(meet_id: str) -> dict:
    return {"v": 1, "space": f"meet:{meet_id}", "e": 1, "iv": "AAAAAAAAAAAAAAAA", "ct": "B" * 40}


def soon(hours: float) -> datetime:
    return datetime.now(UTC).replace(microsecond=0) + timedelta(hours=hours)


@pytest.fixture
def world(tmp_path):
    path = tmp_path / "aird.db"

    def connect():
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        ensure_collab_schema(conn)
        return conn

    feed: list[dict] = []
    started: list[dict] = []
    retitled: list[tuple] = []

    def put_new(username, **fields):
        feed.append({"username": username, **fields})
        return {"id": "n1"}

    def put(_conn, username, **fields):
        started.append({"username": username, **fields})
        return {"id": "n2"}

    with (
        patch.object(meet_handlers, "collab_conn", connect),
        patch("aird.plugins.collab.schema.collab_conn", connect),
        patch.object(meet_handlers, "is_meet_enabled", return_value=True),
        patch.object(meet_handlers, "user_may_use_plugin", return_value=True),
        patch.object(meet_handlers, "attach_meet_chat", return_value=""),
        patch.object(meet_handlers, "notify_changed"),
        patch.object(e2ee_handlers, "notify_changed"),
        patch("aird.plugins.collab.live.notify_changed"),
        patch("aird.next.live.publish_state", return_value=True),
        patch("aird.next.notifications.store.put_new", side_effect=put_new),
        patch("aird.next.notifications.store.put", side_effect=put),
        patch.object(meet_e2ee, "retitle_calendar_later", side_effect=lambda *a: retitled.append(a)),
        patch("aird.db.user_tag_collab.augment_detail_tag_ids", side_effect=lambda _db, detail, **_kw: detail),
        patch("aird.db.audit.log_audit"),
        patch_db_conn(MagicMock(), modules=["aird.plugins.meet.handlers"]),
    ):
        yield SimpleNamespace(connect=connect, feed=feed, started=started, retitled=retitled, path=path)


@pytest.fixture
def on(world):
    """The e2ee flag on; ana, bo and cy have turned encryption on."""
    from aird.next.keys import schema

    schema.forget_ready()
    real = flags.enabled
    with patch.object(flags, "enabled", side_effect=lambda name: True if name == "e2ee" else real(name)):
        conn = world.connect()
        rows = schema.ready(conn)
        for name in ("ana", "bo", "cy"):
            rows.execute(
                "INSERT INTO e2e_accounts (username, state, gen, keyring_json, created_at, updated_at) VALUES (?,?,?,?,?,?)",
                (name, "on", 1, "{}", 1, 1),
            )
        conn.commit()
        conn.close()
        yield world
    schema.forget_ready()


def make_e2e(world, meet_id: str) -> None:
    """What a member device's first epoch does to the space (aird.next.keys)."""
    conn = world.connect()
    now = int(time.time() * 1000)
    conn.execute(
        "INSERT OR REPLACE INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) "
        "VALUES (?, 'meet', ?, 'e2e', 1, 1, ?, ?)",
        (f"meet:{meet_id}", meet_id, now, now),
    )
    conn.commit()
    conn.close()


def call(handler_cls, username: str, method: str, *args, body: dict | None = None, agent: str = "Mozilla/5.0", query: dict | None = None):
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret"}
    handler = prepare_handler(handler_cls(app, MagicMock()))
    authenticate(handler, role="user", username=username)
    handler.request.body = json.dumps(body or {}).encode()
    handler.request.headers = {"User-Agent": agent}
    handler.check_xsrf_cookie = MagicMock()
    handler.get_query_argument = MagicMock(side_effect=lambda key, default=None: (query or {}).get(key, default))
    result = getattr(handler, method)(*args)
    if asyncio.iscoroutine(result):
        asyncio.run(result)
    return handler


def written(handler):
    return handler.write.call_args.args[0]


def schedule_body(**more) -> dict:
    start = soon(5)
    return {
        "visibility": "private",
        "participants": ["bo"],
        "schedule": {
            "starts_at": start.isoformat(), "ends_at": (start + timedelta(hours=1)).isoformat(),
            "time_zone": "Asia/Kolkata", "guests": ["bo", "x@example.com"], "notify": True,
        },
        **more,
    }


def row(world, meet_id: str) -> sqlite3.Row:
    conn = world.connect()
    try:
        return conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    finally:
        conn.close()


# --- flag off: nothing changes ---------------------------------------------------------


def test_with_the_flag_off_nothing_changes(world):
    with patch.object(calendar_link, "create_event", return_value="u@aird") as create:
        made = written(call(meet_handlers.MeetListHandler, "ana", "post", body=schedule_body(title="Budget review", e2e=True)))
    assert made["title"] == "Budget review" and made["slug"].startswith("budget-review-")
    assert "e2e" not in made and "title_pending" not in made and "e2e_ready" not in made
    assert create.call_args.kwargs["title"] == "Budget review"
    assert [f["title"] for f in world.feed] == ["Budget review"]  # the invite, as before
    patched = written(call(meet_handlers.MeetDetailHandler, "ana", "patch", made["id"], body={"title": "Plain again"}))
    assert patched["title"] == "Plain again"
    for handler_cls, method in ((e2ee_handlers.MeetPlainTitlesHandler, "get"), (e2ee_handlers.MeetSealTitlesHandler, "post")):
        off = call(handler_cls, "ana", method)
        off.set_status.assert_called_with(404)
        assert written(off) == {"error": "disabled"}
    conn = world.connect()
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    conn.close()
    assert not any(name.startswith("e2e_") for name in tables)


# --- the space kind ----------------------------------------------------------------------


def test_the_space_holds_the_organiser_and_invitees_and_public_or_booked_never_is(on):
    conn = on.connect()
    private = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", participants=["bo"])
    open_room = meet_db.create_meet(conn, organizer="ana", title="All hands", visibility="public")
    start = soon(2)
    booked = meet_db.create_meet(conn, organizer="ana", title="Call", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1), kind="booking")
    assert meet_e2ee.members(conn, private["id"]) == {"ana", "bo"}
    assert not meet_e2ee.public(conn, private["id"])
    assert meet_e2ee.public(conn, open_room["id"]) and meet_e2ee.public(conn, booked["id"])
    assert meet_e2ee.ready(conn, private["id"]) and not meet_e2ee.ready(conn, open_room["id"])
    from aird.next import keys

    assert keys.space_state(conn, f"meet:{private['id']}").members == ("ana", "bo")
    meet_db.update_meet(conn, private["id"], "ana", participants=["bo", "dee"])  # dee hasn't turned it on
    state = keys.space_state(conn, f"meet:{private['id']}")
    assert not state.ready and list(state.waiting) == ["dee"]
    known = conn.execute("SELECT member FROM e2e_space_members WHERE space = ?", (f"meet:{private['id']}",)).fetchall()
    assert {r[0] for r in known} == {"ana", "bo", "dee"}  # members_changed ran
    meet_db.delete_meet(conn, private["id"], "ana")
    assert conn.execute("SELECT 1 FROM e2e_space_members WHERE space = ?", (f"meet:{private['id']}",)).fetchone() is None
    conn.close()


# --- making one ----------------------------------------------------------------------------


def test_an_e2e_meeting_is_made_without_its_title_then_gets_the_sealed_one(on):
    with patch.object(calendar_link, "create_event", return_value="u@aird") as create:
        made = written(call(meet_handlers.MeetListHandler, "ana", "post", body=schedule_body(title="Budget review", e2e=True)))
    meet_id = made["id"]
    assert made["title"] == "" and made["title_pending"] is True and made["e2e_ready"] is True
    assert re.fullmatch(r"[a-z2-9]{10}", made["slug"]), made["slug"]  # random, nothing of the title
    # The calendar copy, and so the guests' email, say only "Aird meeting" with the times and the link.
    assert create.call_args.kwargs["title"] == meet_e2ee.CALENDAR_TITLE
    assert create.call_args.kwargs["guests"] == ["bo", "x@example.com"]
    assert "budget" not in create.call_args.kwargs["join_url"].lower()
    assert on.feed == []  # the invites wait for the sealed title
    make_e2e(on, meet_id)
    patched = written(call(meet_handlers.MeetDetailHandler, "ana", "patch", meet_id, body={"title": SEALED, "push": push_for(meet_id)}))
    assert patched["title"] == SEALED and patched["e2e"] is True and "title_pending" not in patched
    assert row(on, meet_id)["title"] == SEALED  # stored as given
    assert len(on.feed) == 1
    invite = on.feed[0]
    assert invite["username"] == "bo" and invite["kind"] == "meet.invite"
    assert invite["title"] == "Aird meeting" and invite["body"] == "ana invited you to a meeting"
    assert invite["sealed"] == push_for(meet_id) and invite["push"] is True
    assert SEALED not in json.dumps(invite["title"] + invite["body"])
    # A second edit sends no second invite.
    call(meet_handlers.MeetDetailHandler, "ana", "patch", meet_id, body={"title": SEALED_2})
    assert len(on.feed) == 1


def test_a_push_for_another_space_is_dropped(on):
    with patch.object(calendar_link, "create_event", return_value="u@aird"):
        made = written(call(meet_handlers.MeetListHandler, "ana", "post", body=schedule_body(e2e=True)))
    make_e2e(on, made["id"])
    call(meet_handlers.MeetDetailHandler, "ana", "patch", made["id"], body={"title": SEALED, "push": push_for("other")})
    assert on.feed[0]["sealed"] is None and on.feed[0]["title"] == "Aird meeting"


def test_when_the_space_is_not_ready_the_plain_title_follows_and_invites_go_as_before(on):
    body = schedule_body(e2e=True)
    body["participants"] = ["dee"]  # dee hasn't turned encryption on
    body["schedule"]["guests"] = ["dee"]
    with patch.object(calendar_link, "create_event", return_value="u@aird"):
        made = written(call(meet_handlers.MeetListHandler, "ana", "post", body=body))
    assert made["e2e_ready"] is False
    patched = written(call(meet_handlers.MeetDetailHandler, "ana", "patch", made["id"], body={"title": "Budget review"}))
    assert patched["title"] == "Budget review" and "e2e" not in patched
    assert [(f["username"], f["title"]) for f in on.feed] == [("dee", "Budget review")]


def test_e2e_is_only_for_private_meetings(on):
    made = written(call(meet_handlers.MeetListHandler, "ana", "post", body={"title": "All hands", "visibility": "public", "e2e": True}))
    assert made["title"] == "All hands" and "title_pending" not in made


# --- editing ------------------------------------------------------------------------------


def _sealed_meeting(on) -> str:
    conn = on.connect()
    made = meet_db.create_meet(conn, organizer="ana", title="", visibility="private", participants=["bo"], e2e=True)
    conn.close()
    make_e2e(on, made["id"])
    call(meet_handlers.MeetDetailHandler, "ana", "patch", made["id"], body={"title": SEALED})
    return made["id"]


def test_a_plain_title_is_refused_in_an_e2e_meeting(on):
    meet_id = _sealed_meeting(on)
    refused = call(meet_handlers.MeetDetailHandler, "ana", "patch", meet_id, body={"title": "Budget review"})
    refused.set_status.assert_called_with(422)
    assert written(refused)["error"] == "plain_rejected" and written(refused)["fields"] == ["title"]
    assert row(on, meet_id)["title"] == SEALED


def test_an_e2e_meeting_never_becomes_public(on):
    meet_id = _sealed_meeting(on)
    refused = call(meet_handlers.MeetDetailHandler, "ana", "patch", meet_id, body={"visibility": "public"})
    refused.set_status.assert_called_with(409)
    assert written(refused) == {"error": "e2e_public"}
    assert row(on, meet_id)["visibility"] == "private"


def test_a_sealed_title_never_names_the_meeting(on):
    meet_id = _sealed_meeting(on)
    conn = on.connect()
    detail = meet_db.update_meet(conn, meet_id, "ana", slug="")
    assert re.fullmatch(r"[a-z2-9]{10}", detail["slug"])
    typed = meet_db.update_meet(conn, meet_id, "ana", slug="Stand up")
    assert typed["slug"].startswith("stand-up-")  # one the organiser typed is theirs to choose
    conn.close()


def test_sealing_an_existing_title_renames_its_calendar_event(on):
    conn = on.connect()
    start = soon(3)
    made = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", participants=["bo"], starts_at=start, ends_at=start + timedelta(hours=1))
    meet_db.set_window(conn, made["id"], starts_at=start, ends_at=start + timedelta(hours=1), calendar_uid="cal@aird")
    conn.close()
    make_e2e(on, made["id"])
    call(meet_handlers.MeetDetailHandler, "ana", "patch", made["id"], body={"title": SEALED})
    assert on.retitled == [("ana", "cal@aird")]


# --- reading -------------------------------------------------------------------------------


def test_the_old_android_app_is_told_to_update(on):
    meet_id = _sealed_meeting(on)
    old = written(call(meet_handlers.MeetDetailHandler, "bo", "get", meet_id, agent="AirdAndroid/3.0.4"))
    new = written(call(meet_handlers.MeetDetailHandler, "bo", "get", meet_id, agent="AirdAndroid/3.1.0 e2ee/1"))
    web = written(call(meet_handlers.MeetDetailHandler, "bo", "get", meet_id))
    assert old["e2e"] == "required-app-update" and old["title"] == SEALED
    assert new["e2e"] is True and web["e2e"] is True
    listed = written(call(meet_handlers.MeetListHandler, "bo", "get", agent="AirdAndroid/3.0.4"))["meets"]
    assert [m["e2e"] for m in listed if m["id"] == meet_id] == ["required-app-update"]


def test_the_snapshot_names_the_space_and_the_audit_log_never_holds_the_title(on):
    meet_id = _sealed_meeting(on)
    conn = on.connect()
    snap = meet_db.meet_snapshot(conn, meet_id, "ana")
    assert snap["title"] == SEALED and snap["space"] == f"meet:{meet_id}"
    conn.close()
    with patch("aird.db.audit.log_audit") as log:
        audit.record("meeting_delete", "ana", {"slug": "abc", "title": SEALED})
    details = log.call_args.kwargs["details"]
    assert SEALED not in details and "title=(end-to-end)" in details
    assert meet_e2ee.chat_title(SEALED) == "Meeting" and meet_e2ee.chat_title("Plan") == "Plan"


# --- the call starting ------------------------------------------------------------------------


def test_a_call_starting_in_an_e2e_meeting_notifies_with_the_sealed_push(on):
    meet_id = _sealed_meeting(on)
    with (
        patch.object(meet_handlers, "livekit_configured", return_value=True),
        patch.object(meet_handlers, "livekit_api_key", return_value="k"),
        patch.object(meet_handlers, "livekit_api_secret", return_value="s" * 32),
        patch.object(meet_handlers, "livekit_client_url", return_value="wss://lk"),
        patch.object(meet_handlers, "notify_event") as plain_notice,
    ):
        # The device encrypts the call (docs/build-notes/e2ee-built-H.md): without "e2ee": true it is refused 409 first.
        call(meet_handlers.MeetTokenHandler, "bo", "post", meet_id, body={"push": push_for(meet_id), "e2ee": True})
    plain_notice.assert_not_called()
    assert [(n["username"], n["kind"], n["title"], n["body"]) for n in on.started] == [
        ("ana", "meet.started", "Aird meeting", "bo started a meeting"),
    ]
    assert on.started[0]["sealed"] == push_for(meet_id) and on.started[0]["push"] is True


def test_a_plain_meeting_starting_notifies_as_before(on):
    conn = on.connect()
    made = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", participants=["bo"])
    conn.close()
    with (
        patch.object(meet_handlers, "livekit_configured", return_value=True),
        patch.object(meet_handlers, "livekit_api_key", return_value="k"),
        patch.object(meet_handlers, "livekit_api_secret", return_value="s" * 32),
        patch.object(meet_handlers, "livekit_client_url", return_value="wss://lk"),
        patch.object(meet_handlers, "notify_event") as plain_notice,
    ):
        call(meet_handlers.MeetTokenHandler, "bo", "post", made["id"])
    assert plain_notice.call_args.kwargs["preview"] == "Meeting started"
    assert on.started == []


# --- moving old titles ---------------------------------------------------------------------------


def test_the_migration_lists_own_plain_titles_and_seals_them_with_if_match(on):
    conn = on.connect()
    mine = meet_db.create_meet(conn, organizer="ana", title="Standup", visibility="private", participants=["bo"])
    meet_db.set_window(conn, mine["id"], starts_at=soon(2), ends_at=soon(3), calendar_uid="cal@aird")
    meet_db.create_meet(conn, organizer="ana", title="All hands", visibility="public")
    meet_db.create_meet(conn, organizer="bo", title="Theirs", visibility="private", participants=["ana"])
    other = meet_db.create_meet(conn, organizer="ana", title="Not ready", visibility="private", participants=["dee"])
    conn.close()
    listed = written(call(e2ee_handlers.MeetPlainTitlesHandler, "ana", "get"))
    assert {i["id"]: i["title"] for i in listed["items"]} == {mine["id"]: "Standup", other["id"]: "Not ready"}
    assert listed["next"] is None
    make_e2e(on, mine["id"])
    answer = written(call(e2ee_handlers.MeetSealTitlesHandler, "ana", "post", body={"items": [
        {"id": mine["id"], "title": SEALED, "base": "Stand-up (old)"},
        {"id": other["id"], "title": SEALED, "base": "Not ready"},
    ]}))
    assert answer == {"sealed": [], "stale": [mine["id"]], "skipped": [{"id": other["id"], "reason": "not_e2e"}]}
    answer = written(call(e2ee_handlers.MeetSealTitlesHandler, "ana", "post", body={"items": [
        {"id": mine["id"], "title": SEALED, "base": "Standup"},
        {"id": mine["id"], "title": "plain", "base": "Standup"},
    ]}))
    assert answer["sealed"] == [mine["id"]] and answer["skipped"] == [{"id": mine["id"], "reason": "not_sealed"}]
    assert row(on, mine["id"])["title"] == SEALED
    assert on.retitled == [("ana", "cal@aird")]
    again = written(call(e2ee_handlers.MeetSealTitlesHandler, "ana", "post", body={"items": [{"id": mine["id"], "title": SEALED_2, "base": "Standup"}]}))
    assert again["skipped"] == [{"id": mine["id"], "reason": "already"}]  # safe to run again
    theirs = written(call(e2ee_handlers.MeetPlainTitlesHandler, "ana", "get"))
    assert [i["id"] for i in theirs["items"]] == [other["id"]]


def test_the_migration_pages_and_is_rate_limited(on):
    conn = on.connect()
    for n in range(60):
        meet_db.create_meet(conn, organizer="ana", title=f"Room {n}", visibility="private")
    conn.close()
    first = written(call(e2ee_handlers.MeetPlainTitlesHandler, "ana", "get"))
    assert len(first["items"]) == 50 and first["next"] == first["items"][-1]["id"]
    rest = written(call(e2ee_handlers.MeetPlainTitlesHandler, "ana", "get", query={"after": first["next"]}))
    assert len(rest["items"]) == 10 and rest["next"] is None
    from aird.next import keys

    with patch.object(keys, "check_migration_rate", side_effect=keys.KeysError(429, "rate_limited", "migration", retry_after=1.5)):
        limited = call(e2ee_handlers.MeetSealTitlesHandler, "ana", "post", body={"items": []})
    limited.set_status.assert_called_with(429)
    assert written(limited)["error"] == "rate_limited"
    too_many = call(e2ee_handlers.MeetSealTitlesHandler, "ana", "post", body={"items": [{}] * 51})
    too_many.set_status.assert_called_with(400)


# --- the calendar ----------------------------------------------------------------------------


class RenamingJmap:
    def __init__(self, events):
        self.events = events
        self.sent: list = []

    def replies(self, _session, calls):
        out = []
        for method, args, cid in calls:
            if method == "CalendarEvent/get":
                out.append((method, {"accountId": args["accountId"], "list": self.events}, cid))
            else:
                out.append((method, {"ids": [e["id"] for e in self.events]}, cid))
        return out

    def request(self, _session, calls):
        self.sent.extend(calls)
        return {"CalendarEvent/set": {"updated": {"e1": None}}}


def test_retitle_event_renames_without_telling_the_guests():
    jmap = RenamingJmap([{"id": "e1", "uid": "u@aird", "title": "Budget review"}])
    session = SimpleNamespace(account_id="me", accounts=("me",), max_calls=4)
    with patch.object(calendar_link, "_person_jmap", return_value=jmap), patch.object(calendar_link, "_run", side_effect=lambda _who, work: work(session)):
        assert calendar_link.retitle_event("ana", "u@aird", "Aird meeting") == "renamed"
        method, args, _cid = jmap.sent[0]
        assert method == "CalendarEvent/set" and args["sendSchedulingMessages"] is False
        assert args["update"] == {"e1": {"title": "Aird meeting"}}
        jmap.events[0]["title"] = "Aird meeting"
        assert calendar_link.retitle_event("ana", "u@aird", "Aird meeting") == "same"
        jmap.events.clear()
        assert calendar_link.retitle_event("ana", "u@aird", "Aird meeting") == "not_found"
