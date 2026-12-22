"""The Planner's calendar entries for tasks (docs/planner-api.md §5): who, when, free, titles, removal, few writes."""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from unittest import mock

import pytest

from aird.db.schema import init_db
from aird.mail import bridge, store
from aird.mail.calendar import feed_ics, render_event
from aird.mail.schema import ensure_mail_schema
from aird.plugins.collab.schema import ensure_collab_schema

DUE = datetime(2026, 12, 26, 17, 0, tzinfo=UTC)
BASE = "https://aird.example.com"


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    init_db(db)
    ensure_collab_schema(db)
    ensure_mail_schema(db)
    yield db
    db.close()


@pytest.fixture
def remote():
    """Every write to Stalwart and connected calendars: ("put" | "delete", username, title)."""
    sent: list[tuple[str, str, str]] = []
    with mock.patch("aird.mail.calendar.publish", lambda _c, event: sent.append(("put", event["username"], event["title"]))), \
         mock.patch("aird.mail.calendar._delete_remote", lambda _c, event: sent.append(("delete", event["username"], event["title"]))), \
         mock.patch("aird.mail.bridge.public_base_url", lambda: BASE):  # fmt: skip
        yield sent


@pytest.fixture
def planner_on():
    with mock.patch("aird.next.flags.enabled", lambda name: name == "planner"):
        yield


def make_list(conn, list_id="L1", *, organizer="ana", title="Launch", **columns):
    now = "2026-12-01T00:00:00+00:00"
    conn.execute(
        "INSERT INTO collab_lists (id, organizer, title, kind, visibility, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
        (list_id, organizer, title, "todo", "private", now, now),
    )
    for name, value in columns.items():
        conn.execute(f"UPDATE collab_lists SET {name} = ? WHERE id = ?", (value, list_id))
    conn.commit()


def make_item(conn, item_id="T1", list_id="L1", *, text="Call the vendor", due_at=DUE, **columns):
    now = "2026-12-01T00:00:00+00:00"
    conn.execute(
        "INSERT INTO list_items (id, list_id, text, done, sort_order, due_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
        (item_id, list_id, text, 0, 0, due_at.isoformat() if due_at else None, now, now),
    )
    for name, value in columns.items():
        conn.execute(f"UPDATE list_items SET {name} = ? WHERE id = ?", (value, item_id))
    conn.commit()


def assign(conn, item_id, *names, done=()):
    for n, name in enumerate(names):
        conn.execute(
            "INSERT INTO list_item_assignees (item_id, username, done_at, created_at) VALUES (?,?,?,?)",
            (item_id, name, "2026-12-20T00:00:00+00:00" if name in done else None, f"2026-12-01T00:00:0{n}+00:00"),
        )
    conn.commit()


def entries(conn, item_id="T1") -> dict[str, dict]:
    return {e["username"]: e for e in store.events_of_source(conn, "list", item_id)}


def test_without_the_planner_the_old_copy_stays(conn, remote):
    make_list(conn)
    make_item(conn, remind_at=(DUE - timedelta(hours=1)).isoformat())
    assign(conn, "T1", "ben")
    bridge.on_task(conn, "T1", actor="cleo")
    got = entries(conn)
    assert set(got) == {"ana", "cleo"}  # organizer and actor, not the assignee
    assert got["ana"]["title"] == "Call the vendor" and got["ana"]["free"] is False and got["ana"]["all_day"] is False
    assert got["ana"]["starts_at"] == (DUE - timedelta(hours=1)).isoformat()  # the reminder time, as before


def test_a_timed_task_is_a_free_quarter_hour_for_the_organizer(conn, remote, planner_on):
    make_list(conn)
    make_item(conn, remind_at=(DUE - timedelta(hours=1)).isoformat())
    bridge.on_task(conn, "T1", actor="cleo")
    got = entries(conn)
    assert set(got) == {"ana"}
    entry = got["ana"]
    assert entry["title"] == "\u2610 Call the vendor"
    assert (entry["starts_at"], entry["ends_at"]) == (DUE.isoformat(), (DUE + timedelta(minutes=15)).isoformat())
    assert entry["free"] is True and entry["all_day"] is False
    assert entry["description"] == f"Launch\n\n{BASE}/lists?note=T1"
    ics = render_event(entry)
    assert "DTSTART:20261226T170000Z" in ics and "DTEND:20261226T171500Z" in ics
    assert "TRANSP:TRANSPARENT" in ics and "BEGIN:VALARM" in ics
    assert f"URL:{BASE}/lists?note=T1" in ics
    assert remote == [("put", "ana", "\u2610 Call the vendor")]


def test_a_dated_task_is_a_whole_day_in_every_calendar_copy_and_the_feed(conn, remote, planner_on):
    make_list(conn)
    make_item(conn, due_date="2026-12-26")
    bridge.on_task(conn, "T1")
    entry = entries(conn)["ana"]
    assert entry["all_day"] is True and entry["starts_at"].startswith("2026-12-26") and entry["ends_at"].startswith("2026-12-27")
    for ics in (render_event(entry), feed_ics(conn, "ana")):
        assert "DTSTART;VALUE=DATE:20261226" in ics and "DTEND;VALUE=DATE:20261227" in ics
        assert "TRANSP:TRANSPARENT" in ics and "BEGIN:VALARM" not in ics


