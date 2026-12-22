"""Send a list reminder once, to everyone the list is shared with.

With the Planner (docs/planner-api.md §8) a reminder goes to the task's people
instead (its assignees, else its line people, else the list's organizer), and
reminders fire for lists whose organizer has the Planner even while the
``reminders`` flag is off.

A line of an end-to-end list (:mod:`aird.next.lists.e2ee`) has sealed text, so
its reminder can't say "‹text› is due": the device sealed that text when the
time was set (and again when the line changed), and it goes out as the sealed
push (docs/e2ee-format.md §8), with "A list reminder is due" for devices
without the key.
"""

from __future__ import annotations

import logging

from aird.plugins.collab.live import audience_names, notify_event
from aird.plugins.collab.schema import collab_conn
from aird.plugins.collab import lists_db
from aird.utils.util import is_feature_enabled

logger = logging.getLogger(__name__)

PLUGIN_FLAG = "reminders"


def is_reminders_enabled() -> bool:
    return is_feature_enabled(PLUGIN_FLAG, False)


def _planner_on() -> bool:
    try:
        from aird.next import planner

        return planner.on()
    except Exception:  # noqa: BLE001
        return False


def _task_people(conn, row: dict) -> set[str] | None:
    """The task's people when its list's organizer has the Planner; None: the list's whole audience, as before."""
    organizer = str(row.get("organizer") or "")
    if not organizer or not _planner_on():
        return None
    from aird.next import planner
    from aird.next.lists import tasks

    if not planner.allows(conn, organizer):
        return None
    return set(tasks.people_of(conn, str(row.get("item_id") or "")))


def fire_due_reminders() -> int:
    flag_on = is_reminders_enabled()
    if not flag_on and not _planner_on():
        return 0
    conn = collab_conn()
    if conn is None:
        return 0
    try:
        if flag_on:
            due = lists_db.claim_due_reminders(conn)
        else:
            from aird.next import planner

            # Only lists whose organizer has the Planner; the others wait for the reminders flag.
            due = lists_db.claim_due_reminders(conn, allow=lambda organizer: planner.allows(conn, organizer))
        sealed_lists = _sealed_lists(conn, due)
        for row in due:
            list_id = str(row.get("list_id") or "")
            item_id = str(row.get("item_id") or "")
            people = _task_people(conn, row)
            if list_id in sealed_lists:
                sealed_reminder(conn, list_id, item_id, recipients=people)
                continue
            text = str(row.get("text") or "Item").strip()
            notify_event(
                conn,
                kind="list",
                artifact_id=list_id,
                actor="",
                preview=f"{text} is due",
                item_id=item_id,
                recipients=people,
            )
        return len(due)
    except Exception:
        logger.debug("list reminders failed", exc_info=True)
        return 0
    finally:
        conn.close()


def _sealed_lists(conn, due: list[dict]) -> set[str]:
    from aird.next.lists import e2ee

    return e2ee.e2e_ids(conn, {str(row.get("list_id") or "") for row in due})


def sealed_reminder(conn, list_id: str, item_id: str, recipients: set[str] | None = None) -> int:
    """An end-to-end line is due: everyone on the list (or *recipients*, the task's people) gets the device's
    sealed text, or the general words.

    Returns how many people were told.
    """
    from urllib.parse import quote

    from aird.next.lists import e2ee
    from aird.next.notifications import store as feed

    sealed = e2ee.push_of(conn, e2ee.KIND, item_id, "remind")
    group = f"list:{list_id}"
    url = f"/lists?id={quote(list_id, safe='')}&note={quote(item_id, safe='')}"
    told = 0
    names = audience_names(conn, "list", list_id) if recipients is None else set(recipients)
    for name in sorted(names):
        if feed.mode(conn, name, "list.reminder") == "off":
            continue
        item = feed.put(
            conn,
            name,
            kind="list.reminder",
            group=f"{group}:remind:{item_id}",
            title=e2ee.FALLBACK_TITLE,
            body=e2ee.REMINDER_FALLBACK,
            url=url,
            push=True,
            sealed=sealed,
        )
        if item is not None:
            told += 1
    return told
