"""Meetings in the admin audit log: what was made, scheduled, ended and deleted stays there."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock, patch

import pytest

from aird.db.audit import get_audit_logs
from aird.db.schema import init_db
from aird.plugins.collab import meet_db
from aird.plugins.meet import calendar_link
from aird.plugins.meet import handlers as meet_handlers
from tests.handler_helpers import authenticate, patch_db_conn, prepare_handler
from tests.test_meetings_rules import _set, connect, db_path, http, soon, written  # noqa: F401  (fixtures)


def call(handler_cls, username: str, method: str, *args, body: bytes = b"{}"):
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret"}
    handler = prepare_handler(handler_cls(app, MagicMock(remote_ip="203.0.113.9")))
    authenticate(handler, role="user", username=username)
    handler.request.body = body
    handler.check_xsrf_cookie = MagicMock()
    handler.get_query_argument = MagicMock(side_effect=lambda _key, default=None: default)
    result = getattr(handler, method)(*args)
    if asyncio.iscoroutine(result):
        asyncio.run(result)
    return handler


@pytest.fixture
def log(http, tmp_path):  # noqa: F811
    """The audit log as (action, who, details), newest first."""
    main = sqlite3.connect(tmp_path / "main.sqlite3")
    init_db(main)
    with patch_db_conn(main, modules=["aird.plugins.meet.handlers"]):
        yield lambda: [(row["action"], row["username"], row["details"]) for row in get_audit_logs(main)]
    main.close()


def test_making_and_scheduling(log):
    meet = written(call(meet_handlers.MeetListHandler, "ana", "post", body=json.dumps({"title": "Quick\n chat"}).encode()))
    assert log() == [("meeting_create", "ana", f"link={meet['slug']} title=Quick chat")]
    start = soon(5)
    body = {
        "title": "Plan",
        "schedule": {
            "starts_at": start.isoformat(), "ends_at": (start + timedelta(hours=1)).isoformat(),
            "time_zone": "Asia/Kolkata", "guests": ["bo", "x@example.com"],
        },
    }
    with patch.object(calendar_link, "create_event", return_value="new@aird"):
        meet = written(call(meet_handlers.MeetListHandler, "ana", "post", body=json.dumps(body).encode()))
    assert log()[0] == (
        "meeting_schedule", "ana",
        f"link={meet['slug']} starts={meet['starts_at']} people=bo outside_guests=1 title=Plan",
    )
    # A meeting that could not be put in the calendar was never made.
    with patch.object(calendar_link, "create_event", side_effect=calendar_link.CalendarLinkError("no_calendar")):
        call(meet_handlers.MeetListHandler, "ana", "post", body=json.dumps(body).encode())
    assert len(log()) == 2


def test_ending_a_call_and_deleting(http, log):  # noqa: F811
    conn = http["connect"]()
    start = soon(3)
    room = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    meet_db.set_window(conn, room["id"], starts_at=start, ends_at=start + timedelta(hours=1), calendar_uid="u1@aird")
    call(meet_handlers.MeetDetailHandler, "bo", "delete", room["id"])
    call(meet_handlers.MeetRemoveHandler, "bo", "delete", room["id"])
    assert log() == []  # refused: nothing happened
    call(meet_handlers.MeetDetailHandler, "ana", "delete", room["id"])
    with patch.object(calendar_link, "delete_event", return_value="deleted"):
        call(meet_handlers.MeetRemoveHandler, "ana", "delete", room["id"])
    about = f"link={room['slug']} starts={room['starts_at']}"
    assert log() == [
        ("meeting_delete", "ana", f"{about} calendar=deleted title=Plan"),
        ("meeting_end_call", "ana", f"{about} title=Plan"),
    ]
    conn.close()


def test_clearing_past_meetings_keeps_a_line_for_each(http, log):  # noqa: F811
    conn = http["connect"]()
    mine = [meet_db.create_meet(conn, organizer="ana", title=title, visibility="public") for title in ("One", "Two")]
    theirs = meet_db.create_meet(conn, organizer="bo", title="Theirs", visibility="private", participants=["ana"])
    for room in (*mine, theirs):
        _set(conn, room["id"], expires_at=(datetime.now(UTC) - timedelta(hours=1)).isoformat())
    call(meet_handlers.MeetClearPastHandler, "ana", "post")
    lines = log()
    assert lines[0] == ("meeting_clear_past", "ana", "deleted=2 hidden=1")
    assert sorted(lines[1:]) == [
        ("meeting_delete", "ana", f"link={room['slug']} by=clearing past meetings title={room['title']}") for room in mine
    ]
    # Nothing left to clear: nothing to write down.
    call(meet_handlers.MeetClearPastHandler, "ana", "post")
    assert len(log()) == 3
    conn.close()


def test_the_address_is_kept_for_what_people_do(http, log, tmp_path):  # noqa: F811
    call(meet_handlers.MeetListHandler, "ana", "post", body=b'{"title": "Quick"}')
    main = sqlite3.connect(tmp_path / "main.sqlite3")
    assert [row["ip"] for row in get_audit_logs(main)] == ["203.0.113.9"]
    main.close()


def test_a_meeting_whose_event_was_deleted_in_the_calendar(http, log):  # noqa: F811
    conn = http["connect"]()
    start = soon(5)
    room = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    meet_db.set_window(conn, room["id"], starts_at=start, ends_at=start + timedelta(hours=1), calendar_uid="u1@aird", seen=True)
    with patch.object(calendar_link, "find_event", return_value=None):
        call(meet_handlers.MeetSyncHandler, "ana", "post", body=json.dumps({"slug": room["slug"]}).encode())
    assert log() == [(
        "meeting_delete", "ana",
        f"link={room['slug']} starts={room['starts_at']} by=its calendar event was deleted title=Plan",
    )]
    conn.close()
