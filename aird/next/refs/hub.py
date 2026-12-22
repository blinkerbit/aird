"""A person's peek as a hub (docs/references-plan.md, "More features" 7): what you have with someone.

``GET /api/refs/hub/<username>`` → ::

    {person: {username, name, active, email?, online?},
     lists: [{id, slug, title, url, done, total}],
     polls: [{id, slug, title, url, closed}],
     meetings: [{id, slug, title, url, startsAt, endsAt, state, live}]}

Only the Aird parts: the browser adds recent mail and calendar events from
its own JMAP, which the server never reads for this.

* **Lists and polls you share:** both of you can open it and both of you are
  on it (its organiser, its people, or a line's people), newest first, at most
  :data:`MAX_ITEMS` each. Public items that only one of you is on don't count.
* **Meetings together:** both of you are its organiser or invited, it isn't
  over, and it has a time or a call running now; soonest first (a running call
  first of all), at most :data:`MAX_MEETINGS`.
* **Online now:** only when you share a chat with them (chat shows presence to
  the people someone chats with, and no one else). Absent otherwise.
* **Email:** their Aird mailbox address, which tells no more than the username.
* A removed account answers ``active: false`` and nothing else; a name that
  isn't an account is 404, as is your own (a hub with yourself has nothing).

Every section's own rules decide access (``places.may_view_*``, with the
section on for the person), checked on every call, never remembered.

End-to-end (flag ``e2ee``): the hub reads no sealed content. An item whose
title is sealed has ``title: ""`` (the page shows "Untitled") and carries
``sealedTitle``, ``space`` and ``field`` for a device that opens it
(:mod:`aird.next.refs.sealed`); the old Android app gets ``e2e:
"required-app-update"`` on it.
"""

from __future__ import annotations

import logging
import sqlite3
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

from aird.next.core.http import ApiError
from aird.next.refs import e2ee, kinds, people, places, sealed
from aird.next.refs.handlers import _RefsHandler

logger = logging.getLogger(__name__)

MAX_ITEMS = 5
MAX_MEETINGS = 3
#: Candidates read before the access checks (newest first).
SCAN = 200


def _rows(conn: Any, sql: str, args: tuple[Any, ...]) -> list[sqlite3.Row]:
    try:
        return conn.execute(sql, args).fetchall()
    except sqlite3.Error:  # a section's tables aren't there on this server
        return []


def _names(conn: Any, sql: str, args: tuple[Any, ...]) -> set[str]:
    return {str(row[0]) for row in _rows(conn, sql, args) if row[0]}


# --------------------------------------------------------------------------- the person


def _mailbox(conn: Any, username: str) -> str:
    rows = _rows(conn, "SELECT address FROM mailboxes WHERE username = ?", (username,))
    return str(rows[0][0]) if rows and rows[0][0] else ""


def _user_id(conn: Any, username: str) -> int | None:
    rows = _rows(conn, "SELECT id FROM users WHERE username = ?", (username,))
    try:
        return int(rows[0][0]) if rows else None
    except (TypeError, ValueError):
        return None


def online(conn: Any, viewer: str, username: str) -> bool | None:
    """Whether *username* is online, told only to someone who shares a chat with them; None otherwise."""
    uid = _user_id(conn, username)
    if uid is None:
        return None
    try:
        from aird.plugins.chat import db as chat_db
        from aird.plugins.chat.service import get_chat_hub

        if uid not in set(chat_db.peer_user_ids_for_presence(viewer)):
            return None
        return uid in get_chat_hub().online_user_ids()
    except Exception:  # noqa: BLE001 - no chat here, or no mailbox yet: say nothing
        logger.debug("refs.hub: presence of %s failed", username, exc_info=True)
        return None


def person(conn: Any, viewer: str, found: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"username": found["username"], "name": found["name"], "active": bool(found["active"])}
    if not found["active"]:
        return out
    email = _mailbox(conn, found["username"])
    if email:
        out["email"] = email
    is_online = online(conn, viewer, found["username"])
    if is_online is not None:
        out["online"] = is_online
    return out


# --------------------------------------------------------------------------- sealed titles


def _titled(entry: dict[str, Any], kind: str, item_id: str, row: Any) -> dict[str, Any]:
    """*entry* with a sealed title moved out of ``title`` (``sealedTitle`` + where it opens)."""
    title = entry.get("title")
    if not sealed.is_sealed(title):
        return entry
    where = sealed.title_where(None, kind, item_id, row=row)
    entry = {**entry, "title": ""}
    if where is not None:
        entry.update(sealedTitle=title, space=where[0], field=where[1])
    return entry


# --------------------------------------------------------------------------- lists and polls


def _lists(conn: Any, viewer: str, other: str) -> list[dict[str, Any]]:
    from aird.plugins.collab import lists_db

    if not (places.section_on(conn, "lists", viewer) and places.section_on(conn, "lists", other)):
        return []
    on_list = """(l.organizer = ?
              OR l.id IN (SELECT list_id FROM list_participants WHERE username = ?)
              OR l.id IN (SELECT list_id FROM list_item_members WHERE username = ?))"""
    rows = _rows(
        conn,
        f"SELECT * FROM collab_lists l WHERE {on_list} AND {on_list} ORDER BY l.updated_at DESC LIMIT ?",
        (other, other, other, viewer, viewer, viewer, SCAN),
    )
    out: list[dict[str, Any]] = []
    for row in rows:
        list_id = str(row["id"])
        on_it = {str(row["organizer"] or "")}
        on_it |= _names(conn, "SELECT username FROM list_participants WHERE list_id = ?", (list_id,))
        on_it |= _names(conn, "SELECT username FROM list_item_members WHERE list_id = ?", (list_id,))
        if viewer not in on_it or other not in on_it:
            continue
        if not (places.may_view_list(conn, row, viewer) and places.may_view_list(conn, row, other)):
            continue
        items = _rows(conn, "SELECT kind, done FROM list_items WHERE list_id = ?", (list_id,))
        progress = lists_db._progress_from_items(items)
        out.append(_titled({
            "id": list_id,
            "slug": str(row["slug"] or ""),
            "title": str(row["title"] or ""),
            "url": f"/lists?id={quote(list_id, safe='')}",
            "done": int(progress.get("done", 0)),
            "total": int(progress.get("total", 0)),
        }, kinds.LIST, list_id, row))
        if len(out) >= MAX_ITEMS:
            break
    return out


