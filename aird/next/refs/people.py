"""People and groups, as the references code needs them.

Groups (``@@``) come from :mod:`aird.next.tags.groups` (the Tags package):
``members(conn, group_id)``, ``groups_of(conn, username)`` and
``tag_ids_for(conn, username)``. It is imported when first needed; while it
isn't there, nobody is in any group and tag access is read from
``user_tag_members`` directly, so everything here still works.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Iterable
from types import ModuleType
from typing import Any

logger = logging.getLogger(__name__)


def groups_module() -> ModuleType | None:
    try:
        from aird.next.tags import groups
    except Exception:  # noqa: BLE001 - not built yet, or broken: no groups
        return None
    return groups


def members(conn: Any, group_id: str, via: str | None = None) -> set[str]:
    """Everyone in *group_id* (``chat:<cid>``, ``tag:<id>``, ``org:<pk>``); empty without groups.

    *via* is someone known to be in the group (the author of a mention), so a chat
    group can be found from their mailbox even when nobody added it anywhere.
    """
    groups = groups_module()
    if groups is None or not hasattr(groups, "members"):
        return set()
    try:
        found = groups.members(conn, group_id, via=via) if via else groups.members(conn, group_id)
        return {str(name) for name in found or () if name}
    except Exception:  # noqa: BLE001 - a broken group gives nobody
        logger.debug("refs: members of %s failed", group_id, exc_info=True)
        return set()


def groups_of(conn: Any, username: str) -> set[str]:
    """Every group *username* is in; empty without groups."""
    groups = groups_module()
    if groups is None or not hasattr(groups, "groups_of") or not username:
        return set()
    try:
        return {str(gid) for gid in groups.groups_of(conn, username) or () if gid}
    except Exception:  # noqa: BLE001
        logger.debug("refs: groups of %s failed", username, exc_info=True)
        return set()


def tag_ids_for(conn: Any, username: str) -> set[int]:
    """Access tags that include *username*, directly or through a group."""
    groups = groups_module()
    if groups is not None and hasattr(groups, "tag_ids_for"):
        try:
            return {int(t) for t in groups.tag_ids_for(conn, username) or ()}
        except Exception:  # noqa: BLE001
            logger.debug("refs: tag_ids_for %s failed", username, exc_info=True)
    try:
        rows = conn.execute("SELECT tag_id FROM user_tag_members WHERE username = ?", (username,)).fetchall()
    except sqlite3.Error:
        return set()
    return {int(r[0]) for r in rows}


def expand(conn: Any, people: Iterable[str], group_ids: Iterable[str], via: str | None = None) -> set[str]:
    """*people* plus everyone in *group_ids* (*via*: someone in them, such as the author)."""
    found = {str(p) for p in people if p}
    for gid in group_ids:
        found |= members(conn, gid, via)
    return found


def user(conn: Any, username: str) -> dict[str, Any] | None:
    """``{username, name, active}`` for an Aird account (exact name first, then ignoring case)."""
    name = str(username or "").strip()
    if not name:
        return None
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
        display = ", display_name" if "display_name" in cols else ""
        row = conn.execute(f"SELECT username, active{display} FROM users WHERE username = ?", (name,)).fetchone()
        if row is None:
            row = conn.execute(
                f"SELECT username, active{display} FROM users WHERE username = ? COLLATE NOCASE ORDER BY username LIMIT 1",
                (name,),
            ).fetchone()
    except sqlite3.Error:
        return None
    if row is None:
        return None
    shown = str(row[2] or "").strip() if display else ""
    return {"username": str(row[0]), "name": shown or str(row[0]), "active": bool(row[1])}


def names(conn: Any, usernames: Iterable[str]) -> dict[str, str]:
    """Display names (the username when there is none)."""
    wanted = [u for u in dict.fromkeys(str(u) for u in usernames) if u]
    if not wanted:
        return {}
    try:
        from aird.db.users import display_names_for_usernames

        return display_names_for_usernames(conn, wanted)
    except Exception:  # noqa: BLE001
        return {u: u for u in wanted}


def name_of(conn: Any, username: str) -> str:
    return names(conn, [username]).get(username, username)


def existing(conn: Any, usernames: Iterable[str]) -> set[str]:
    """The active Aird accounts among *usernames* (as stored)."""
    wanted = [u for u in dict.fromkeys(str(u) for u in usernames) if u]
    found: set[str] = set()
    for start in range(0, len(wanted), 500):
        chunk = wanted[start : start + 500]
        marks = ",".join("?" * len(chunk))
        try:
            rows = conn.execute(f"SELECT username FROM users WHERE active = 1 AND username IN ({marks})", chunk).fetchall()
        except sqlite3.Error:
            return found
        found.update(str(r[0]) for r in rows)
    return found
