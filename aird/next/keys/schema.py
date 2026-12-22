"""The keys tables (main database; docs/e2ee-api.md §1.1) and the connection helpers.

Tables as in the contract, plus five this build adds (all additive):

``e2e_space_members``
    (``space``, ``member``): who was in each known space the last time it was
    looked at. It is how a membership change is noticed (the sweep compares it
    with the space kind's resolver) and how "the spaces a person is in" is
    found without asking every section.
``e2e_vault_members``
    (``owner``, ``folder_id``, ``member``): the people an owner shared an
    Encrypted storage folder with; the members of space ``vault:<owner>/<folderId>``.
``e2e_vacuum``
    (``store``, ``marked_at``): databases where readable words were replaced by
    sealed ones since the nightly VACUUM last compacted them
    (:mod:`aird.next.keys.vacuum`).
``e2e_admin_keys``
    (``id``): the server's admin recovery keys (docs/e2ee-admin-recovery.md §5),
    ``{record, sig}`` as sent; at most one row has ``retired_at IS NULL`` (the
    current key). :mod:`aird.next.keys.adminrecovery` reads and writes it.
``e2e_spaces.ready``, ``e2e_vault.parent_id`` and ``e2e_vault.key_sealed``
    Extra columns: whether every member has turned encryption on; the parent
    folder (structure only; names stay in the sealed manifest); the sealed root
    folder key (``vault:root:key`` in the owner's ``self:`` space).

Every ``*_at`` is milliseconds since the epoch.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS e2e_accounts (
    username TEXT PRIMARY KEY,
    state TEXT NOT NULL DEFAULT 'on',
    gen INTEGER NOT NULL DEFAULT 1,
    keyring_json TEXT NOT NULL,
    rotate_needed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS e2e_bundles (
    username TEXT NOT NULL,
    gen INTEGER NOT NULL,
    bundle_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (username, gen)
);
CREATE TABLE IF NOT EXISTS e2e_unlocks (
    username TEXT NOT NULL,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    unlock_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (username, kind, id)
);
CREATE TABLE IF NOT EXISTS e2e_devices (
    username TEXT NOT NULL,
    device_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    record_json TEXT NOT NULL,
    cert_json TEXT,
    wrap_json TEXT,
    name TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'web',
    approved_by TEXT,
    created_at INTEGER NOT NULL,
    approved_at INTEGER,
    last_seen INTEGER,
    last_ip TEXT,
    removed_at INTEGER,
    PRIMARY KEY (username, device_id)
);
CREATE TABLE IF NOT EXISTS e2e_device_sessions (
    session_hash TEXT NOT NULL,
    device_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (session_hash, device_id)
);
CREATE INDEX IF NOT EXISTS idx_e2e_device_sessions_device ON e2e_device_sessions(username, device_id);
CREATE TABLE IF NOT EXISTS e2e_log (
    seq INTEGER PRIMARY KEY,
    username TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    prev TEXT NOT NULL,
    hash TEXT NOT NULL,
    at INTEGER NOT NULL,
    why TEXT
);
CREATE INDEX IF NOT EXISTS idx_e2e_log_user ON e2e_log(username, seq);
CREATE TABLE IF NOT EXISTS e2e_spaces (
    space TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'plain',
    epoch INTEGER NOT NULL DEFAULT 0,
    rotate_needed INTEGER NOT NULL DEFAULT 0,
    ready INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS e2e_space_members (
    space TEXT NOT NULL,
    member TEXT NOT NULL,
    PRIMARY KEY (space, member)
);
CREATE INDEX IF NOT EXISTS idx_e2e_space_members_member ON e2e_space_members(member);
CREATE TABLE IF NOT EXISTS e2e_epochs (
    space TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    record_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (space, epoch)
);
CREATE TABLE IF NOT EXISTS e2e_wraps (
    space TEXT NOT NULL,
    member TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    gen INTEGER NOT NULL,
    wrap_json TEXT NOT NULL,
    by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (space, member)
);
CREATE INDEX IF NOT EXISTS idx_e2e_wraps_member ON e2e_wraps(member);
CREATE TABLE IF NOT EXISTS e2e_grants (
    space TEXT NOT NULL,
    member TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (space, member)
);
CREATE INDEX IF NOT EXISTS idx_e2e_grants_member ON e2e_grants(member);
CREATE TABLE IF NOT EXISTS e2e_migrations (
    username TEXT NOT NULL,
    section TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'todo',
    progress_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (username, section)
);
CREATE TABLE IF NOT EXISTS e2e_config (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS e2e_vault (
    owner TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    rev INTEGER NOT NULL,
    manifest_json TEXT NOT NULL,
    parent_id TEXT,
    key_sealed TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, folder_id)
);
CREATE INDEX IF NOT EXISTS idx_e2e_vault_parent ON e2e_vault(owner, parent_id);
CREATE TABLE IF NOT EXISTS e2e_vault_members (
    owner TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    member TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner, folder_id, member)
);
CREATE INDEX IF NOT EXISTS idx_e2e_vault_members_member ON e2e_vault_members(member);
CREATE TABLE IF NOT EXISTS e2e_vault_shares (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    objects_json TEXT NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL,
    opens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_e2e_vault_shares_owner ON e2e_vault_shares(owner, created_at);
CREATE TABLE IF NOT EXISTS e2e_vacuum (
    store TEXT PRIMARY KEY,
    marked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS e2e_admin_keys (
    id TEXT PRIMARY KEY,
    record_json TEXT NOT NULL,
    sig_json TEXT NOT NULL,
    by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    retired_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_e2e_admin_keys_current ON e2e_admin_keys((retired_at IS NULL)) WHERE retired_at IS NULL;
"""

