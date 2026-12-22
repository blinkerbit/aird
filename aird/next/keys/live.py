"""Live topic ``keys``: tells a person's open tabs that there is key work or news.

Each message is a ``live_state`` on topic ``keys`` whose ``changed`` is the
event (strings only, as ``LiveState`` requires):

``{"type": "grant", "space": s}``
    Someone in space *s* needs a wrap that you can make (you hold the key), or
    your own wrap for *s* has just arrived.
``{"type": "epoch", "space": s}``
    Space *s* has a new epoch (fetch it before sealing anything new).
``{"type": "ready", "space": s}``
    Everyone in *s* has turned encryption on: any member's device may make epoch 1.
``{"type": "rotate", "space": s}`` / ``{"type": "rotate"}``
    *s* needs a new epoch (someone left, or a member's account rotated); without
    ``space``: many spaces at once, or your own account needs rotating.
``{"type": "device"}``
    Your device list changed (a device is waiting, approved, renamed or removed).

The web's grants worker reacts to any of them by reading ``GET /api/keys/grants``.
A topic without a scope is all anyone may follow (``keys:<x>`` is refused).
"""

from __future__ import annotations

import logging
from collections.abc import Iterable

from aird.next import live as next_live

logger = logging.getLogger(__name__)

TOPIC = "keys"
FLAG = "e2ee"
TYPES = ("grant", "device", "epoch", "ready", "rotate")


def area() -> next_live.TopicArea:
    return next_live.TopicArea(name=TOPIC, authorize=lambda _username, scope: scope is None, flag=FLAG)


def event(usernames: Iterable[str], kind: str, space: str | None = None) -> None:
    """Send one event to each of *usernames* (best effort; never raises)."""
    if kind not in TYPES:
        raise ValueError(f"unknown keys event {kind!r}")
    changed = {"type": kind}
    if space:
        changed["space"] = space
    for username in sorted({str(u) for u in usernames if u}):
        try:
            next_live.publish_state(username, TOPIC, changed)
        except Exception:  # noqa: BLE001
            logger.debug("keys: live %s for %s failed", kind, username, exc_info=True)


class Outbox:
    """Events gathered during a write and sent after it commits (nothing is sent for a rolled-back write)."""

    def __init__(self) -> None:
        self.items: list[tuple[frozenset[str], str, str | None]] = []

    def add(self, usernames: Iterable[str], kind: str, space: str | None = None) -> None:
        people = frozenset(str(u) for u in usernames if u)
        if people:
            self.items.append((people, kind, space))

    def send(self) -> None:
        seen: set[tuple[frozenset[str], str, str | None]] = set()
        for item in self.items:
            if item in seen:
                continue
            seen.add(item)
            event(item[0], item[1], item[2])
        self.items.clear()
