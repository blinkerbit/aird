"""Stand-ins for what booking talks to: the host's calendar, mail, timers, Meet rooms, the clock.

No pytest here, so the concurrency test's worker processes can import it.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import sqlite3
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from aird.next.booking import emails, service
from aird.next.booking.hostcal import BusyTime, CachedFreeBusy, EventRef, EventSpec, HostCalendarError
from aird.next.booking.rooms import Room
from aird.next.booking.timeutil import UTC

#: A Wednesday; 08:30 in Asia/Kolkata, where the test pages are.
NOW = datetime(2026, 12, 9, 3, 0, tzinfo=UTC)
HOST = "ana"
HOST_NAME = "Ana Rao"
HOST_EMAIL = "ana@aird.example"
BASE_URL = "https://aird.example"
SECRET = "booking-tests-signing-secret-0123456789"


class Clock:
    def __init__(self, now: datetime = NOW) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now

    def advance(self, **delta: float) -> None:
        self.now += timedelta(**delta)


class FakeCalendar:
    """The host's calendar: busy times put there by tests, plus the events booking made.

    ``fail`` holds operation names (free_busy, create_event, update_event,
    cancel_event) that raise :class:`HostCalendarError`. ``delay`` makes every
    call yield to the event loop, so concurrent requests interleave. ``hooks``
    maps an operation name to a coroutine function run once, mid-call.
    """

    def __init__(self, delay: float = 0.0) -> None:
        self.busy: dict[str, list[BusyTime]] = {}
        self.events: dict[str, dict[str, Any]] = {}
        self.fail: set[str] = set()
        self.calls: list[tuple[str, str]] = []
        self.delay = delay
        self.hooks: dict[str, Any] = {}
        self.asked: list[tuple[str, str | None, bool]] = []
        self._ids = itertools.count(1)

    def add_busy(self, host: str, start: datetime, end: datetime, uid: str | None = None) -> None:
        self.busy.setdefault(host, []).append(BusyTime(start, end, uid))

    async def _step(self, name: str, host: str) -> None:
        self.calls.append((name, host))
        if self.delay:
            await asyncio.sleep(self.delay)
        else:
            await asyncio.sleep(0)
        hook = self.hooks.pop(name, None)
        if hook is not None:
            await hook()
        if name in self.fail:
            raise HostCalendarError("unreachable")

    async def free_busy(
        self, host: str, start: datetime, end: datetime, *, zone: str | None = None, fresh: bool = False
    ) -> list[BusyTime]:
        self.asked.append((host, zone, fresh))
        await self._step("free_busy", host)
        out = [b for b in self.busy.get(host, []) if b.start < end and b.end > start]
        for event in self.events.values():
            spec: EventSpec = event["spec"]
            event_end = spec.start + timedelta(minutes=spec.duration_minutes)
            if event["host"] == host and spec.start < end and event_end > start:
                out.append(BusyTime(spec.start, event_end, spec.uid))
        return out

    async def create_event(self, host: str, spec: EventSpec) -> EventRef:
        await self._step("create_event", host)
        event_id = f"ev{next(self._ids)}"
        self.events[event_id] = {"host": host, "spec": spec, "account": "c"}
        return EventRef(event_id, "c")

    async def update_event(self, host: str, ref: EventRef, spec: EventSpec) -> None:
        await self._step("update_event", host)
        if ref.event_id not in self.events:
            raise HostCalendarError("rejected")
        self.events[ref.event_id]["spec"] = spec

    async def cancel_event(self, host: str, ref: EventRef) -> None:
        await self._step("cancel_event", host)
        self.events.pop(ref.event_id, None)

    def event_for(self, uid: str) -> dict[str, Any] | None:
        for event_id, event in self.events.items():
            if event["spec"].uid == uid:
                return {"id": event_id, **event}
        return None


class FakeMailer:
    def __init__(self) -> None:
        self.sent: list[emails.Outgoing] = []
        self.ok = True

    async def send(self, mail: emails.Outgoing) -> bool:
        if not self.ok:
            return False
        self.sent.append(mail)
        return True

    def kinds(self) -> list[str]:
        return [mail.kind for mail in self.sent]

    def last(self, kind: str) -> emails.Outgoing:
        found = [mail for mail in self.sent if mail.kind == kind]
        assert found, f"no {kind} email in {self.kinds()}"
        return found[-1]


class FakeTimers:
    """A timer queue that keeps one timer per key, like the foundation's."""

    def __init__(self) -> None:
        self.timers: dict[str, dict[str, Any]] = {}

    def schedule(self, *, kind: str, owner: str, due_at: datetime, payload: dict[str, Any], key: str) -> None:
        self.timers[key] = {"kind": kind, "owner": owner, "due_at": due_at, "payload": payload, "key": key}

    def as_wire(self, key: str, *, timer_id: str = "tm_1") -> dict[str, Any]:
        """The ``Timer`` the queue would hand to the handler."""
        item = self.timers[key]
        return {
            "id": timer_id,
            "kind": item["kind"],
            "owner": item["owner"],
            "dueAt": item["due_at"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "payload": item["payload"],
            "state": "running",
            "attempts": 0,
        }


class FakeRooms:
    def __init__(self) -> None:
        self.rooms: dict[str, dict[str, Any]] = {}
        self.available = True
        self._ids = itertools.count(1)

    def create(self, host: str, title: str, start: datetime, end: datetime) -> Room | None:
        if not self.available:
            return None
        number = next(self._ids)
        room = Room(f"meet{number}", f"booked-{number:04d}")
        self.rooms[room.id] = {"host": host, "title": title, "start": start, "end": end, "ended": False}
        return room

    def move(self, host: str, room_id: str, start: datetime, end: datetime) -> None:
        self.rooms[room_id].update(start=start, end=end, ended=False)

    def end(self, host: str, room_id: str) -> None:
        self.rooms[room_id]["ended"] = True


@dataclass
class World:
    clock: Clock
    calendar: FakeCalendar
    mailer: FakeMailer
    timers: FakeTimers
    rooms: FakeRooms
    notes: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    blocked: set[str] = field(default_factory=set)
    services: service.Services | None = None


def make_world(*, now: datetime = NOW, delay: float = 0.0) -> World:
    world = World(Clock(now), FakeCalendar(delay), FakeMailer(), FakeTimers(), FakeRooms())
    world.services = service.Services(
        calendar=world.calendar,
        mailer=world.mailer,
        timers=world.timers,
        rooms=world.rooms,
        now=world.clock,
        base_url=lambda: BASE_URL,
        host_name=lambda host: {HOST: HOST_NAME}.get(host, host),
        host_email=lambda host: f"{host}@aird.example",
        plugin_allowed=lambda host: host not in world.blocked,
        notify=lambda host, **kwargs: world.notes.append((host, kwargs)),
        freebusy=CachedFreeBusy(),
    )
    return world


def prepare_database(path: str) -> None:
    """Aird's tables, Meet's and booking's, in a new database file."""
    from aird.db import init_db
    from aird.next.booking import db as booking_db
    from aird.plugins.collab.schema import ensure_collab_schema

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        ensure_collab_schema(conn)
        booking_db.ensure_schema(conn)
        conn.commit()
    finally:
        conn.close()


def wire_definitions() -> tuple[str, dict[str, Any]]:
    """The shared wire definitions plus booking's proposed ones (wire_booking.json)."""
    from aird.next import contracts

    shared = contracts.wire_schema()
    proposed = json.loads((Path(__file__).with_name("wire_booking.json")).read_text(encoding="utf-8"))
    return shared["$schema"], {**proposed["definitions"], **shared["definitions"]}
