"""Nomination queue. Only an admin send creates an Authentik invitation."""

from __future__ import annotations

import re
import sqlite3
from datetime import datetime, timedelta, timezone

from aird.email.resolve import looks_like_email

PENDING_CAP = 5
INVITE_HOURS = 72
USERNAME_RE = re.compile(r"^[a-zA-Z0-9_-]{3,50}$")
OPEN_STATUSES = ("pending", "sending", "sent", "opened", "otp_ok")


def normalize_email(value: str) -> str:
    return (value or "").strip().lower()


def valid_username(value: str) -> bool:
    return bool(USERNAME_RE.fullmatch(value or ""))


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.isoformat()


def _row(row) -> dict:
    return {
        "id": row[0],
        "email": row[1],
        "authentik_username": row[2] or "",
        "authentik_invite_id": row[3] or "",
        "status": row[4],
        "nominated_by": row[5] or "",
        "expires_at": row[6] or "",
        "created_at": row[7],
        "updated_at": row[8],
    }


def expire_old(conn: sqlite3.Connection, *, now: datetime | None = None) -> None:
    stamp = _iso(now or _now())
    with conn:
        conn.execute(
            "UPDATE invites SET status = 'expired', updated_at = ? "
            "WHERE status = 'sent' AND expires_at IS NOT NULL AND expires_at < ?",
            (stamp, stamp),
        )


def email_in_use(conn: sqlite3.Connection, email: str, *, except_user_id: int | None = None) -> bool:
    address = normalize_email(email)
    if not address:
        return False
    sql = "SELECT id FROM users WHERE email = ?"
    params: list = [address]
    if except_user_id is not None:
        sql += " AND id != ?"
        params.append(except_user_id)
    if conn.execute(sql, params).fetchone():
        return True
    return (
        conn.execute(
            "SELECT id FROM invites WHERE email = ? AND status IN ('pending', 'sending', 'sent')",
            (address,),
        ).fetchone()
        is not None
    )


def username_taken(conn: sqlite3.Connection, username: str) -> bool:
    if not username:
        return False
    return (
        conn.execute(
            "SELECT 1 FROM users WHERE username = ? COLLATE NOCASE",
            (username,),
        ).fetchone()
        is not None
    )


def nominate(conn: sqlite3.Connection, email: str, nominated_by: str) -> str | None:
    """Insert a pending row. Return an error string, or None on success."""
    address = normalize_email(email)
    if not looks_like_email(address) or any(ch in (email or "") for ch in "\r\n"):
        return "Enter one valid email address"
    if email_in_use(conn, address):
        return "That email is already invited or already has an account"
    pending = conn.execute(
        "SELECT COUNT(*) FROM invites WHERE nominated_by = ? AND status = 'pending'",
        (nominated_by,),
    ).fetchone()
    if pending and int(pending[0]) >= PENDING_CAP:
        return "You already have several nominations waiting for an admin"
    stamp = _iso(_now())
    try:
        with conn:
            conn.execute(
                "INSERT INTO invites (email, status, nominated_by, created_at, updated_at) "
                "VALUES (?, 'pending', ?, ?, ?)",
                (address, nominated_by, stamp, stamp),
            )
    except sqlite3.IntegrityError:
        return "That email is already invited or already has an account"
    return None


def list_invites(conn: sqlite3.Connection) -> list[dict]:
    expire_old(conn)
    rows = conn.execute(
        "SELECT id, email, authentik_username, authentik_invite_id, status, "
        "nominated_by, expires_at, created_at, updated_at FROM invites "
        "ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'sending' THEN 1 "
        "WHEN 'sent' THEN 2 ELSE 3 END, id DESC"
    ).fetchall()
    return [_row(row) for row in rows]


def get_invite(conn: sqlite3.Connection, invite_id: int) -> dict | None:
    row = conn.execute(
        "SELECT id, email, authentik_username, authentik_invite_id, status, "
        "nominated_by, expires_at, created_at, updated_at FROM invites WHERE id = ?",
        (invite_id,),
    ).fetchone()
    return _row(row) if row else None


def claim_pending(
    conn: sqlite3.Connection, invite_id: int, *, estate: bool = False
) -> dict | None:
    """Take a nomination for sending. ``estate`` gives it the full account."""
    stamp = _iso(_now())
    with conn:
        cur = conn.execute(
            "UPDATE invites SET status = 'sending', updated_at = ?, estate = ? "
            "WHERE id = ? AND status = 'pending'",
            (stamp, 1 if estate else 0, invite_id),
        )
        if cur.rowcount != 1:
            return None
    return get_invite(conn, invite_id)


def insert_direct(
    conn: sqlite3.Connection, email: str, admin: str, *, estate: bool = False
) -> dict | None:
    """Create a sending row for an admin invite. None when the address is taken.

    ``estate`` asks for the full account on enrollment: storage quota and mailbox.
    """
    address = normalize_email(email)
    if not looks_like_email(address):
        return None
    if email_in_use(conn, address):
        return None
    stamp = _iso(_now())
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO invites (email, status, nominated_by, created_at, updated_at, "
                "delivery, estate) VALUES (?, 'sending', ?, ?, ?, 'authentik', ?)",
                (address, admin, stamp, stamp, 1 if estate else 0),
            )
            invite_id = int(cur.lastrowid)
    except sqlite3.IntegrityError:
        return None
    return get_invite(conn, invite_id)


