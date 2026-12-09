"""``GET /api/me``: who is signed in and what they may use (``Me`` in the wire schema).

The new web app loads this once at start. It holds no secrets: the person's own
names, their plugin access, the feature flags, their mail addresses, their
new-UI switches and the deployed build.
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any

from tornado.escape import url_escape

from aird.next import flags, shell
from aird.next.core.http import NextJsonHandler

logger = logging.getLogger(__name__)


def plugin_map(username: str, conn: sqlite3.Connection | None) -> dict[str, bool]:
    """Plugin id -> whether *username* may use it now (available, flag on, assigned)."""
    from aird.plugins.access import catalog, user_may_use_plugin
    from aird.utils.util import is_feature_enabled

    out: dict[str, bool] = {}
    for item in catalog():
        pid = item["id"]
        out[pid] = bool(
            item.get("available")
            and is_feature_enabled(item["flag"], False)
            and user_may_use_plugin(pid, username, conn)
        )
    return out


def flag_map() -> dict[str, bool]:
    from aird.utils.util import get_current_feature_flags

    return {str(name): bool(value) for name, value in get_current_feature_flags().items()}


def mail_info(conn: sqlite3.Connection | None, username: str) -> dict[str, Any]:
    """The person's own mail address and the shared mailboxes they were given."""
    empty: dict[str, Any] = {"primary": None, "shared": []}
    if conn is None:
        return empty
    try:
        from aird.mail.schema import ensure_mail_schema
        from aird.mail.shared import shared_for_user

        ensure_mail_schema(conn)
        row = conn.execute("SELECT address FROM mailboxes WHERE username = ?", (username,)).fetchone()
        shared = []
        for item in shared_for_user(conn, username):
            entry = {"address": item["address"]}
            if item.get("name"):
                entry["name"] = item["name"]
            shared.append(entry)
        return {"primary": (row[0] or None) if row else None, "shared": shared}
    except Exception:
        logger.warning("/api/me: mailboxes unavailable for %s", username, exc_info=True)
        return empty


def user_info(handler: Any, username: str) -> dict[str, Any]:
    user = handler.current_user if isinstance(handler.current_user, dict) else {}
    display = str(user.get("display_name") or "").strip() or username
    info: dict[str, Any] = {
        "username": username,
        "displayName": display,
        "avatarUrl": f"/api/avatar/{url_escape(username, plus=False)}",
        "isAdmin": bool(handler.is_admin_user()),
    }
    email = user.get("email")
    if isinstance(email, str) and "@" in email:
        info["email"] = email
    return info


def me_payload(handler: Any) -> dict[str, Any]:
    username = handler.username
    conn = handler.db_conn
    build = shell.current_build()
    section_ids = [section.id for section in build.sections] if build else []
    return {
        "user": user_info(handler, username),
        "plugins": plugin_map(username, conn),
        "flags": flag_map(),
        "mail": mail_info(conn, username),
        "uiNext": shell.switches_for(conn, username, section_ids),
        "build": build.id if build else "",
    }


class MeHandler(NextJsonHandler):
    flag = flags.NEXT_SHELL

    def get(self) -> None:
        self.send_json(me_payload(self))
