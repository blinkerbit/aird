"""Send a list reminder once, to everyone the list is shared with.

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


def fire_due_reminders() -> int:
    if not is_reminders_enabled():
        return 0
    conn = collab_conn()
    if conn is None:
        return 0
    try:
        due = lists_db.claim_due_reminders(conn)
        sealed_lists = _sealed_lists(conn, due)
        for row in due:
            list_id = str(row.get("list_id") or "")
            item_id = str(row.get("item_id") or "")
            if list_id in sealed_lists:
                sealed_reminder(conn, list_id, item_id)
                continue
            text = str(row.get("text") or "Item").strip()
            notify_event(
                conn,
                kind="list",
                artifact_id=list_id,
                actor="",
                preview=f"{text} is due",
                item_id=item_id,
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


def sealed_reminder(conn, list_id: str, item_id: str) -> int:
    """An end-to-end line is due: everyone on the list gets the device's sealed text, or the general words.

    Returns how many people were told.
    """
    from urllib.parse import quote

    from aird.next.lists import e2ee
    from aird.next.notifications import store as feed

    sealed = e2ee.push_of(conn, e2ee.KIND, item_id, "remind")
    group = f"list:{list_id}"
    url = f"/lists?id={quote(list_id, safe='')}&note={quote(item_id, safe='')}"
    told = 0
    for name in sorted(audience_names(conn, "list", list_id)):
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
