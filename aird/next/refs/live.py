"""Live topic ``refs``: tells a person's open tabs to resolve their chips again.

``changed: {Ref: <state>}`` when something that decides how their chips
resolve changed on the server: a share made or removed for a place they are
in, an access request allowed. The frame carries no data; sections also call
the web's ``invalidateRefs(kind)`` on their own topics (a list's progress, a
poll closing). Server code may call :func:`changed` for people whose chips
should refresh.
"""

from __future__ import annotations

import logging
import secrets
from collections.abc import Iterable

from aird.next import live as next_live

logger = logging.getLogger(__name__)

TOPIC = "refs"
FLAG = "references"


def area() -> next_live.TopicArea:
    return next_live.TopicArea(name=TOPIC, authorize=lambda _username, scope: scope is None, flag=FLAG)


def changed(usernames: Iterable[str]) -> None:
    state = secrets.token_hex(6)
    for username in sorted({str(u) for u in usernames if u}):
        try:
            next_live.publish_state(username, TOPIC, {"Ref": state}, account_id="me")
        except Exception:  # noqa: BLE001
            logger.debug("refs: live update for %s failed", username, exc_info=True)
