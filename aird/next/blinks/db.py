"""Blinks' tables in Aird's database, and connections to it.

``next_blinks``
    One row per blink. ``audience_json`` is the choice as posted (mode, people,
    tag, hidden people); ``quota_bytes`` is what was counted against the
    poster's quota, given back when the row goes.
``next_blink_audience``
    Who may see each blink, fixed when it is posted (the poster is not listed:
    they always may).
``next_blink_views``
    Who saw each blink, and when, once per person.
``next_blink_mutes``
    Whose blinks each person muted.
``next_blink_drafts``
    End-to-end only (the ``e2ee`` flag): a blink id handed out before posting,
    with the audience fixed then, so the poster's device can make the space
    ``blink:<id>``'s key before sealing (see :mod:`aird.next.blinks.e2ee`).
    Gone once the blink is posted, or after an hour.

``next_blinks.e2e_epoch`` is 0 for a plain blink, else the epoch of
``blink:<id>`` its text, caption and files are sealed with.

Times are milliseconds since 1970 (UTC).
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_blinks (
    id TEXT PRIMARY KEY,
    poster TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    bg INTEGER NOT NULL DEFAULT 0,
    font INTEGER NOT NULL DEFAULT 0,
    caption TEXT NOT NULL DEFAULT '',
    media_rel TEXT NOT NULL DEFAULT '',
    media_type TEXT NOT NULL DEFAULT '',
    media_bytes INTEGER NOT NULL DEFAULT 0,
    thumb_rel TEXT NOT NULL DEFAULT '',
    thumb_bytes INTEGER NOT NULL DEFAULT 0,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    quota_bytes INTEGER NOT NULL DEFAULT 0,
    audience_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS next_blinks_by_poster ON next_blinks (poster, created_at);
CREATE INDEX IF NOT EXISTS next_blinks_by_expiry ON next_blinks (expires_at);
CREATE TABLE IF NOT EXISTS next_blink_audience (
    blink_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (blink_id, username)
);
CREATE INDEX IF NOT EXISTS next_blink_audience_by_user ON next_blink_audience (username, blink_id);
CREATE TABLE IF NOT EXISTS next_blink_views (
    blink_id TEXT NOT NULL,
    viewer TEXT NOT NULL,
    viewed_at INTEGER NOT NULL,
    PRIMARY KEY (blink_id, viewer)
);
CREATE INDEX IF NOT EXISTS next_blink_views_by_viewer ON next_blink_views (viewer, blink_id);
CREATE TABLE IF NOT EXISTS next_blink_mutes (
    viewer TEXT NOT NULL,
    poster TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (viewer, poster)
);
CREATE TABLE IF NOT EXISTS next_blink_drafts (
    id TEXT PRIMARY KEY,
    poster TEXT NOT NULL,
    audience_json TEXT NOT NULL DEFAULT '{}',
    reach_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS next_blink_drafts_by_time ON next_blink_drafts (created_at);
"""

#: Columns added after the tables first shipped: (table, name, declaration).
ADDED_COLUMNS = (("next_blinks", "e2e_epoch", "INTEGER NOT NULL DEFAULT 0"),)


def _add_columns(conn: sqlite3.Connection) -> None:
    # row[1] works for tuples and sqlite3.Row alike. Don't set row_factory on a
    # cursor: the free-threaded build's ThreadSafeConnection hands out a
    # _LockedCursor, which has no settable attributes.
    for table, name, declaration in ADDED_COLUMNS:
        have = {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        if name in have:
            continue
        try:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {declaration}")
        except sqlite3.OperationalError as exc:  # another worker added it first
            if "duplicate column" not in str(exc).lower():
                raise


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    _add_columns(conn)
    try:
        conn.commit()
    except sqlite3.Error:
        pass


def db_path() -> str:
    import aird.constants as constants

    path = str(getattr(constants, "DB_PATH", "") or "")
    if not path:
        raise RuntimeError("Aird's database is not configured")
    return path


def connect(path: str | None = None) -> sqlite3.Connection:
    """A new autocommit connection to Aird's database, with rows as ``sqlite3.Row``."""
    conn = sqlite3.connect(path or db_path(), timeout=10.0, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 10000")
    return conn


@contextmanager
def session(path: str | None = None) -> Iterator[sqlite3.Connection]:
    conn = connect(path)
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def write(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """One write transaction holding SQLite's write lock from its first statement."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")
