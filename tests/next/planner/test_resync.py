"""``python -m aird.next.planner.resync``: counts without --apply, rewrites with it, and a second run changes nothing."""

from __future__ import annotations

import io
import sqlite3
from datetime import UTC, datetime, timedelta
from unittest import mock

import pytest

import aird.constants as constants
from aird.db.config import save_json_server_config
from aird.db.schema import init_db
from aird.mail import bridge, store
from aird.mail.schema import ensure_mail_schema
from aird.next.planner import resync
from aird.plugins.collab.schema import ensure_collab_schema

DUE = datetime(2026, 12, 26, 17, 0, tzinfo=UTC)
NOW = "2026-12-01T00:00:00+00:00"


@pytest.fixture
def db_path(tmp_path, monkeypatch):
    path = str(tmp_path / "aird.sqlite3")
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    init_db(conn)
    ensure_collab_schema(conn)
    ensure_mail_schema(conn)
    # ana's lists move to the Planner; ben is not in the rollout yet.
    save_json_server_config(conn, "planner_preview", {"people": ["ana", "cleo"]})
    for list_id, organizer in (("LA", "ana"), ("LB", "ben")):
        conn.execute(
            "INSERT INTO collab_lists (id, organizer, title, kind, visibility, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
            (list_id, organizer, f"{organizer}'s list", "todo", "private", NOW, NOW),
        )
    rows = [
        ("A1", "LA", "Open, timed", DUE.isoformat(), None, 0),
        ("A2", "LA", "Open, whole day", DUE.isoformat(), "2026-12-27", 0),
        ("A3", "LA", "Done since", DUE.isoformat(), None, 1),
        ("A4", "LA", "No date", None, None, 0),
        ("B1", "LB", "Ben's", DUE.isoformat(), None, 0),
    ]
    for item_id, list_id, text, due_at, due_date, done in rows:
        conn.execute(
            "INSERT INTO list_items (id, list_id, text, done, sort_order, due_at, due_date, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            (item_id, list_id, text, done, 0, due_at, due_date, NOW, NOW),
        )
    conn.execute("INSERT INTO list_item_assignees (item_id, username, created_at) VALUES ('A1', 'cleo', ?)", (NOW,))
    conn.commit()
    # Today's copies, made before the Planner: 15 minutes, busy, for the organizer.
    for item_id, list_id in (("A1", "LA"), ("A3", "LA"), ("B1", "LB")):
        store.upsert_event(
            conn, username="ana" if list_id == "LA" else "ben", source="list", source_id=item_id, title="old",
            starts_at=DUE.isoformat(), ends_at=(DUE + timedelta(minutes=15)).isoformat(),
        )
    conn.close()
    monkeypatch.setattr(constants, "DB_CONN", None)
    monkeypatch.setattr(constants, "DB_PATH", path)
    return path


@pytest.fixture
def remote():
    sent: list[tuple[str, str]] = []
    with mock.patch("aird.mail.calendar.publish", lambda _c, event: sent.append(("put", event["username"]))), \
         mock.patch("aird.mail.calendar._delete_remote", lambda _c, event: sent.append(("delete", event["username"]))), \
         mock.patch("aird.mail.bridge.public_base_url", lambda: "https://aird.example.com"), \
         mock.patch("aird.next.flags.enabled", lambda name: name == "planner"):  # fmt: skip
        yield sent


def copies(path: str) -> dict[tuple[str, str], dict]:
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        return {(r["source_id"], r["username"]): dict(r) for r in conn.execute("SELECT * FROM calendar_events WHERE source = 'list'")}
    finally:
        conn.close()


def run(*args: str) -> str:
    out = io.StringIO()
    assert resync.main(list(args), out=out) == 0
    return out.getvalue()


def test_dry_run_counts_apply_writes_and_again_changes_nothing(db_path, remote):
    before = copies(db_path)
    said = run("--db", db_path)
    # A1: ana's old copy goes, cleo's is added; A2: ana's added; A3 (done): ana's goes. B1 (ben's list) is left alone.
    assert "3 line(s) in 1 list(s): 2 entries would be added, 0 would be changed, 2 would be removed, for 2 people" in said
    assert "dry run" in said
    assert copies(db_path) == before and remote == []

    said = run("--db", db_path, "--apply")
    assert "2 entries added, 0 changed, 2 removed, for 2 people" in said
    after = copies(db_path)
    assert set(after) == {("A1", "cleo"), ("A2", "ana"), ("B1", "ben")}
    assert after[("A1", "cleo")]["free"] == 1 and after[("A2", "ana")]["all_day"] == 1
    assert after[("B1", "ben")]["title"] == "old"
    assert sorted(remote) == [("delete", "ana"), ("delete", "ana"), ("put", "ana"), ("put", "cleo")]

    remote.clear()
    said = run("--db", db_path, "--apply")
    assert "0 entries added, 0 changed, 0 removed, for 0 people" in said and remote == []


def test_an_old_copy_already_in_the_right_place_is_changed_not_added(db_path, remote):
    conn = sqlite3.connect(db_path)
    conn.execute("DELETE FROM list_item_assignees")
    conn.commit()
    conn.close()
    said = run("--db", db_path)
    # A1 now belongs to ana herself: her old busy copy is rewritten as a free one.
    assert "1 entries would be added, 1 would be changed, 1 would be removed" in said


def test_flag_off_and_bad_arguments(db_path, remote):
    with mock.patch("aird.next.flags.enabled", lambda name: False):
        assert "the planner flag is off" in run("--db", db_path)
    assert resync.main(["--nope"], out=io.StringIO()) == 2
    assert resync.main(["--db", db_path + ".missing"], out=io.StringIO()) == 1


def test_sync_task_dry_run_reports_without_writing(db_path, remote):
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        done = bridge.sync_task(conn, "A1", apply=False)
        assert (done.added, done.changed, done.removed) == (["cleo"], [], ["ana"])
        assert remote == [] and ("A1", "ana") in copies(db_path)
    finally:
        conn.close()
