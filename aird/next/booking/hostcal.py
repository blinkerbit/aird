"""The host's calendar: free/busy, and the booked event, always acting as the host.

:class:`HostCalendar` is the small interface booking needs. It is implemented by
:class:`StalwartHostCalendar` with the existing blocking JMAP client in
``aird/mail/stalwart.py`` (``Stalwart.jmap_session`` / ``jmap_user``), run in a
thread pool so the IO loop never waits on the network. When the mail server's
async JMAP client lands, a second implementation can replace this one without
touching the rest of booking.

The host is reached with their hidden "Aird" app password (``mailboxes`` row),
never the admin token. Every call first passes the staging guard
(``aird.next.core.staging.stalwart_allowed``). Events are written with
``sendSchedulingMessages: false``: Aird sends its own branded emails.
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

from aird.next.booking.timeutil import UTC, duration_text, parse_iso, to_iso, zone

logger = logging.getLogger(__name__)

CALENDARS = "urn:ietf:params:jmap:calendars"
PRINCIPALS = "urn:ietf:params:jmap:principals"
AVAILABILITY = "urn:ietf:params:jmap:principals:availability"
USING = [CALENDARS, PRINCIPALS, AVAILABILITY]


class HostCalendarError(RuntimeError):
    """The host's calendar could not be used. ``reason`` is a short code for logs and replies."""

    def __init__(self, reason: str, message: str = "") -> None:
        super().__init__(message or reason)
        self.reason = reason


@dataclass(frozen=True)
class BusyTime:
    start: datetime
    end: datetime
    uid: str | None = None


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
    async def free_busy(self, host: str, start: datetime, end: datetime) -> list[BusyTime]: ...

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


@dataclass
class _Session:
    api: str
    account_id: str
    principal_id: str
    default_calendar: str
    fetched: float


