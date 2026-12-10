"""The host's calendar: free/busy, and the booked event, always acting as the host.

:class:`HostCalendar` is the small interface booking needs. It is implemented by
:class:`StalwartHostCalendar` with the existing blocking JMAP client in
``aird/mail/stalwart.py`` (``Stalwart.jmap_session`` / ``jmap_user``), run in a
thread pool so the IO loop never waits on the network. When the mail server's
async JMAP client lands, a second implementation can replace this one without
touching the rest of booking.

The host is reached with their hidden "Aird" app password (``mailboxes`` row),
never the admin token, through :mod:`aird.next.calendar.jmap`, which also runs
the staging guard (``aird.next.core.staging.stalwart_allowed``). Events are
written with ``sendSchedulingMessages: false``: Aird sends its own branded
emails. Busy times come from :mod:`aird.next.calendar.busy`, which expands
repeating events itself.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Callable
from concurrent.futures import Executor, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Protocol

from aird.next.booking.timeutil import UTC, duration_text, to_iso, zone
from aird.next.calendar.busy import BusyReader, BusyTime
from aird.next.calendar.busy import reader as shared_reader
from aird.next.calendar.jmap import CALENDARS, PRINCIPALS, PersonJmap, Session
from aird.next.calendar.jmap import JmapError as HostCalendarError

logger = logging.getLogger(__name__)

__all__ = [
    "CALENDARS", "PRINCIPALS", "BusyTime", "CachedFreeBusy", "EventRef", "EventSpec", "HostCalendar",
    "HostCalendarError", "StalwartHostCalendar", "busy_pairs", "event_body", "pad",
]


@dataclass(frozen=True)
class EventSpec:
    uid: str
    sequence: int
    title: str
    description: str
    start: datetime
    duration_minutes: int
    host_time_zone: str
    host_name: str
    host_email: str
    guest_name: str
    guest_email: str
    location: str = ""
    join_url: str = ""
    calendar_id: str | None = None


@dataclass(frozen=True)
class EventRef:
    event_id: str
    account_id: str


class HostCalendar(Protocol):
    async def free_busy(
        self, host: str, start: datetime, end: datetime, *, zone: str | None = None, fresh: bool = False
    ) -> list[BusyTime]: ...

    async def create_event(self, host: str, spec: EventSpec) -> EventRef: ...

    async def update_event(self, host: str, ref: EventRef, spec: EventSpec) -> None: ...

    async def cancel_event(self, host: str, ref: EventRef) -> None: ...


def event_body(spec: EventSpec, calendar_id: str) -> dict[str, Any]:
    """The JSCalendar object for a booked meeting, as created in the host's calendar."""
    tz = zone(spec.host_time_zone)
    local = spec.start.astimezone(tz) if tz else spec.start.astimezone(UTC)
    body: dict[str, Any] = {
        "@type": "Event",
        "calendarIds": {calendar_id: True},
        "uid": spec.uid,
        "sequence": spec.sequence,
        "title": spec.title,
        "description": spec.description,
        "start": local.strftime("%Y-%m-%dT%H:%M:%S"),
        "timeZone": spec.host_time_zone if tz else "Etc/UTC",
        "duration": duration_text(spec.duration_minutes),
        "status": "confirmed",
        "freeBusyStatus": "busy",
        "useDefaultAlerts": True,
        "replyTo": {"imip": f"mailto:{spec.host_email}"},
        "participants": {
            "host": {
                "@type": "Participant",
                "name": spec.host_name,
                "email": spec.host_email,
                "sendTo": {"imip": f"mailto:{spec.host_email}"},
                "roles": {"owner": True, "attendee": True, "chair": True},
                "participationStatus": "accepted",
            },
            "guest": {
                "@type": "Participant",
                "name": spec.guest_name,
                "email": spec.guest_email,
                "sendTo": {"imip": f"mailto:{spec.guest_email}"},
                "roles": {"attendee": True},
                "participationStatus": "accepted",
                "expectReply": False,
            },
        },
    }
    if spec.location:
        body["locations"] = {"where": {"@type": "Location", "name": spec.location}}
    if spec.join_url:
        body["virtualLocations"] = {
            "meet": {"@type": "VirtualLocation", "name": "Aird Meet", "uri": spec.join_url}
        }
    return body


