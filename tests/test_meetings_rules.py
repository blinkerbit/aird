"""Meetings: kinds, how long links work, states, the list, and deleting (docs/meetings-plan.md)."""

from __future__ import annotations

import asyncio
import sqlite3
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock, patch

import pytest

from aird.plugins.collab import meet_db
from aird.plugins.collab.schema import ensure_collab_schema
from aird.plugins.meet import calendar_link
from aird.plugins.meet import handlers as meet_handlers
from tests.handler_helpers import authenticate, patch_db_conn, prepare_handler


def soon(hours: float) -> datetime:
    return datetime.now(UTC).replace(microsecond=0) + timedelta(hours=hours)


@pytest.fixture
def db_path(tmp_path):
    return tmp_path / "collab.db"


@pytest.fixture
def connect(db_path):
    def connect():
        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        ensure_collab_schema(conn)
        return conn

    return connect


@pytest.fixture
def conn(connect):
    c = connect()
    yield c
    c.close()


def _set(conn, meet_id: str, **values) -> None:
    sets = ", ".join(f"{k} = ?" for k in values)
    conn.execute(f"UPDATE meets SET {sets} WHERE id = ?", (*values.values(), meet_id))
    conn.commit()


# --- kinds, expiry and state -------------------------------------------------


def test_meet_now_lives_a_day_after_its_last_call(conn):
    room = meet_db.create_meet(conn, organizer="ana", title="Now", visibility="public")
    assert room["kind"] == "now" and room["state"] == "ready" and not room["in_call"]
    _set(conn, room["id"], created_at=(datetime.now(UTC) - timedelta(hours=30)).isoformat())
    # A call 30 hours after it was made: the link lives a day from the call.
    assert meet_db.claim_session_start(conn, room["id"], "ana") is True
    row = meet_db.get_meet(conn, room["id"])
    left = datetime.fromisoformat(row["expires_at"]) - datetime.now(UTC)
    assert timedelta(hours=23) < left <= timedelta(hours=24)
    assert row["state"] == "in_call" and row["last_used_at"]


def test_an_expired_link_never_reopens(conn):
    room = meet_db.create_meet(conn, organizer="ana", title="Old", visibility="public")
    _set(conn, room["id"], expires_at=(datetime.now(UTC) - timedelta(minutes=1)).isoformat())
    assert meet_db.claim_session_start(conn, room["id"], "ana") is False
    assert meet_db.meet_join_allowed(conn, room["id"], "ana") == (False, "Meeting expired")
    assert meet_db.get_meet(conn, room["id"])["state"] == "past"


def test_a_scheduled_meeting_is_upcoming_then_ready_then_past(conn):
    start = soon(2)
    room = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    assert room["kind"] == "scheduled" and room["state"] == "upcoming"
    assert datetime.fromisoformat(room["expires_at"]) == start + timedelta(hours=7)
    # It can be joined before it starts (people come early).
    assert meet_db.meet_join_allowed(conn, room["id"], "ana") == (True, "")
    _set(conn, room["id"], starts_at=soon(-1).isoformat())
    assert meet_db.get_meet(conn, room["id"])["state"] == "ready"
    _set(conn, room["id"], expires_at=soon(-0.1).isoformat())
    assert meet_db.get_meet(conn, room["id"])["state"] == "past"