TABLES = (
    "e2e_accounts", "e2e_bundles", "e2e_unlocks", "e2e_devices", "e2e_device_sessions", "e2e_log",
    "e2e_spaces", "e2e_space_members", "e2e_epochs", "e2e_wraps", "e2e_grants", "e2e_migrations",
    "e2e_config", "e2e_vault", "e2e_vault_members", "e2e_vault_shares", "e2e_vacuum", "e2e_admin_keys",
)

_STATEMENTS = [part.strip() for part in SCHEMA.split(";") if part.strip()]
_ready: set[str] = set()
_ready_lock = threading.Lock()
#: How long a write waits for SQLite's single writer before giving up (ms).
BUSY_TIMEOUT_MS = 10_000


def now_ms() -> int:
    return int(time.time() * 1000)


#: Columns added after a table first shipped (``ALTER TABLE … ADD COLUMN`` when missing).
_ADDED_COLUMNS = (("e2e_log", "why", "TEXT"),)


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create the tables (``execute``, not ``executescript``: a caller's open transaction stays open)."""
    for statement in _STATEMENTS:
        conn.execute(statement)
    for table, column, kind in _ADDED_COLUMNS:
        have = {str(r[1]) for r in conn.execute(f"PRAGMA table_info({table})")}
        if column not in have:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {kind}")
    conn.commit()
    with _ready_lock:
        _ready.add(_db_key(conn))


def _db_key(conn: sqlite3.Connection) -> str:
    try:
        row = conn.execute("PRAGMA database_list").fetchone()
        return str(row[2] or "") or f"memory:{id(conn)}"
    except sqlite3.Error:
        return f"conn:{id(conn)}"


class Rows:
    """The caller's connection, answering rows by column name without changing its ``row_factory``."""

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

    def __getattr__(self, name: str) -> Any:
        return getattr(self.conn, name)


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


def connect() -> sqlite3.Connection | None:
    """A fresh connection to the main database (close it when done), or None without one.

    The same file as ``aird.plugins.collab.schema.collab_conn()`` (``DB_PATH``),
    without the collab schema checks that one runs on every connect. Writes wait
    up to :data:`BUSY_TIMEOUT_MS` for the single writer.
    """
    import aird.constants as constants

    path = getattr(constants, "DB_PATH", None)
    if not path:
        return None
    conn = sqlite3.connect(path, timeout=BUSY_TIMEOUT_MS / 1000, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
    ready(conn)
    return conn


@contextmanager
def write(conn: sqlite3.Connection | Rows) -> Iterator[Rows]:
    """One write transaction: ``BEGIN IMMEDIATE`` … commit, or rollback on error.

    If the caller's connection already has a transaction open (a section calling
    :func:`aird.next.keys.members_changed` inside its own), the work joins it and
    is committed at the end, the way the other ``aird/next`` helpers commit.
    """
    rows = ready(conn)
    raw = rows.conn
    if raw.in_transaction:
        yield rows
        raw.commit()
        return
    raw.execute("BEGIN IMMEDIATE")
    try:
        yield rows
    except BaseException:
        raw.rollback()
        raise
    raw.commit()


def loads(text: Any, default: Any = None) -> Any:
    if text is None or text == "":
        return default
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


def dumps(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


# --------------------------------------------------------------------------- e2e_config

#: Defaults of e2e_config (docs/e2ee-api.md §1.1).
CONFIG_DEFAULTS: dict[str, Any] = {"require": False, "inactive_days": 180}
INACTIVE_DAYS_RANGE = (7, 3650)


def config(conn: sqlite3.Connection | Rows) -> dict[str, Any]:
    """``{require, inactive_days}`` with defaults filled in."""
    rows = ready(conn)
    out = dict(CONFIG_DEFAULTS)
    for row in rows.execute("SELECT key, value_json FROM e2e_config WHERE key IN ('require', 'inactive_days')"):
        value = loads(row["value_json"])
        if row["key"] == "require" and isinstance(value, bool):
            out["require"] = value
        elif row["key"] == "inactive_days" and isinstance(value, int) and not isinstance(value, bool):
            low, high = INACTIVE_DAYS_RANGE
            out["inactive_days"] = max(low, min(high, value))
    return out


def get_value(conn: sqlite3.Connection | Rows, key: str, default: Any = None) -> Any:
    row = ready(conn).execute("SELECT value_json FROM e2e_config WHERE key = ?", (key,)).fetchone()
    return loads(row["value_json"], default) if row is not None else default


def set_value(conn: sqlite3.Connection | Rows, key: str, value: Any) -> None:
    """Store one e2e_config value (commits)."""
    with write(conn) as rows:
        rows.execute(
            "INSERT INTO e2e_config (key, value_json) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            (key, dumps(value)),
        )