class StalwartHostCalendar:
    """:class:`HostCalendar` on Stalwart, as the host (:class:`aird.next.calendar.jmap.PersonJmap`).

    Free/busy comes from the host's own events, expanded by Aird
    (:mod:`aird.next.calendar.busy`): Stalwart's ``Principal/getAvailability``
    puts a day off in UTC when the calendar has no time zone (Aird uses the
    page's), ignores plural ``recurrenceRules`` and counts declined meetings.
    """

    def __init__(
        self,
        executor: Executor | None = None,
        *,
        credentials: Callable[[str], tuple[str, str] | None] | None = None,
        base_url: Callable[[], str] | None = None,
        client_factory: Callable[[str], Any] | None = None,
    ) -> None:
        self._executor = executor or ThreadPoolExecutor(max_workers=4, thread_name_prefix="aird-booking-cal")
        self._jmap = PersonJmap(credentials=credentials, base_url=base_url, client_factory=client_factory)
        if credentials is None and base_url is None and client_factory is None:
            self._busy = shared_reader()  # the worker's one copy of each person's events, shared with free/busy
        else:
            self._busy = BusyReader(self._jmap)

    # -- the four operations (blocking) ----------------------------------------------

    def free_busy_sync(
        self, host: str, start: datetime, end: datetime, *, zone: str | None = None, fresh: bool = False
    ) -> list[BusyTime]:
        return self._busy.busy_times(host, start, end, zone=zone, fresh=fresh)

    def create_event_sync(self, host: str, spec: EventSpec) -> EventRef:
        def work(session: Session) -> EventRef:
            calendar_id = spec.calendar_id or session.default_calendar
            got = self._jmap.request(
                session,
                [(
                    "CalendarEvent/set",
                    {
                        "accountId": session.account_id,
                        "sendSchedulingMessages": False,
                        "create": {"booking": event_body(spec, calendar_id)},
                    },
                    "s",
                )],
            )
            result = got.get("CalendarEvent/set") or {}
            created = (result.get("created") or {}).get("booking") or {}
            if not created.get("id"):
                problem = (result.get("notCreated") or {}).get("booking") or {}
                raise HostCalendarError("rejected", str(problem.get("description") or problem.get("type") or "event not created"))
            return EventRef(str(created["id"]), session.account_id)

        try:
            return self._jmap.run(host, work)
        finally:
            self._busy.changed(host)  # even after an error: a timed-out write may still have landed

    def update_event_sync(self, host: str, ref: EventRef, spec: EventSpec) -> None:
        def work(session: Session) -> None:
            body = event_body(spec, spec.calendar_id or session.default_calendar)
            patch = {key: body[key] for key in ("sequence", "title", "description", "start", "timeZone", "duration")}
            patch["locations"] = body.get("locations")
            patch["virtualLocations"] = body.get("virtualLocations")
            got = self._jmap.request(
                session,
                [(
                    "CalendarEvent/set",
                    {"accountId": ref.account_id, "sendSchedulingMessages": False, "update": {ref.event_id: patch}},
                    "u",
                )],
            )
            result = got.get("CalendarEvent/set") or {}
            if ref.event_id not in (result.get("updated") or {}):
                problem = (result.get("notUpdated") or {}).get(ref.event_id) or {}
                raise HostCalendarError("rejected", str(problem.get("description") or problem.get("type") or "event not updated"))

        try:
            self._jmap.run(host, work)
        finally:
            self._busy.changed(host)

    def cancel_event_sync(self, host: str, ref: EventRef) -> None:
        def work(session: Session) -> None:
            got = self._jmap.request(
                session,
                [(
                    "CalendarEvent/set",
                    {"accountId": ref.account_id, "sendSchedulingMessages": False, "destroy": [ref.event_id]},
                    "d",
                )],
            )
            result = got.get("CalendarEvent/set") or {}
            problem = (result.get("notDestroyed") or {}).get(ref.event_id)
            if problem and (problem or {}).get("type") != "notFound":
                raise HostCalendarError("rejected", str(problem.get("description") or problem.get("type")))

        try:
            self._jmap.run(host, work)
        finally:
            self._busy.changed(host)

    # -- async interface ------------------------------------------------------------

    async def _run(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._executor, lambda: fn(*args, **kwargs))

    async def free_busy(
        self, host: str, start: datetime, end: datetime, *, zone: str | None = None, fresh: bool = False
    ) -> list[BusyTime]:
        return await self._run(self.free_busy_sync, host, start, end, zone=zone, fresh=fresh)

    async def create_event(self, host: str, spec: EventSpec) -> EventRef:
        return await self._run(self.create_event_sync, host, spec)

    async def update_event(self, host: str, ref: EventRef, spec: EventSpec) -> None:
        await self._run(self.update_event_sync, host, ref, spec)

    async def cancel_event(self, host: str, ref: EventRef) -> None:
        await self._run(self.cancel_event_sync, host, ref)


