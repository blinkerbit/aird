"""Places where references are written, and who may open them.

A place is an EntityKind and an id:

``chat.conversation``
    ``<conversationId>`` or ``<conversationId>/<messageId>`` (one message).
    Open to the chat's accepted members.
``lists.item``
    A line id; open to whoever may open its list (line people included).
``lists.list`` / ``polls.poll`` / ``meet.room``
    Open by the item's own rules.
``mail.email`` / ``calendar.event``
    The server can't read these, so the writer says who is in them
    (``audience``, Aird usernames); open to the writer and the audience.
``person``
    One person (a share made by "Allow" on an access request).

Another package can describe a place kind of its own with :func:`register_place`.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from aird.next import flags

logger = logging.getLogger(__name__)

CHAT = "chat.conversation"
LINE = "lists.item"
LIST = "lists.list"
POLL = "polls.poll"
MEET = "meet.room"
MAIL = "mail.email"
EVENT = "calendar.event"
PERSON = "person"

#: Places the server can't read: their people come with the uses (``audience``).
AUDIENCE_KINDS = frozenset({MAIL, EVENT})
#: Places a browser may report uses for over HTTP (POST /api/refs/uses).
REPORTED = frozenset({CHAT, MAIL, EVENT})

#: kind -> (flag, plugin) a viewer needs for the section.
SECTIONS = {"lists": ("lists", "lists"), "polls": ("polls", "polls"), "meet": ("meet", "meet")}


@dataclass(frozen=True)
class Place:
    """How one place kind answers "may this person open it" and "what is it called, where is it"."""

    #: (conn, viewer, place_id, audience of the uses there, author) -> bool
    may_view: Callable[[Any, str, str, set[str], str], bool]
    #: (conn, viewer, place_id, stored title) -> (title, url)
    describe: Callable[[Any, str, str, str], tuple[str, str]]


def section_on(conn: Any, section: str, viewer: str) -> bool:
    """The viewer may use Lists, Polls or Meetings (flag on and plugin theirs)."""
    flag, plugin = SECTIONS[section]
    if not flags.enabled(flag):
        return False
    try:
        from aird.plugins.access import user_may_use_plugin

        return bool(user_may_use_plugin(plugin, viewer, getattr(conn, "conn", conn)))
    except Exception:  # noqa: BLE001
        logger.debug("refs: plugin check %s failed", plugin, exc_info=True)
        return False


def root(place_kind: str, place_id: str) -> tuple[str, str]:
    """The place a share follows: a chat message's chat; anything else itself."""
    if place_kind == CHAT:
        return CHAT, str(place_id).split("/", 1)[0]
    return place_kind, str(place_id)


# --------------------------------------------------------------------------- rows


