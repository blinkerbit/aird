"""Who may see a blink.

A choice (``Audience`` in the API) is one of:

``{"mode": "chats", "hide": [...]}``
    People with an accepted direct chat with the poster (both sides accepted,
    as ``aird.plugins.chat.db.users_are_connected`` decides), less ``hide``.
``{"mode": "only", "people": [...], "tag": <id>|null, "hide": [...]}``
    The people named, and everyone on one of the poster's own user tags (its
    people and the members of its groups, see aird.next.tags.groups), less
    ``hide``. At least one person or a tag.

There is no "everyone": ``/api/users/search`` reaches every account on the
server, whichever customer it belongs to. The audience is worked out once,
when the blink is posted, and stored with it.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)

MODES = ("chats", "only")
MAX_PEOPLE = 500
SETTING_KEY = "blinks.audience"


class AudienceError(ValueError):
    """A choice the server can't use; ``field`` names the part (``mode``, ``people``, ``tag``, ``hide``)."""

    def __init__(self, field_name: str) -> None:
        super().__init__(field_name)
        self.field = field_name


@dataclass(frozen=True)
class Choice:
    mode: str = "chats"
    people: tuple[str, ...] = ()
    tag: int | None = None
    hide: tuple[str, ...] = field(default_factory=tuple)

    def to_json(self) -> dict[str, Any]:
        return {"mode": self.mode, "people": list(self.people), "tag": self.tag, "hide": list(self.hide)}


DEFAULT = Choice()


def _names(raw: Any, field_name: str) -> tuple[str, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list) or len(raw) > MAX_PEOPLE:
        raise AudienceError(field_name)
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip() or len(item) > 200:
            raise AudienceError(field_name)
        name = item.strip()
        if name not in out:
            out.append(name)
    return tuple(out)


def parse(raw: Any) -> Choice:
    """A choice as the client sent it (not yet checked against the database)."""
    if raw is None:
        return DEFAULT
    if not isinstance(raw, dict):
        raise AudienceError("audience")
    mode = raw.get("mode", "chats")
    if mode not in MODES:
        raise AudienceError("mode")
    hide = _names(raw.get("hide"), "hide")
    if mode == "chats":
        return Choice(mode="chats", hide=hide)
    people = _names(raw.get("people"), "people")
    tag = raw.get("tag")
    if tag is not None and (isinstance(tag, bool) or not isinstance(tag, int) or tag <= 0):
        raise AudienceError("tag")
    if not people and tag is None:
        raise AudienceError("people")
    return Choice(mode="only", people=people, tag=tag, hide=hide)


def canonical_users(conn: sqlite3.Connection, names: Iterable[str]) -> dict[str, str]:
    """Each name given -> the active account it names (exact, else the only case-insensitive match)."""
    wanted = [str(n) for n in dict.fromkeys(names) if str(n or "").strip()]
    if not wanted:
        return {}
    found: dict[str, str] = {}
    marks = ",".join("?" * len(wanted))
    try:
        rows = conn.execute(
            f"SELECT username FROM users WHERE username IN ({marks}) AND COALESCE(active, 1) = 1", wanted
        ).fetchall()
    except sqlite3.Error:
        return {}
    for row in rows:
        found[str(row[0])] = str(row[0])
    for name in wanted:
        if name in found:
            continue
        rows = conn.execute(
            "SELECT username FROM users WHERE username = ? COLLATE NOCASE AND COALESCE(active, 1) = 1 LIMIT 2",
            (name,),
        ).fetchall()
        if len(rows) == 1:
            found[name] = str(rows[0][0])
    return found


def chat_peers(username: str) -> set[str]:
    """People with an accepted direct chat with *username* (both sides accepted)."""
    try:
        from aird.plugins.chat.mailbox import mailbox
    except ImportError:
        return set()
    try:
        with mailbox(username) as box:
            rows = box.conn.execute(
                """
                SELECT peer.username FROM conversations c
                JOIN members me ON me.conversation_id = c.id AND me.username = ?
                JOIN members peer ON peer.conversation_id = c.id AND peer.username != ?
                WHERE c.kind = 'dm'
                  AND (SELECT COUNT(*) FROM members m WHERE m.conversation_id = c.id) = 2
                  AND COALESCE(me.accepted, 1) = 1
                  AND COALESCE(peer.accepted, 1) = 1
                """,
                (username, username),
            ).fetchall()
    except Exception:
        logger.debug("blinks: could not read %s's chats", username, exc_info=True)
        return set()
    return {str(row[0]) for row in rows if row[0]}


