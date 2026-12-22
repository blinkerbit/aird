"""User quota database operations."""

import logging
import sqlite3

logger = logging.getLogger(__name__)


def get_user_quota(conn: sqlite3.Connection, username: str) -> dict:
    """Return quota info for a user: {quota_bytes, used_bytes}."""
    if conn is None:
        return {"quota_bytes": None, "used_bytes": 0}
    try:
        row = conn.execute(
            "SELECT quota_bytes, used_bytes FROM users WHERE username=?",
            (username,),
        ).fetchone()
        if row:
            return {"quota_bytes": row[0], "used_bytes": row[1] or 0}
    except Exception:
        logger.debug("get_user_quota failed for %s", username, exc_info=True)
    return {"quota_bytes": None, "used_bytes": 0}


def reserve_user_bytes(conn: sqlite3.Connection, username: str, delta: int, enforce: bool = True) -> bool:
    """Add delta only when it still fits the quota. Serialized by the write lock.

    With *enforce* off the bytes are still counted (so usage is always known) but never refused.

    *username* is the login (``users.username``). Someone without a row there
    (an access token, say) has no quota to keep, as chat attachments already
    treat them, so the reservation succeeds without counting anything.
    """
    if conn is None or delta <= 0:
        return True
    try:
        with conn:
            cursor = conn.execute(
                """
                UPDATE users
                   SET used_bytes = COALESCE(used_bytes, 0) + ?
                 WHERE username = ?
                   AND (
                        ? = 0
                        OR quota_bytes IS NULL
                        OR COALESCE(used_bytes, 0) + ? <= quota_bytes
                   )
                """,
                (delta, username, 1 if enforce else 0, delta),
            )
            if cursor.rowcount == 1:
                return True
            known = conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone()
            return known is None
    except Exception:
        logger.debug("reserve_user_bytes failed for %s", username, exc_info=True)
        return False


def update_user_used_bytes(conn: sqlite3.Connection, username: str, delta: int) -> None:
    """Add delta bytes to a user's used_bytes (can be negative for deletes)."""
    if conn is None:
        return
    try:
        with conn:
            conn.execute(
                "UPDATE users SET used_bytes = MAX(0, COALESCE(used_bytes, 0) + ?) WHERE username=?",
                (delta, username),
            )
    except Exception:
        logger.debug("update_user_used_bytes failed for %s", username, exc_info=True)


def set_user_quota(conn: sqlite3.Connection, username: str, quota_bytes) -> None:
    """Set quota_bytes for a user. None means unlimited."""
    if conn is None:
        return
    try:
        with conn:
            conn.execute(
                "UPDATE users SET quota_bytes=? WHERE username=?",
                (quota_bytes, username),
            )
    except Exception:
        logger.debug("set_user_quota failed for %s", username, exc_info=True)
