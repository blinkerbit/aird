"""The admin page's Mail section: what the gateway, the live bridge and the credentials are doing.

:func:`health` collects it; ``GET /api/mail/health`` (admins only, works with the
mail flags off) answers it::

    {"flags": {...}, "stalwart": {"configured", "url", "allowed", "staging"},
     "gateway": {per-worker counters}, "live": {"snapshot", "updatedAt"},
     "flaggedAccounts": [{"username", "reason", "source", "flaggedAt", "recoveredAt"}],
     "recentEvents": [{"at", "source", "username", "kind", "detail"}]}

``POST /api/mail/health/repair`` ``{"username"}`` gives a person whose service
password was refused a new (restricted) one through the admin API and clears
the flag. Nothing here ever shows a secret.
"""

from __future__ import annotations

import sqlite3
import time
from typing import Any
from urllib.parse import urlsplit

from aird.next import flags
from aird.next.core import staging
from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.mail import creds
from aird.next.mail import db as mail_db

FLAGS = (flags.MAIL_GATEWAY, flags.MAIL_LIVE, flags.IMAGE_PROXY, flags.NEXT_TIMERS, flags.MAIL_CLIENT)


def _stalwart() -> dict[str, Any]:
    from aird.mail.settings import stalwart_configured, stalwart_url

    url = stalwart_url()
    try:
        parts = urlsplit(url)
        shown = f"{parts.scheme}://{parts.hostname}{':' + str(parts.port) if parts.port else ''}" if url else ""
    except ValueError:
        shown = ""
    return {
        "configured": stalwart_configured(),
        "url": shown,
        "allowed": bool(url) and staging.stalwart_allowed(url),
        "staging": staging.is_staging(),
    }


def health(conn: sqlite3.Connection | None = None) -> dict[str, Any]:
    from aird.next.mail import gateway

    conn = conn or mail_db.conn()
    out: dict[str, Any] = {
        "at": time.time(),
        "flags": {name: flags.enabled(name) for name in FLAGS},
        "stalwart": _stalwart(),
        "gateway": gateway.stats.snapshot(),
        "live": {"snapshot": None, "updatedAt": None},
        "flaggedAccounts": [],
        "recentEvents": [],
    }
    if conn is None:
        return out
    snapshot, updated = mail_db.load_status(conn, "live")
    out["live"] = {"snapshot": snapshot, "updatedAt": updated}
    out["flaggedAccounts"] = creds.flagged_accounts(conn)
    out["recentEvents"] = mail_db.recent_events(conn, 50)
    return out


class _AdminOnly(NextJsonHandler):
    def prepare(self) -> None:
        super().prepare()
        if not self.is_admin_user():
            raise ApiError(403, "forbidden", "admin_only")


class HealthHandler(_AdminOnly):
    def get(self) -> None:
        self.send_json(health(self.db_conn))


class RepairHandler(_AdminOnly):
    async def post(self) -> None:
        data = self.json_body()
        username = data.get("username")
        if not isinstance(username, str) or not username or len(username) > 128:
            raise ApiError(400, "bad_request", "username is required")
        conn = self.db_conn
        try:
            await creds._replace(conn, username, reason="repair")
        except creds.CredentialError as exc:
            raise ApiError(404 if exc.code == "no_mailbox" else 503,
                           "not_found" if exc.code == "no_mailbox" else "unavailable", exc.detail[:200]) from None
        creds.clear_flag(conn, username)
        mail_db.record_event(conn, "admin", "service_password_repaired", username=username,
                             detail=f"by {self.username}")
        self.send_json({"ok": True, "username": username})


def routes() -> list:
    return [
        (r"/api/mail/health", HealthHandler),
        (r"/api/mail/health/repair", RepairHandler),
    ]
