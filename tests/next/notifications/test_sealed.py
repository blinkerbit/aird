"""Sealed notifications (docs/e2ee-format.md §8): stored, pushed with the general fallback."""

from __future__ import annotations

import base64
import json
import sqlite3

from aird.next.notifications import store
from tests.next.notifications.test_feed import db, put  # noqa: F401 - the fixture


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def sealed(space: str = "list:l1", epoch: int = 3, size: int = 40) -> dict:
    return {"v": 1, "space": space, "e": epoch, "iv": _b64u(b"\x01" * 12), "ct": _b64u(b"\x02" * size)}


def test_a_sealed_push_is_stored_and_sent_beside_the_fallback(db):  # noqa: F811
    item = put(db, kind="list.reminder", group="list:l1:remind", title="Aird", body="A list reminder is due",
               push=True, sealed=sealed())
    assert item["e2e"] == sealed()
    assert item["title"] == "Aird" and item["body"] == "A list reminder is due"
    pushed = db.delivered[-1]["push_payload"]
    assert pushed["e2e"] == sealed() and pushed["title"] == "Aird" and pushed["body"] == "A list reminder is due"
    assert db.delivered[-1]["socket_payload"]["e2e"] == sealed()
    row = db.conn.execute("SELECT sealed_json FROM notifications WHERE id = ?", (item["id"],)).fetchone()
    assert json.loads(row["sealed_json"]) == sealed()
    listed = store.page(db.conn, "ben")["items"][0]
    assert listed["e2e"] == sealed()


def test_an_invalid_sealed_push_is_dropped_and_the_plain_item_kept(db):  # noqa: F811
    bad = dict(sealed(), v=2)
    item = put(db, push=True, sealed=bad)
    assert item is not None and "e2e" not in item
    assert "e2e" not in db.delivered[-1]["push_payload"]
    too_big = sealed(size=4000)
    assert "e2e" not in put(db, group="poll:p2", sealed=too_big)


def test_a_newer_update_replaces_or_clears_the_sealed_text(db):  # noqa: F811
    first = put(db, sealed=sealed(epoch=1))
    second = put(db, sealed=sealed(epoch=2))
    assert second["id"] == first["id"] and second["e2e"]["e"] == 2
    third = put(db)
    assert third["id"] == first["id"] and "e2e" not in third


def test_plain_notifications_are_unchanged(db):  # noqa: F811
    item = put(db, push=True)
    assert "e2e" not in item
    assert "e2e" not in db.delivered[-1]["push_payload"]
    assert "e2e" not in db.delivered[-1]["socket_payload"]


def test_put_new_passes_the_sealed_push(db):  # noqa: F811
    item = store.put_new("ben", kind="mention", group="mention:c1", title="Aird", body="Someone mentioned you",
                         sealed=sealed(space="chat:c1"))
    assert item is not None and item["e2e"]["space"] == "chat:c1"


def test_an_older_table_gets_the_column(tmp_path):
    conn = sqlite3.connect(str(tmp_path / "old.sqlite3"))
    conn.execute(
        "CREATE TABLE notifications (id TEXT PRIMARY KEY, username TEXT NOT NULL, kind TEXT NOT NULL, "
        "group_key TEXT NOT NULL, actors_json TEXT NOT NULL DEFAULT '[]', count INTEGER NOT NULL DEFAULT 1, "
        "title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', "
        "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, read_at INTEGER)"
    )
    conn.execute("INSERT INTO notifications (id, username, kind, group_key, created_at, updated_at) "
                 "VALUES ('n_1','ben','mention','mention:c1',1,1)")
    conn.commit()
    store.ensure_schema(conn)
    store.ensure_schema(conn)
    cols = {row[1] for row in conn.execute("PRAGMA table_info(notifications)")}
    assert "sealed_json" in cols
    conn.close()


def test_security_notices_cannot_be_turned_off_or_muted(db):  # noqa: F811
    from aird.next.core import settings
    from aird.next.keys import alerts

    alerts.teach_feed()
    settings.put_setting(db.conn, "ben", "notify.kinds", {"security": "off", "polls": "off"}, 0)
    store.set_muted(db.conn, "ben", "keys:device:d1", True)
    assert put(db, kind="poll.votes") is None
    before = len(db.delivered)
    item = put(db, kind="keys.device", group="keys:device:d1", title="New device", body="A new device", push=True)
    assert item is not None and store.mode(db.conn, "ben", "keys.device") == "push"
    assert len(db.delivered) == before + 1