class CachedFreeBusy:
    """Free/busy for slot listings, cached a few seconds per host and range.

    Booking itself always asks the calendar again (``fresh=True``) before it
    holds a time; bookings Aird holds are read from SQLite on every request, so
    the cache can only ever show a time as free that the final check refuses.
    :meth:`forget` (after booking changed the host's calendar) also makes the
    next answer for that host fresh, past the calendar's own copy of the events.
    """

    def __init__(self, ttl: float = 20.0, size: int = 256) -> None:
        self.ttl = ttl
        self.size = size
        self._items: dict[tuple[str, str, str, str], tuple[float, list[BusyTime]]] = {}
        self._stale: dict[str, float] = {}  # host -> when forgotten: the next answer must be fresh (oldest first)
        self._lock = threading.Lock()

    async def get(
        self, calendar: HostCalendar, host: str, start: datetime, end: datetime, *, fresh: bool = False, zone: str | None = None
    ) -> list[BusyTime]:
        key = (host, to_iso(start), to_iso(end), zone or "")
        now = time.monotonic()
        with self._lock:
            fresh = fresh or host in self._stale
        if not fresh:
            with self._lock:
                hit = self._items.get(key)
            if hit and now - hit[0] < self.ttl:
                return hit[1]
        busy = await calendar.free_busy(host, start, end, zone=zone, fresh=fresh)
        with self._lock:
            forgotten = self._stale.get(host)
            if forgotten is not None and forgotten <= now:  # asked after the host was forgotten
                del self._stale[host]
            if len(self._items) >= self.size:
                for old in sorted(self._items, key=lambda k: self._items[k][0])[: self.size // 4]:
                    self._items.pop(old, None)
            self._items[key] = (now, busy)
        return busy

    def forget(self, host: str) -> None:
        with self._lock:
            for key in [k for k in self._items if k[0] == host]:
                self._items.pop(key, None)
            self._stale.pop(host, None)
            self._stale[host] = time.monotonic()
            while len(self._stale) > self.size:
                self._stale.pop(next(iter(self._stale)))


def busy_pairs(busy: list[BusyTime], *, ignore_uid: str | None = None) -> list[tuple[datetime, datetime]]:
    return [(b.start, b.end) for b in busy if not (ignore_uid and b.uid == ignore_uid)]


def pad(start: datetime, end: datetime, minutes: int = 1) -> tuple[datetime, datetime]:
    delta = timedelta(minutes=minutes)
    return start - delta, end + delta
