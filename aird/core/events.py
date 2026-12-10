"""Internal domain event bus and event contracts."""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable

logger = logging.getLogger(__name__)

EventHandler = Callable[[Any], None]


class EventBus:
    """Simple in-process pub/sub event bus."""

    def __init__(self):
        self._subscribers: dict[type, list[EventHandler]] = {}
        self._lock = threading.RLock()

    def subscribe(self, event_type: type, handler: EventHandler) -> None:
        with self._lock:
            self._subscribers.setdefault(event_type, []).append(handler)

    def unsubscribe(self, event_type: type, handler: EventHandler) -> bool:
        """Undo one subscribe() of *handler*; False when it wasn't subscribed.

        Short-lived subscribers (a socket that closes) must call this, or the
        bus keeps them, and calls them, for the life of the process.
        """
        with self._lock:
            handlers = self._subscribers.get(event_type)
            if not handlers or handler not in handlers:
                return False
            handlers.remove(handler)
            if not handlers:
                del self._subscribers[event_type]
            return True

    def publish(self, event: Any) -> None:
        with self._lock:
            handlers = list(self._subscribers.get(type(event), []))
        for handler in handlers:
            try:
                handler(event)
            except Exception:
                logger.exception(
                    "Event subscriber failure for %s", type(event).__name__
                )


@dataclass(frozen=True)
class UserAuthenticatedEvent:
    username: str
    role: str
    ip: str
    authenticated_at: float


@dataclass(frozen=True)
class ShareCreatedEvent:
    share_id: str
    creator: str
    path_count: int
    created_at: float
    allowed_users: tuple[str, ...] = ()
    modify_users: tuple[str, ...] = ()


@dataclass(frozen=True)
class TransferStartedEvent:
    room_id: str
    initiator: str
    allow_anonymous: bool
    started_at: float


@dataclass(frozen=True)
class PolicyDecisionEvent:
    """Emitted by the PDP for every access decision."""

    username: str | None
    action: str
    resource: str | None
    decision: str  # "permit" | "deny"
    reason: str
    matched_policy_id: int | None
    matched_policy_name: str | None
    ip: str | None
    decided_at: float


def now_ts() -> float:
    return time.time()
