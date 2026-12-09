"""Booking reminders on the foundation's timer queue (timer kind ``booking.reminder``).

A confirmed booking gets a reminder 24 hours and 1 hour before it starts (when
those moments are still ahead). Each timer's payload names the booking and the
booking's ``sequence`` when it was set; a reschedule bumps the sequence and sets
new timers, so a stale timer finds a different sequence and does nothing. A
cancelled booking's timers likewise do nothing, so nothing ever has to be
removed from the queue.

The queue (flag ``next_timers``) calls the handler from :func:`timer_handlers`
with a ``Timer`` (wire schema) on worker 0. A failed send raises, so the queue
retries it with backoff. Because a timer can run late or twice, the handler
says how far off the meeting really is, skips a reminder so late that the next
one is better, and records what it sent so each goes out once.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta
from typing import Any, Protocol

from aird.next.booking.timeutil import to_iso

logger = logging.getLogger(__name__)

KIND = "booking.reminder"
#: Minutes before the start.
OFFSETS = (1440, 60)
#: Do not set a reminder that would fire sooner than this.
MIN_LEAD = timedelta(minutes=5)


class TimerQueue(Protocol):
    def schedule(self, *, kind: str, owner: str, due_at: datetime, payload: dict[str, Any], key: str) -> None: ...


class FoundationTimers:
    """Adds timers through ``aird.next.core.timers.schedule`` once the foundation ships it.

    Until then reminders are skipped (and logged once): bookings and their
    emails work without them.
    """

    _warned = False

    def schedule(self, *, kind: str, owner: str, due_at: datetime, payload: dict[str, Any], key: str) -> None:
        try:
            from aird.next.core import timers as queue  # type: ignore[attr-defined]
        except ImportError:
            queue = None
        add = getattr(queue, "schedule", None) if queue is not None else None
        if add is None:
            if not FoundationTimers._warned:
                FoundationTimers._warned = True
                logger.warning("booking reminders are off: the timer queue (aird.next.core.timers) is not installed")
            return
        add(kind=kind, owner=owner, due_at=due_at, payload=payload, key=key)


def followed(minutes_before: int) -> bool:
    """Whether a reminder closer to the start comes after the one *minutes_before* it."""
    return any(other < minutes_before for other in OFFSETS)


def plan(booking_id: str, host: str, start: datetime, sequence: int, now: datetime) -> list[dict[str, Any]]:
    """The reminder timers for one booking at one sequence."""
    out = []
    for minutes in OFFSETS:
        due = start - timedelta(minutes=minutes)
        if due - now < MIN_LEAD:
            continue
        out.append(
            {
                "kind": KIND,
                "owner": host,
                "due_at": due,
                "payload": {"bookingId": booking_id, "sequence": sequence, "minutesBefore": minutes, "start": to_iso(start)},
                "key": f"booking:{booking_id}:{sequence}:{minutes}",
            }
        )
    return out


def schedule_for(queue: TimerQueue, booking_id: str, host: str, start: datetime, sequence: int, now: datetime) -> int:
    count = 0
    for timer in plan(booking_id, host, start, sequence, now):
        try:
            queue.schedule(**timer)
            count += 1
        except Exception:
            logger.warning("booking reminder was not scheduled", exc_info=True)
    return count


def timer_handlers() -> dict[str, Callable[[dict[str, Any]], Awaitable[None]]]:
    """Timer kind to handler, for the foundation's timer queue."""
    from aird.next.booking.service import handle_reminder

    return {KIND: handle_reminder}
