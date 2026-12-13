"""Per-person feature switches for the admin Features page.

A missing row means the feature is on, so people keep what they have until an
admin turns it off. Chat and the mailbox go through the plugin check. Files,
receiving and sending are read from here by the web app and the mail gateway.
"""

from __future__ import annotations

from typing import Any

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import user_service
from aird.next.core.http import ApiError

#: The Files switch. Files is not a plugin, so the page gate asks for it by name.
FILES = "files"
FEATURES = ("mailReceive", "mailSend", "mailbox", "chat", "files")
_PLUGIN_FEATURE = {
    "direct_messages": "chat",
    "voice_video": "chat",
    "mail": "mailbox",
}


def feature_for_plugin(plugin_id: str) -> str | None:
    """The feature switch that can turn this plugin off for one person."""
    return _PLUGIN_FEATURE.get(plugin_id)


def ensure(conn: Any) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS user_features (
            username TEXT NOT NULL,
            feature TEXT NOT NULL,
            enabled INTEGER NOT NULL,
            PRIMARY KEY (username, feature)
        )
        """
    )


def allows(conn: Any, username: str | None, feature: str) -> bool:
    """True when this person may use the feature. Unknown people and a missing row are on."""
    name = (username or "").strip()
    if conn is None or not name or feature not in FEATURES:
        return True
    ensure(conn)
    row = conn.execute(
        "SELECT enabled FROM user_features WHERE username = ? AND feature = ?",
        (name, feature),
    ).fetchone()
    if row is None:
        return True
    return bool(row[0])


def forget(conn: Any, username: str) -> None:
    """Drop a deleted person's switches, so a new account with the name starts with everything on."""
    ensure(conn)
    conn.execute("DELETE FROM user_features WHERE username = ?", (username,))


def overlay(conn: Any, username: str, plugins: dict[str, bool]) -> dict[str, bool]:
    """Fold this person's switches into the plugin map /api/me returns."""
    out = dict(plugins)
    out["files"] = allows(conn, username, "files") and out.get("files", True)
    out["mailReceive"] = allows(conn, username, "mailReceive")
    out["mailSend"] = allows(conn, username, "mailSend")
    return out


def _state(conn: Any, username: str) -> dict[str, bool]:
    return {feature: allows(conn, username, feature) for feature in FEATURES}


def _person(conn: Any, username: str) -> dict[str, Any] | None:
    from aird.db.users import effective_display_name, get_user_by_username

    user = get_user_by_username(conn, username)
    if user is None:
        return None
    return {
        "id": int(user["id"]),
        "username": username,
        "displayName": effective_display_name(user) or username,
        "features": _state(conn, username),
    }


class FeaturesHandler(AdminJsonHandler):
    """GET /api/admin/features: every person and their switches. PATCH turns one."""

    async def get(self) -> None:
        conn = self.conn
        ensure(conn)
        people = []
        for user in user_service(self).list_users(conn):
            username = str(user.get("username") or "")
            person = _person(conn, username) if username else None
            if person:
                people.append(person)
        people.sort(key=lambda item: item["username"].lower())
        self.send_json({"features": list(FEATURES), "users": people})

    def patch(self) -> None:
        body = self.json_body()
        username = body.get("username")
        feature = body.get("feature")
        enabled = body.get("enabled")
        if not isinstance(username, str) or not username.strip():
            raise ApiError(400, "bad_request", "username_required")
        if feature not in FEATURES:
            raise ApiError(400, "bad_request", "feature_invalid")
        if not isinstance(enabled, bool):
            raise ApiError(400, "bad_request", "enabled_invalid")
        conn = self.conn
        username = username.strip()
        if _person(conn, username) is None:
            raise ApiError(404, "not_found", "user")
        ensure(conn)
        conn.execute(
            """
            INSERT INTO user_features (username, feature, enabled)
            VALUES (?, ?, ?)
            ON CONFLICT(username, feature) DO UPDATE SET enabled = excluded.enabled
            """,
            (username, feature, 1 if enabled else 0),
        )
        conn.commit()
        self.audit("admin_user_feature", f"user={username} feature={feature} enabled={int(enabled)}")
        person = _person(conn, username)
        if person is None:
            raise ApiError(404, "not_found", "user")
        self.send_json(person)


def routes() -> list[tuple[str, type]]:
    return [(r"/api/admin/features", FeaturesHandler)]
