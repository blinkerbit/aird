"""What Aird keeps for "Encrypt my stored mail": the switch per person and their mail keys.

Two tables in the main database, made on first use (additive only):

``mail_e2ee``
    One row per person who ever used the switch: ``state`` (``on``/``off``),
    the fingerprint Stalwart encrypts to while on, the PublicKey object id on
    Stalwart (kept when the switch goes off, so turning it on again reuses
    it), the Stalwart account it was set on, Stalwart's ``keyType`` and
    ``warnings``, and ``existing`` (the person asked for their older mail to
    be encrypted too; the browser does that work).
``mail_e2ee_keys``
    Every mail key the person made, newest last. The private key is only ever
    here **sealed** in the person's ``self:<user>`` space (docs/e2ee-format.md
    §6.1, field ``mail:pgp``): the server can't open it. Keys are kept after
    the switch goes off, because mail already encrypted to them stays
    encrypted and must still open in Aird Mail. The public key and its
    attestation (``{record, sig}``, signed by the person's account keys) are
    what other Aird people's browsers encrypt to.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS mail_e2ee (
    username TEXT PRIMARY KEY,
    state TEXT NOT NULL DEFAULT 'off',
    fingerprint TEXT NOT NULL DEFAULT '',
    stalwart_key_id TEXT NOT NULL DEFAULT '',
    stalwart_key_fp TEXT NOT NULL DEFAULT '',
    account_id TEXT NOT NULL DEFAULT '',
    key_type TEXT NOT NULL DEFAULT '',
    warnings TEXT NOT NULL DEFAULT '[]',
    existing INTEGER NOT NULL DEFAULT 0,
    on_at INTEGER,
    off_at INTEGER,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_e2ee_keys (
    username TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    algo TEXT NOT NULL,
    public_key TEXT NOT NULL,
    sealed_key TEXT NOT NULL,
    attest_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    PRIMARY KEY (username, fingerprint)
);
"""

#: Keys one person may keep (each switch-on after a reset of their account keys adds one).
MAX_KEYS = 20

_ready: set[str] = set()
_ready_lock = threading.Lock()


def now_ms() -> int:
    return int(time.time() * 1000)


def _db_key(conn: sqlite3.Connection) -> str:
    try:
        row = conn.execute("PRAGMA database_list").fetchone()
        return str(row[2] or "") or f"memory:{id(conn)}"
    except sqlite3.Error:
        return f"conn:{id(conn)}"


def ready(conn: sqlite3.Connection) -> sqlite3.Connection:
    """*conn* with the tables made (once per database file and process)."""
    key = _db_key(conn)
    if key not in _ready:
        with _ready_lock:
            if key not in _ready:
                conn.executescript(SCHEMA)
                conn.commit()
                _ready.add(key)
    return conn


def forget_ready() -> None:
    """Tests: make the tables again on the next connection."""
    with _ready_lock:
        _ready.clear()


def _cell(row: Any, name: str, index: int) -> Any:
    try:
        return row[name]
    except (IndexError, KeyError, TypeError):
        return row[index]


_SWITCH = ("username", "state", "fingerprint", "stalwart_key_id", "stalwart_key_fp", "account_id", "key_type",
           "warnings", "existing", "on_at", "off_at", "updated_at")


def switch(conn: sqlite3.Connection, username: str) -> dict[str, Any]:
    """The person's switch row, or the defaults (off, nothing set) when they never used it."""
    row = ready(conn).execute(
        f"SELECT {', '.join(_SWITCH)} FROM mail_e2ee WHERE username = ?", (username,)  # noqa: S608 - fixed names
    ).fetchone()
    if row is None:
        return {"username": username, "state": "off", "fingerprint": "", "stalwart_key_id": "", "stalwart_key_fp": "",
                "account_id": "", "key_type": "", "warnings": [], "existing": False, "on_at": None, "off_at": None,
                "updated_at": None}
    out = {name: _cell(row, name, index) for index, name in enumerate(_SWITCH)}
    try:
        warnings = json.loads(out["warnings"] or "[]")
    except ValueError:
        warnings = []
    out["warnings"] = [str(w) for w in warnings] if isinstance(warnings, list) else []
    out["existing"] = bool(out["existing"])
    return out


def save_switch(conn: sqlite3.Connection, username: str, **fields: Any) -> dict[str, Any]:
    """Change some of the switch's columns (the row is made when missing)."""
    current = switch(conn, username)
    current.update(fields)
    current["updated_at"] = now_ms()
    warnings = json.dumps(list(current.get("warnings") or []), separators=(",", ":"))
    conn.execute(
        "INSERT INTO mail_e2ee (username, state, fingerprint, stalwart_key_id, stalwart_key_fp, account_id, key_type, "
        "warnings, existing, on_at, off_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT(username) DO UPDATE SET state = excluded.state, fingerprint = excluded.fingerprint, "
        "stalwart_key_id = excluded.stalwart_key_id, stalwart_key_fp = excluded.stalwart_key_fp, "
        "account_id = excluded.account_id, key_type = excluded.key_type, warnings = excluded.warnings, "
        "existing = excluded.existing, on_at = excluded.on_at, off_at = excluded.off_at, updated_at = excluded.updated_at",
        (username, current["state"], current["fingerprint"], current["stalwart_key_id"], current["stalwart_key_fp"],
         current["account_id"], current["key_type"], warnings, 1 if current["existing"] else 0, current["on_at"],
         current["off_at"], current["updated_at"]),
    )
    conn.commit()
    return switch(conn, username)


