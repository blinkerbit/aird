"""Busy times, read as each person: their own events, with repeats expanded by Aird.

Stalwart's ``Principal/getAvailability`` expands repeats as well, but on a
calendar without a time zone (the default for a new account) it places floating
and all-day events (a day off) in UTC. It also ignores RFC 8984's plural
``recurrenceRules`` and lists declined meetings as busy (``unavailable``); see
``tests/next/calendar/test_staging.py``. So each
worker keeps a trimmed copy of a person's events, loaded once and then kept
current with ``CalendarEvent/changes`` (cheap when nothing changed), and
expands them with :mod:`aird.next.calendar.recurrence`. Events are always read with
``properties: null``: Stalwart drops ``recurrenceRule`` when it is named.

Not busy: an instance whose ``status`` is cancelled, whose ``freeBusyStatus`` is
free, or that the person declined (or delegated). Busy but tentative: status
tentative, or the person has not answered. Calendars count as their
``includeInAvailability`` says (``none``: never; ``attending``: only events the
person is going to, or their own).

:func:`busy_times` is what booking and a free/busy endpoint call: blocking, so
run it in a thread pool (:func:`busy_times_async` does).
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import OrderedDict
from collections.abc import Iterable, Mapping
from concurrent.futures import Executor, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, tzinfo
from typing import Any

from aird.next.calendar import recurrence
from aird.next.calendar.jmap import JmapError, PersonJmap, Session

logger = logging.getLogger(__name__)

#: How long a person's copy is used before asking for changes (unless fresh is asked for).
CHECK_EVERY = 15.0
#: How long calendars (includeInAvailability) and the person's addresses are kept.
CALENDARS_EVERY = 600.0
#: People whose events one worker keeps.
KEEP_PEOPLE = 32
PAGE = 1000

_KEEP = (
    "id", "uid", "calendarIds", "start", "timeZone", "duration", "showWithoutTime", "recurrenceRule",
    "recurrenceRules", "excludedRecurrenceRules", "recurrenceOverrides", "recurrenceId", "status",
    "freeBusyStatus", "participants", "organizerCalendarAddress",
)
_PATCH_ROOTS = frozenset(_KEEP) | {"excluded"}
_PARTICIPANT_KEEP = ("calendarAddress", "sendTo", "email", "participationStatus", "roles")


@dataclass(frozen=True)
class BusyTime:
    start: datetime  # aware, UTC
    end: datetime  # aware, UTC
    uid: str | None = None
    tentative: bool = False


# ----------------------------------------------------------------- pure parts


def trim(event: Mapping[str, Any]) -> dict[str, Any]:
    """The parts of an event that free/busy needs (titles and descriptions are dropped)."""
    out: dict[str, Any] = {key: event[key] for key in _KEEP if event.get(key) is not None}
    if isinstance(out.get("participants"), Mapping):
        out["participants"] = {
            pid: {k: p[k] for k in _PARTICIPANT_KEEP if isinstance(p, Mapping) and p.get(k) is not None}
            for pid, p in out["participants"].items()
            if isinstance(p, Mapping)
        }
    overrides = out.get("recurrenceOverrides")
    if isinstance(overrides, Mapping):
        out["recurrenceOverrides"] = {
            key: (
                {path: value for path, value in patch.items() if str(path).lstrip("/").split("/", 1)[0] in _PATCH_ROOTS}
                if isinstance(patch, Mapping)
                else {}
            )
            for key, patch in overrides.items()
        }
    return out


def _addresses_of(participant: Mapping[str, Any]) -> set[str]:
    found = set()
    for value in (participant.get("calendarAddress"), participant.get("email")):
        if isinstance(value, str):
            found.add(_plain(value))
    send_to = participant.get("sendTo")
    if isinstance(send_to, Mapping):
        found.update(_plain(v) for v in send_to.values() if isinstance(v, str))
    return {a for a in found if a}


def _plain(address: str) -> str:
    text = address.strip().lower()
    return text[7:] if text.startswith("mailto:") else text


def participation(props: Mapping[str, Any], addresses: frozenset[str]) -> str | None:
    """The person's answer to this instance: None when it is simply their own event."""
    participants = props.get("participants")
    if isinstance(participants, Mapping):
        for participant in participants.values():
            if not isinstance(participant, Mapping) or not (_addresses_of(participant) & addresses):
                continue
            status = participant.get("participationStatus")
            roles = participant.get("roles") if isinstance(participant.get("roles"), Mapping) else {}
            if isinstance(status, str) and status:
                return status.lower()
            return "accepted" if roles.get("owner") else "needs-action"
    organizer = props.get("organizerCalendarAddress")
    if isinstance(organizer, str) and _plain(organizer) in addresses:
        return "accepted"
    return None


