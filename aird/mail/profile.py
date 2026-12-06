"""Settings shown on the profile page."""

from __future__ import annotations

import logging
import sqlite3

from aird.db.sync import ThreadSafeConnection
from aird.mail.address import mailbox_address
from aird.mail.settings import OUTBOUND_PER_DAY, mail_domain, public_host, support_address
from aird.mail import store
from aird.services.email_service import public_base_url

logger = logging.getLogger(__name__)


def _empty(username: str) -> dict:
    address = mailbox_address(username) or ""
    host = public_host()
    return {
        "address": address,
        "backup_email": "",
        "backup_verified": False,
        "backup_pending": False,
        "imap_host": host,
        "imap_port": 993,
        "smtp_host": host,
        "smtp_port": 465,
        "caldav_url": f"https://{host}/.well-known/caldav",
        "support": support_address(),
        "feed_url": "",
        "webcal_url": "",
        "connections": [],
        "quota_label": "2 GB",
        "outbound_per_day": OUTBOUND_PER_DAY,
        "login_name": address,
        "domain": mail_domain(),
    }


def profile_context(conn, username: str) -> dict:
    context = _empty(username)
    if not isinstance(conn, (sqlite3.Connection, ThreadSafeConnection)) or not username:
        return context
    try:
        backup = store.backup_row(conn, username)
        if backup:
            context["backup_email"] = backup["email"]
            context["backup_verified"] = backup["verified"]
            context["backup_pending"] = not backup["verified"]
        token = store.ensure_feed_token(conn, username)
        feed = f"{public_base_url()}/calendar/feed/{token}.ics"
        context["feed_url"] = feed
        context["webcal_url"] = feed.replace("https://", "webcal://", 1).replace("http://", "webcal://", 1)
        context["connections"] = [
            {"id": item["id"], "label": item["label"], "url": item["url"]}
            for item in store.list_connections(conn, username)
        ]
    except Exception:
        logger.debug("mail profile context failed", exc_info=True)
    return context
