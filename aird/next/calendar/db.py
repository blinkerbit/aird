"""The calendar server's tables and database connections.

``calendar_subscriptions`` holds each person's ICS feeds (one row per feed);
``calendar_feed_events`` remembers, per feed, which event Aird made for each of
the feed's UIDs and a digest of what it held, so a refresh changes only what the
feed changed. ``calendar_rate`` counts requests for the rate limits.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager

SCHEMA = """
CREATE TABLE IF NOT EXISTS calendar_subscriptions (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    url TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT,
    account_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    created_calendar INTEGER NOT NULL DEFAULT 0,
    refresh_minutes INTEGER NOT NULL,
    state TEXT NOT NULL,
    last_fetched TEXT,
    last_error TEXT,
    etag TEXT,
    last_modified TEXT,
    content_hash TEXT,
    event_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    refresh_requested_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calendar_subscriptions_owner ON calendar_subscriptions(owner);

CREATE TABLE IF NOT EXISTS calendar_feed_events (
    subscription_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    event_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    PRIMARY KEY(subscription_id, uid)
);

CREATE TABLE IF NOT EXISTS calendar_rate (
    bucket TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY(bucket, window_start)
);
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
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
    conn = sqlite3.connect(path or db_path(), timeout=5.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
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


def consume(conn: sqlite3.Connection, bucket: str, *, limit: int, window_s: int, now: float) -> float | None:
    """Count one request in *bucket*; seconds to wait when over *limit* in this window, else None."""
    start = int(now // window_s) * window_s
    with write(conn):
        row = conn.execute(
            "SELECT count FROM calendar_rate WHERE bucket = ? AND window_start = ?", (bucket, start)
        ).fetchone()
        if row is not None and int(row["count"]) >= limit:
            return max(1.0, start + window_s - now)
        conn.execute(
            "INSERT INTO calendar_rate (bucket, window_start, count) VALUES (?, ?, 1) "
            "ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1",
            (bucket, start),
        )
        conn.execute("DELETE FROM calendar_rate WHERE window_start < ?", (start - 7 * 86400,))
    return None
