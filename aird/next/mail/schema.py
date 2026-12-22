"""Tables of the mail server side. Additive only: ``CREATE … IF NOT EXISTS``."""

from __future__ import annotations

import sqlite3

SCHEMA = """
CREATE TABLE IF NOT EXISTS mail_gateway_blobs (
    username TEXT NOT NULL,
    blob_id TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    PRIMARY KEY (username, blob_id)
);
CREATE TABLE IF NOT EXISTS mail_accounts (
    username TEXT NOT NULL,
    account_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    is_personal INTEGER NOT NULL DEFAULT 0,
    is_primary INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL,
    PRIMARY KEY (username, account_id)
);
CREATE TABLE IF NOT EXISTS mail_live_state (
    username TEXT NOT NULL,
    account_id TEXT NOT NULL,
    states TEXT NOT NULL DEFAULT '{}',
    updated_at REAL NOT NULL,
    PRIMARY KEY (username, account_id)
);
CREATE TABLE IF NOT EXISTS mail_cred_flags (
    username TEXT PRIMARY KEY,
    secret_fp TEXT NOT NULL,
    reason TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    flagged_at REAL NOT NULL,
    recovered_at REAL
);
CREATE TABLE IF NOT EXISTS mail_cred_locks (
    username TEXT PRIMARY KEY,
    at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at REAL NOT NULL,
    source TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_mail_events_at ON mail_events(at);
CREATE TABLE IF NOT EXISTS mail_attached_files (
    username TEXT NOT NULL,
    account_id TEXT NOT NULL,
    blob_id TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (username, blob_id)
);
CREATE INDEX IF NOT EXISTS idx_mail_attached_files_user ON mail_attached_files(username, account_id, created_at);
CREATE TABLE IF NOT EXISTS mail_status (
    name TEXT PRIMARY KEY,
    snapshot TEXT NOT NULL,
    updated_at REAL NOT NULL
);
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()
