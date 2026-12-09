"""AirD-hosted invite links (single-use token, OTP, estate provisioning)."""

from __future__ import annotations

import hashlib
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone

from aird.db.invites import (
    INVITE_HOURS,
    _iso,
    _now,
    _row,
    email_in_use,
    get_invite,
    normalize_email,
)
from aird.email.resolve import looks_like_email
from aird.mail.otp import expires_at, hash_code, stamp, too_soon

AIRD_OPEN_STATUSES = ("sending", "sent", "opened", "otp_ok")
MAX_OTP_SENDS = 5


def hash_invite_token(token: str) -> str:
    return hashlib.sha256((token or "").encode("utf-8")).hexdigest()


def new_invite_token() -> str:
    return secrets.token_urlsafe(32)


def _expire_aird(conn: sqlite3.Connection) -> None:
    moment = _iso(_now())
    with conn:
        conn.execute(
            "UPDATE invites SET status = 'expired', updated_at = ? "
            "WHERE delivery = 'aird' AND status IN ('sent', 'opened', 'otp_ok') "
            "AND expires_at IS NOT NULL AND expires_at < ?",
            (moment, moment),
        )


def _select_cols() -> str:
    return (
        "SELECT id, email, authentik_username, authentik_invite_id, status, "
        "nominated_by, expires_at, created_at, updated_at, "
        "delivery, estate, invite_token_hash, opened_at, otp_verified_at, "
        "otp_hash, otp_expires, otp_sent_at, otp_attempts, otp_send_count FROM invites "
    )


def _row_aird(row) -> dict:
    base = _row(row[:9])
    if len(row) >= 19:
        base.update(
            {
                "delivery": row[9] or "authentik",
                "estate": bool(row[10]),
                "invite_token_hash": row[11] or "",
                "opened_at": row[12] or "",
                "otp_verified_at": row[13] or "",
                "otp_hash": row[14] or "",
                "otp_expires": row[15] or "",
                "otp_sent_at": row[16] or "",
                "otp_attempts": int(row[17] or 0),
                "otp_send_count": int(row[18] or 0),
            }
        )
    else:
        base.update(
            {
                "delivery": "authentik",
                "estate": False,
                "invite_token_hash": "",
                "opened_at": "",
                "otp_verified_at": "",
                "otp_hash": "",
                "otp_expires": "",
                "otp_sent_at": "",
                "otp_attempts": 0,
                "otp_send_count": 0,
            }
        )
    return base


def list_aird_invites(conn: sqlite3.Connection) -> list[dict]:
    _expire_aird(conn)
    rows = conn.execute(
        # All invites, whichever way they were delivered.
        _select_cols()
        + "ORDER BY id DESC LIMIT 200"
    ).fetchall()
    return [_row_aird(row) for row in rows]


def insert_aird_invite(
    conn: sqlite3.Connection,
    email: str,
    admin: str,
    *,
    estate: bool,
) -> dict | None:
    address = normalize_email(email)
    if not looks_like_email(address):
        return None
    if email_in_use(conn, address):
        return None
    token = new_invite_token()
    token_hash = hash_invite_token(token)
    moment = _now()
    expires = moment + timedelta(hours=INVITE_HOURS)
    stamp_now = _iso(moment)
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO invites ("
                "email, status, nominated_by, created_at, updated_at, "
                "delivery, estate, invite_token_hash, expires_at"
                ") VALUES (?, 'sent', ?, ?, ?, 'aird', ?, ?, ?)",
                (
                    address,
                    admin,
                    stamp_now,
                    stamp_now,
                    1 if estate else 0,
                    token_hash,
                    _iso(expires),
                ),
            )
            invite_id = int(cur.lastrowid)
    except sqlite3.IntegrityError:
        return None
    row = get_aird_invite(conn, invite_id)
    if row:
        row["_plain_token"] = token
    return row


def get_aird_invite(conn: sqlite3.Connection, invite_id: int) -> dict | None:
    row = conn.execute(
        _select_cols() + "WHERE id = ? AND delivery = 'aird'",
        (invite_id,),
    ).fetchone()
    return _row_aird(row) if row else None


