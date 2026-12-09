"""Booking: Calendly-style pages on top of the host's Stalwart calendar.

Hooks for ``aird.next.register`` and ``aird.next.jobs``:

``routes()``
    ``/api/book/my/*`` (owner API), ``/api/book/*`` (public API) and the guest
    page shell ``/book/*``; see :mod:`aird.next.booking.handlers`. Every route
    answers ``404 disabled`` while the ``booking`` flag is off.
``ensure_schema(conn)``
    Booking's tables, and the ``starts_at``/``ends_at`` columns of Meet rooms.
``jobs()``
    Upkeep on worker 0: release stale holds, forget abandoned bookings, prune
    rate-limit windows, and retry removing events of cancelled bookings.
``timer_handlers()``
    ``{"booking.reminder": handler}`` for the foundation's timer queue.

Plugin id ``booking`` (``aird.plugins.access``) gates owners, and a host's
public pages disappear when the host loses it.
"""

from __future__ import annotations

from typing import Any

from aird.next import flags


def routes() -> list[Any]:
    from aird.next.booking.handlers import routes as booking_routes

    return booking_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.booking.db import ensure_schema as create

    create(conn)


def jobs() -> list[Any]:
    from aird.next.booking import service
    from aird.next.jobs import Job

    async def sweep() -> None:
        import asyncio

        # SQLite writes can wait on the write lock; keep them off the IO loop.
        await asyncio.get_running_loop().run_in_executor(None, service.sweep)

    async def calendar_retry() -> None:
        await service.retry_event_removal()

    return [
        Job(name="booking.sweep", flag=flags.BOOKING, interval_s=300, run=sweep, first_delay_s=60),
        Job(
            name="booking.calendar_retry",
            flag=flags.BOOKING,
            interval_s=900,
            run=calendar_retry,
            first_delay_s=120,
            uses_stalwart=True,
        ),
    ]


def timer_handlers() -> dict[str, Any]:
    from aird.next.booking.reminders import timer_handlers as handlers

    return handlers()
