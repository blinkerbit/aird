"""Persistence for mailboxes, backup addresses, and calendar copies."""

from __future__ import annotations

import secrets
import sqlite3
from datetime import datetime, timezone

from aird.mail.otp import MAX_ATTEMPTS, codes_match, expired, hash_code, too_soon
from aird.mail.schema import ensure_mail_schema
from aird.mail.secretbox import open_secret, seal
from aird.mail.settings import MAIL_QUOTA_BYTES


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _cell(row, key: str, index: int = 0):
    if row is None:
        return None
    try:
        return row[key]
    except Exception:
        try:
            return row[index]
        except Exception:
            return None


def save_mailbox(
    conn: sqlite3.Connection,
    username: str,
    address: str,
    stalwart_id: str,
    service_secret: str = "",
) -> None:
    ensure_mail_schema(conn)
    conn.execute(
        "INSERT INTO mailboxes (username, address, stalwart_id, service_secret, quota_bytes, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(username) DO UPDATE SET address = excluded.address, "
        "stalwart_id = excluded.stalwart_id, "
        "service_secret = CASE WHEN excluded.service_secret = '' THEN service_secret ELSE excluded.service_secret END, "
        "quota_bytes = excluded.quota_bytes",
        (
            username,
            address,
            stalwart_id,
            seal(service_secret) if service_secret else "",
            MAIL_QUOTA_BYTES,
            _now(),
        ),
    )
    conn.commit()


def _mailbox(row) -> dict:
    return {
        "username": _cell(row, "username", 0),
        "address": _cell(row, "address", 1),
        "stalwart_id": _cell(row, "stalwart_id", 2) or "",
        "service_secret": open_secret(_cell(row, "service_secret", 3) or ""),
        "quota_bytes": int(_cell(row, "quota_bytes", 4) or MAIL_QUOTA_BYTES),
    }


def mailbox_row(conn: sqlite3.Connection, username: str) -> dict | None:
    ensure_mail_schema(conn)
    row = conn.execute(
        "SELECT username, address, stalwart_id, service_secret, quota_bytes FROM mailboxes WHERE username = ?",
        (username,),
    ).fetchone()
    if not row:
        return None
    return _mailbox(row)


def list_mailboxes(conn: sqlite3.Connection) -> list[dict]:
    ensure_mail_schema(conn)
    rows = conn.execute(
        "SELECT username, address, stalwart_id, service_secret, quota_bytes FROM mailboxes ORDER BY username"
    ).fetchall()
    return [_mailbox(row) for row in rows]


def delete_mailbox(conn: sqlite3.Connection, username: str) -> None:
    ensure_mail_schema(conn)
    conn.execute("DELETE FROM mailboxes WHERE username = ?", (username,))
    conn.execute("DELETE FROM backup_emails WHERE username = ?", (username,))
    conn.execute("DELETE FROM password_resets WHERE username = ?", (username,))
    conn.execute("DELETE FROM calendar_events WHERE username = ?", (username,))
    conn.execute("DELETE FROM calendar_feeds WHERE username = ?", (username,))
    conn.execute("DELETE FROM calendar_connections WHERE username = ?", (username,))
    conn.commit()


def save_backup_challenge(conn: sqlite3.Connection, username: str, email: str, code: str) -> None:
    ensure_mail_schema(conn)
    now = _now()
    from aird.mail.otp import expires_at

    conn.execute(
        "INSERT INTO backup_emails (username, email, verified, otp_hash, otp_expires, otp_sent_at, updated_at) "
        "VALUES (?, ?, 0, ?, ?, ?, ?) "
        "ON CONFLICT(username) DO UPDATE SET email = excluded.email, verified = 0, "
        "otp_hash = excluded.otp_hash, otp_expires = excluded.otp_expires, "
        "otp_sent_at = excluded.otp_sent_at, updated_at = excluded.updated_at",
        (username, email, hash_code(username, code), expires_at(), now, now),
    )
    conn.commit()


def backup_row(conn: sqlite3.Connection, username: str) -> dict | None:
    ensure_mail_schema(conn)
    row = conn.execute(
        "SELECT email, verified, otp_hash, otp_expires, otp_sent_at FROM backup_emails WHERE username = ?",
        (username,),
    ).fetchone()
    if not row:
        return None
    return {
        "email": _cell(row, "email", 0) or "",
        "verified": bool(_cell(row, "verified", 1)),
        "otp_hash": _cell(row, "otp_hash", 2) or "",
        "otp_expires": _cell(row, "otp_expires", 3) or "",
        "otp_sent_at": _cell(row, "otp_sent_at", 4) or "",
    }


