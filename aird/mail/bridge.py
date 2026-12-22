"""Copy meets and list reminders onto the mailbox calendar."""

from __future__ import annotations

import logging
from datetime import timedelta

from aird.mail.address import mailbox_address
from aird.mail.calendar import remove_source, save_event
from aird.mail.otp import parse_stamp, stamp
from aird.services.email_service import public_base_url
from aird.utils.util import is_feature_enabled

logger = logging.getLogger(__name__)


def _enabled() -> bool:
    return is_feature_enabled("aird_mail", True)


def _cell(row, key: str, index: int = 0):
    if row is None:
        return None
    try:
        return row[key]
    except Exception:
        try:
            return row[index]
        except Exception:
            return None


def on_meet(conn, meet_id: str) -> None:
    """Meet now rooms are not calendar events (docs/meetings-plan.md): remove copies older releases made."""
    if not _enabled() or not meet_id:
        return
    try:
        remove_source(conn, "meet", meet_id)
    except Exception:
        logger.debug("meet calendar copy removal failed", exc_info=True)


def on_list_item(conn, actor: str, item_id: str) -> None:
    if not _enabled() or not item_id:
        return
    try:
        item = conn.execute("SELECT * FROM list_items WHERE id = ?", (item_id,)).fetchone()
        if not item:
            remove_source(conn, "list", item_id)
            return
        parent = conn.execute(
            "SELECT organizer, title FROM collab_lists WHERE id = ?",
            (_cell(item, "list_id"),),
        ).fetchone()
        when = _cell(item, "remind_at") or _cell(item, "due_at")
        done = bool(_cell(item, "done"))
        if done or not when or not parent:
            remove_source(conn, "list", item_id)
            return
        start = parse_stamp(str(when))
        if start is None:
            remove_source(conn, "list", item_id)
            return
        end = start + timedelta(minutes=15)
        title = str(_cell(item, "text") or "Reminder")
        list_title = str(_cell(parent, "title") or "List")
        names = {str(_cell(parent, "organizer") or ""), actor}
        remove_source(conn, "list", item_id)
        for name in names:
            if not name or not mailbox_address(name):
                continue
            save_event(
                conn,
                username=name,
                source="list",
                source_id=item_id,
                title=title,
                starts_at=stamp(start),
                ends_at=stamp(end),
                description=list_title,
                location="",
            )
    except Exception:
        logger.debug("list calendar sync failed", exc_info=True)


def on_list_item_removed(conn, item_id: str) -> None:
    if not _enabled() or not item_id:
        return
    try:
        remove_source(conn, "list", item_id)
    except Exception:
        logger.debug("list calendar delete failed", exc_info=True)