def test_assignees_then_line_people_then_the_organizer(conn, remote, planner_on):
    make_list(conn)
    make_item(conn)
    conn.execute("INSERT INTO list_item_members (list_id, item_id, username) VALUES ('L1', 'T1', 'cleo')")
    conn.commit()
    bridge.on_task(conn, "T1")
    assert set(entries(conn)) == {"cleo"}  # line people when nobody is assigned
    assign(conn, "T1", "ben", "bad name", "Ben")  # no mailbox for "bad name"; Ben is ben once
    remote.clear()
    bridge.on_task(conn, "T1")
    assert set(entries(conn)) == {"ben"}
    assert sorted(remote) == [("delete", "cleo", "\u2610 Call the vendor"), ("put", "ben", "\u2610 Call the vendor")]
    # Nothing changed: nothing is sent again.
    remote.clear()
    bridge.on_task(conn, "T1")
    assert remote == []
    # A change of words: one write per person.
    conn.execute("UPDATE list_items SET text = 'Call the vendor back' WHERE id = 'T1'")
    assign(conn, "T1", "cleo")
    bridge.on_task(conn, "T1")
    assert sorted(remote) == [("put", "ben", "\u2610 Call the vendor back"), ("put", "cleo", "\u2610 Call the vendor back")]


def test_everyone_must_finish_drops_who_finished(conn, remote, planner_on):
    make_list(conn)
    make_item(conn, all_must_finish=1)
    assign(conn, "T1", "ben", "cleo", done=("cleo",))
    bridge.on_task(conn, "T1")
    assert set(entries(conn)) == {"ben"}


@pytest.mark.parametrize(
    "change",
    [
        "UPDATE list_items SET done = 1 WHERE id = 'T1'",
        "UPDATE list_items SET status = 'done' WHERE id = 'T1'",
        "UPDATE list_items SET due_at = NULL WHERE id = 'T1'",
        "UPDATE list_items SET kind = 'bullet' WHERE id = 'T1'",
        "UPDATE collab_lists SET is_template = 1 WHERE id = 'L1'",
        "DELETE FROM list_items WHERE id = 'T1'",
    ],
)
def test_entries_go_when_the_task_is_done_undated_not_a_task_or_gone(conn, remote, planner_on, change):
    make_list(conn)
    make_item(conn)
    assign(conn, "T1", "ben", "cleo")
    bridge.on_task(conn, "T1")
    assert set(entries(conn)) == {"ben", "cleo"}
    conn.execute(change)
    conn.commit()
    remote.clear()
    bridge.on_task(conn, "T1")
    assert entries(conn) == {}
    assert sorted(remote) == [("delete", "ben", "\u2610 Call the vendor"), ("delete", "cleo", "\u2610 Call the vendor")]


def test_encrypted_lists_use_the_calendar_title_or_general_words(conn, remote, planner_on):
    make_list(conn, title="e2e1.1.sealed.title")
    make_item(conn, text="e2e1.1.sealed.text", calendar_title="Pay rent")
    bridge.on_task(conn, "T1", e2e=True)
    entry = entries(conn)["ana"]
    assert entry["title"] == "\u2610 Pay rent" and entry["description"] == f"Aird list\n\n{BASE}/lists?note=T1"
    conn.execute("UPDATE list_items SET calendar_title = NULL WHERE id = 'T1'")
    bridge.on_task(conn, "T1", e2e=True)
    assert entries(conn)["ana"]["title"] == "\u2610 Aird task"
    conn.execute("UPDATE list_items SET calendar_title = 'Pay rent' WHERE id = 'T1'")
    conn.execute("UPDATE collab_lists SET hide_calendar_titles = 1 WHERE id = 'L1'")
    assert bridge.on_list_tasks(conn, "L1") == 1
    assert entries(conn)["ana"]["title"] == "\u2610 Aird task"
    assert "e2e1" not in render_event(entries(conn)["ana"])


def test_hidden_titles_on_a_plain_list(conn, remote, planner_on):
    make_list(conn, hide_calendar_titles=1)
    make_item(conn)
    bridge.on_task(conn, "T1")
    entry = entries(conn)["ana"]
    assert entry["title"] == "\u2610 Aird task" and entry["description"].startswith("Aird list\n\n")


def test_organizers_outside_the_rollout_keep_the_old_copies(conn, remote, planner_on):
    from aird.db.config import save_json_server_config

    save_json_server_config(conn, "planner_preview", {"people": ["ben"]})
    make_list(conn)
    make_item(conn)
    assign(conn, "T1", "ben")
    bridge.on_task(conn, "T1", actor="ana")
    entry = entries(conn)["ana"]
    assert entry["title"] == "Call the vendor" and entry["free"] is False


def test_moving_to_the_planner_rewrites_the_old_copy_in_place(conn, remote, planner_on):
    make_list(conn)
    make_item(conn)
    with mock.patch("aird.next.flags.enabled", lambda name: False):
        bridge.on_task(conn, "T1", actor="ana")
    old = entries(conn)["ana"]
    bridge.on_task(conn, "T1", actor="ana")
    new = entries(conn)["ana"]
    assert new["id"] == old["id"] and new["free"] is True  # the same row and UID, rewritten
    from aird.mail.calendar import event_uid

    assert event_uid(new) == event_uid(old)


def test_free_entries_are_not_busy():
    """busy.py skips freeBusyStatus "free", which is how JMAP reads TRANSP:TRANSPARENT (RFC 8984 / its iCalendar mapping)."""
    from aird.next.calendar.busy import busy_state

    assert busy_state({"freeBusyStatus": "free"}, frozenset()) == (False, False)
    assert busy_state({}, frozenset()) == (True, False)