def keys(conn: sqlite3.Connection, username: str) -> list[dict[str, Any]]:
    """The person's mail keys, oldest first."""
    rows = ready(conn).execute(
        "SELECT fingerprint, algo, public_key, sealed_key, attest_json, created_at, used_at FROM mail_e2ee_keys "
        "WHERE username = ? ORDER BY created_at, fingerprint",
        (username,),
    ).fetchall()
    return [_key(row) for row in rows]


def key(conn: sqlite3.Connection, username: str, fingerprint: str) -> dict[str, Any] | None:
    row = ready(conn).execute(
        "SELECT fingerprint, algo, public_key, sealed_key, attest_json, created_at, used_at FROM mail_e2ee_keys "
        "WHERE username = ? AND fingerprint = ?",
        (username, fingerprint),
    ).fetchone()
    return _key(row) if row is not None else None


def _key(row: Any) -> dict[str, Any]:
    try:
        attest = json.loads(_cell(row, "attest_json", 4) or "{}")
    except ValueError:
        attest = {}
    return {
        "fingerprint": str(_cell(row, "fingerprint", 0)),
        "algo": str(_cell(row, "algo", 1)),
        "public_key": str(_cell(row, "public_key", 2)),
        "sealed_key": str(_cell(row, "sealed_key", 3)),
        "attest": attest if isinstance(attest, dict) else {},
        "created_at": int(_cell(row, "created_at", 5) or 0),
        "used_at": _cell(row, "used_at", 6),
    }


def add_key(conn: sqlite3.Connection, username: str, *, fingerprint: str, algo: str, public_key: str, sealed_key: str,
            attest: dict[str, Any]) -> dict[str, Any]:
    """Keep a new mail key (the same fingerprint again replaces its row)."""
    ready(conn).execute(
        "INSERT INTO mail_e2ee_keys (username, fingerprint, algo, public_key, sealed_key, attest_json, created_at) "
        "VALUES (?,?,?,?,?,?,?) ON CONFLICT(username, fingerprint) DO UPDATE SET algo = excluded.algo, "
        "public_key = excluded.public_key, sealed_key = excluded.sealed_key, attest_json = excluded.attest_json",
        (username, fingerprint, algo, public_key, sealed_key, json.dumps(attest, separators=(",", ":")), now_ms()),
    )
    conn.commit()
    return key(conn, username, fingerprint) or {}


def mark_used(conn: sqlite3.Connection, username: str, fingerprint: str) -> None:
    """Stalwart encrypts to this key now: it must be kept for good."""
    ready(conn).execute(
        "UPDATE mail_e2ee_keys SET used_at = COALESCE(used_at, ?) WHERE username = ? AND fingerprint = ?",
        (now_ms(), username, fingerprint),
    )
    conn.commit()


def drop_unused_key(conn: sqlite3.Connection, username: str, fingerprint: str) -> None:
    """Forget a key Stalwart refused, unless mail was ever encrypted to it."""
    ready(conn).execute(
        "DELETE FROM mail_e2ee_keys WHERE username = ? AND fingerprint = ? AND used_at IS NULL", (username, fingerprint)
    )
    conn.commit()


def count_keys(conn: sqlite3.Connection, username: str) -> int:
    row = ready(conn).execute("SELECT COUNT(*) FROM mail_e2ee_keys WHERE username = ?", (username,)).fetchone()
    return int(row[0] if row else 0)


def mailbox(conn: sqlite3.Connection, username: str) -> dict[str, str] | None:
    """The person's own mailbox (address and Stalwart account id); never the service password."""
    from aird.mail.schema import ensure_mail_schema

    ensure_mail_schema(conn)
    row = conn.execute("SELECT address, stalwart_id FROM mailboxes WHERE username = ?", (username,)).fetchone()
    if row is None or not _cell(row, "stalwart_id", 1) or not _cell(row, "address", 0):
        return None
    return {"address": str(_cell(row, "address", 0)), "account_id": str(_cell(row, "stalwart_id", 1))}


def owners_of(conn: sqlite3.Connection, addresses: list[str]) -> dict[str, str]:
    """Address (lower case) -> username, for the personal mailboxes among *addresses*."""
    from aird.mail.schema import ensure_mail_schema

    ensure_mail_schema(conn)
    wanted = sorted({a.strip().lower() for a in addresses if a and "@" in a})
    out: dict[str, str] = {}
    for start in range(0, len(wanted), 200):
        chunk = wanted[start:start + 200]
        marks = ",".join("?" for _ in chunk)
        for row in conn.execute(
            f"SELECT username, lower(address) FROM mailboxes WHERE lower(address) IN ({marks})",  # noqa: S608
            chunk,
        ):
            out[str(row[1])] = str(row[0])
    return out


def published(conn: sqlite3.Connection, usernames: list[str]) -> dict[str, dict[str, Any]]:
    """username -> their current key, for those of *usernames* whose switch is on."""
    out: dict[str, dict[str, Any]] = {}
    ready(conn)
    for name in sorted(set(usernames)):
        row = switch(conn, name)
        if row["state"] != "on" or not row["fingerprint"]:
            continue
        found = key(conn, name, row["fingerprint"])
        if found is not None:
            out[name] = found
    return out