def test_a_series_with_no_end_never_expires(conn):
    start = soon(1)
    room = meet_db.create_meet(conn, organizer="ana", title="Weekly", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    got = meet_db.set_window(conn, room["id"], starts_at=start, ends_at=start + timedelta(hours=1), no_expiry=True, calendar_uid="u1@aird")
    assert got["no_expiry"] and got["expires_at"] == meet_db.FAR_FUTURE and got["calendar_event"]
    _set(conn, room["id"], starts_at=soon(-24 * 400).isoformat())
    assert meet_db.meet_join_allowed(conn, room["id"], "ana") == (True, "")
    last = start + timedelta(days=70)
    got = meet_db.set_window(conn, room["id"], starts_at=start, ends_at=start + timedelta(hours=1), last_end=last)
    assert not got["no_expiry"] and datetime.fromisoformat(got["expires_at"]) == last + timedelta(hours=6)


def test_the_call_check_marks_calls_running_and_stopped(conn):
    room = meet_db.create_meet(conn, organizer="ana", title="Now", visibility="public")
    assert meet_db.note_call_running(conn, room["id"], 2) is True
    row = meet_db.get_meet(conn, room["id"])
    assert row["in_call"] and row["people_in_call"] == 2 and row["state"] == "in_call"
    assert meet_db.note_call_running(conn, room["id"], 2) is False  # nothing new to tell
    assert meet_db.rooms_in_call(conn) == {room["livekit_room"]: room["id"]}
    assert meet_db.note_call_stopped(conn, room["id"]) is True
    assert meet_db.note_call_stopped(conn, room["id"]) is False
    assert meet_db.get_meet(conn, room["id"])["state"] == "ready"


def test_old_rows_get_kinds(tmp_path):
    c = sqlite3.connect(tmp_path / "old.db")
    c.row_factory = sqlite3.Row
    c.execute(
        "CREATE TABLE meets (id TEXT PRIMARY KEY, slug TEXT, organizer TEXT, title TEXT, visibility TEXT, "
        "livekit_room TEXT, created_at TEXT, expires_at TEXT, ended_at TEXT, starts_at TEXT, ends_at TEXT)"
    )
    c.execute("INSERT INTO meets (id, slug, starts_at) VALUES ('b', 'booked-x', '2026-12-20T10:00:00+00:00')")
    c.execute("INSERT INTO meets (id, slug) VALUES ('n', 'standup')")
    meet_db.ensure_meet_columns(c)
    meet_db.ensure_meet_columns(c)
    kinds = dict(c.execute("SELECT id, kind FROM meets").fetchall())
    assert kinds == {"b": "booking", "n": "now"}
    c.close()


# --- the list, hiding and clearing -------------------------------------------


def test_the_list_holds_what_you_organise_are_invited_to_or_opened(conn):
    mine = meet_db.create_meet(conn, organizer="ana", title="Mine", visibility="public")
    invited = meet_db.create_meet(conn, organizer="bo", title="Invited", visibility="private", participants=["ana"])
    opened = meet_db.create_meet(conn, organizer="bo", title="Public link", visibility="public")
    meet_db.create_meet(conn, organizer="bo", title="Not mine", visibility="public")
    assert {m["title"] for m in meet_db.list_meets_for_user(conn, "ana")} == {"Mine", "Invited"}
    meet_db.mark_seen(conn, opened["id"], "ana")
    listed = {m["title"]: m for m in meet_db.list_meets_for_user(conn, "ana")}
    assert set(listed) == {"Mine", "Invited", "Public link"}
    assert listed["Mine"]["can_delete"] and not listed["Invited"]["can_delete"]
    assert meet_db.hide_meet(conn, invited["id"], "ana")
    assert "Invited" not in {m["title"] for m in meet_db.list_meets_for_user(conn, "ana")}
    meet_db.mark_seen(conn, invited["id"], "ana", unhide=True)
    assert "Invited" in {m["title"] for m in meet_db.list_meets_for_user(conn, "ana")}
    assert mine["id"]


def test_one_cannot_hide_a_room_one_may_not_see(conn):
    other = meet_db.create_meet(conn, organizer="bo", title="Private", visibility="private")
    assert meet_db.hide_meet(conn, other["id"], "eve") is False


def test_past_for_clearing_splits_own_and_others(conn):
    old_mine = meet_db.create_meet(conn, organizer="ana", title="Old mine", visibility="public")
    old_theirs = meet_db.create_meet(conn, organizer="bo", title="Old theirs", visibility="private", participants=["ana"])
    meet_db.create_meet(conn, organizer="ana", title="Live", visibility="public")
    past = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    _set(conn, old_mine["id"], expires_at=past)
    _set(conn, old_theirs["id"], expires_at=past)
    assert meet_db.past_for_clearing(conn, "ana") == ([old_mine["id"]], [old_theirs["id"]])


def test_deleting_clears_hidden_and_seen_rows(conn):
    room = meet_db.create_meet(conn, organizer="ana", title="x", visibility="public")
    meet_db.mark_seen(conn, room["id"], "bo")
    meet_db.hide_meet(conn, room["id"], "bo")
    assert meet_db.delete_meet(conn, room["id"], "bo") is False
    assert meet_db.delete_meet(conn, room["id"], "ana") is True
    for table in ("meet_seen", "meet_hidden", "meets"):
        key = "id" if table == "meets" else "meet_id"
        assert conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {key} = ?", (room["id"],)).fetchone()[0] == 0


def test_meet_now_rooms_no_longer_get_calendar_copies(conn):
    with patch("aird.mail.bridge.remove_source") as remove, patch("aird.mail.bridge._enabled", return_value=True), patch(
        "aird.mail.bridge.save_event"
    ) as save:
        room = meet_db.create_meet(conn, organizer="ana", title="Now", visibility="public")
    save.assert_not_called()
    remove.assert_called_with(conn, "meet", room["id"])


# --- the calendar event's times ----------------------------------------------


def test_window_of_a_single_event():
    event = {"start": "2026-12-21T10:00:00", "timeZone": "Asia/Kolkata", "duration": "PT45M"}
    start, end, last, open_ended = calendar_link.window(event, datetime(2026, 12, 19, tzinfo=UTC))
    assert start == datetime(2026, 12, 21, 4, 30, tzinfo=UTC) and end - start == timedelta(minutes=45)
    assert last is None and not open_ended


def test_window_of_a_series_with_an_end_and_without():
    base = {"start": "2026-12-21T10:00:00", "timeZone": "Etc/UTC", "duration": "PT1H"}
    counted = base | {"recurrenceRule": {"@type": "RecurrenceRule", "frequency": "weekly", "count": 3}}
    start, end, last, open_ended = calendar_link.window(counted, datetime(2026, 12, 19, tzinfo=UTC))
    assert start == datetime(2026, 12, 21, 10, tzinfo=UTC)
    assert last == datetime(2027, 1, 4, 11, tzinfo=UTC) and not open_ended
    forever = base | {"recurrenceRule": {"@type": "RecurrenceRule", "frequency": "daily"}}
    start, _end, last, open_ended = calendar_link.window(forever, datetime(2026, 12, 25, 12, tzinfo=UTC))
    assert start == datetime(2026, 12, 26, 10, tzinfo=UTC) and last is None and open_ended


def test_event_body_invites_guests_and_holds_the_link():
    body = calendar_link.event_body(
        uid="u@aird",
        calendar_id="c1",
        title="Plan",
        start=datetime(2026, 12, 21, 4, 30, tzinfo=UTC),
        end=datetime(2026, 12, 21, 5, 30, tzinfo=UTC),
        time_zone="Asia/Kolkata",
        organizer_address="ana@example.net",
        guests=["bo@example.net", "x@example.com"],
        join_url="https://example.net/meet/plan",
    )
    assert body["start"] == "2026-12-21T10:00:00" and body["duration"] == "PT1H"
    assert body["virtualLocations"]["meet"]["uri"] == "https://example.net/meet/plan"
    assert {p["email"] for p in body["participants"].values()} == {"ana@example.net", "bo@example.net", "x@example.com"}
    solo = calendar_link.event_body(
        uid="u", calendar_id="c1", title="t", start=datetime(2026, 12, 21, tzinfo=UTC),
        end=datetime(2026, 12, 21, 1, tzinfo=UTC), time_zone="", organizer_address="a@x", guests=[], join_url="u",
    )
    assert "participants" not in solo and solo["timeZone"] == "Etc/UTC"


# --- the HTTP side -----------------------------------------------------------


@pytest.fixture
def http(connect):
    with (
        patch.object(meet_handlers, "collab_conn", connect),
        patch("aird.plugins.collab.schema.collab_conn", connect),
        patch.object(meet_handlers, "is_meet_enabled", return_value=True),
        patch.object(meet_handlers, "user_may_use_plugin", return_value=True),
        patch.object(meet_handlers, "attach_meet_chat", return_value="conv-1"),
        patch.object(meet_handlers, "notify_changed"),
        patch("aird.plugins.collab.live.notify_changed"),
        patch("aird.plugins.calls.limits.send_frames") as frames,
        patch("aird.plugins.calls.limits.close_room", return_value=["ana"]) as close,
        patch("aird.plugins.calls.config.livekit_configured", return_value=True),
        patch.object(meet_handlers, "livekit_configured", return_value=True),
        patch("aird.plugins.chat.db.delete_meet_conversation") as chat_delete,
        patch("aird.db.user_tag_collab.augment_detail_tag_ids", side_effect=lambda _db, detail, **_kw: detail),
        patch_db_conn(MagicMock(), modules=["aird.plugins.meet.handlers"]),
    ):
        yield {"connect": connect, "frames": frames, "close": close, "chat_delete": chat_delete}


def call(handler_cls, username: str, method: str, *args, body: bytes = b"{}", query: dict | None = None):
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret"}
    handler = prepare_handler(handler_cls(app, MagicMock()))
    authenticate(handler, role="user", username=username)
    handler.request.body = body
    handler.check_xsrf_cookie = MagicMock()
    handler.get_query_argument = MagicMock(side_effect=lambda key, default=None: (query or {}).get(key, default))
    result = getattr(handler, method)(*args)
    if asyncio.iscoroutine(result):
        asyncio.run(result)
    return handler


def written(handler):
    return handler.write.call_args.args[0]


def test_end_call_for_everyone_keeps_the_link(http):
    conn = http["connect"]()
    room = meet_db.create_meet(conn, organizer="ana", title="Now", visibility="public")
    meet_db.claim_session_start(conn, room["id"], "ana")
    denied = call(meet_handlers.MeetDetailHandler, "bo", "delete", room["id"])
    denied.set_status.assert_called_with(403)
    done = call(meet_handlers.MeetDetailHandler, "ana", "delete", room["id"])
    assert written(done) == {"ok": True}
    http["close"].assert_called_with(room["livekit_room"], "ended")
    sent = http["frames"].call_args.args[0]
    assert sent == [(["ana"], {"type": "call_closed", "room": room["livekit_room"], "reason": "ended"})]
    after = meet_db.get_meet(conn, room["id"])
    assert after["live"] and not after["in_call"]
    conn.close()


def test_delete_an_upcoming_scheduled_meeting_deletes_its_event(http):
    conn = http["connect"]()
    start = soon(3)
    room = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    meet_db.set_window(conn, room["id"], starts_at=start, ends_at=start + timedelta(hours=1), calendar_uid="u1@aird")
    with patch.object(calendar_link, "delete_event", return_value="deleted") as delete_event:
        done = call(meet_handlers.MeetRemoveHandler, "ana", "delete", room["id"], query={"notify": "0"})
    assert written(done) == {"ok": True, "calendar": "deleted"}
    delete_event.assert_called_once_with("ana", "u1@aird", notify=False)
    assert meet_db.get_meet(conn, room["id"]) is None
    http["chat_delete"].assert_called_once()
    conn.close()


def test_delete_a_past_scheduled_meeting_leaves_the_event(http):
    conn = http["connect"]()
    start = soon(-30)
    room = meet_db.create_meet(conn, organizer="ana", title="Old", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    meet_db.set_window(conn, room["id"], starts_at=start, ends_at=start + timedelta(hours=1), calendar_uid="u2@aird")
    with patch.object(calendar_link, "delete_event") as delete_event:
        done = call(meet_handlers.MeetRemoveHandler, "ana", "delete", room["id"])
    assert written(done) == {"ok": True, "calendar": "none"}
    delete_event.assert_not_called()
    conn.close()


def test_a_calendar_failure_does_not_stop_the_delete(http):
    conn = http["connect"]()
    start = soon(3)
    room = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    meet_db.set_window(conn, room["id"], starts_at=start, ends_at=start + timedelta(hours=1), calendar_uid="u3@aird")
    with patch.object(calendar_link, "delete_event", side_effect=calendar_link.CalendarLinkError("down")):
        done = call(meet_handlers.MeetRemoveHandler, "ana", "delete", room["id"])
    assert written(done) == {"ok": True, "calendar": "failed"}
    assert meet_db.get_meet(conn, room["id"]) is None
    conn.close()


def test_others_can_only_hide(http):
    conn = http["connect"]()
    room = meet_db.create_meet(conn, organizer="ana", title="Shared", visibility="private", participants=["bo"])
    denied = call(meet_handlers.MeetRemoveHandler, "bo", "delete", room["id"])
    denied.set_status.assert_called_with(403)
    hid = call(meet_handlers.MeetHideHandler, "bo", "post", room["id"])
    assert written(hid) == {"ok": True}
    assert room["id"] not in {m["id"] for m in meet_db.list_meets_for_user(conn, "bo")}
    assert meet_db.get_meet(conn, room["id"]) is not None
    conn.close()


def test_clear_past_deletes_mine_and_hides_theirs(http):
    conn = http["connect"]()
    mine = meet_db.create_meet(conn, organizer="ana", title="Old mine", visibility="public")
    theirs = meet_db.create_meet(conn, organizer="bo", title="Old theirs", visibility="private", participants=["ana"])
    live = meet_db.create_meet(conn, organizer="ana", title="Live", visibility="public")
    past = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    _set(conn, mine["id"], expires_at=past)
    _set(conn, theirs["id"], expires_at=past)
    done = call(meet_handlers.MeetClearPastHandler, "ana", "post")
    assert written(done) == {"ok": True, "deleted": 1, "hidden": 1}
    assert meet_db.get_meet(conn, mine["id"]) is None
    assert meet_db.get_meet(conn, theirs["id"]) is not None
    assert [m["id"] for m in meet_db.list_meets_for_user(conn, "ana")] == [live["id"]]
    conn.close()


def test_schedule_makes_the_event_or_nothing(http):
    import json

    start = soon(5)
    body = json.dumps({
        "title": "Plan",
        "schedule": {
            "starts_at": start.isoformat(), "ends_at": (start + timedelta(hours=1)).isoformat(),
            "time_zone": "Asia/Kolkata", "guests": ["bo", "x@example.com"], "notify": True,
        },
    }).encode()
    with patch.object(calendar_link, "create_event", return_value="new@aird") as create:
        made = call(meet_handlers.MeetListHandler, "ana", "post", body=body)
    meet = written(made)
    assert meet["kind"] == "scheduled" and meet["calendar_event"] and meet["visibility"] == "private"
    assert "bo" in meet["participants"]
    assert create.call_args.kwargs["guests"] == ["bo", "x@example.com"] and create.call_args.kwargs["notify"] is True
    with patch.object(calendar_link, "create_event", side_effect=calendar_link.CalendarLinkError("no_calendar")):
        failed = call(meet_handlers.MeetListHandler, "ana", "post", body=body)
    failed.set_status.assert_called_with(424)
    assert written(failed) == {"error": "calendar_failed"}
    conn = http["connect"]()
    assert [m["title"] for m in meet_db.list_meets_for_user(conn, "ana")] == ["Plan"]
    conn.close()


def test_sync_follows_the_event_or_deletes_the_meeting(http):
    import json

    conn = http["connect"]()
    start = soon(5)
    room = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    moved = {"uid": "cal@aird", "start": (start + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%S"), "timeZone": "Etc/UTC", "duration": "PT30M"}
    body = json.dumps({"slug": room["slug"], "uid": "cal@aird"}).encode()
    nobody = call(meet_handlers.MeetSyncHandler, "bo", "post", body=body)
    assert written(nobody) == {"ok": True, "meeting": None}
    with patch.object(calendar_link, "find_event", return_value=moved):
        done = call(meet_handlers.MeetSyncHandler, "ana", "post", body=body)
    meeting = written(done)["meeting"]
    assert datetime.fromisoformat(meeting["starts_at"]) == start + timedelta(days=1)
    assert datetime.fromisoformat(meeting["expires_at"]) == start + timedelta(days=1, minutes=30, hours=6)
    with patch.object(calendar_link, "find_event", return_value=None):
        gone = call(meet_handlers.MeetSyncHandler, "ana", "post", body=body)
    assert written(gone) == {"ok": True, "meeting": None}
    assert meet_db.get_meet(conn, room["id"]) is None
    conn.close()


def test_the_token_says_why_a_link_is_dead_and_gives_the_limits(http):
    conn = http["connect"]()
    room = meet_db.create_meet(conn, organizer="ana", title="Now", visibility="public")
    with (
        patch.object(meet_handlers, "livekit_api_key", return_value="k"),
        patch.object(meet_handlers, "livekit_api_secret", return_value="s" * 32),
        patch.object(meet_handlers, "livekit_client_url", return_value="wss://lk"),
        patch.object(meet_handlers, "notify_event"),
    ):
        ok = call(meet_handlers.MeetTokenHandler, "bo", "post", room["id"])
        assert written(ok)["limits"] == {"max_call_s": 86400, "warn_before_s": 600, "alone_check_s": 3600, "alone_answer_s": 120}
        assert room["id"] in {m["id"] for m in meet_db.list_meets_for_user(conn, "bo")}  # opened → listed
        meet_db.end_meet(conn, room["id"], "ana")
        dead = call(meet_handlers.MeetTokenHandler, "bo", "post", room["id"])
    dead.set_status.assert_called_with(410)
    assert written(dead) == {"error": "Meeting ended"}
    conn.close()


def test_old_meet_now_copies_go_but_list_event_copies_stay(conn):
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS calendar_events (id TEXT, username TEXT, source TEXT, source_id TEXT);
        CREATE TABLE IF NOT EXISTS list_events (id TEXT, meet_id TEXT);
        INSERT INTO calendar_events (id, username, source, source_id) VALUES ('1', 'ana', 'meet', 'now-room'),
            ('2', 'bo', 'meet', 'now-room'), ('3', 'ana', 'meet', 'list-room'), ('4', 'ana', 'list-event', 'x');
        INSERT INTO list_events (id, list_id, organizer, title, starts_at, ends_at, meet_id, created_at)
            VALUES ('l1', 'L', 'ana', 't', 's', 'e', 'list-room', 'c');
        """
    )
    conn.commit()
    path = conn.execute("PRAGMA database_list").fetchone()[2]

    def connect():
        c = sqlite3.connect(path)
        c.row_factory = sqlite3.Row
        return c

    with patch("aird.plugins.collab.schema.collab_conn", connect), patch("aird.mail.calendar.remove_source") as remove:
        assert calendar_link.remove_meet_now_copies() == 1
    remove.assert_called_once()
    assert remove.call_args.args[1:] == ("meet", "now-room")


def test_an_event_never_found_does_not_delete_the_meeting(http):
    import json

    conn = http["connect"]()
    start = soon(5)
    room = meet_db.create_meet(conn, organizer="ana", title="Shared cal", visibility="public", starts_at=start, ends_at=start + timedelta(hours=1))
    body = json.dumps({"slug": room["slug"], "uid": "elsewhere@aird"}).encode()
    with patch.object(calendar_link, "find_event", return_value=None):
        done = call(meet_handlers.MeetSyncHandler, "ana", "post", body=body)
    assert written(done)["meeting"]["id"] == room["id"]
    assert meet_db.get_meet(conn, room["id"]) is not None
    conn.close()


class FakeJmap:
    def __init__(self, answers):
        self.answers = answers  # account -> list of events, or an error type

    def replies(self, _session, calls):
        out = []
        for method, args, cid in calls:
            answer = self.answers.get(args["accountId"], [])
            if isinstance(answer, str):
                out.append(("error", {"type": answer}, cid))
            elif method == "CalendarEvent/get":
                out.append((method, {"accountId": args["accountId"], "list": answer}, cid))
            else:
                out.append((method, {"ids": [e["id"] for e in answer]}, cid))
        return out


def _session(*accounts):
    from types import SimpleNamespace

    return SimpleNamespace(account_id=accounts[0], accounts=tuple(accounts), max_calls=4)


def test_find_looks_in_every_account_and_never_mistakes_a_failure_for_a_delete():
    event = {"id": "e1", "uid": "u@aird", "start": "2026-12-21T10:00:00"}
    found = calendar_link._find(_session("me", "shared", "other"), FakeJmap({"other": [event], "shared": "accountNotSupportedByMethod"}), "u@aird")
    assert found["id"] == "e1" and found["_account"] == "other"
    assert calendar_link._find(_session("me", "shared"), FakeJmap({"shared": "forbidden"}), "u@aird") is None
    with pytest.raises(calendar_link.CalendarLinkError):
        calendar_link._find(_session("me", "shared"), FakeJmap({"shared": "serverFail"}), "u@aird")
