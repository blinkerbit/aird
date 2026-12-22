"""Live updates for My tasks: topic ``planner:<username>`` (docs/planner-api.md §6).

A tab showing My tasks (or the calendar's to-do row) follows its own
``planner:<username>``. When a task someone can see changes, they get
``live_state {topic: "planner:<username>", accountId: <listId>, changed: {tasks: "<id>,<id>"}}``:
the contract's ``{kind: 'tasks', listId, itemIds}``, with the item ids comma-joined
(empty when the change came from elsewhere and the lines aren't known). The tab
then fetches ``/api/next/planner/tasks`` again.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Iterable

from aird.next import live as next_live

logger = logging.getLogger(__name__)

TOPIC = "planner"
FLAG = "planner"
PLUGIN = "lists"
#: Item ids in one frame at most (a bigger change says "something changed": an empty list).
MAX_IDS = 200


def topic(username: str) -> str:
    return f"{TOPIC}:{username}"


def _authorize(username: str, scope: str | None) -> bool:
    return bool(scope) and str(scope).casefold() == str(username or "").casefold()


def area() -> next_live.TopicArea:
    return next_live.TopicArea(name=TOPIC, authorize=_authorize, flag=FLAG, plugin=PLUGIN)


def people(conn: sqlite3.Connection, list_id: str, item_ids: Iterable[str]) -> set[str]:
    """Who hears about tasks of *list_id* changing: the list's people (who may open it) and each task's own people."""
    from aird.next.lists import tasks
    from aird.plugins.collab.live import audience_names

    names: set[str] = set()
    try:
        names |= set(audience_names(conn, "list", list_id))
        row = conn.execute("SELECT organizer FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
        if row is not None and row[0]:
            names.add(str(row[0]))
        for item_id in item_ids:
            names |= set(tasks.people_of(conn, item_id))
    except sqlite3.Error:
        logger.debug("planner: people of %s failed", list_id, exc_info=True)
    names.discard("")
    return names


def tasks_changed(conn: sqlite3.Connection, list_id: str, item_ids: Iterable[str] = (), also: Iterable[str] = ()) -> int:
    """Tell everyone concerned that these tasks of *list_id* changed. Returns how many people were told."""
    from aird.next import planner

    if not planner.on() or not list_id:
        return 0
    ids = sorted({str(i) for i in item_ids if i})
    names = people(conn, list_id, ids) | {str(n) for n in also if n}
    value = ",".join(ids) if len(ids) <= MAX_IDS else ""
    told = 0
    for name in sorted(names, key=str.casefold):
        try:
            next_live.publish_state(name, topic(name), {"tasks": value}, account_id=list_id)
            told += 1
        except ValueError:
            # A username the topic can't carry: they see it at their next fetch.
            continue
        except Exception:  # noqa: BLE001
            logger.debug("planner: live update for %s failed", name, exc_info=True)
    return told
