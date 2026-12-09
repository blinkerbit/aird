"""Admin mapping of experimental plugins to none / all / named users."""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone

from aird.plugins.chat import chat_library_available
from aird.plugins.gitlab import gitlab_library_available

SCOPE_NONE = "none"
SCOPE_ALL = "all"
SCOPE_USERS = "users"
SCOPES = frozenset({SCOPE_NONE, SCOPE_ALL, SCOPE_USERS})

PLUGIN_CHAT = "direct_messages"
PLUGIN_CALLS = "voice_video"
PLUGIN_GITLAB = "gitlab"
PLUGIN_ONEDRIVE = "onedrive"
PLUGIN_ONEDRIVE_BROWSER = "onedrive_browser"
PLUGIN_POLLS = "polls"
PLUGIN_LISTS = "lists"
PLUGIN_MEET = "meet"
# New web app sections (aird/next); listed only while the next_shell flag is on.
PLUGIN_MAIL = "mail"
PLUGIN_CALENDAR = "calendar"
PLUGIN_CONTACTS = "contacts"
PLUGIN_BOOKING = "booking"

# Missing row: keep existing plugins usable when their flag is on.
_DEFAULT_SCOPE = {
    PLUGIN_CHAT: SCOPE_ALL,
    PLUGIN_CALLS: SCOPE_ALL,
    PLUGIN_GITLAB: SCOPE_ALL,
    PLUGIN_ONEDRIVE: SCOPE_NONE,
    PLUGIN_ONEDRIVE_BROWSER: SCOPE_ALL,
    PLUGIN_POLLS: SCOPE_ALL,
    PLUGIN_LISTS: SCOPE_ALL,
    PLUGIN_MEET: SCOPE_ALL,
    PLUGIN_MAIL: SCOPE_ALL,
    PLUGIN_CALENDAR: SCOPE_ALL,
    PLUGIN_CONTACTS: SCOPE_ALL,
    PLUGIN_BOOKING: SCOPE_ALL,
}


# audience: "user" = end-user UI (nav / profile); "admin" = admin console apps.
def _calls_catalog_available() -> bool:
    try:
        from aird.plugins.calls import calls_library_available

        return calls_library_available()
    except ImportError:
        return False


def catalog() -> list[dict]:
    return [
        {
            "id": PLUGIN_CHAT,
            "label": "Direct messages",
            "flag": "direct_messages",
            "available": chat_library_available(),
            "audience": "user",
            "href": "/chat",
        },
        {
            "id": PLUGIN_CALLS,
            "label": "Voice and video calls",
            "flag": "voice_video",
            "available": _calls_catalog_available(),
            "audience": "user",
            "href": "/chat",
        },
        {
            "id": PLUGIN_GITLAB,
            "label": "GitLab",
            "flag": "gitlab_integration",
            "available": gitlab_library_available(),
            "audience": "admin",
            "href": "/gitlab",
        },
        {
            "id": PLUGIN_ONEDRIVE,
            "label": "OneDrive host backup",
            "flag": "onedrive_backup",
            "available": True,
            "audience": "admin",
            "href": "/admin/plugins?p=onedrive",
        },
        {
            "id": PLUGIN_ONEDRIVE_BROWSER,
            "label": "OneDrive browser (SSO)",
            "flag": "onedrive_browser",
            "available": True,
            "audience": "user",
            "href": "/files/",
        },
        {
            "id": PLUGIN_POLLS,
            "label": "Polls",
            "flag": "polls",
            "available": True,
            "audience": "user",
            "href": "/polls",
        },
        {
            "id": PLUGIN_LISTS,
            "label": "Lists",
            "flag": "lists",
            "available": True,
            "audience": "user",
            "href": "/lists",
        },
        {
            "id": PLUGIN_MEET,
            "label": "Meet",
            "flag": "meet",
            "available": True,
            "audience": "user",
            "href": "/meet",
        },
    ] + _next_catalog()


def _next_catalog() -> list[dict]:
    """Sections of the new web app. Hidden everywhere until next_shell is on."""
    from aird.next import flags

    if not flags.enabled(flags.NEXT_SHELL):
        return []
    sections = (
        (PLUGIN_MAIL, "Mail", flags.MAIL_CLIENT, "/mail"),
        (PLUGIN_CALENDAR, "Calendar", flags.CALENDAR, "/calendar"),
        (PLUGIN_CONTACTS, "Contacts", flags.CONTACTS, "/contacts"),
        (PLUGIN_BOOKING, "Booking pages", flags.BOOKING, "/booking"),
    )
    return [
        {"id": pid, "label": label, "flag": flag, "available": True, "audience": "user", "href": href}
        for pid, label, flag, href in sections
    ]


