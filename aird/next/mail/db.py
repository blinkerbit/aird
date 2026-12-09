"""Database access and the recent-events log shared by the mail server parts.

Handlers pass their own connection; background work (the live bridge, timers)
uses :func:`conn`, which is Aird's process-wide connection. Calls here are small
and local, like the rest of Aird's SQLite use on the IO loop.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import time
from typing import Any

from aird.next.mail.schema import ensure_schema

logger = logging.getLogger(__name__)

MAX_EVENTS = 500
_override: sqlite3.Connection | None = None
# Keyed by id(); the connection is kept so its id cannot be reused by a new one.
_ready: dict[int, sqlite3.Connection] = {}


def set_conn(conn: sqlite3.Connection | None) -> None:
    """Use *conn* instead of Aird's own connection (tests)."""
    global _override
    _override = conn


def conn() -> sqlite3.Connection | None:
    if _override is not None:
        return ready(_override)
    import aird.constants as constants

    found = getattr(constants, "DB_CONN", None)
    return ready(found) if found is not None else None


def ready(connection: sqlite3.Connection) -> sqlite3.Connection:
    key = id(connection)
    if _ready.get(key) is not connection:
        ensure_schema(connection)
        _ready[key] = connection
    return connection


def record_event(
    connection: sqlite3.Connection | None,
    source: str,
    kind: str,
    *,
    username: str = "",
    detail: str = "",
) -> None:
    """Keep one line about something that went wrong, for the admin health view."""
    logger.info("mail %s %s %s %s", source, kind, username, detail[:200])
    if connection is None:
        return
    try:
        ready(connection)
        connection.execute(
            "INSERT INTO mail_events (at, source, username, kind, detail) VALUES (?, ?, ?, ?, ?)",
            (time.time(), source[:32], username[:128], kind[:64], detail[:500]),
        )
        connection.execute(
            "DELETE FROM mail_events WHERE id <= (SELECT MAX(id) FROM mail_events) - ?",
            (MAX_EVENTS,),
        )
        connection.commit()
    except sqlite3.Error:
        logger.debug("mail event not recorded", exc_info=True)


def recent_events(connection: sqlite3.Connection, limit: int = 50) -> list[dict[str, Any]]:
    ready(connection)
    rows = connection.execute(
        "SELECT at, source, username, kind, detail FROM mail_events ORDER BY id DESC LIMIT ?",
        (int(limit),),
    ).fetchall()
    return [
        {"at": row[0], "source": row[1], "username": row[2], "kind": row[3], "detail": row[4]}
        for row in rows
    ]


def save_status(connection: sqlite3.Connection | None, name: str, snapshot: dict[str, Any]) -> None:
    if connection is None:
        return
    try:
        ready(connection)
        connection.execute(
            "INSERT INTO mail_status (name, snapshot, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(name) DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at",
            (name, json.dumps(snapshot, separators=(",", ":"), default=str), time.time()),
        )
        connection.commit()
    except sqlite3.Error:
        logger.debug("mail status not saved", exc_info=True)


def load_status(connection: sqlite3.Connection, name: str) -> tuple[dict[str, Any] | None, float | None]:
    ready(connection)
    row = connection.execute("SELECT snapshot, updated_at FROM mail_status WHERE name = ?", (name,)).fetchone()
    if not row:
        return None, None
    try:
        return json.loads(row[0]), float(row[1])
    except ValueError:
        return None, None


def user_id(connection: sqlite3.Connection | None, username: str) -> int | None:
    if connection is None or not username:
        return None
    try:
        from aird.db.users import get_user_by_username

        row = get_user_by_username(connection, username)
    except Exception:
        logger.debug("user lookup failed", exc_info=True)
        return None
    try:
        return int((row or {}).get("id")) if row and row.get("id") is not None else None
    except (TypeError, ValueError):
        return None