class StalwartHostCalendar:
    """:class:`HostCalendar` on Stalwart, as the host, through ``aird.mail.stalwart``."""

    SESSION_TTL = 600.0

    def __init__(
        self,
        executor: Executor | None = None,
        *,
        credentials: Callable[[str], tuple[str, str] | None] | None = None,
        base_url: Callable[[], str] | None = None,
        client_factory: Callable[[str], Any] | None = None,
    ) -> None:
        self._executor = executor or ThreadPoolExecutor(max_workers=4, thread_name_prefix="aird-booking-cal")
        self._credentials = credentials or _mailbox_credentials
        self._base_url = base_url or _stalwart_url
        self._client_factory = client_factory or _client
        self._sessions: dict[str, _Session] = {}
        self._lock = threading.Lock()

    # -- plumbing (runs in the pool) ---------------------------------------------

    def _target(self, host: str) -> tuple[Any, str, str]:
        from aird.next.core.staging import stalwart_allowed

        url = self._base_url()
        if not url:
            raise HostCalendarError("not_configured", "the mail server is not configured")
        if not stalwart_allowed(url):
            raise HostCalendarError("staging_guard", "this staging Aird may not use that mail server")
        found = self._credentials(host)
        if not found or not found[0] or not found[1]:
            raise HostCalendarError("no_mailbox", "the host has no mailbox credential")
        address, secret = found
        return self._client_factory(url), address, secret

    def _session(self, client: Any, address: str, secret: str, *, fresh: bool = False) -> _Session:
        with self._lock:
            cached = self._sessions.get(address)
        if cached and not fresh and time.monotonic() - cached.fetched < self.SESSION_TTL:
            return cached
        api, info = self._guard(address, lambda: client.jmap_session(address, secret))
        primary = info.get("primaryAccounts") or {}
        account_id = str(primary.get(CALENDARS) or "")
        if not account_id:
            raise HostCalendarError("no_calendar", "calendars are not enabled for the host")
        caps = ((info.get("accounts") or {}).get(account_id) or {}).get("accountCapabilities") or {}
        principal = str(
            (caps.get(PRINCIPALS) or {}).get("currentUserPrincipalId")
            or (caps.get("urn:ietf:params:jmap:principals:owner") or {}).get("principalId")
            or account_id
        )
        calendars = self._call(client, address, secret, api, [("Calendar/get", {"accountId": account_id}, "c")])
        items = [c for c in (calendars.get("Calendar/get") or {}).get("list") or [] if isinstance(c, dict)]
        default = next((c for c in items if c.get("isDefault")), items[0] if items else None)
        if not default:
            raise HostCalendarError("no_calendar", "the host has no calendar")
        session = _Session(api, account_id, principal, str(default.get("id")), time.monotonic())
        with self._lock:
            self._sessions[address] = session
        return session

    def _call(self, client: Any, address: str, secret: str, api: str, calls: list) -> dict[str, dict]:
        responses = self._guard(address, lambda: client.jmap_user(address, secret, USING, calls, api=api))
        return {name: result for name, result, _cid in responses}

    def _guard(self, address: str, fn: Callable[[], Any]) -> Any:
        """Run one blocking JMAP call, turning its failures into HostCalendarError."""
        import requests

        from aird.mail.stalwart import StalwartError

        try:
            return fn()
        except requests.HTTPError as exc:
            status = getattr(exc.response, "status_code", 0)
            with self._lock:
                self._sessions.pop(address, None)
            if status in (401, 403):
                raise HostCalendarError("credential_rejected", "the mail server refused the host's credential") from exc
            raise HostCalendarError("unavailable", f"mail server answered {status}") from exc
        except (requests.ConnectionError, requests.Timeout) as exc:
            raise HostCalendarError("unreachable", "the mail server did not answer") from exc
        except StalwartError as exc:
            raise HostCalendarError("rejected", str(exc)) from exc
        except (ValueError, KeyError, TypeError) as exc:  # unreadable reply
            raise HostCalendarError("unavailable", "the mail server sent an unreadable reply") from exc

    def _with_session(self, host: str, work: Callable[[Any, str, str, _Session], Any]) -> Any:
        client, address, secret = self._target(host)
        session = self._session(client, address, secret)
        try:
            return work(client, address, secret, session)
        except HostCalendarError as exc:
            if exc.reason != "unavailable":
                raise
            # A stale session (moved account, rotated calendar): one retry with a fresh one.
            session = self._session(client, address, secret, fresh=True)
            return work(client, address, secret, session)

    # -- the four operations (blocking) ----------------------------------------------

    def free_busy_sync(self, host: str, start: datetime, end: datetime) -> list[BusyTime]:
        def work(client: Any, address: str, secret: str, session: _Session) -> list[BusyTime]:
            got = self._call(
                client, address, secret, session.api,
                [(
                    "Principal/getAvailability",
                    {
                        "accountId": session.account_id,
                        "id": session.principal_id,
                        "utcStart": to_iso(start),
                        "utcEnd": to_iso(end),
                        "showDetails": True,
                        "eventProperties": ["uid"],
                    },
                    "a",
                )],
            )
            out: list[BusyTime] = []
            for item in (got.get("Principal/getAvailability") or {}).get("list") or []:
                begin, finish = parse_iso(item.get("utcStart")), parse_iso(item.get("utcEnd"))
                if begin is None or finish is None or finish <= begin:
                    continue
                event = item.get("event") if isinstance(item.get("event"), dict) else {}
                uid = event.get("uid") if isinstance(event.get("uid"), str) else None
                out.append(BusyTime(begin, finish, uid))
            return out

        return self._with_session(host, work)

    def create_event_sync(self, host: str, spec: EventSpec) -> EventRef:
        def work(client: Any, address: str, secret: str, session: _Session) -> EventRef:
            calendar_id = spec.calendar_id or session.default_calendar
            got = self._call(
                client, address, secret, session.api,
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

        return self._with_session(host, work)

    def update_event_sync(self, host: str, ref: EventRef, spec: EventSpec) -> None:
        def work(client: Any, address: str, secret: str, session: _Session) -> None:
            body = event_body(spec, spec.calendar_id or session.default_calendar)
            patch = {key: body[key] for key in ("sequence", "title", "description", "start", "timeZone", "duration")}
            patch["locations"] = body.get("locations")
            patch["virtualLocations"] = body.get("virtualLocations")
            got = self._call(
                client, address, secret, session.api,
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

        self._with_session(host, work)

    def cancel_event_sync(self, host: str, ref: EventRef) -> None:
        def work(client: Any, address: str, secret: str, session: _Session) -> None:
            got = self._call(
                client, address, secret, session.api,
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

        self._with_session(host, work)

    # -- async interface ------------------------------------------------------------

    async def _run(self, fn: Callable[..., Any], *args: Any) -> Any:
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._executor, fn, *args)

    async def free_busy(self, host: str, start: datetime, end: datetime) -> list[BusyTime]:
        return await self._run(self.free_busy_sync, host, start, end)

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
    """

    def __init__(self, ttl: float = 20.0, size: int = 256) -> None:
        self.ttl = ttl
        self.size = size
        self._items: dict[tuple[str, str, str], tuple[float, list[BusyTime]]] = {}
        self._lock = threading.Lock()

    async def get(self, calendar: HostCalendar, host: str, start: datetime, end: datetime, *, fresh: bool = False) -> list[BusyTime]:
        key = (host, to_iso(start), to_iso(end))
        now = time.monotonic()
        if not fresh:
            with self._lock:
                hit = self._items.get(key)
            if hit and now - hit[0] < self.ttl:
                return hit[1]
        busy = await calendar.free_busy(host, start, end)
        with self._lock:
            if len(self._items) >= self.size:
                for old in sorted(self._items, key=lambda k: self._items[k][0])[: self.size // 4]:
                    self._items.pop(old, None)
            self._items[key] = (now, busy)
        return busy

    def forget(self, host: str) -> None:
        with self._lock:
            for key in [k for k in self._items if k[0] == host]:
                self._items.pop(key, None)


def _stalwart_url() -> str:
    from aird.mail.settings import stalwart_url

    return stalwart_url()


def _client(url: str) -> Any:
    from aird.mail.stalwart import Stalwart

    # jmap_session / jmap_user authenticate as the person; no admin token is used.
    return Stalwart(url, "")


def _mailbox_credentials(host: str) -> tuple[str, str] | None:
    from aird.mail.identity import delivery_mailbox
    from aird.next.booking import db

    with db.session() as conn:
        row = delivery_mailbox(conn, host)
    if not row:
        return None
    return str(row.get("address") or ""), str(row.get("service_secret") or "")


def busy_pairs(busy: list[BusyTime], *, ignore_uid: str | None = None) -> list[tuple[datetime, datetime]]:
    return [(b.start, b.end) for b in busy if not (ignore_uid and b.uid == ignore_uid)]


def pad(start: datetime, end: datetime, minutes: int = 1) -> tuple[datetime, datetime]:
    delta = timedelta(minutes=minutes)
    return start - delta, end + delta