def _polls(conn: Any, viewer: str, other: str) -> list[dict[str, Any]]:
    from aird.plugins.collab.status import poll_open

    if not (places.section_on(conn, "polls", viewer) and places.section_on(conn, "polls", other)):
        return []
    on_poll = "(p.organizer = ? OR p.id IN (SELECT poll_id FROM poll_participants WHERE username = ?))"
    rows = _rows(
        conn,
        f"SELECT * FROM polls p WHERE {on_poll} AND {on_poll} ORDER BY p.updated_at DESC LIMIT ?",
        (other, other, viewer, viewer, SCAN),
    )
    out: list[dict[str, Any]] = []
    for row in rows:
        poll_id = str(row["id"])
        on_it = {str(row["organizer"] or "")} | _names(conn, "SELECT username FROM poll_participants WHERE poll_id = ?", (poll_id,))
        if viewer not in on_it or other not in on_it:
            continue
        if not (places.may_view_poll(conn, row, viewer) and places.may_view_poll(conn, row, other)):
            continue
        out.append(_titled({
            "id": poll_id,
            "slug": str(row["slug"] or ""),
            "title": str(row["question"] or ""),
            "url": f"/polls?id={quote(poll_id, safe='')}",
            "closed": not poll_open(row["closes_at"]),
        }, kinds.POLL, poll_id, row))
        if len(out) >= MAX_ITEMS:
            break
    return out


# --------------------------------------------------------------------------- meetings


def _instant(value: Any) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        found = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return found if found.tzinfo else found.replace(tzinfo=timezone.utc)


def _meetings(conn: Any, viewer: str, other: str, now: datetime | None = None) -> list[dict[str, Any]]:
    from aird.plugins.collab import meet_db

    if not (places.section_on(conn, "meet", viewer) and places.section_on(conn, "meet", other)):
        return []
    rows = _rows(
        conn,
        """SELECT * FROM meets m
           WHERE (m.organizer = ? OR m.id IN (SELECT meet_id FROM meet_participants WHERE username = ?))
             AND (m.organizer = ? OR m.id IN (SELECT meet_id FROM meet_participants WHERE username = ?))
             AND (m.ended_at IS NULL OR m.ended_at = '')
           ORDER BY m.created_at DESC LIMIT ?""",
        (viewer, viewer, other, other, SCAN),
    )
    at = now or datetime.now(timezone.utc)
    found: list[tuple[int, datetime, dict[str, Any]]] = []
    for row in rows:
        shown = meet_db._meet_row(row, viewer)
        state = str(shown.get("state") or "")
        if state == "past":
            continue
        start, end = _instant(shown.get("starts_at")), _instant(shown.get("ends_at"))
        running = bool(shown.get("in_call"))
        # Something to meet at: a call now, or a time that hasn't passed.
        if not running and (start is None or (end or start) < at):
            continue
        if not places.may_view_meet(conn, row, viewer):
            continue
        found.append((0 if running else 1, start or at, _titled({
            "id": str(row["id"]),
            "slug": str(row["slug"] or ""),
            "title": str(row["title"] or ""),
            "url": f"/meet/{quote(str(row['slug'] or ''), safe='')}",
            "startsAt": str(shown.get("starts_at") or ""),
            "endsAt": str(shown.get("ends_at") or ""),
            "state": state,
            "live": running,
        }, kinds.MEET, str(row["id"]), row)))
    found.sort(key=lambda entry: (entry[0], entry[1]))
    return [entry[2] for entry in found[:MAX_MEETINGS]]


# --------------------------------------------------------------------------- the whole hub


def hub(conn: Any, viewer: str, username: str) -> dict[str, Any] | None:
    """What *viewer* has with *username*, or None when there is no such account (or it is the viewer)."""
    found = people.user(conn, username)
    if found is None or found["username"] == viewer:
        return None
    other = str(found["username"])
    out: dict[str, Any] = {"person": person(conn, viewer, found), "lists": [], "polls": [], "meetings": []}
    if not found["active"]:
        return out
    for key, part in (("lists", _lists), ("polls", _polls), ("meetings", _meetings)):
        try:
            out[key] = part(conn, viewer, other)
        except Exception:  # noqa: BLE001 - one part failing leaves the others
            logger.warning("refs.hub: %s with %s failed", key, other, exc_info=True)
    return out


class HubHandler(_RefsHandler):
    def get(self, username: str) -> None:
        wanted = str(username or "").strip()
        if not wanted or len(wanted) > 128:
            raise ApiError(404, "not_found")
        viewer = self.username

        def work(conn: Any) -> dict[str, Any]:
            answer = hub(conn, viewer, wanted)
            if answer is None:
                raise ApiError(404, "not_found")
            agent = self.request.headers.get("User-Agent")
            for key in ("lists", "polls", "meetings"):
                answer[key] = [e2ee.mark_for_app(item, agent, sealed="sealedTitle" in item) for item in answer[key]]
            return answer

        self.run(work)