def confirm_backup(conn: sqlite3.Connection, username: str, code: str) -> str | None:
    row = backup_row(conn, username)
    if not row or not row["otp_hash"]:
        return "That code is not valid."
    if expired(row["otp_expires"]):
        return "That code has expired. Send a new one."
    if not codes_match(username, code, row["otp_hash"]):
        return "That code is not valid."
    conn.execute(
        "UPDATE backup_emails SET verified = 1, otp_hash = '', otp_expires = '', updated_at = ? WHERE username = ?",
        (_now(), username),
    )
    conn.commit()
    return None


def backup_send_blocked(conn: sqlite3.Connection, username: str) -> bool:
    row = backup_row(conn, username)
    if not row:
        return False
    return too_soon(row["otp_sent_at"])


def save_reset_challenge(conn: sqlite3.Connection, username: str, code: str) -> None:
    ensure_mail_schema(conn)
    now = _now()
    from aird.mail.otp import expires_at

    conn.execute(
        "INSERT INTO password_resets (username, otp_hash, otp_expires, attempts, sent_at, updated_at) "
        "VALUES (?, ?, ?, 0, ?, ?) "
        "ON CONFLICT(username) DO UPDATE SET otp_hash = excluded.otp_hash, "
        "otp_expires = excluded.otp_expires, attempts = 0, sent_at = excluded.sent_at, "
        "updated_at = excluded.updated_at",
        (username, hash_code(username, code), expires_at(), now, now),
    )
    conn.commit()


def reset_send_blocked(conn: sqlite3.Connection, username: str) -> bool:
    ensure_mail_schema(conn)
    row = conn.execute(
        "SELECT sent_at FROM password_resets WHERE username = ?", (username,)
    ).fetchone()
    if not row:
        return False
    return too_soon(_cell(row, "sent_at", 0) or "")


def check_reset(conn: sqlite3.Connection, username: str, code: str) -> str | None:
    ensure_mail_schema(conn)
    row = conn.execute(
        "SELECT otp_hash, otp_expires, attempts FROM password_resets WHERE username = ?",
        (username,),
    ).fetchone()
    if not row:
        return "That code is not valid."
    attempts = int(_cell(row, "attempts", 2) or 0)
    if attempts >= MAX_ATTEMPTS:
        return "Too many attempts. Send a new code."
    if expired(_cell(row, "otp_expires", 1) or ""):
        return "That code has expired. Send a new one."
    if not codes_match(username, code, _cell(row, "otp_hash", 0) or ""):
        conn.execute(
            "UPDATE password_resets SET attempts = attempts + 1, updated_at = ? WHERE username = ?",
            (_now(), username),
        )
        conn.commit()
        return "That code is not valid."
    return None


def clear_reset(conn: sqlite3.Connection, username: str) -> None:
    ensure_mail_schema(conn)
    conn.execute("DELETE FROM password_resets WHERE username = ?", (username,))
    conn.commit()


def upsert_event(
    conn: sqlite3.Connection,
    *,
    username: str,
    source: str,
    source_id: str,
    title: str,
    starts_at: str,
    ends_at: str,
    description: str = "",
    location: str = "",
    rrule: str = "",
    all_day: bool = False,
    free: bool = False,
) -> dict:
    """Store one calendar copy. *all_day*: a whole-day entry (the dates of *starts_at* and *ends_at*); *free*: it never counts as busy."""
    ensure_mail_schema(conn)
    existing = conn.execute(
        "SELECT id FROM calendar_events WHERE username = ? AND source = ? AND source_id = ?",
        (username, source, source_id),
    ).fetchone()
    event_id = (_cell(existing, "id", 0) if existing else None) or secrets.token_urlsafe(12)
    now = _now()
    conn.execute(
        "INSERT INTO calendar_events (id, username, source, source_id, title, starts_at, ends_at, description, location, rrule, updated_at, all_day, free) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(username, source, source_id) DO UPDATE SET "
        "title = excluded.title, starts_at = excluded.starts_at, ends_at = excluded.ends_at, "
        "description = excluded.description, location = excluded.location, rrule = excluded.rrule, "
        "updated_at = excluded.updated_at, all_day = excluded.all_day, free = excluded.free",
        (
            event_id,
            username,
            source,
            source_id,
            title,
            starts_at,
            ends_at,
            description,
            location,
            rrule or "",
            now,
            1 if all_day else 0,
            1 if free else 0,
        ),
    )
    conn.commit()
    return get_event(conn, username, source, source_id) or {}


