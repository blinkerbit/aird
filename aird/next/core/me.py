"""``GET /api/me``: who is signed in and what they may use (``Me`` in the wire schema).

The new web app loads this once at start. It holds no secrets: the person's own
names, their plugin access, the feature flags, their mail addresses and the
deployed build.
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any

from tornado.escape import url_escape

from aird.next import shell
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


def flag_map(conn: sqlite3.Connection | None = None, username: str = "") -> dict[str, bool]:
    from aird.utils.util import get_current_feature_flags

    flags = {str(name): bool(value) for name, value in get_current_feature_flags().items()}
    if flags.get("e2ee") and not e2ee_preview_allows(conn, username):
        flags["e2ee"] = False
    if flags.get("planner"):
        from aird.next.planner import preview_allows

        if not preview_allows(conn, username):
            flags["planner"] = False
    return flags


#: Server config key: ``{"people": [...]}`` while end-to-end encryption is shown
#: only to some people (the rollout). Missing or an empty list: everyone.
E2EE_PREVIEW = "e2ee_preview"


def e2ee_preview_allows(conn: sqlite3.Connection | None, username: str) -> bool:
    """Whether *username* sees end-to-end encryption while it is rolled out.

    Only the web app's view changes: the ``e2ee`` flag itself stays on, so the
    keys routes, the CSP and the server's checks work as for everyone. Someone
    who has already turned it on always sees it, or their encrypted items
    would stop opening.
    """
    if conn is None or not username:
        return True
    try:
        from aird.db.config import load_json_server_config

        people = load_json_server_config(conn, E2EE_PREVIEW).get("people")
    except Exception:
        logger.warning("/api/me: e2ee preview list unavailable", exc_info=True)
        return True
    if not isinstance(people, list) or not people:
        return True
    if username in {str(name) for name in people}:
        return True
    try:
        from aird.next.keys import spaces

        return spaces.is_on(conn, username)
    except Exception:
        logger.warning("/api/me: e2ee state unavailable for %s", username, exc_info=True)
        return True


def e2ee_managed(conn: sqlite3.Connection | None, username: str, flags: dict[str, bool]) -> bool:
    """``flags.e2eeManaged``: the ``e2ee`` flag is on for *username*, admin recovery is on
    (``AIRD_E2EE_ADMIN_RECOVERY``) and the admin's rules mark this account as managed
    (docs/e2ee-admin-recovery.md §3). Never fails: False when anything is unavailable."""
    if not flags.get("e2ee") or conn is None or not username:
        return False
    try:
        from aird.next.keys import adminrecovery

        return bool(adminrecovery.enabled() and adminrecovery.managed(conn, username))
    except Exception:
        logger.warning("/api/me: admin recovery state unavailable for %s", username, exc_info=True)
        return False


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
    from aird.next.admin.features import overlay

    flags = flag_map(conn, username)
    if "e2ee" in flags:
        flags["e2eeManaged"] = e2ee_managed(conn, username, flags)
    return {
        "user": user_info(handler, username),
        "plugins": overlay(conn, username, plugin_map(username, conn)),
        "flags": flags,
        "mail": mail_info(conn, username),
        "build": build.id if build else "",
    }


class MeHandler(NextJsonHandler):
    def get(self) -> None:
        self.send_json(me_payload(self))
