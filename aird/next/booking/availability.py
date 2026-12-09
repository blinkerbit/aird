"""Which start times a meeting type offers: pure functions, no I/O.

Available slots are the host's weekly hours (or the date exception that replaces
them), in the page's time zone, minus busy time:

* *meetings* that are busy (the host's Stalwart free/busy, and the meetings of
  bookings Aird holds) may not overlap the new meeting or its buffers;
* the *buffers* of bookings Aird holds may not overlap the new meeting, but
  buffers may overlap each other.

Slots start at the start of each window and step by ``step`` minutes. A slot
must end inside its window; buffers may reach outside it. Minimum notice,
the booking horizon (counted in the page's calendar days) and the daily cap per
meeting type also apply. Times that do not exist on a daylight-saving day are
skipped.
"""

from __future__ import annotations

import bisect
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from aird.next.booking.timeutil import UTC

Window = tuple[int, int]  # minutes after local midnight, end exclusive (may be 1440)


@dataclass(frozen=True)
class Schedule:
    zone: ZoneInfo
    #: Seven entries, Monday first.
    weekly: tuple[tuple[Window, ...], ...]
    #: Date (in ``zone``) to the windows that replace the weekly hours; empty means unavailable.
    exceptions: Mapping[date, tuple[Window, ...]] = field(default_factory=dict)

    def windows_for(self, day: date) -> tuple[Window, ...]:
        if day in self.exceptions:
            return self.exceptions[day]
        return self.weekly[day.weekday()]


@dataclass(frozen=True)
class SlotRules:
    duration: int
    step: int
    buffer_before: int = 0
    buffer_after: int = 0
    min_notice: int = 0
    horizon_days: int = 60
    daily_cap: int = 0

    def block(self, start: datetime) -> tuple[datetime, datetime]:
        """The meeting with its buffers."""
        end = start + timedelta(minutes=self.duration)
        return start - timedelta(minutes=self.buffer_before), end + timedelta(minutes=self.buffer_after)


class Intervals:
    """A union of [start, end) intervals, answering overlap questions in O(log n)."""

    def __init__(self, intervals: Iterable[tuple[datetime, datetime]] = ()) -> None:
        merged: list[list[datetime]] = []
        for start, end in sorted((s, e) for s, e in intervals if e > s):
            if merged and start <= merged[-1][1]:
                if end > merged[-1][1]:
                    merged[-1][1] = end
            else:
                merged.append([start, end])
        self._starts = [s for s, _ in merged]
        self._ends = [e for _, e in merged]

    def __len__(self) -> int:
        return len(self._starts)

    def overlaps(self, start: datetime, end: datetime) -> bool:
        """Whether [start, end) meets any interval (touching ends do not count)."""
        index = bisect.bisect_right(self._ends, start)
        return index < len(self._starts) and self._starts[index] < end


@dataclass(frozen=True)
class Held:
    """A booking Aird already holds for this host."""

    start: datetime
    end: datetime
    block_start: datetime
    block_end: datetime


@dataclass
class Busy:
    """Everything that rules slots out, built once per request."""

    meetings: Intervals
    buffers: Intervals

    @classmethod
    def build(cls, calendar_busy: Iterable[tuple[datetime, datetime]], held: Iterable[Held]) -> Busy:
        held = list(held)
        meetings = list(calendar_busy) + [(h.start, h.end) for h in held]
        return cls(Intervals(meetings), Intervals((h.block_start, h.block_end) for h in held))

    def free(self, rules: SlotRules, start: datetime) -> bool:
        end = start + timedelta(minutes=rules.duration)
        block_start, block_end = rules.block(start)
        return not self.meetings.overlaps(block_start, block_end) and not self.buffers.overlaps(start, end)


def _local(day: date, minute: int, tz: ZoneInfo, *, strict: bool) -> datetime | None:
    """The instant of wall-clock *minute* on *day* in *tz*, as UTC.

    ``strict`` returns None for a time skipped by a daylight-saving change;
    otherwise such a time resolves to the instant just after the gap.
    """
    if minute >= 1440:
        day += timedelta(days=minute // 1440)
        minute %= 1440
    naive = datetime.combine(day, time(minute // 60, minute % 60))
    # fold=0: in a gap this reads the time with the offset from before the
    # change, which lands just after the gap; in a repeated hour, the first pass.
    utc = naive.replace(tzinfo=tz).astimezone(UTC)
    if strict and utc.astimezone(tz).replace(tzinfo=None) != naive:
        return None
    return utc


def offered(
    schedule: Schedule,
    rules: SlotRules,
    busy: Busy,
    *,
    now: datetime,
    start: datetime,
    end: datetime,
    taken_per_day: Mapping[date, int] | None = None,
) -> list[datetime]:
    """UTC start times offered in [start, end), sorted."""
    tz = schedule.zone
    earliest = now + timedelta(minutes=rules.min_notice)
    today = now.astimezone(tz).date()
    last_day = today + timedelta(days=max(rules.horizon_days, 1) - 1)
    first = max(start.astimezone(tz).date() - timedelta(days=1), today)
    final = min(end.astimezone(tz).date() + timedelta(days=1), last_day)
    duration = timedelta(minutes=rules.duration)
    step = max(int(rules.step), 1)
    taken = taken_per_day or {}
    out: set[datetime] = set()
    day = first
    while day <= final:
        if not (rules.daily_cap and taken.get(day, 0) >= rules.daily_cap):
            for window_start, window_end in schedule.windows_for(day):
                limit = _local(day, window_end, tz, strict=False)
                if limit is None:
                    continue
                minute = window_start
                while minute < window_end:
                    slot = _local(day, minute, tz, strict=True)
                    minute += step
                    if slot is None or slot < earliest or slot < start or slot >= end:
                        continue
                    if slot + duration > limit:
                        break
                    if slot.astimezone(tz).date() > last_day:
                        break
                    if busy.free(rules, slot):
                        out.add(slot)
        day += timedelta(days=1)
    return sorted(out)


def is_offered(
    schedule: Schedule,
    rules: SlotRules,
    busy: Busy,
    *,
    now: datetime,
    slot: datetime,
    taken_per_day: Mapping[date, int] | None = None,
) -> bool:
    found = offered(
        schedule, rules, busy, now=now, start=slot, end=slot + timedelta(seconds=1), taken_per_day=taken_per_day
    )
    return slot in found


def by_day(slots: Iterable[datetime], tz: ZoneInfo) -> list[tuple[date, list[datetime]]]:
    """Slots grouped by the date they fall on in *tz*, in order."""
    groups: dict[date, list[datetime]] = {}
    for slot in sorted(slots):
        groups.setdefault(slot.astimezone(tz).date(), []).append(slot)
    return list(groups.items())
