"""The calendar server: repeating events, busy times and ICS feeds, on the person's Stalwart calendars.

Modules:

:mod:`~aird.next.calendar.recurrence`
    The instances of a JSCalendar event in a time range (RFC 5545 / RFC 8984
    rules, overrides, time zones). Standard library only.
:mod:`~aird.next.calendar.busy`
    ``busy_times(person, start, end)``: a person's busy and tentative times, read
    as them, with repeats expanded by Aird. Booking uses it for host free/busy.
:mod:`~aird.next.calendar.feeds`
    ICS subscriptions and one-time import from a URL.
:mod:`~aird.next.calendar.jmap`
    JMAP as a person (their hidden Aird app password, never the admin token).

Hooks for ``aird.next.register`` and the timer queue:

``routes()``
    ``/api/calendar/subscriptions[/<id>[/refresh]]`` and ``/api/calendar/import-url``;
    see :mod:`aird.next.calendar.handlers`. They answer ``404 disabled`` while the
    ``calendar_feeds`` flag is off, and need the ``calendar`` plugin.
``ensure_schema(conn)``
    The subscription tables.
``timer_handlers()``
    ``{"calendar.feed_refresh": handler}``: fills and refreshes feeds (needs the
    ``next_timers`` flag).
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.calendar.handlers import routes as calendar_routes

    return calendar_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.calendar.db import ensure_schema as create

    create(conn)


def timer_handlers() -> dict[str, Any]:
    from aird.next.calendar.feeds import REFRESH_KIND, refresh_timer

    return {REFRESH_KIND: refresh_timer}
