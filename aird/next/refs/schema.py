"""The references tables (collab database, see docs/references-api.md §2) and small shared helpers.

``ref_names``
    Minted short names: (kind, name) → target, owner, title.
``ref_uses``
    "Linked from": one row per reference per place (a chat message, a list
    line, a poll, a mail, an event description).
``ref_shares``
    Read-only copies of someone's own email, event, file or contact for the
    people of one place (or one person, after an access request). Copied bytes
    live under the owner's home and count toward their storage.
``ref_access_requests``
    "Ask for access": pending, allowed or denied; one per person per item per day.
``ref_mention_log``
    Who was notified of a mention in which place, so a mention removed within a
    minute, or a deleted place, takes the unread notification back.
``ref_failures``
    ``/r/`` misses per IP address, for the 429 after too many.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS ref_names (
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    target_id TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '',
    owner TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (kind, name)
);
CREATE INDEX IF NOT EXISTS idx_ref_names_target ON ref_names(kind, target_id, owner);
CREATE TABLE IF NOT EXISTS ref_uses (
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    place_kind TEXT NOT NULL,
    place_id TEXT NOT NULL,
    place_title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    audience_json TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (kind, name, place_kind, place_id)
);
CREATE INDEX IF NOT EXISTS idx_ref_uses_place ON ref_uses(place_kind, place_id);
CREATE TABLE IF NOT EXISTS ref_shares (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    place_kind TEXT NOT NULL,
    place_id TEXT NOT NULL,
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    blob_dir TEXT NOT NULL DEFAULT '',
    bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ref_shares_item ON ref_shares(kind, name);
CREATE INDEX IF NOT EXISTS idx_ref_shares_place ON ref_shares(place_kind, place_id);
CREATE TABLE IF NOT EXISTS ref_access_requests (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    requester TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ref_access_requester ON ref_access_requests(requester, kind, name, created_at);
CREATE INDEX IF NOT EXISTS idx_ref_access_owner ON ref_access_requests(owner, state);
CREATE TABLE IF NOT EXISTS ref_mention_log (
    place_kind TEXT NOT NULL,
    place_id TEXT NOT NULL,
    username TEXT NOT NULL,
    notif_group TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (place_kind, place_id, username)
);
CREATE INDEX IF NOT EXISTS idx_ref_mention_log_at ON ref_mention_log(at);
CREATE TABLE IF NOT EXISTS ref_failures (
    ip TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ref_failures_ip ON ref_failures(ip, at);
"""

_STATEMENTS = [part.strip() for part in SCHEMA.split(";") if part.strip()]
_ready: set[str] = set()
_ready_lock = threading.Lock()


def now_ms() -> int:
    return int(time.time() * 1000)


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create the tables (``execute``, not ``executescript``: a caller's open transaction stays open)."""
    for statement in _STATEMENTS:
        conn.execute(statement)
    conn.commit()


def _db_key(conn: sqlite3.Connection) -> str:
    try:
        row = conn.execute("PRAGMA database_list").fetchone()
        return str(row[2] or "") or f"memory:{id(conn)}"
    except sqlite3.Error:
        return f"conn:{id(conn)}"


class Rows:
    """The caller's connection, answering rows by column name without changing its ``row_factory``.

    Everything else (``commit``, ``total_changes`` …) is the connection's own.
    The collab helpers (``lists_db`` and friends) read rows by name, so they get
    one of these too.
    """

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    def execute(self, sql: str, args: Any = ()) -> sqlite3.Cursor:
        cursor = self.conn.cursor()
        cursor.row_factory = sqlite3.Row
        return cursor.execute(sql, args)

    def executemany(self, sql: str, rows: Any) -> sqlite3.Cursor:
        cursor = self.conn.cursor()
        cursor.row_factory = sqlite3.Row
        return cursor.executemany(sql, rows)

    def cursor(self) -> sqlite3.Cursor:
        cursor = self.conn.cursor()
        cursor.row_factory = sqlite3.Row
        return cursor

    def __getattr__(self, name: str) -> Any:
        return getattr(self.conn, name)

    def __enter__(self) -> Rows:
        self.conn.__enter__()
        return self

    def __exit__(self, *exc: Any) -> Any:
        return self.conn.__exit__(*exc)


def ready(conn: sqlite3.Connection | Rows) -> Rows:
    """*conn* as :class:`Rows`, with the tables made once per database file and process."""
    if isinstance(conn, Rows):
        return conn
    key = _db_key(conn)
    if key not in _ready:
        with _ready_lock:
            if key not in _ready:
                for statement in _STATEMENTS:
                    conn.execute(statement)
                _ready.add(key)
    return Rows(conn)


def forget_ready() -> None:
    """Tests: make :func:`ready` create the tables again."""
    with _ready_lock:
        _ready.clear()


def collab() -> sqlite3.Connection | None:
    """A fresh collab connection (Row rows; close it when done), or None without a database."""
    from aird.plugins.collab.schema import collab_conn

    return collab_conn()
