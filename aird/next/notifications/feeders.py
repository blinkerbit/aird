"""Notifications from features that have no feed call of their own."""

from __future__ import annotations

import logging
import re
from typing import Any

from aird.next.notifications import store

logger = logging.getLogger(__name__)

_SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def on_share_created(event: Any) -> None:
    """``ShareCreatedEvent``: the people it names get "Shared with you"."""
    try:
        share_id = str(getattr(event, "share_id", "") or "")
        creator = str(getattr(event, "creator", "") or "")
        if not _SHARE_ID_RE.match(share_id):
            return
        people = list(getattr(event, "allowed_users", ()) or ()) + list(getattr(event, "modify_users", ()) or ())
        count = int(getattr(event, "path_count", 0) or 0)
        what = "1 item" if count == 1 else f"{count} items" if count else "files"
        for person in dict.fromkeys(str(p).strip() for p in people):
            if not person or person == creator:
                continue
            store.put_new(
                person,
                kind="share",
                group=f"share:{share_id}",
                title=f"{creator} shared {what} with you",
                body="",
                url=f"/shared/{share_id}",
                actors=[creator],
                push=True,
            )
    except Exception:
        logger.debug("share notification failed", exc_info=True)


def on_booking(host: str, fields: dict[str, Any]) -> None:
    """A booking notice for its host (the socket notice and push are sent as before)."""
    try:
        entity = fields.get("entity") if isinstance(fields.get("entity"), dict) else {}
        booking_id = str(entity.get("id") or fields.get("tag") or fields.get("notify_id") or "")
        store.put_new(
            host,
            kind="booking",
            group=f"booking:{booking_id}" if booking_id else "booking:other",
            title=str(fields.get("title") or "Booking"),
            body=str(fields.get("body") or ""),
            url=str(fields.get("url") or "/booking"),
            replace=True,
        )
    except Exception:
        logger.debug("booking notification failed", exc_info=True)
