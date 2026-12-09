"""Booking's tables in Aird's SQLite database, and how booking opens it.

Booking opens its own short-lived connections (autocommit, ``busy_timeout``)
instead of sharing the worker's connection, so a write can take SQLite's write
lock with ``BEGIN IMMEDIATE`` (:func:`write`). Aird runs several forked workers
on one database file; the lock is what keeps two of them from booking the same
host at overlapping times. A partial unique index on ``(host, starts_at)`` backs
it up for identical starts.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager

#: Booking states that keep a slot: being created, waiting for the guest's
#: email confirmation (until ``hold_until``), or confirmed.
HOLDING = ("holding", "unconfirmed", "confirmed")
STATES = ("holding", "unconfirmed", "confirmed", "cancelled", "expired", "failed")

SCHEMA = """
CREATE TABLE IF NOT EXISTS booking_pages (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    time_zone TEXT NOT NULL,
    weekly TEXT NOT NULL,
    exceptions TEXT NOT NULL DEFAULT '[]',
    require_confirmation INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    calendar_id TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS booking_pages_owner ON booking_pages(owner);

CREATE TABLE IF NOT EXISTS booking_types (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES booking_pages(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    duration INTEGER NOT NULL,
    buffer_before INTEGER NOT NULL DEFAULT 0,
    buffer_after INTEGER NOT NULL DEFAULT 0,
    min_notice INTEGER NOT NULL DEFAULT 240,
    horizon_days INTEGER NOT NULL DEFAULT 60,
    step INTEGER NOT NULL DEFAULT 30,
    daily_cap INTEGER NOT NULL DEFAULT 0,
    location TEXT NOT NULL DEFAULT '{"kind":"meet","detail":""}',
    questions TEXT NOT NULL DEFAULT '[]',
    secret INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(page_id, slug)
);

CREATE TABLE IF NOT EXISTS booking_bookings (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL,
    type_id TEXT NOT NULL,
    host TEXT NOT NULL,
    state TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    block_start TEXT NOT NULL,
    block_end TEXT NOT NULL,
    local_date TEXT NOT NULL,
    hold_until TEXT,
    guest_name TEXT NOT NULL,
    guest_email TEXT NOT NULL,
    guest_time_zone TEXT NOT NULL,
    guest_phone TEXT NOT NULL DEFAULT '',
    answers TEXT NOT NULL DEFAULT '[]',
    page_slug TEXT NOT NULL,
    page_title TEXT NOT NULL,
    type_slug TEXT NOT NULL,
    type_title TEXT NOT NULL,
    duration INTEGER NOT NULL,
    location TEXT NOT NULL,
    host_time_zone TEXT NOT NULL,
    calendar_id TEXT,
    uid TEXT NOT NULL UNIQUE,
    sequence INTEGER NOT NULL DEFAULT 0,
    event_id TEXT,
    event_account TEXT,
    event_removed INTEGER NOT NULL DEFAULT 0,
    meet_id TEXT,
    meet_slug TEXT,
    manage_nonce TEXT NOT NULL,
    confirm_nonce TEXT,
    reschedule_count INTEGER NOT NULL DEFAULT 0,
    reminded_sequence INTEGER,
    reminded_minutes INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    confirmed_at TEXT,
    cancelled_at TEXT,
    cancelled_by TEXT,
    cancel_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS booking_one_per_start
    ON booking_bookings(host, starts_at) WHERE state IN ('holding', 'unconfirmed', 'confirmed');
CREATE INDEX IF NOT EXISTS booking_by_host_time ON booking_bookings(host, block_start, block_end);
CREATE INDEX IF NOT EXISTS booking_by_guest ON booking_bookings(guest_email, state);
CREATE INDEX IF NOT EXISTS booking_by_type_day ON booking_bookings(type_id, local_date);

CREATE TABLE IF NOT EXISTS booking_rate (
    bucket TEXT NOT NULL,
    window_s INTEGER NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY(bucket, window_s, window_start)
);
"""


#: Columns added after a table was first made: (table, column, declaration).
ADDED_COLUMNS = (
    ("booking_bookings", "reminded_sequence", "INTEGER"),
    ("booking_bookings", "reminded_minutes", "INTEGER"),
)


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create booking's tables (``CREATE TABLE IF NOT EXISTS``), and Meet's schedule columns."""
    conn.executescript(SCHEMA)
    for table, column, declaration in ADDED_COLUMNS:
        have = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
        if column not in have:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {declaration}")
    from aird.plugins.collab import meet_db

    meet_db.ensure_schedule_columns(conn)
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
    conn.execute("PRAGMA foreign_keys = ON")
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
    """One write transaction that holds SQLite's write lock from its first statement.

    Checks made inside it (is this time still free?) and the writes that depend
    on them cannot interleave with another worker's: the per-host booking lock.
    """
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")
