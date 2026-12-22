"""Meet rooms made for bookings stay valid until 6 hours after the booked time, however far ahead it is."""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from unittest import mock

import pytest

from aird.next.booking.rooms import MeetRooms
from aird.plugins.collab import meet_db
from aird.plugins.collab.schema import collab_conn, ensure_collab_schema


@pytest.fixture
def meets(booking_db):
    conn = collab_conn()
    yield conn
    conn.close()


def later(days: float) -> datetime:
    return datetime.now(UTC).replace(microsecond=0) + timedelta(days=days)


def parse(value: str) -> datetime:
    return datetime.fromisoformat(value)


def test_a_scheduled_room_lasts_until_after_the_meeting(meets):
    start = later(30)
    room = meet_db.create_meet(
        meets, organizer="ana", title="Intro", visibility="private", participants=[], starts_at=start, ends_at=start + timedelta(minutes=30)
    )
    assert parse(room["expires_at"]) == start + timedelta(minutes=30, hours=meet_db.SCHEDULED_GRACE_HOURS)
    assert parse(room["starts_at"]) == start and meet_db.is_scheduled(room)
    assert room["kind"] == "scheduled" and room["state"] == "upcoming"
    assert meet_db.meet_join_allowed(meets, room["id"], "ana") == (True, "")


def test_a_meet_now_room_lasts_a_day_after_it_was_last_used(meets):
    room = meet_db.create_meet(meets, organizer="ana", title="Now", visibility="private", participants=[])
    left = parse(room["expires_at"]) - datetime.now(UTC)
    assert timedelta(hours=23) < left <= timedelta(hours=24)
    assert room["starts_at"] is None and not meet_db.is_scheduled(room)
    assert room["kind"] == "now" and room["state"] == "ready"


def test_a_room_booked_soon_lasts_6_hours_after_it_ends(meets):
    start = later(0.01)
    room = meet_db.create_meet(meets, organizer="ana", title="Soon", visibility="private", starts_at=start, ends_at=start + timedelta(minutes=15))
    assert parse(room["expires_at"]) == start + timedelta(minutes=15, hours=6)


def test_times_must_make_sense(meets):
    start = later(3)
    with pytest.raises(ValueError):
        meet_db.create_meet(meets, organizer="ana", title="x", visibility="private", starts_at=start)
    with pytest.raises(ValueError):
        meet_db.create_meet(meets, organizer="ana", title="x", visibility="private", starts_at=start, ends_at=start)


def test_moving_a_room(meets):
    start = later(10)
    room = meet_db.create_meet(meets, organizer="ana", title="Intro", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
    assert meet_db.schedule_meet(meets, room["id"], "bo", starts_at=start, ends_at=start + timedelta(hours=1)) is None
    meet_db.end_meet(meets, room["id"], "ana")
    moved_to = later(40)
    moved = meet_db.schedule_meet(meets, room["id"], "ana", starts_at=moved_to, ends_at=moved_to + timedelta(hours=1))
    assert parse(moved["starts_at"]) == moved_to and moved["ended_at"] is None
    assert parse(moved["expires_at"]) == moved_to + timedelta(hours=1 + meet_db.SCHEDULED_GRACE_HOURS)


def test_scheduled_rooms_are_not_copied_to_the_calendar_at_creation_time(meets):
    with mock.patch("aird.mail.bridge.on_meet") as on_meet:
        start = later(5)
        meet_db.create_meet(meets, organizer="ana", title="Booked", visibility="private", starts_at=start, ends_at=start + timedelta(hours=1))
        on_meet.assert_not_called()
        meet_db.create_meet(meets, organizer="ana", title="Ad hoc", visibility="private")
        assert on_meet.call_count == 1


def test_older_tables_get_the_schedule_columns(tmp_path):
    conn = sqlite3.connect(tmp_path / "old.sqlite3")
    meet_db.ensure_schedule_columns(conn)  # no meets table yet: nothing to do
    conn.execute("CREATE TABLE meets (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL)")
    meet_db.ensure_schedule_columns(conn)
    meet_db.ensure_schedule_columns(conn)  # again, as another worker would
    columns = {row[1] for row in conn.execute("PRAGMA table_info(meets)")}
    assert {"starts_at", "ends_at"} <= columns
    conn.close()
    fresh = sqlite3.connect(tmp_path / "new.sqlite3")
    ensure_collab_schema(fresh)
    assert {"starts_at", "ends_at"} <= {row[1] for row in fresh.execute("PRAGMA table_info(meets)")}
    fresh.close()


def test_booking_rooms_adapter(meets):
    rooms = MeetRooms()
    start = later(20)
    with mock.patch("aird.plugins.meet.is_meet_enabled", return_value=True):
        room = rooms.create("ana", "Intro call with Bo", start, start + timedelta(minutes=30))
    assert room is not None and room.slug.startswith("booked-") and room.join_path() == f"/meet/{room.slug}"
    row = meet_db.get_meet(meets, room.id)
    assert row["visibility"] == "private" and row["organizer"] == "ana" and parse(row["starts_at"]) == start
    assert row["kind"] == "booking"
    moved_to = later(21)
    rooms.move("ana", room.id, moved_to, moved_to + timedelta(minutes=30))
    assert parse(meet_db.get_meet(meets, room.id)["starts_at"]) == moved_to
    rooms.end("ana", room.id)
    assert meet_db.get_meet(meets, room.id)["ended_at"]
    with mock.patch("aird.plugins.meet.is_meet_enabled", return_value=False):
        assert rooms.create("ana", "Intro", start, start + timedelta(minutes=30)) is None
