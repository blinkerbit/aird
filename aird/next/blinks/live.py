"""Live updates for Blinks (topic ``blinks`` on ``/ws/chat``).

A tab that shows rings follows the topic ``blinks``. When someone posts or
deletes a blink, or one expires, the poster and everyone in its audience get
``live_state {topic: "blinks", accountId: "me", changed: {Blink: "~<nonce>"}}``.
A first view of a blink tells the viewer (their ring may turn grey) and the
poster (its "Seen by" count moved) the same way. The frame carries no data:
the client reads the rings again.
"""

from __future__ import annotations

import logging
import secrets
from collections.abc import Iterable

from aird.next import live as next_live
from aird.next.blinks import FLAG, PLUGIN, TOPIC

logger = logging.getLogger(__name__)

TYPE = "Blink"
ACCOUNT = "me"


def area() -> next_live.TopicArea:
    return next_live.TopicArea(
        name=TOPIC,
        # Only the unscoped topic: who hears about which blink is decided when publishing.
        authorize=lambda _username, scope: scope is None,
        flag=FLAG,
        plugin=PLUGIN,
    )


def announce(usernames: Iterable[str]) -> None:
    """Tell these people's open tabs that blinks they may see changed."""
    names = sorted({name for name in usernames if name})
    if not names:
        return
    nonce = f"~{secrets.token_hex(6)}"
    for name in names:
        try:
            next_live.publish_state(name, TOPIC, {TYPE: nonce}, account_id=ACCOUNT)
        except Exception:
            logger.debug("blinks: live update to %s failed", name, exc_info=True)
