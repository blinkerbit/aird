"""Which Stalwart accounts each person reaches, and which blobs they uploaded.

Stalwart's own permissions decide reachability (shared mailboxes appear as
extra accounts in the person's session). The gateway records the list each time
it reads a session, so any worker can authorise a live topic such as
``mail:<accountId>`` without asking Stalwart.
"""

from __future__ import annotations

import sqlite3
import time
from collections.abc import Iterable, Mapping
from typing import Any

from aird.next.mail import db as mail_db

MAIL = "urn:ietf:params:jmap:mail"
BLOB_TTL_S = 7 * 86400


def remember(conn: sqlite3.Connection | None, username: str, session: Mapping[str, Any]) -> list[str]:
    """Store the accounts in *session* for *username*; returns their ids."""
    accounts = session.get("accounts") or {}
    primary = str((session.get("primaryAccounts") or {}).get(MAIL) or "")
    ids = [str(a) for a in accounts]
    if conn is None or not username:
        return ids
    mail_db.ready(conn)
    now = time.time()
    for account_id, info in accounts.items():
        info = info if isinstance(info, Mapping) else {}
        conn.execute(
            "INSERT INTO mail_accounts (username, account_id, name, is_personal, is_primary, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(username, account_id) DO UPDATE SET "
            "name = excluded.name, is_personal = excluded.is_personal, is_primary = excluded.is_primary, "
            "updated_at = excluded.updated_at",
            (username, str(account_id), str(info.get("name") or "")[:320], int(bool(info.get("isPersonal"))),
             int(str(account_id) == primary), now),
        )
    if ids:
        marks = ",".join("?" for _ in ids)
        conn.execute(f"DELETE FROM mail_accounts WHERE username = ? AND account_id NOT IN ({marks})", (username, *ids))
    else:
        conn.execute("DELETE FROM mail_accounts WHERE username = ?", (username,))
    conn.commit()
    return ids


def reachable(conn: sqlite3.Connection | None, username: str) -> list[dict[str, Any]]:
    if conn is None or not username:
        return []
    mail_db.ready(conn)
    rows = conn.execute(
        "SELECT account_id, name, is_personal, is_primary FROM mail_accounts WHERE username = ? "
        "ORDER BY is_primary DESC, account_id",
        (username,),
    ).fetchall()
    return [{"accountId": r[0], "name": r[1], "isPersonal": bool(r[2]), "isPrimary": bool(r[3])} for r in rows]


def can_reach(conn: sqlite3.Connection | None, username: str, account_id: str) -> bool:
    if conn is None or not username or not account_id:
        return False
    mail_db.ready(conn)
    row = conn.execute(
        "SELECT 1 FROM mail_accounts WHERE username = ? AND account_id = ?", (username, account_id)
    ).fetchone()
    return row is not None


def primary(conn: sqlite3.Connection | None, username: str) -> str:
    for item in reachable(conn, username):
        if item["isPrimary"]:
            return str(item["accountId"])
    return ""


def record_blobs(conn: sqlite3.Connection | None, username: str, account_id: str, blob_ids: Iterable[str]) -> None:
    if conn is None:
        return
    mail_db.ready(conn)
    now = time.time()
    for blob_id in blob_ids:
        if isinstance(blob_id, str) and blob_id:
            conn.execute(
                "INSERT INTO mail_gateway_blobs (username, blob_id, account_id, created_at) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(username, blob_id) DO UPDATE SET created_at = excluded.created_at",
                (username, blob_id[:255], (account_id or "")[:255], now),
            )
    conn.execute("DELETE FROM mail_gateway_blobs WHERE created_at < ?", (now - BLOB_TTL_S,))
    conn.commit()


def owns_blob(conn: sqlite3.Connection | None, username: str, blob_id: str) -> bool:
    if conn is None or not blob_id:
        return False
    mail_db.ready(conn)
    row = conn.execute(
        "SELECT 1 FROM mail_gateway_blobs WHERE username = ? AND blob_id = ? AND created_at >= ?",
        (username, blob_id, time.time() - BLOB_TTL_S),
    ).fetchone()
    return row is not None
