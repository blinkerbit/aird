"""When Aird people are busy, for scheduling: ``GET /api/calendar/freebusy`` (flag ``calendar_freebusy``).

The user decided (2026-12-10) that Aird people may see each other's busy times
when scheduling: busy blocks only. No title, place, attendee or id goes into the
reply or the logs, and the wire contract (``FreeBusy``) allows nothing else.

Each person is read as themselves (their hidden "Aird" app password, as booking
reads a host) through :func:`aird.next.calendar.busy.reader`, the worker's one
copy of their events. So free/busy and booking count the same things:

* only calendars in the person's own account, as each calendar's
  ``includeInAvailability`` says ("none": never; "attending": the person's own
  events and the invitations they accepted or answered tentatively);
* an event is busy unless it is marked free, is cancelled, or the person
  declined it; tentative and unanswered invitations are busy;
* repeats are expanded; floating and all-day events take their calendar's time
  zone.

Blocks are clipped to the range, merged when they overlap or touch, and sorted,
at most 5000 per person. Past that, the last block runs to the end of the last
one, so busy time is never shown as free.

Someone who is not an active Aird person with the calendar plugin and a mailbox,
and someone whose calendar cannot be read just now, get the same answer,
``{"status": "unavailable", "busy": []}``, so the reply never says which it was.

Answers are cached for a minute per person and range (15 seconds when the
calendar could not be read). People are read a few at a time, and each asker may
ask 30 times a minute.
"""

from __future__ import annotations

import asyncio
import logging
import re
import sqlite3
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterable, Sequence
from concurrent.futures import Executor, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from aird.next.calendar import busy, db
from aird.next.calendar.busy import BusyReader, BusyTime
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

PLUGIN = "calendar"
MAX_PEOPLE = 20
MAX_DAYS = 42
MAX_BLOCKS = 5000
ENTRY_MAX = 254  # the longest mailbox address
CACHE_S = 60.0
FAILED_CACHE_S = 15.0
CACHE_SIZE = 2048
ASK_LIMIT = (30, 60)  # requests per asker, per this many seconds
AT_ONCE = 4  # people read at the same time, per worker

_INSTANT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")

Block = tuple[datetime, datetime]


# ------------------------------------------------------------------ plumbing

_reader: Callable[[], BusyReader] = busy.reader
_clock: Callable[[], float] = time.monotonic
_wall: Callable[[], float] = time.time
_executor: Executor | None = None
_executor_lock = threading.Lock()


def use(
    *, reader: BusyReader | None = None, clock: Callable[[], float] | None = None, wall: Callable[[], float] | None = None
) -> None:
    """Swap the event reader and clocks (tests). No arguments: the real ones. Empties the cache."""
    global _reader, _clock, _wall
    _reader = (lambda: reader) if reader is not None else busy.reader
    _clock = clock or time.monotonic
    _wall = wall or time.time
    _cache.clear()


async def _in_pool(fn: Callable[..., Any], *args: Any) -> Any:
    """Blocking work (SQLite, JMAP) off the IO loop, at most :data:`AT_ONCE` at a time."""
    global _executor
    with _executor_lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=AT_ONCE, thread_name_prefix="aird-calendar-freebusy")
    return await asyncio.get_running_loop().run_in_executor(_executor, lambda: fn(*args))