def own_tags(conn: sqlite3.Connection, owner: str) -> list[dict[str, Any]]:
    """The poster's user tags with their members (people and groups' members, as they are now): ``[{id, name, members: [...]}]``.

    Automatic tags have no people and aren't offered.
    """
    from aird.next.tags.groups import tag_members

    sql = "SELECT id, name FROM user_tags WHERE owner_username = ?"
    try:
        try:
            rows = conn.execute(sql + " AND system_key IS NULL ORDER BY name COLLATE NOCASE", (owner,)).fetchall()
        except sqlite3.OperationalError:
            rows = conn.execute(sql + " ORDER BY name COLLATE NOCASE", (owner,)).fetchall()
    except sqlite3.Error:
        return []
    out: list[dict[str, Any]] = []
    for row in rows:
        members = sorted(name for name in tag_members(conn, int(row[0])) if name and name != owner)
        out.append({"id": int(row[0]), "name": str(row[1] or ""), "members": members})
    return out


def _tag_members(conn: sqlite3.Connection, owner: str, tag_id: int) -> list[str] | None:
    """Members of the poster's own tag *tag_id* (with its groups' members), or None when it isn't theirs."""
    from aird.next.tags.groups import tag_members

    try:
        row = conn.execute("SELECT owner_username FROM user_tags WHERE id = ?", (tag_id,)).fetchone()
    except sqlite3.Error:
        return None
    if row is None or str(row[0] or "") != owner:
        return None
    return sorted(name for name in tag_members(conn, int(tag_id)) if name)


def resolve(conn: sqlite3.Connection, poster: str, choice: Choice) -> tuple[Choice, set[str]]:
    """The choice with names as the accounts spell them, and who it reaches (never the poster).

    Unknown people in ``people`` are refused (``AudienceError("people")``), a tag
    that isn't the poster's too (``"tag"``); unknown names in ``hide`` are dropped.
    """
    hide_map = canonical_users(conn, choice.hide)
    hide = tuple(dict.fromkeys(hide_map[n] for n in choice.hide if n in hide_map and hide_map[n] != poster))
    if choice.mode == "chats":
        reach = chat_peers(poster)
        return Choice(mode="chats", hide=hide), {name for name in reach if name != poster} - set(hide)
    people_map = canonical_users(conn, choice.people)
    if any(name not in people_map for name in choice.people):
        raise AudienceError("people")
    people = tuple(dict.fromkeys(people_map[n] for n in choice.people if people_map[n] != poster))
    reach = set(people)
    if choice.tag is not None:
        members = _tag_members(conn, poster, choice.tag)
        if members is None:
            raise AudienceError("tag")
        reach |= set(canonical_users(conn, members).values())
    reach.discard(poster)
    return Choice(mode="only", people=people, tag=choice.tag, hide=hide), reach - set(hide)


def load_default(conn: sqlite3.Connection, username: str) -> Choice:
    """The poster's last choice (``blinks.audience`` in their settings), else People I chat with."""
    from aird.next.core.settings import get_setting

    try:
        item = get_setting(conn, username, SETTING_KEY)
    except sqlite3.Error:
        return DEFAULT
    if not item:
        return DEFAULT
    try:
        return parse(item.get("value"))
    except AudienceError:
        return DEFAULT


def save_default(conn: sqlite3.Connection, username: str, choice: Choice) -> None:
    """Remember *choice* as the poster's default (best effort: a racing write just loses)."""
    from aird.next.core.settings import Conflict, ensure_schema, get_setting, put_setting

    try:
        ensure_schema(conn)
        current = get_setting(conn, username, SETTING_KEY)
        if current and current.get("value") == choice.to_json():
            return
        put_setting(conn, username, SETTING_KEY, choice.to_json(), int(current["version"]) if current else 0)
    except (Conflict, ValueError, sqlite3.Error):
        logger.debug("blinks: could not save %s's audience", username, exc_info=True)