def user_facing_plugins(
    username: str | None,
    conn: sqlite3.Connection | None,
) -> list[dict]:
    """Plugins meant for end users that are enabled and assigned to this account."""
    from aird.utils.util import is_feature_enabled

    out: list[dict] = []
    for item in catalog():
        if item.get("audience") != "user":
            continue
        if not item.get("available"):
            continue
        if not is_feature_enabled(item["flag"], False):
            continue
        if not user_may_use_plugin(item["id"], username, conn):
            continue
        out.append(item)
    return out


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_names(names: list[str] | None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in names or []:
        name = str(raw or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        out.append(name)
    return out


def get_assignment(conn: sqlite3.Connection | None, plugin_id: str) -> dict:
    default = {
        "plugin_id": plugin_id,
        "scope": _DEFAULT_SCOPE.get(plugin_id, SCOPE_NONE),
        "usernames": [],
    }
    if conn is None:
        return default
    row = conn.execute(
        "SELECT plugin_id, scope, usernames_json FROM plugin_access WHERE plugin_id = ?",
        (plugin_id,),
    ).fetchone()
    if not row:
        return default
    try:
        names = json.loads(row[2] or "[]")
    except json.JSONDecodeError:
        names = []
    if not isinstance(names, list):
        names = []
    scope = row[1] if row[1] in SCOPES else default["scope"]
    return {"plugin_id": row[0], "scope": scope, "usernames": _normalize_names(names)}


def set_assignment(
    conn: sqlite3.Connection,
    plugin_id: str,
    scope: str,
    usernames: list[str] | None = None,
) -> dict:
    if scope not in SCOPES:
        raise ValueError("Invalid plugin access scope")
    names = _normalize_names(usernames)
    if scope != SCOPE_USERS:
        names = []
    conn.execute(
        """
        INSERT INTO plugin_access (plugin_id, scope, usernames_json, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(plugin_id) DO UPDATE SET
            scope = excluded.scope,
            usernames_json = excluded.usernames_json,
            updated_at = excluded.updated_at
        """,
        (plugin_id, scope, json.dumps(names), _now()),
    )
    conn.commit()
    return get_assignment(conn, plugin_id)


def list_assignments(conn: sqlite3.Connection | None) -> dict[str, dict]:
    return {item["id"]: get_assignment(conn, item["id"]) for item in catalog()}


def user_may_use_plugin(
    plugin_id: str,
    username: str | None,
    conn: sqlite3.Connection | None,
) -> bool:
    assignment = get_assignment(conn, plugin_id)
    scope = assignment["scope"]
    if scope == SCOPE_NONE:
        return False
    if scope == SCOPE_ALL:
        return True
    name = (username or "").strip()
    if not name:
        return False
    return name in assignment["usernames"]


def bind_template_plugin_checks(username: str | None, conn: sqlite3.Connection | None) -> dict:
    from aird.plugins.chat import is_chat_enabled
    from aird.plugins.gitlab import is_gitlab_enabled
    from aird.plugins.onedrive import is_onedrive_enabled
    from aird.plugins.onedrive_browser import is_onedrive_browser_enabled
    from aird.plugins.polls import is_polls_enabled
    from aird.plugins.lists import is_lists_enabled
    from aird.plugins.meet import is_meet_enabled

    from aird.plugins.calls import is_calls_enabled as _calls_on

    return {
        "is_chat_enabled": lambda: is_chat_enabled()
        and user_may_use_plugin(PLUGIN_CHAT, username, conn),
        "is_calls_enabled": lambda: _calls_on()
        and user_may_use_plugin(PLUGIN_CALLS, username, conn),
        "is_gitlab_enabled": lambda: is_gitlab_enabled()
        and user_may_use_plugin(PLUGIN_GITLAB, username, conn),
        "is_onedrive_enabled": lambda: is_onedrive_enabled()
        and user_may_use_plugin(PLUGIN_ONEDRIVE, username, conn),
        "is_onedrive_browser_enabled": lambda: is_onedrive_browser_enabled()
        and user_may_use_plugin(PLUGIN_ONEDRIVE_BROWSER, username, conn),
        "is_polls_enabled": lambda: is_polls_enabled()
        and user_may_use_plugin(PLUGIN_POLLS, username, conn),
        "is_lists_enabled": lambda: is_lists_enabled()
        and user_may_use_plugin(PLUGIN_LISTS, username, conn),
        "is_meet_enabled": lambda: is_meet_enabled()
        and user_may_use_plugin(PLUGIN_MEET, username, conn),
        "onedrive_browser_public_config": lambda: _onedrive_browser_public_config(conn),
    }


def _onedrive_browser_public_config(conn: sqlite3.Connection | None) -> dict:
    from aird.plugins.onedrive_browser.settings import public_config

    return public_config(conn)