def list_row(conn: Any, list_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()


def line_row(conn: Any, item_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT id, list_id, text, done, kind FROM list_items WHERE id = ?", (item_id,)).fetchone()


def poll_row(conn: Any, poll_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM polls WHERE id = ?", (poll_id,)).fetchone()


def meet_row(conn: Any, meet_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()


def may_view_list(conn: Any, row: sqlite3.Row | None, viewer: str) -> bool:
    if row is None or not section_on(conn, "lists", viewer):
        return False
    from aird.plugins.collab import lists_db

    try:
        return bool(lists_db._user_may_view(conn, row, viewer))
    except Exception:  # noqa: BLE001 - when in doubt, no
        logger.debug("refs: list access check failed", exc_info=True)
        return False


def may_view_poll(conn: Any, row: sqlite3.Row | None, viewer: str) -> bool:
    if row is None or not section_on(conn, "polls", viewer):
        return False
    from aird.plugins.collab import polls_db

    try:
        return bool(polls_db._user_may_view(conn, row, viewer))
    except Exception:  # noqa: BLE001
        logger.debug("refs: poll access check failed", exc_info=True)
        return False


def may_view_meet(conn: Any, row: sqlite3.Row | None, viewer: str) -> bool:
    if row is None or not section_on(conn, "meet", viewer):
        return False
    from aird.plugins.collab import meet_db

    try:
        return bool(meet_db._user_may_view(conn, row, viewer))
    except Exception:  # noqa: BLE001
        logger.debug("refs: meeting access check failed", exc_info=True)
        return False


def in_chat(viewer: str, conversation_id: str) -> bool:
    from aird.plugins.collab import chat_access

    try:
        return conversation_id in chat_access.member_convs(viewer, [conversation_id])
    except Exception:  # noqa: BLE001
        return False


def chat_title(viewer: str, conversation_id: str) -> str:
    from aird.plugins.collab import chat_access

    try:
        conv = chat_access.conversation_of(viewer, conversation_id)
    except Exception:  # noqa: BLE001
        conv = None
    return str(conv["title"]) if conv else ""


def chat_members(viewer: str, conversation_id: str) -> list[str]:
    from aird.plugins.collab import chat_access

    try:
        conv = chat_access.conversation_of(viewer, conversation_id)
    except Exception:  # noqa: BLE001
        conv = None
    return list(conv["members"]) if conv else []


# --------------------------------------------------------------------------- the built-in place kinds


def _chat_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    return in_chat(viewer, str(place_id).split("/", 1)[0])


def _chat_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    cid, _sep, mid = str(place_id).partition("/")
    url = f"/chat?c={quote(cid, safe='')}" + (f"&m={quote(mid, safe='')}" if mid else "")
    return chat_title(viewer, cid) or stored, url


def _line_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    line = line_row(conn, place_id)
    return line is not None and may_view_list(conn, list_row(conn, str(line["list_id"])), viewer)


def _line_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    line = line_row(conn, place_id)
    listed = list_row(conn, str(line["list_id"])) if line is not None else None
    if listed is None:
        return stored, ""
    return str(listed["title"] or stored), f"/lists?id={quote(str(listed['id']), safe='')}&note={quote(str(place_id), safe='')}"


def _list_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    return may_view_list(conn, list_row(conn, place_id), viewer)


def _list_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    row = list_row(conn, place_id)
    return (str(row["title"] or stored) if row else stored), f"/lists?id={quote(str(place_id), safe='')}"


def _poll_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    return may_view_poll(conn, poll_row(conn, place_id), viewer)


def _poll_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    row = poll_row(conn, place_id)
    return (str(row["question"] or stored) if row else stored), f"/polls?id={quote(str(place_id), safe='')}"


def _meet_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    return may_view_meet(conn, meet_row(conn, place_id), viewer)


def _meet_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    row = meet_row(conn, place_id)
    if row is None:
        return stored, ""
    return str(row["title"] or stored), f"/meet/{quote(str(row['slug'] or ''), safe='')}"


def _audience_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    return bool(viewer) and (viewer == author or viewer in audience)


def _mail_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    # A mail place id is "<account>/<email id>" (Mail's own link: /mail?account=…&email=…).
    account, _, email = str(place_id).partition("/")
    if not email:
        return stored, f"/mail?email={quote(account, safe='')}"
    return stored, f"/mail?account={quote(account, safe='')}&email={quote(email, safe='')}"


def _event_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    return stored, f"/calendar?event={quote(str(place_id), safe='')}"


def _person_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    return bool(viewer) and viewer == place_id


def _person_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    return stored, ""


_PLACES: dict[str, Place] = {
    CHAT: Place(_chat_view, _chat_describe),
    LINE: Place(_line_view, _line_describe),
    LIST: Place(_list_view, _list_describe),
    POLL: Place(_poll_view, _poll_describe),
    MEET: Place(_meet_view, _meet_describe),
    MAIL: Place(_audience_view, _mail_describe),
    EVENT: Place(_audience_view, _event_describe),
    PERSON: Place(_person_view, _person_describe),
}


def register_place(kind: str, place: Place) -> None:
    """Describe (or re-describe) a place kind, for example Mail's better links to a message."""
    _PLACES[kind] = place


def known(kind: str) -> bool:
    return kind in _PLACES


def place_audience(conn: Any, place_kind: str, place_id: str) -> tuple[set[str], set[str]]:
    """(audience, authors) recorded with the uses of this place (and, for a chat, its messages)."""
    if place_kind == CHAT and "/" not in str(place_id):
        rows = conn.execute(
            "SELECT author, audience_json FROM ref_uses WHERE place_kind = ? AND (place_id = ? OR substr(place_id, 1, ?) = ?)",
            (place_kind, place_id, len(place_id) + 1, place_id + "/"),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT author, audience_json FROM ref_uses WHERE place_kind = ? AND place_id = ?", (place_kind, place_id)
        ).fetchall()
    audience: set[str] = set()
    authors: set[str] = set()
    for row in rows:
        if row[0]:
            authors.add(str(row[0]))
        audience |= audience_of(row[1])
    return audience, authors


def audience_of(raw: Any) -> set[str]:
    try:
        value = json.loads(raw) if raw else []
    except (TypeError, ValueError):
        return set()
    return {str(v) for v in value if isinstance(v, str) and v} if isinstance(value, list) else set()


def may_view(conn: Any, viewer: str, place_kind: str, place_id: str, *, audience: set[str] | None = None,
             author: str = "") -> bool:
    """Whether *viewer* may open the place. Audience places read who is in them from their uses."""
    place = _PLACES.get(place_kind)
    if place is None or not viewer:
        return False
    if audience is None and place_kind in AUDIENCE_KINDS:
        audience, authors = place_audience(conn, place_kind, place_id)
        if viewer in authors:
            return True
    try:
        return bool(place.may_view(conn, viewer, str(place_id), audience or set(), author))
    except Exception:  # noqa: BLE001 - when in doubt, no
        logger.debug("refs: place check %s failed", place_kind, exc_info=True)
        return False


def describe(conn: Any, viewer: str, place_kind: str, place_id: str, stored_title: str = "") -> tuple[str, str]:
    place = _PLACES.get(place_kind)
    if place is None:
        return stored_title, ""
    try:
        return place.describe(conn, viewer, str(place_id), stored_title)
    except Exception:  # noqa: BLE001
        logger.debug("refs: describing %s failed", place_kind, exc_info=True)
        return stored_title, ""


def people_of(conn: Any, place_kind: str, place_id: str, *, viewer: str = "") -> set[str]:
    """Who can open the place now, as far as the server knows (for telling their tabs to re-resolve)."""
    found: set[str] = set()
    try:
        if place_kind == CHAT:
            found.update(chat_members(viewer, str(place_id).split("/", 1)[0]) if viewer else [])
        elif place_kind in (LINE, LIST):
            list_id = place_id
            if place_kind == LINE:
                line = line_row(conn, place_id)
                list_id = str(line["list_id"]) if line is not None else ""
            if list_id:
                from aird.plugins.collab import lists_db

                found.update(lists_db.involved_usernames(conn, list_id))
        elif place_kind == POLL:
            row = poll_row(conn, place_id)
            if row is not None:
                found.add(str(row["organizer"]))
                found.update(str(r[0]) for r in conn.execute(
                    "SELECT username FROM poll_participants WHERE poll_id = ?", (place_id,)).fetchall())
        elif place_kind in AUDIENCE_KINDS:
            audience, authors = place_audience(conn, place_kind, place_id)
            found |= audience | authors
        elif place_kind == PERSON:
            found.add(str(place_id))
    except Exception:  # noqa: BLE001
        logger.debug("refs: people of %s failed", place_kind, exc_info=True)
    found.discard("")
    return found