def busy_state(props: Mapping[str, Any], addresses: frozenset[str]) -> tuple[bool, bool]:
    """(busy, tentative) for one instance."""
    if str(props.get("status") or "confirmed").lower() == "cancelled":
        return False, False
    if str(props.get("freeBusyStatus") or "busy").lower() == "free":
        return False, False
    answer = participation(props, addresses)
    if answer in ("declined", "delegated"):
        return False, False
    return True, str(props.get("status") or "").lower() == "tentative" or answer in ("needs-action", "tentative")


def availability_mode(event: Mapping[str, Any], calendars: Mapping[str, str]) -> str:
    """How the event's calendars count it: "all", "attending" or "none" (the most inclusive wins).

    A calendar not looked up yet counts as "all", Stalwart's default.
    """
    ids = [cid for cid, on in (event.get("calendarIds") or {}).items() if on] if isinstance(event.get("calendarIds"), Mapping) else []
    modes = {calendars.get(cid, "all") for cid in ids} or {"all"}
    return "all" if "all" in modes else "attending" if "attending" in modes else "none"


def attends(props: Mapping[str, Any], addresses: frozenset[str]) -> bool:
    """For an "attending" calendar: the person's own event (no participants), or one they accepted or might attend.

    JMAP Calendars: "events the user is a confirmed or tentative participant of".
    An invitation not answered yet, or someone else's meeting, does not count.
    """
    answer = participation(props, addresses)
    if answer is None:
        participants = props.get("participants")
        return not (isinstance(participants, Mapping) and participants)
    return answer in ("accepted", "tentative")


def calendar_zone(event: Mapping[str, Any], zones: Mapping[str, str]) -> str | None:
    """The time zone of the event's calendar, if one is set (the first by id when it is in several)."""
    ids = event.get("calendarIds")
    if not isinstance(ids, Mapping):
        return None
    return next((zones[cid] for cid in sorted(ids) if ids[cid] and zones.get(cid)), None)


def busy_from(
    events: Iterable[Mapping[str, Any]],
    start: datetime,
    end: datetime,
    *,
    calendars: Mapping[str, str] | None = None,
    addresses: Iterable[str] = (),
    zone: tzinfo | str | None = None,
    zones: Mapping[str, str] | None = None,
) -> list[BusyTime]:
    """Busy times in ``[start, end)`` from a person's events, sorted (not merged).

    Floating and all-day events take their calendar's time zone (*zones*, by
    calendar id), else *zone*, like Stalwart and the JMAP Calendars spec.
    """
    mine = frozenset(_plain(a) for a in addresses if a)
    out: list[BusyTime] = []
    for event in events:
        mode = availability_mode(event, calendars or {})
        if mode == "none":
            continue
        for instance in recurrence.instances(event, start, end, zone=calendar_zone(event, zones or {}) or zone):
            if mode == "attending" and not attends(instance.props, mine):  # per instance: one may be accepted
                continue
            busy, tentative = busy_state(instance.props, mine)
            if busy and instance.end > instance.start:
                uid = event.get("uid") if isinstance(event.get("uid"), str) else None
                out.append(BusyTime(max(instance.start, start), min(instance.end, end), uid, tentative))
    out.sort(key=lambda b: (b.start, b.end))
    return out


# --------------------------------------------------------- a person's events


