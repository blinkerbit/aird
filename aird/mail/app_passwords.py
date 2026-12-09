"""App passwords for mail apps. Stalwart keeps them; AIRD asks for them.

With Authentik as the only sign-in, mailboxes have no password of their own,
so Outlook, Thunderbird and phone mail apps sign in with one of these.
"""

from __future__ import annotations

import logging
import re

from aird.mail import store
from aird.mail.settings import stalwart_configured
from aird.mail.stalwart import client_from_env

logger = logging.getLogger(__name__)

MAX_LABEL = 60
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
NO_MAILBOX = "You don't have an Aird mailbox yet."
MAIL_DOWN = "The mail server did not answer. Try again in a minute."


def _account_id(conn, username: str) -> str:
    try:
        row = store.mailbox_row(conn, username)
    except Exception:
        return ""
    return str((row or {}).get("stalwart_id") or "")


def has_mailbox(conn, username: str) -> bool:
    return bool(conn is not None and username and _account_id(conn, username))


def _client(timeout: int = 30):
    if not stalwart_configured():
        return None
    client = client_from_env()
    if client is not None:
        client.timeout = timeout
    return client


def clean_label(label: str) -> str:
    text = " ".join((label or "").split())
    return text[:MAX_LABEL] or "Mail app"


def list_for(conn, username: str) -> list[dict]:
    """Shown on the profile page; an empty list if the mail server is slow or down."""
    account = _account_id(conn, username) if conn is not None else ""
    client = _client(timeout=5) if account else None
    if client is None:
        return []
    try:
        return client.list_app_passwords(account)
    except Exception:
        logger.warning("App passwords were not listed for %s", username, exc_info=True)
        return []


def create_for(conn, username: str, label: str) -> tuple[str, str]:
    """Return (secret, error). The secret is shown once and never stored here."""
    account = _account_id(conn, username)
    if not account:
        return "", NO_MAILBOX
    client = _client()
    if client is None:
        return "", MAIL_DOWN
    try:
        return client.create_app_password(account, clean_label(label)), ""
    except Exception:
        logger.warning("App password was not created for %s", username, exc_info=True)
        return "", MAIL_DOWN


def revoke_for(conn, username: str, password_id: str) -> str | None:
    account = _account_id(conn, username)
    if not account:
        return NO_MAILBOX
    if not _ID_RE.match(password_id or ""):
        return "That app password was not found."
    client = _client()
    if client is None:
        return MAIL_DOWN
    try:
        client.destroy_app_password(account, password_id)
    except Exception:
        logger.warning("App password was not revoked for %s", username, exc_info=True)
        return MAIL_DOWN
    return None
