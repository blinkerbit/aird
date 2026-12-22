"""Live topic ``notifications``: tells a person's open tabs to fetch again.

``changed: {Notification: <state>}`` when their feed or its unread count
changed, ``changed: {ListUnread: <state>}`` when their unseen list changes
did. The frames carry no data.
"""

from __future__ import annotations

import logging
import secrets

from aird.next import live as next_live

logger = logging.getLogger(__name__)

TOPIC = "notifications"


def area() -> next_live.TopicArea:
    return next_live.TopicArea(name=TOPIC, authorize=lambda _username, scope: scope is None)


def _publish(username: str, kind: str) -> None:
    if not username:
        return
    try:
        next_live.publish_state(username, TOPIC, {kind: secrets.token_hex(6)}, account_id="me")
    except Exception:
        logger.debug("notifications: live %s for %s failed", kind, username, exc_info=True)


def changed(username: str) -> None:
    _publish(username, "Notification")


def lists_changed(username: str) -> None:
    _publish(username, "ListUnread")