def get_invite_by_token(conn: sqlite3.Connection, token: str) -> dict | None:
    _expire_aird(conn)
    digest = hash_invite_token(token)
    row = conn.execute(
        _select_cols()
        + "WHERE delivery = 'aird' AND invite_token_hash = ? "
        "AND status IN ('sent', 'opened', 'otp_ok')",
        (digest,),
    ).fetchone()
    return _row_aird(row) if row else None


def mark_opened(conn: sqlite3.Connection, invite_id: int) -> None:
    moment = _iso(_now())
    with conn:
        conn.execute(
            "UPDATE invites SET status = 'opened', opened_at = COALESCE(opened_at, ?), "
            "updated_at = ? WHERE id = ? AND delivery = 'aird' AND status = 'sent'",
            (moment, moment, invite_id),
        )


def otp_context(invite: dict) -> str:
    return f"invite-{invite['id']}"


def store_otp(conn: sqlite3.Connection, invite_id: int, code: str) -> None:
    key = otp_context({"id": invite_id})
    sent = stamp()
    with conn:
        conn.execute(
            "UPDATE invites SET otp_hash = ?, otp_expires = ?, otp_sent_at = ?, "
            "otp_attempts = 0, otp_send_count = otp_send_count + 1, updated_at = ? "
            "WHERE id = ? AND delivery = 'aird'",
            (hash_code(key, code), expires_at(), sent, sent, invite_id),
        )


def otp_resend_allowed(invite: dict) -> str | None:
    if int(invite.get("otp_send_count") or 0) >= MAX_OTP_SENDS:
        return "Too many code requests for this invite"
    if too_soon(str(invite.get("otp_sent_at") or "")):
        return "Wait a minute before requesting another code"
    return None


def mark_otp_verified(conn: sqlite3.Connection, invite_id: int) -> bool:
    moment = _iso(_now())
    with conn:
        cur = conn.execute(
            "UPDATE invites SET status = 'otp_ok', otp_verified_at = ?, "
            "otp_hash = '', otp_expires = '', updated_at = ? "
            "WHERE id = ? AND delivery = 'aird' AND status IN ('sent', 'opened')",
            (moment, moment, invite_id),
        )
        return cur.rowcount == 1


def bump_otp_attempt(conn: sqlite3.Connection, invite_id: int) -> int:
    with conn:
        conn.execute(
            "UPDATE invites SET otp_attempts = otp_attempts + 1, updated_at = ? "
            "WHERE id = ?",
            (_iso(_now()), invite_id),
        )
    row = get_aird_invite(conn, invite_id)
    return int(row["otp_attempts"]) if row else MAX_OTP_SENDS


def rotate_token(conn: sqlite3.Connection, invite_id: int) -> str | None:
    invite = get_aird_invite(conn, invite_id)
    if invite is None or invite["status"] not in {"sent", "opened", "expired"}:
        return None
    if email_in_use(conn, invite["email"]):
        return None
    token = new_invite_token()
    digest = hash_invite_token(token)
    moment = _now()
    expires = moment + timedelta(hours=INVITE_HOURS)
    with conn:
        cur = conn.execute(
            "UPDATE invites SET invite_token_hash = ?, status = 'sent', "
            "opened_at = NULL, otp_verified_at = NULL, otp_hash = '', otp_expires = '', "
            "otp_sent_at = '', otp_attempts = 0, otp_send_count = 0, "
            "expires_at = ?, authentik_username = '', updated_at = ? "
            "WHERE id = ? AND delivery = 'aird'",
            (digest, _iso(expires), _iso(moment), invite_id),
        )
        if cur.rowcount != 1:
            return None
    return token


def finish_enrolled(conn: sqlite3.Connection, invite_id: int, username: str) -> bool:
    with conn:
        cur = conn.execute(
            "UPDATE invites SET status = 'enrolled', authentik_username = ?, "
            "invite_token_hash = '', updated_at = ? "
            "WHERE id = ? AND delivery = 'aird' AND status = 'otp_ok'",
            (username, _iso(_now()), invite_id),
        )
        return cur.rowcount == 1