def iso(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


# ------------------------------------------------------------------ the question


@dataclass(frozen=True)
class Ask:
    entries: tuple[str, ...]  # as asked, trimmed, each once
    start: datetime
    end: datetime


def instant(value: Any, detail: str) -> datetime:
    """A ``YYYY-MM-DDTHH:MM:SSZ`` query value, or 400 *detail*."""
    if isinstance(value, str) and _INSTANT.fullmatch(value):
        try:
            return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
        except ValueError:
            pass
    raise ApiError(400, "bad_request", detail)


def parse(people: Sequence[str], start: Any, end: Any) -> Ask:
    """``people`` (comma-separated, may repeat), ``from`` and ``to``; 400 ``bad_request`` with a detail."""
    entries: dict[str, None] = {}
    for value in people:
        for part in str(value).split(","):
            entry = part.strip()
            if not entry:
                continue
            if len(entry) > ENTRY_MAX or _CONTROL.search(entry):
                raise ApiError(400, "bad_request", "bad_people")
            entries[entry] = None
            if len(entries) > MAX_PEOPLE:
                raise ApiError(400, "bad_request", "too_many_people")
    if not entries:
        raise ApiError(400, "bad_request", "bad_people")
    first, last = instant(start, "bad_from"), instant(end, "bad_to")
    if first >= last:
        raise ApiError(400, "bad_request", "bad_range")
    if last - first > timedelta(days=MAX_DAYS):
        raise ApiError(400, "bad_request", "range_too_long")
    return Ask(tuple(entries), first, last)


# ------------------------------------------------------------------ who


def _username(conn: sqlite3.Connection, entry: str) -> str | None:
    row = conn.execute("SELECT username FROM users WHERE username = ?", (entry,)).fetchone()
    if row is not None:
        return str(row[0])
    rows = conn.execute("SELECT username FROM users WHERE lower(username) = lower(?) LIMIT 2", (entry,)).fetchall()
    if len(rows) == 1:
        return str(rows[0][0])
    if "@" in entry:
        rows = conn.execute("SELECT username FROM mailboxes WHERE lower(address) = lower(?) LIMIT 2", (entry,)).fetchall()
        if len(rows) == 1:
            return str(rows[0][0])
    return None


def resolve(conn: sqlite3.Connection, entry: str) -> str | None:
    """The username *entry* names (a username, or their own mailbox's address), if their busy times may be read.

    That is an active Aird person who may use the calendar and has a mailbox.
    Shared mailboxes are not in the ``mailboxes`` table, so they name nobody.
    """
    from aird.db.users import get_user_by_username
    from aird.mail.identity import delivery_mailbox
    from aird.plugins.access import user_may_use_plugin

    try:
        username = _username(conn, entry)
        if not username:
            return None
        user = get_user_by_username(conn, username)
        if not user or not user.get("active"):
            return None
        if not user_may_use_plugin(PLUGIN, username, conn):
            return None
        mailbox = delivery_mailbox(conn, username)
        if not mailbox or not mailbox.get("address") or not mailbox.get("service_secret"):
            return None
        return username
    except sqlite3.Error:
        logger.warning("calendar freebusy: could not look a person up", exc_info=True)
        return None


def _resolve_all(entries: Sequence[str]) -> dict[str, str | None]:
    with db.session() as conn:
        return {entry: resolve(conn, entry) for entry in entries}


def _limit(asker: str) -> None:
    with db.session() as conn:
        wait = db.consume(conn, f"freebusy:{asker}", limit=ASK_LIMIT[0], window_s=ASK_LIMIT[1], now=_wall())
    if wait is not None:
        raise ApiError(429, "rate_limited", retry_after=max(1, round(wait)))


# ------------------------------------------------------------------ when


def _ceil(moment: datetime) -> datetime:
    return moment if moment.microsecond == 0 else moment.replace(microsecond=0) + timedelta(seconds=1)


def blocks_of(found: Iterable[BusyTime], start: datetime, end: datetime) -> list[Block]:
    """Busy times as blocks: whole seconds (rounded outwards), clipped to ``[start, end)``,
    merged when they overlap or touch, sorted, at most :data:`MAX_BLOCKS`."""
    spans = []
    for item in found:
        first, last = max(item.start.replace(microsecond=0), start), min(_ceil(item.end), end)
        if last > first:
            spans.append((first, last))
    spans.sort()
    merged: list[Block] = []
    for first, last in spans:
        if merged and first <= merged[-1][1]:
            if last > merged[-1][1]:
                merged[-1] = (merged[-1][0], last)
        else:
            merged.append((first, last))
    if len(merged) > MAX_BLOCKS:
        merged[MAX_BLOCKS - 1 :] = [(merged[MAX_BLOCKS - 1][0], merged[-1][1])]
    return merged


class _Cache:
    """Blocks (or None: could not be read) per (person, start, end), until a deadline."""

    def __init__(self, size: int) -> None:
        self.size = size
        self._items: OrderedDict[tuple[str, datetime, datetime], tuple[float, list[Block] | None]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: tuple[str, datetime, datetime], now: float) -> tuple[bool, list[Block] | None]:
        with self._lock:
            hit = self._items.get(key)
            if hit is None:
                return False, None
            if hit[0] <= now:
                del self._items[key]
                return False, None
            return True, hit[1]

    def put(self, key: tuple[str, datetime, datetime], blocks: list[Block] | None, until: float) -> None:
        with self._lock:
            self._items[key] = (until, blocks)
            self._items.move_to_end(key)
            while len(self._items) > self.size:
                self._items.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._items.clear()


_cache = _Cache(CACHE_SIZE)


def person_blocks(username: str, start: datetime, end: datetime) -> list[Block] | None:
    """*username*'s busy blocks in ``[start, end)``, or None when their calendar cannot be read just now. Blocking."""
    key = (username, start, end)
    found, blocks = _cache.get(key, _clock())
    if found:
        return blocks
    try:
        blocks, ttl = blocks_of(_reader().busy_times(username, start, end), start, end), CACHE_S
    except Exception as exc:  # the same answer whatever went wrong, and nothing about events in the log
        reason = getattr(exc, "reason", None) or type(exc).__name__
        logger.warning("calendar freebusy: a calendar could not be read (%s)", reason)
        blocks, ttl = None, FAILED_CACHE_S
    _cache.put(key, blocks, _clock() + ttl)
    return blocks


# ------------------------------------------------------------------ the answer


def _person(blocks: list[Block] | None) -> dict[str, Any]:
    if blocks is None:
        return {"status": "unavailable", "busy": []}
    return {"status": "ok", "busy": [{"start": iso(first), "end": iso(last)} for first, last in blocks]}


async def answer(asker: str, people: Sequence[str], start: Any, end: Any) -> dict[str, Any]:
    """The ``FreeBusy`` reply for *asker* (signed in, may use the calendar)."""
    ask = parse(people, start, end)
    await _in_pool(_limit, asker)
    names = await _in_pool(_resolve_all, ask.entries)
    wanted = list(dict.fromkeys(name for name in names.values() if name))
    found = await asyncio.gather(*(_in_pool(person_blocks, name, ask.start, ask.end) for name in wanted))
    blocks = dict(zip(wanted, found, strict=True))
    people_out = {entry: _person(blocks.get(names[entry]) if names[entry] else None) for entry in ask.entries}
    return {"from": iso(ask.start), "to": iso(ask.end), "people": people_out}
