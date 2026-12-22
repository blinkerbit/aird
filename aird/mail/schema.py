"""SQLite tables for mailboxes, backup email, and calendar copies."""

from __future__ import annotations

import sqlite3

_SCHEMA = """
CREATE TABLE IF NOT EXISTS mailboxes (
    username TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    stalwart_id TEXT NOT NULL DEFAULT '',
    service_secret TEXT NOT NULL DEFAULT '',
    quota_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS backup_emails (
    username TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    otp_hash TEXT NOT NULL DEFAULT '',
    otp_expires TEXT NOT NULL DEFAULT '',
    otp_sent_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS password_resets (
    username TEXT PRIMARY KEY,
    otp_hash TEXT NOT NULL,
    otp_expires TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    sent_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    title TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    rrule TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    all_day INTEGER NOT NULL DEFAULT 0,
    free INTEGER NOT NULL DEFAULT 0,
    UNIQUE(username, source, source_id)
);
CREATE TABLE IF NOT EXISTS calendar_feeds (
    username TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS calendar_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    label TEXT NOT NULL,
    url TEXT NOT NULL,
    auth_user TEXT NOT NULL DEFAULT '',
    auth_secret TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS library_tags (
    username TEXT NOT NULL,
    item_key TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (username, item_key, tag)
);
CREATE TABLE IF NOT EXISTS shared_mailboxes (
    address TEXT PRIMARY KEY,
    stalwart_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_mailbox_members (
    address TEXT NOT NULL,
    username TEXT NOT NULL,
    added_by TEXT NOT NULL DEFAULT '',
    added_at TEXT NOT NULL,
    PRIMARY KEY (address, username)
);
"""


def ensure_mail_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(_SCHEMA)
    cols = {row[1] for row in conn.execute("PRAGMA table_info(calendar_events)")}
    if "rrule" not in cols:
        conn.execute("ALTER TABLE calendar_events ADD COLUMN rrule TEXT NOT NULL DEFAULT ''")
    # Planner task entries (docs/planner-api.md §5): a whole day (DTSTART;VALUE=DATE), and free (TRANSP:TRANSPARENT).
    for name in ("all_day", "free"):
        if name in cols:
            continue
        try:
            conn.execute(f"ALTER TABLE calendar_events ADD COLUMN {name} INTEGER NOT NULL DEFAULT 0")
        except sqlite3.OperationalError as exc:  # another worker added it first
            if "duplicate column" not in str(exc).lower():
                raise
    conn.commit()