#: The columns :func:`_event` reads, in its order.
_EVENT_COLUMNS = "id, username, source, source_id, title, starts_at, ends_at, description, location, rrule, all_day, free"


def get_event(conn: sqlite3.Connection, username: str, source: str, source_id: str) -> dict | None:
    sql = f"SELECT {_EVENT_COLUMNS} FROM calendar_events WHERE username = ? AND source = ? AND source_id = ?"
    try:
        row = conn.execute(sql, (username, source, source_id)).fetchone()
    except sqlite3.OperationalError:
        # A database from before the all_day/free columns (read paths don't make the schema on every call).
        ensure_mail_schema(conn)
        row = conn.execute(sql, (username, source, source_id)).fetchone()
    return _event(row) if row else None


def delete_source(conn: sqlite3.Connection, source: str, source_id: str) -> list[dict]:
    ensure_mail_schema(conn)
    rows = conn.execute(
        f"SELECT {_EVENT_COLUMNS} FROM calendar_events WHERE source = ? AND source_id = ?",
        (source, source_id),
    ).fetchall()
    events = [_event(row) for row in rows]
    conn.execute(
        "DELETE FROM calendar_events WHERE source = ? AND source_id = ?",
        (source, source_id),
    )
    conn.commit()
    return events


def events_of_source(conn: sqlite3.Connection, source: str, source_id: str) -> list[dict]:
    """Every person's copy of one thing (a list line: ``source='list'``, its id)."""
    ensure_mail_schema(conn)
    rows = conn.execute(
        f"SELECT {_EVENT_COLUMNS} FROM calendar_events WHERE source = ? AND source_id = ? ORDER BY username",
        (source, source_id),
    ).fetchall()
    return [_event(row) for row in rows]


def source_ids(conn: sqlite3.Connection, source: str) -> list[str]:
    """The ids of everything with copies from *source*."""
    ensure_mail_schema(conn)
    rows = conn.execute(
        "SELECT DISTINCT source_id FROM calendar_events WHERE source = ? ORDER BY source_id", (source,)
    ).fetchall()
    return [str(_cell(row, "source_id", 0) or "") for row in rows if _cell(row, "source_id", 0)]


def delete_event(conn: sqlite3.Connection, username: str, source: str, source_id: str) -> dict | None:
    """Remove one person's copy; returns it (for the remote delete), or None when there was none."""
    ensure_mail_schema(conn)
    event = get_event(conn, username, source, source_id)
    if event is None:
        return None
    conn.execute(
        "DELETE FROM calendar_events WHERE username = ? AND source = ? AND source_id = ?",
        (username, source, source_id),
    )
    conn.commit()
    return event


def events_for_user(conn: sqlite3.Connection, username: str) -> list[dict]:
    ensure_mail_schema(conn)
    rows = conn.execute(
        f"SELECT {_EVENT_COLUMNS} FROM calendar_events WHERE username = ? ORDER BY starts_at",
        (username,),
    ).fetchall()
    return [_event(row) for row in rows]


def _event(row) -> dict:
    return {
        "id": _cell(row, "id", 0),
        "username": _cell(row, "username", 1),
        "source": _cell(row, "source", 2),
        "source_id": _cell(row, "source_id", 3),
        "title": _cell(row, "title", 4) or "",
        "starts_at": _cell(row, "starts_at", 5) or "",
        "ends_at": _cell(row, "ends_at", 6) or "",
        "description": _cell(row, "description", 7) or "",
        "location": _cell(row, "location", 8) or "",
        "rrule": _cell(row, "rrule", 9) or "",
        "all_day": bool(_cell(row, "all_day", 10)),
        "free": bool(_cell(row, "free", 11)),
    }


def ensure_feed_token(conn: sqlite3.Connection, username: str) -> str:
    ensure_mail_schema(conn)
    row = conn.execute(
        "SELECT token FROM calendar_feeds WHERE username = ?", (username,)
    ).fetchone()
    if row and _cell(row, "token", 0):
        return str(_cell(row, "token", 0))
    token = secrets.token_urlsafe(24)
    conn.execute(
        "INSERT INTO calendar_feeds (username, token) VALUES (?, ?)",
        (username, token),
    )
    conn.commit()
    return token