def invite_is_estate(conn: sqlite3.Connection, invite_id: int) -> bool:
    """True when the invite asked for storage and a mailbox."""
    try:
        row = conn.execute("SELECT estate FROM invites WHERE id = ?", (invite_id,)).fetchone()
    except sqlite3.Error:
        return False
    return bool(row and row[0])


def mark_sent(
    conn: sqlite3.Connection,
    invite_id: int,
    authentik_invite_id: str,
    *,
    now: datetime | None = None,
) -> None:
    moment = now or _now()
    with conn:
        conn.execute(
            "UPDATE invites SET status = 'sent', authentik_invite_id = ?, "
            "expires_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'",
            (
                authentik_invite_id,
                _iso(moment + timedelta(hours=INVITE_HOURS)),
                _iso(moment),
                invite_id,
            ),
        )


def mark_pending(conn: sqlite3.Connection, invite_id: int) -> None:
    stamp = _iso(_now())
    with conn:
        conn.execute(
            "UPDATE invites SET status = 'pending', updated_at = ? "
            "WHERE id = ? AND status = 'sending'",
            (stamp, invite_id),
        )


def reject_pending(conn: sqlite3.Connection, invite_id: int) -> bool:
    stamp = _iso(_now())
    with conn:
        cur = conn.execute(
            "UPDATE invites SET status = 'rejected', updated_at = ? "
            "WHERE id = ? AND status = 'pending'",
            (stamp, invite_id),
        )
        return cur.rowcount == 1


def sent_invite_for_email(conn: sqlite3.Connection, email: str) -> dict | None:
    expire_old(conn)
    address = normalize_email(email)
    row = conn.execute(
        "SELECT id, email, authentik_username, authentik_invite_id, status, "
        "nominated_by, expires_at, created_at, updated_at FROM invites "
        "WHERE email = ? AND status = 'sent'",
        (address,),
    ).fetchone()
    return _row(row) if row else None


def claim_enrolled(conn: sqlite3.Connection, invite_id: int, authentik_username: str) -> bool:
    stamp = _iso(_now())
    with conn:
        cur = conn.execute(
            "UPDATE invites SET status = 'enrolled', authentik_username = ?, updated_at = ? "
            "WHERE id = ? AND status = 'sent'",
            (authentik_username, stamp, invite_id),
        )
        return cur.rowcount == 1


def revert_enrolled(conn: sqlite3.Connection, invite_id: int, authentik_username: str) -> None:
    stamp = _iso(_now())
    with conn:
        conn.execute(
            "UPDATE invites SET status = 'sent', authentik_username = '', updated_at = ? "
            "WHERE id = ? AND status = 'enrolled' AND authentik_username = ?",
            (stamp, invite_id, authentik_username),
        )


# Invites from the retired AIRD-hosted sign-up page can be sent again as
# Authentik invitations.
RESENDABLE_STATUSES = frozenset({"sent", "expired", "opened", "otp_ok"})


def prepare_resend(conn: sqlite3.Connection, invite_id: int) -> dict | None:
    """Move a sent or expired invite back to sending. None if it cannot be resent."""
    current = get_invite(conn, invite_id)
    if current is None or current["status"] not in RESENDABLE_STATUSES:
        return None
    if email_on_user(conn, current["email"]):
        return None
    stamp = _iso(_now())
    with conn:
        cur = conn.execute(
            "UPDATE invites SET status = 'sending', delivery = 'authentik', "
            "invite_token_hash = '', updated_at = ? "
            "WHERE id = ? AND status = ?",
            (stamp, invite_id, current["status"]),
        )
        if cur.rowcount != 1:
            return None
    return get_invite(conn, invite_id)


def email_on_user(conn: sqlite3.Connection, email: str) -> bool:
    address = normalize_email(email)
    if not address:
        return False
    return conn.execute("SELECT 1 FROM users WHERE email = ?", (address,)).fetchone() is not None


def set_user_email(conn: sqlite3.Connection, user_id: int, email: str) -> None:
    address = normalize_email(email)
    if not looks_like_email(address):
        raise ValueError("Enter one valid email address")
    if email_on_user(conn, address):
        owner = conn.execute("SELECT id FROM users WHERE email = ?", (address,)).fetchone()
        if owner and int(owner[0]) != int(user_id):
            raise ValueError("Email already used")
    with conn:
        conn.execute("UPDATE users SET email = ? WHERE id = ?", (address, user_id))


def get_user_email(conn: sqlite3.Connection, username: str) -> str:
    if conn is None or not username:
        return ""
    raw = getattr(conn, "_conn", conn)
    if not isinstance(raw, sqlite3.Connection):
        return ""
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
    except sqlite3.Error:
        return ""
    if "email" not in cols:
        return ""
    try:
        row = conn.execute(
            "SELECT email FROM users WHERE username = ?",
            (username,),
        ).fetchone()
    except sqlite3.Error:
        return ""
    if not row or not isinstance(row[0], str):
        return ""
    return row[0]