class EventStore:
    """One worker's copy of one person's events, kept current with ``CalendarEvent/changes``."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.state: str | None = None
        self.events: dict[str, dict[str, Any]] = {}
        self.calendars: dict[str, str] = {}
        self.zones: dict[str, str] = {}  # calendar id -> its timeZone, when set and known
        self.addresses: frozenset[str] = frozenset()
        self.zone: str | None = None
        self.checked = 0.0
        self.writes = 0  # bumped by BusyReader.changed, possibly while a sync runs
        self.writes_seen = 0
        self.calendars_checked = 0.0
        self.unknown_seen: frozenset[str] = frozenset()
        self.account_id = ""

    def sync(self, jmap: PersonJmap, person: str, *, fresh: bool = False) -> None:
        now = time.monotonic()
        writes = self.writes  # read before asking: a write made during this sync is still to be seen
        if not fresh and self.state is not None and now - self.checked < CHECK_EVERY and writes == self.writes_seen:
            return

        def work(session: Session) -> None:
            if self.state is None or session.account_id != self.account_id:
                self._load_all(jmap, session)
            else:
                try:
                    self._apply_changes(jmap, session)
                except JmapError as exc:
                    if exc.reason != "rejected":  # e.g. cannotCalculateChanges: start over
                        raise
                    self._load_all(jmap, session)
            if (
                self.calendars_checked == 0.0
                or now - self.calendars_checked > CALENDARS_EVERY
                or self._unknown_calendars() - self.unknown_seen  # a calendar made since (a new feed: maybe "none")
            ):
                self._load_calendars(jmap, person, session)
                self.unknown_seen = self._unknown_calendars()

        jmap.run(person, work)
        self.checked = now
        self.writes_seen = writes

    def _unknown_calendars(self) -> frozenset[str]:
        known = self.calendars
        return frozenset(
            cid
            for event in self.events.values()
            if isinstance(event.get("calendarIds"), Mapping)
            for cid in event["calendarIds"]
            if cid not in known
        )

    def _fetch(self, jmap: PersonJmap, session: Session, ids: list[str]) -> tuple[list[dict], list[str]]:
        found: list[dict] = []
        missing: list[str] = []
        per_request = max(1, min(session.max_calls - 1, 4))
        chunks = [ids[i : i + session.max_get] for i in range(0, len(ids), session.max_get)]
        for start in range(0, len(chunks), per_request):
            calls = [
                ("CalendarEvent/get", {"accountId": session.account_id, "ids": chunk, "properties": None}, f"g{n}")
                for n, chunk in enumerate(chunks[start : start + per_request])
            ]
            for result in jmap.request_by_id(session, calls).values():
                found.extend(e for e in result.get("list") or [] if isinstance(e, dict) and e.get("id"))
                missing.extend(str(i) for i in result.get("notFound") or [])
        return found, missing

    def _load_all(self, jmap: PersonJmap, session: Session) -> None:
        account = session.account_id
        first = jmap.request_by_id(
            session,
            [
                ("CalendarEvent/get", {"accountId": account, "ids": []}, "s"),
                ("CalendarEvent/query", {"accountId": account, "position": 0, "limit": PAGE, "calculateTotal": True}, "q"),
            ],
        )
        state = str((first.get("s") or {}).get("state") or "")
        query = first.get("q") or {}
        ids = [str(i) for i in query.get("ids") or []]
        total = query.get("total") if isinstance(query.get("total"), int) else None
        while query.get("ids") and len(query["ids"]) == PAGE and (total is None or len(ids) < total):
            query = jmap.request(
                session, [("CalendarEvent/query", {"accountId": account, "position": len(ids), "limit": PAGE}, "q")]
            ).get("CalendarEvent/query") or {}
            ids.extend(str(i) for i in query.get("ids") or [])
        found, _missing = self._fetch(jmap, session, ids)
        self.events = {str(e["id"]): trim(e) for e in found}
        self.state = state or None
        self.account_id = account
        if len(self.events) > 20000:
            logger.warning("calendar busy: %s keeps %d events in memory", "a person", len(self.events))

    def _apply_changes(self, jmap: PersonJmap, session: Session) -> None:
        since = self.state
        changed: set[str] = set()
        gone: set[str] = set()
        for _ in range(100):
            result = jmap.request(
                session, [("CalendarEvent/changes", {"accountId": session.account_id, "sinceState": since, "maxChanges": 500}, "c")]
            ).get("CalendarEvent/changes") or {}
            changed.update(str(i) for i in (result.get("created") or []) + (result.get("updated") or []))
            gone.update(str(i) for i in result.get("destroyed") or [])
            since = str(result.get("newState") or since)
            if not result.get("hasMoreChanges"):
                break
        changed -= gone
        if changed:
            found, missing = self._fetch(jmap, session, sorted(changed))
            for event in found:
                self.events[str(event["id"])] = trim(event)
            gone.update(missing)
        for event_id in gone:
            self.events.pop(event_id, None)
        self.state = since

    def _load_calendars(self, jmap: PersonJmap, person: str, session: Session) -> None:
        got = jmap.request(session, [("Calendar/get", {"accountId": session.account_id}, "c")])
        calendars: dict[str, str] = {}
        zones: dict[str, str] = {}
        for item in (got.get("Calendar/get") or {}).get("list") or []:
            if isinstance(item, dict) and item.get("id"):
                mode = item.get("includeInAvailability")
                calendars[str(item["id"])] = mode if mode in ("all", "attending", "none") else "all"
                name = item.get("timeZone")
                if recurrence.known_zone(name) is not None:
                    zones[str(item["id"])] = name
        addresses = {_plain(session.address)} if session.address else set()
        try:
            identities = jmap.request(session, [("ParticipantIdentity/get", {"accountId": session.account_id}, "p")])
            for item in (identities.get("ParticipantIdentity/get") or {}).get("list") or []:
                if isinstance(item, dict):
                    for key in ("calendarAddress", "email"):
                        if isinstance(item.get(key), str):
                            addresses.add(_plain(item[key]))
                    if isinstance(item.get("sendTo"), dict):
                        addresses.update(_plain(v) for v in item["sendTo"].values() if isinstance(v, str))
        except JmapError as exc:
            if exc.reason != "rejected":
                raise
        self.calendars = calendars
        self.zones = zones
        self.addresses = frozenset(a for a in addresses if a)
        self.zone = session.calendar_zone
        self.calendars_checked = time.monotonic()


class BusyReader:
    """Busy times for any person, with one :class:`EventStore` per recently asked person."""

    def __init__(self, jmap: PersonJmap | None = None, *, keep: int = KEEP_PEOPLE) -> None:
        self.jmap = jmap or PersonJmap()
        self.keep = keep
        self._stores: OrderedDict[str, EventStore] = OrderedDict()
        self._lock = threading.Lock()

    def _store(self, person: str) -> EventStore:
        with self._lock:
            store = self._stores.pop(person, None) or EventStore()
            self._stores[person] = store
            while len(self._stores) > self.keep:
                self._stores.popitem(last=False)
            return store

    def busy_times(
        self, person: str, start: datetime, end: datetime, *, zone: str | tzinfo | None = None, fresh: bool = False
    ) -> list[BusyTime]:
        store = self._store(person)
        with store.lock:
            store.sync(self.jmap, person, fresh=fresh)
            events = list(store.events.values())
            calendars, zones, addresses, own_zone = dict(store.calendars), dict(store.zones), store.addresses, store.zone
        return busy_from(events, start, end, calendars=calendars, addresses=addresses, zone=zone or own_zone, zones=zones)

    def changed(self, person: str) -> None:
        """Aird just wrote to *person*'s calendar: the next read asks for changes, however new the copy."""
        with self._lock:
            store = self._stores.get(person)
            if store is not None:
                store.writes += 1

    def forget(self, person: str) -> None:
        with self._lock:
            self._stores.pop(person, None)


_reader: BusyReader | None = None
_reader_lock = threading.Lock()
_executor: Executor | None = None


def reader() -> BusyReader:
    global _reader
    with _reader_lock:
        if _reader is None:
            _reader = BusyReader()
        return _reader


def busy_times(
    person: str, start: datetime, end: datetime, *, zone: str | tzinfo | None = None, fresh: bool = False
) -> list[BusyTime]:
    """*person*'s busy times in ``[start, end)`` (aware datetimes), read as them. Blocking.

    Floating and all-day events take their calendar's time zone, else *zone*, else
    the default calendar's, else UTC. *fresh* asks Stalwart for changes now
    instead of using a copy up to :data:`CHECK_EVERY` seconds old. Raises
    :class:`JmapError`.
    """
    return reader().busy_times(person, start, end, zone=zone, fresh=fresh)


async def busy_times_async(
    person: str, start: datetime, end: datetime, *, zone: str | tzinfo | None = None, fresh: bool = False
) -> list[BusyTime]:
    global _executor
    if _executor is None:
        _executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="aird-calendar-busy")
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(_executor, lambda: busy_times(person, start, end, zone=zone, fresh=fresh))