def rotate_feed_token(conn: sqlite3.Connection, username: str) -> str:
    """A new feed token for *username*; the old ``/calendar/feed/<token>.ics`` stops working at once."""
    ensure_mail_schema(conn)
    token = secrets.token_urlsafe(24)
    conn.execute(
        "INSERT INTO calendar_feeds (username, token) VALUES (?, ?) "
        "ON CONFLICT(username) DO UPDATE SET token = excluded.token",
        (username, token),
    )
    conn.commit()
    return token


def username_for_feed(conn: sqlite3.Connection, token: str) -> str | None:
    ensure_mail_schema(conn)
    row = conn.execute(
        "SELECT username FROM calendar_feeds WHERE token = ?", (token,)
    ).fetchone()
    if not row:
        return None
    return str(_cell(row, "username", 0) or "") or None


def add_connection(
    conn: sqlite3.Connection,
    username: str,
    label: str,
    url: str,
    auth_user: str,
    auth_secret: str,
) -> None:
    ensure_mail_schema(conn)
    conn.execute(
        "INSERT INTO calendar_connections (username, label, url, auth_user, auth_secret, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (username, label, url, auth_user, seal(auth_secret) if auth_secret else "", _now()),
    )
    conn.commit()


def list_connections(conn: sqlite3.Connection, username: str, *, reveal: bool = False) -> list[dict]:
    ensure_mail_schema(conn)
    rows = conn.execute(
        "SELECT id, label, url, auth_user, auth_secret FROM calendar_connections WHERE username = ? ORDER BY id",
        (username,),
    ).fetchall()
    out = []
    for row in rows:
        secret = open_secret(_cell(row, "auth_secret", 4) or "") if reveal else ""
        out.append(
            {
                "id": int(_cell(row, "id", 0)),
                "label": _cell(row, "label", 1) or "",
                "url": _cell(row, "url", 2) or "",
                "auth_user": _cell(row, "auth_user", 3) or "",
                "auth_secret": secret,
            }
        )
    return out


def library_tag_map(conn: sqlite3.Connection, username: str) -> dict[str, list[str]]:
    ensure_mail_schema(conn)
    rows = conn.execute(
        "SELECT item_key, tag FROM library_tags WHERE username = ? ORDER BY tag",
        (username,),
    ).fetchall()
    grouped: dict[str, list[str]] = {}
    for row in rows:
        key = str(_cell(row, "item_key", 0) or "")
        tag = str(_cell(row, "tag", 1) or "")
        if key and tag:
            grouped.setdefault(key, []).append(tag)
    return grouped


def set_library_tag(
    conn: sqlite3.Connection,
    username: str,
    item_key: str,
    tag: str,
    *,
    remove: bool,
) -> str | None:
    ensure_mail_schema(conn)
    name = (username or "").strip()
    key = (item_key or "").strip()
    label = " ".join((tag or "").split())
    if not name:
        return "That file could not be tagged."
    if not key.startswith(("chat:", "share:", "mail:")) or len(key) > 400:
        return "That file could not be tagged."
    if any(ch in key for ch in ("\n", "\r", "\x00")):
        return "That file could not be tagged."
    if not label or len(label) > 32 or not all(ch.isalnum() or ch in " -_" for ch in label):
        return "Use letters, numbers, or spaces (32 characters or fewer)."
    existing = conn.execute(
        "SELECT tag FROM library_tags WHERE username = ? AND item_key = ?",
        (name, key),
    ).fetchall()
    match = next(
        (str(_cell(row, "tag", 0) or "") for row in existing if str(_cell(row, "tag", 0) or "").casefold() == label.casefold()),
        "",
    )
    if remove:
        if match:
            conn.execute(
                "DELETE FROM library_tags WHERE username = ? AND item_key = ? AND tag = ?",
                (name, key, match),
            )
            conn.commit()
        return None
    if match:
        return None
    if len(existing) >= 12:
        return "That file already has 12 tags."
    conn.execute(
        "INSERT INTO library_tags (username, item_key, tag) VALUES (?, ?, ?)",
        (name, key, label),
    )
    conn.commit()
    return None


def delete_connection(conn: sqlite3.Connection, username: str, connection_id: int) -> bool:
    ensure_mail_schema(conn)
    cur = conn.execute(
        "DELETE FROM calendar_connections WHERE id = ? AND username = ?",
        (connection_id, username),
    )
    conn.commit()
    return cur.rowcount > 0
