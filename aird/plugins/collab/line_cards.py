"""A list line's card in a chat (the Planner): ``{kind: 'line', id: <itemId>, title, snapshot: {done}}``.

Posted through chat's cards route (``POST /api/chat/conversations/<id>/cards``
``{kind: 'line', id}``), by someone who may open the line's list, for a task
(a checkbox line), while the Planner applies to them.

**Access.** A line card gives nobody anything: it isn't linked to the chat (no
``collab_conv_refs`` row, so no access through the chat), unlike a list card.
People in the chat who can't open the list see the words the card was posted
with and whether the task is done, with Open (which then says they can't).
The tick works only for people who may change that line (:func:`may_tick`,
the store's rule for ``done``), and the tick's route checks it again
(``POST /api/next/planner/tasks/<itemId>``).

**Words.** In a plain chat the title is the line's own first line, read from
the database (never from the request), for a plain list; for an end-to-end
list it is empty, because the server never had the words. In an end-to-end
chat the words travel in the sealed message, as for list cards
(:mod:`aird.plugins.collab.chat_cards`, docs/e2ee-format.md §6.2), and the
card keeps the item and ``done`` only.

**Live.** ``collab_line_cards`` records which chats show which lines (and
the list each was posted from, so a deleted line's chats are still told).
:func:`states` is what chat's refs route answers as ``lines``: each line's
``done`` now (a yes or no, like a list card's counts), whether it is still a
task, whether the reader may tick it or open its list, and, for people who may open an
end-to-end list, the sealed words and the list's id so their device can open
them. :func:`chats_of_list` lets a change to the list tell those chats' people
to load it again (``aird.plugins.collab.live``).
"""

from __future__ import annotations

import logging
import sqlite3
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger(__name__)

KIND = "line"
#: The title a plain card keeps, at most.
TITLE_MAX = 200
#: The newest line cards of a chat whose state the refs route gives.
STATES_MAX = 200


class Refused(Exception):
    """The card can't be posted: ``status`` and the ``error`` words (chat's old error shape)."""

    def __init__(self, status: int, error: str) -> None:
        super().__init__(error)
        self.status = status
        self.error = error


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _looks_sealed(text: str) -> bool:
    return text.startswith("e2e1.")


def title_of(text: Any) -> str:
    """A line's first line, spaces squeezed, at most :data:`TITLE_MAX` characters ('' for sealed words)."""
    raw = str(text or "").strip()
    if _looks_sealed(raw):
        return ""
    first = " ".join(raw.split("\n", 1)[0].split())
    return first if len(first) <= TITLE_MAX else first[: TITLE_MAX - 1] + "…"


def _line(conn: sqlite3.Connection, item_id: str) -> tuple[sqlite3.Row | None, sqlite3.Row | None]:
    item = conn.execute("SELECT * FROM list_items WHERE id = ?", (item_id,)).fetchone()
    if item is None:
        return None, None
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (item["list_id"],)).fetchone()
    return item, row


def _is_task(item: sqlite3.Row) -> bool:
    return str(item["kind"] or "checkbox") == "checkbox"


def _sealed_list(conn: sqlite3.Connection, list_id: str) -> bool:
    from aird.next.lists import e2ee

    return e2ee.is_e2e(conn, list_id)


def may_tick(conn: sqlite3.Connection, row: sqlite3.Row | None, item: sqlite3.Row | None, username: str) -> bool:
    """Whether *username* may tick this task: who may change the line, or an assignee who may act on it (the store's rule)."""
    from aird.next.lists import records
    from aird.next.lists import tasks
    from aird.plugins.collab import lists_db

    if row is None or item is None or not username or not _is_task(item):
        return False
    if not records.may_view(conn, row, username):
        return False
    item_id = str(item["id"])
    if records.may_edit_item(conn, row, item_id, username):
        return True
    mine = username.casefold() in {name.casefold() for name in tasks.assignee_names(conn, item_id)}
    return bool(tasks.on() and mine and lists_db.may_act(conn, row, item_id, username))


def prepare(conn: sqlite3.Connection, item_id: str, username: str) -> dict[str, Any]:
    """The card for *item_id* as *username* posts it: ``{title, snapshot}``; :class:`Refused` when they may not."""
    from aird.next.lists import records

    item, row = _line(conn, str(item_id or ""))
    if item is None or not records.may_view(conn, row, username):
        raise Refused(403, "Forbidden")
    if not _is_task(item):
        raise Refused(400, "Only tasks can be sent")
    title = "" if _sealed_list(conn, str(row["id"])) else title_of(item["text"])
    return {"title": title, "snapshot": {"done": bool(item["done"])}}


def record(conn: sqlite3.Connection, conversation_id: str, item_id: str, username: str) -> None:
    """Remember that *conversation_id* shows a card of *item_id*, and the line's list (for its live state, also once deleted)."""
    found = conn.execute("SELECT list_id FROM list_items WHERE id = ?", (item_id,)).fetchone()
    conn.execute(
        "INSERT OR IGNORE INTO collab_line_cards (conversation_id, item_id, created_by, created_at, list_id) VALUES (?, ?, ?, ?, ?)",
        (conversation_id, item_id, username, _now(), str(found[0]) if found and found[0] else None),
    )
    conn.commit()


def states(conn: sqlite3.Connection, conversation_id: str, username: str) -> list[dict[str, Any]]:
    """The line cards of *conversation_id* as *username* sees them now (see the module docstring)."""
    from aird.next.lists import e2ee
    from aird.next.lists import records

    try:
        rows = conn.execute(
            """SELECT i.*, c.item_id AS card_item
               FROM collab_line_cards c LEFT JOIN list_items i ON i.id = c.item_id
               WHERE c.conversation_id = ? ORDER BY c.created_at DESC LIMIT ?""",
            (conversation_id, STATES_MAX),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    lists: dict[str, sqlite3.Row | None] = {}
    sealed = e2ee.e2e_ids(conn, {str(r["list_id"]) for r in rows if r["list_id"]})
    out: list[dict[str, Any]] = []
    for item in rows:
        item_id = str(item["card_item"])
        list_id = str(item["list_id"] or "")
        if not list_id:
            out.append({"id": item_id, "gone": True})
            continue
        if list_id not in lists:
            lists[list_id] = records.list_row(conn, list_id)
        row = lists[list_id]
        state: dict[str, Any] = {
            "id": item_id,
            "done": bool(item["done"]),
            "task": _is_task(item),
            "canChange": may_tick(conn, row, item, username),
            # Open leads somewhere only for people who may open the list.
            "canOpen": bool(row is not None and records.may_view(conn, row, username)),
        }
        if list_id in sealed and records.may_view(conn, row, username):
            # Their device opens the words with the list's keys (space list:<id>, field item:<id>:text).
            state["listId"] = list_id
            state["text"] = str(item["text"] or "")
        out.append(state)
    return out


def chats_of_list(conn: sqlite3.Connection, list_id: str) -> list[tuple[str, str]]:
    """``(conversation_id, posted_by)`` of the chats showing a card of a line now in *list_id*, or posted from it (deleted since, too)."""
    try:
        rows = conn.execute(
            """SELECT conversation_id, MIN(created_by) FROM (
                   SELECT c.conversation_id, c.created_by
                   FROM collab_line_cards c JOIN list_items i ON i.id = c.item_id
                   WHERE i.list_id = ?
                   UNION ALL
                   SELECT conversation_id, created_by FROM collab_line_cards WHERE list_id = ?
               ) GROUP BY conversation_id""",
            (list_id, list_id),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    return [(str(r[0]), str(r[1] or "")) for r in rows if r[0]]
