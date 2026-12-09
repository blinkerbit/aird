"""Per-person settings of the new web app: one JSON value per key, with a version.

``GET /api/settings[?prefix=mail.]`` lists them (``SettingsList``).
``PUT /api/settings/<key>`` with ``{value, version}`` (``SettingPut``) stores a
value when *version* is the one the client last saw (0 for none yet) and
answers the new ``SettingItem``; otherwise ``409 {error: "conflict", current}``.
The write is a single conditional statement, so two workers cannot both win.
"""

from __future__ import annotations

import json
import re
import sqlite3
from datetime import datetime, timezone
from typing import Any

from aird.next import flags
from aird.next.core.http import ApiError, NextJsonHandler

KEY_RE = re.compile(r"^[a-z][a-z0-9-]*\.[A-Za-z0-9_.-]{1,100}$")
MAX_VALUE_BYTES = 64 * 1024
MAX_KEYS = 500

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_settings (
    username TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (username, key)
);
"""


class Conflict(Exception):
    def __init__(self, current: dict[str, Any] | None) -> None:
        super().__init__("conflict")
        self.current = current


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _item(row: Any) -> dict[str, Any]:
    return {"key": row[0], "value": json.loads(row[1]), "version": int(row[2]), "updatedAt": row[3]}


def list_settings(conn: sqlite3.Connection, username: str, prefix: str = "") -> list[dict[str, Any]]:
    if prefix:
        # Keys are [A-Za-z0-9_.-], so a LIKE prefix needs no escaping beyond _.
        pattern = prefix.replace("_", r"\_") + "%"
        rows = conn.execute(
            "SELECT key, value_json, version, updated_at FROM next_settings "
            "WHERE username = ? AND key LIKE ? ESCAPE '\\' ORDER BY key",
            (username, pattern),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT key, value_json, version, updated_at FROM next_settings WHERE username = ? ORDER BY key",
            (username,),
        ).fetchall()
    return [_item(row) for row in rows]


def get_setting(conn: sqlite3.Connection, username: str, key: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT key, value_json, version, updated_at FROM next_settings WHERE username = ? AND key = ?",
        (username, key),
    ).fetchone()
    return _item(row) if row else None


def put_setting(conn: sqlite3.Connection, username: str, key: str, value: Any, version: int) -> dict[str, Any]:
    """Store *value* if the stored version is *version*; raise :class:`Conflict` otherwise."""
    if not KEY_RE.match(key):
        raise ValueError("bad key")
    raw = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    if len(raw.encode("utf-8")) > MAX_VALUE_BYTES:
        raise ValueError("value too large")
    now = _now()
    if version == 0:
        count = conn.execute("SELECT COUNT(*) FROM next_settings WHERE username = ?", (username,)).fetchone()[0]
        if count >= MAX_KEYS and get_setting(conn, username, key) is None:
            raise ValueError("too many settings")
        cursor = conn.execute(
            "INSERT INTO next_settings (username, key, value_json, version, updated_at) VALUES (?, ?, ?, 1, ?) "
            "ON CONFLICT(username, key) DO NOTHING",
            (username, key, raw, now),
        )
    else:
        cursor = conn.execute(
            "UPDATE next_settings SET value_json = ?, version = version + 1, updated_at = ? "
            "WHERE username = ? AND key = ? AND version = ?",
            (raw, now, username, key, version),
        )
    conn.commit()
    if cursor.rowcount != 1:
        raise Conflict(get_setting(conn, username, key))
    stored = get_setting(conn, username, key)
    assert stored is not None
    return stored


class SettingsHandler(NextJsonHandler):
    flag = flags.NEXT_SHELL

    def get(self) -> None:
        prefix = self.get_query_argument("prefix", "")
        if prefix and not re.fullmatch(r"[a-z][A-Za-z0-9_.-]{0,100}", prefix):
            raise ApiError(400, "bad_request", "bad_prefix")
        self.send_json({"items": list_settings(self.db_conn, self.username, prefix)})


class SettingHandler(NextJsonHandler):
    flag = flags.NEXT_SHELL
    max_body_bytes = MAX_VALUE_BYTES + 1024

    def put(self, key: str) -> None:
        if not KEY_RE.match(key):
            raise ApiError(400, "bad_request", "bad_key")
        body = self.json_body()
        version = body.get("version")
        if "value" not in body or not isinstance(version, int) or isinstance(version, bool) or version < 0:
            raise ApiError(400, "bad_request", "expected_value_and_version")
        try:
            item = put_setting(self.db_conn, self.username, key, body["value"], version)
        except Conflict as conflict:
            raise ApiError(409, "conflict", extra={"current": conflict.current}) from None
        except ValueError as problem:
            status = 413 if "large" in str(problem) else 400
            raise ApiError(status, "too_large" if status == 413 else "bad_request", str(problem)) from None
        self.send_json(item)
