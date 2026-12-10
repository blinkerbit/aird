"""Repeating events: the instances of a JSCalendar event in a time range.

Standard library only (``zoneinfo`` for time zones). Reads events the way
Stalwart 1.2.2 stores them, JSCalendar 2.0 with one ``recurrenceRule``, and the
RFC 8984 form with ``recurrenceRules`` and ``excludedRecurrenceRules`` (Stalwart
1.2.2 keeps those as unknown properties and treats such an event as a single
one). Used for busy times (:mod:`aird.next.calendar.busy`), where floating and
all-day events must land in the person's own zone.

What the expansion follows (RFC 5545 and RFC 8984; the web expander follows the
same rules, and both are checked against ``tests/next/calendar/recurrence_cases.json``):

* The event's start is always the first instance and counts toward ``count``.
* Rules run in the event's local time. ``until`` is inclusive and local (a
  trailing ``Z`` means UTC). Dates that do not exist (30 February, the 31st of a
  short month) are skipped.
* Missing parts come from the start: a yearly rule without day parts repeats
  its month and day, ``byMonth`` alone keeps its day, monthly keeps its day of
  the month, weekly its weekday; ``byHour``, ``byMinute`` and ``bySecond`` keep
  its time.
* ``byDay`` with ``nthOfPeriod`` counts within the month for monthly rules and
  for yearly rules with ``byMonth``, otherwise within the year.
  ``bySetPosition`` picks from each period after every other part.
* ``byWeekNo`` uses ISO weeks that start on ``firstDayOfWeek``; week 1 has at
  least four days in the year.
* ``recurrenceOverrides``: ``{"excluded": true}`` removes an instance (EXDATE),
  a key the rules do not produce adds one (RDATE; Stalwart writes ``{}``), and
  a patch with ``start``, ``duration``, ``timeZone`` or ``showWithoutTime`` moves
  or reshapes that instance, which keeps its key as its id.
* A local time in a daylight-saving gap moves forward by the gap; a repeated
  local time takes the earlier one. Days and weeks in a duration are wall-clock
  days; hours, minutes and seconds are exact.
* Floating times (no ``timeZone``) and all-day events use the zone the caller
  gives.
"""

from __future__ import annotations

import calendar as _calendar
import copy
import functools
import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, replace
from datetime import date, datetime, time, timedelta, timezone, tzinfo
from typing import Any
from zoneinfo import ZoneInfo

UTC = timezone.utc
FREQUENCIES = ("yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly")
WEEKDAYS = ("mo", "tu", "we", "th", "fr", "sa", "su")
#: Most instances one event gives for one range: a guard against runaway rules.
MAX_INSTANCES = 5000
#: Most periods one rule walks through for one range.
MAX_PERIODS = 100_000
_FAR = timedelta(days=2)  # slack between local and UTC ranges (offsets are under a day)

_LOCAL_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z)?$")
_DURATION_RE = re.compile(r"^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?)?$")


# ---------------------------------------------------------------- small values


def parse_local(value: Any) -> tuple[datetime, bool] | None:
    """A JSCalendar LocalDateTime as a naive datetime, and whether it ended in ``Z``."""
    if not isinstance(value, str):
        return None
    match = _LOCAL_RE.match(value.strip())
    if not match:
        return None
    year, month, day, hour, minute, second, zulu = match.groups()
    try:
        moment = datetime(int(year), int(month), int(day), int(hour or 0), int(minute or 0), int(second or 0))
    except ValueError:
        return None
    return moment, bool(zulu)


def local_text(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%S")


@dataclass(frozen=True)
class Duration:
    days: int = 0  # wall-clock days (weeks included)
    seconds: int = 0  # exact

    def rough(self) -> timedelta:
        return timedelta(days=self.days, seconds=self.seconds)


def parse_duration(value: Any) -> Duration:
    """An ISO 8601 duration such as ``PT1H30M`` or ``P1D``; anything else is zero."""
    if not isinstance(value, str) or value in ("P", "PT"):
        return Duration()
    match = _DURATION_RE.match(value.strip())
    if not match:
        return Duration()
    weeks, days, hours, minutes, seconds = (int(part or 0) for part in match.groups())
    return Duration(weeks * 7 + days, hours * 3600 + minutes * 60 + seconds)


@functools.lru_cache(maxsize=256)
def _zone(name: str) -> tzinfo | None:
    if name.upper() in ("UTC", "Z", "GMT", "ETC/UTC", "ETC/GMT"):
        return UTC
    try:
        return ZoneInfo(name)
    except (ValueError, OSError, KeyError):
        return None


def known_zone(name: Any) -> tzinfo | None:
    """The zone called *name*, or None for no name or one zoneinfo does not know."""
    return _zone(name.strip()) if isinstance(name, str) and name.strip() else None


def resolve_zone(name: Any, fallback: tzinfo) -> tzinfo:
    """The zone called *name*, or *fallback* for floating times and names zoneinfo does not know."""
    found = known_zone(name)
    return fallback if found is None else found


def to_utc(local: datetime, zone: tzinfo) -> datetime:
    """Local wall-clock time in *zone* to UTC (gap: forward by the gap; overlap: the earlier time)."""
    return local.replace(tzinfo=zone, fold=0).astimezone(UTC)


def to_local(moment: datetime, zone: tzinfo) -> datetime:
    return moment.astimezone(zone).replace(tzinfo=None)


# ---------------------------------------------------------------------- rules


@dataclass(frozen=True)
class Rule:
    frequency: str
    interval: int = 1
    first_day: int = 0  # 0 = Monday
    by_day: tuple[tuple[int, int], ...] = ()  # (weekday, nth); nth 0 = every
    by_month_day: tuple[int, ...] = ()
    by_month: tuple[int, ...] = ()
    by_year_day: tuple[int, ...] = ()
    by_week_no: tuple[int, ...] = ()
    by_hour: tuple[int, ...] = ()
    by_minute: tuple[int, ...] = ()
    by_second: tuple[int, ...] = ()
    by_set_position: tuple[int, ...] = ()
    count: int | None = None
    until: datetime | None = None
    until_utc: bool = False


def _ints(value: Any, low: int, high: int, *, nonzero: bool = False) -> tuple[int, ...]:
    out: set[int] = set()
    for item in value if isinstance(value, list) else []:
        if isinstance(item, bool):
            continue
        try:
            number = int(item)
        except (TypeError, ValueError):
            continue
        if low <= number <= high and not (nonzero and number == 0):
            out.add(number)
    return tuple(sorted(out))


def parse_rule(data: Any) -> Rule | None:
    """A JSCalendar RecurrenceRule; None when it cannot be followed (unknown frequency, non-Gregorian)."""
    if not isinstance(data, Mapping):
        return None
    frequency = str(data.get("frequency") or "").lower()
    if frequency not in FREQUENCIES:
        return None
    rscale = data.get("rscale")
    if isinstance(rscale, str) and rscale and rscale.lower() != "gregorian":
        return None
    try:
        interval = max(1, int(data.get("interval") or 1))
    except (TypeError, ValueError):
        interval = 1
    first = str(data.get("firstDayOfWeek") or "mo").lower()
    by_day: set[tuple[int, int]] = set()
    for item in data.get("byDay") if isinstance(data.get("byDay"), list) else []:
        if not isinstance(item, Mapping):
            continue
        day = str(item.get("day") or "").lower()
        if day not in WEEKDAYS:
            continue
        nth = item.get("nthOfPeriod")
        nth = int(nth) if isinstance(nth, int) and not isinstance(nth, bool) and 0 < abs(nth) <= 53 else 0
        by_day.add((WEEKDAYS.index(day), nth))
    months: set[int] = set()
    for item in data.get("byMonth") if isinstance(data.get("byMonth"), list) else []:
        text = str(item).strip()
        if text.isdigit() and 1 <= int(text) <= 12:  # "5L" (a leap month) has no Gregorian meaning
            months.add(int(text))
    count = data.get("count")
    count = int(count) if isinstance(count, int) and not isinstance(count, bool) and count > 0 else None
    raw_until = data.get("until")
    until = parse_local(raw_until)
    if until and isinstance(raw_until, str) and len(raw_until.strip().rstrip("Z")) == 10:
        until = (until[0].replace(hour=23, minute=59, second=59), until[1])  # a date alone: the whole day
    return Rule(
        frequency=frequency,
        interval=interval,
        first_day=WEEKDAYS.index(first) if first in WEEKDAYS else 0,
        by_day=tuple(sorted(by_day)),
        by_month_day=_ints(data.get("byMonthDay"), -31, 31, nonzero=True),
        by_month=tuple(sorted(months)),
        by_year_day=_ints(data.get("byYearDay"), -366, 366, nonzero=True),
        by_week_no=_ints(data.get("byWeekNo"), -53, 53, nonzero=True),
        by_hour=_ints(data.get("byHour"), 0, 23),
        by_minute=_ints(data.get("byMinute"), 0, 59),
        by_second=_ints(data.get("bySecond"), 0, 60),
        by_set_position=_ints(data.get("bySetPosition"), -366, 366, nonzero=True),
        count=count,
        until=until[0] if until else None,
        until_utc=bool(until and until[1]),
    )


def _rules(event: Mapping[str, Any], *names: str) -> list[Rule]:
    found: list[Rule] = []
    for name in names:
        value = event.get(name)
        for item in value if isinstance(value, list) else [value] if isinstance(value, Mapping) else []:
            rule = parse_rule(item)
            if rule is not None:
                found.append(rule)
    return found


# ------------------------------------------------------------------ the dates


def _week_start(day: date, first_day: int) -> date:
    return day - timedelta(days=(day.weekday() - first_day) % 7)


def _week_number(day: date, first_day: int) -> tuple[int, int]:
    """(week-year, week) of *day*: weeks start on *first_day*; week 1 has at least four days in its year."""
    start = _week_start(day, first_day)
    year = (start + timedelta(days=3)).year
    january_4 = date(year, 1, 4)
    return year, (start - _week_start(january_4, first_day)).days // 7 + 1


def _weeks_in(year: int, first_day: int) -> int:
    return _week_number(date(year, 12, 28), first_day)[1]


def _year_length(year: int) -> int:
    return 366 if _calendar.isleap(year) else 365


def _day_matches(rule: Rule, day: date, *, months: tuple[int, ...], month_days: tuple[int, ...],
                 weekdays: tuple[tuple[int, int], ...], nth_in_month: bool, use_nth: bool) -> bool:
    if months and day.month not in months:
        return False
    if rule.by_week_no:
        week_year, week = _week_number(day, rule.first_day)
        last = _weeks_in(week_year, rule.first_day)
        if not any(week == (n if n > 0 else last + n + 1) for n in rule.by_week_no):
            return False
    if rule.by_year_day:
        yday, length = day.timetuple().tm_yday, _year_length(day.year)
        if not any(yday == (n if n > 0 else length + n + 1) for n in rule.by_year_day):
            return False
    if month_days:
        length = _calendar.monthrange(day.year, day.month)[1]
        if not any(day.day == (n if n > 0 else length + n + 1) for n in month_days):
            return False
    if weekdays:
        ok = False
        for weekday, nth in weekdays:
            if day.weekday() != weekday:
                continue
            if not nth or not use_nth:
                ok = True
                break
            if nth_in_month:
                index, length = day.day, _calendar.monthrange(day.year, day.month)[1]
            else:
                index, length = day.timetuple().tm_yday, _year_length(day.year)
            if (nth > 0 and (index - 1) // 7 + 1 == nth) or (nth < 0 and (length - index) // 7 + 1 == -nth):
                ok = True
                break
        if not ok:
            return False
    return True


def _period_dates(rule: Rule, start: datetime, period: datetime) -> list[date]:
    """The days of one yearly, monthly, weekly or daily period that the rule keeps."""
    day_rules = bool(rule.by_week_no or rule.by_year_day or rule.by_month_day or rule.by_day)
    months, month_days, weekdays = rule.by_month, rule.by_month_day, rule.by_day
    if not day_rules:  # the start supplies what the rule leaves out
        if rule.frequency == "yearly":
            months, month_days = rule.by_month or (start.month,), (start.day,)
        elif rule.frequency == "monthly":
            month_days = (start.day,)
        elif rule.frequency == "weekly":
            weekdays = ((start.weekday(), 0),)
    frequency = rule.frequency
    if frequency == "yearly":
        if not day_rules:
            days = [date(period.year, m, d) for m in months for d in month_days
                    if d <= _calendar.monthrange(period.year, m)[1]]
            return sorted(days)
        first, last = date(period.year, 1, 1), date(period.year, 12, 31)
    elif frequency == "monthly":
        if rule.by_month and period.month not in rule.by_month:
            return []
        first = date(period.year, period.month, 1)
        last = date(period.year, period.month, _calendar.monthrange(period.year, period.month)[1])
    elif frequency == "weekly":
        first = period.date()
        last = first + timedelta(days=6)
    else:  # daily
        first = last = period.date()
    nth_in_month = frequency == "monthly" or (frequency == "yearly" and bool(rule.by_month))
    use_nth = frequency in ("monthly", "yearly") and not rule.by_week_no
    out = []
    day = first
    while day <= last:
        if _day_matches(rule, day, months=months, month_days=month_days, weekdays=weekdays,
                        nth_in_month=nth_in_month, use_nth=use_nth):
            out.append(day)
        day += timedelta(days=1)
    return out


def _candidates(rule: Rule, start: datetime, period: datetime) -> list[datetime]:
    """Every start time the rule gives within one period, sorted, after ``bySetPosition``."""
    frequency = rule.frequency
    if frequency in ("yearly", "monthly", "weekly", "daily"):
        hours = rule.by_hour or (start.hour,)
        minutes = rule.by_minute or (start.minute,)
        seconds = rule.by_second or (start.second,)
        found = [
            datetime.combine(day, time(h, m, min(s, 59)))
            for day in _period_dates(rule, start, period)
            for h in hours
            for m in minutes
            for s in seconds
        ]
    else:
        day = period.date()
        if not _day_matches(rule, day, months=rule.by_month, month_days=rule.by_month_day, weekdays=rule.by_day,
                            nth_in_month=False, use_nth=False):
            return []
        if rule.by_hour and period.hour not in rule.by_hour:
            return []
        if frequency == "hourly":
            minutes = rule.by_minute or (start.minute,)
            seconds = rule.by_second or (start.second,)
            found = [period.replace(minute=m, second=min(s, 59)) for m in minutes for s in seconds]
        elif frequency == "minutely":
            if rule.by_minute and period.minute not in rule.by_minute:
                return []
            found = [period.replace(second=min(s, 59)) for s in (rule.by_second or (start.second,))]
        else:  # secondly
            if (rule.by_minute and period.minute not in rule.by_minute) or (
                rule.by_second and period.second not in rule.by_second
            ):
                return []
            found = [period]
    found = sorted(set(found))
    if rule.by_set_position and found:
        picked = set()
        for position in rule.by_set_position:
            index = position - 1 if position > 0 else len(found) + position
            if 0 <= index < len(found):
                picked.add(found[index])
        found = sorted(picked)
    return found


def _period_start(rule: Rule, start: datetime, index: int) -> datetime | None:
    step = index * rule.interval
    frequency = rule.frequency
    try:
        if frequency == "yearly":
            return datetime(start.year + step, 1, 1)
        if frequency == "monthly":
            months = start.year * 12 + start.month - 1 + step
            return datetime(months // 12, months % 12 + 1, 1)
        if frequency == "weekly":
            return datetime.combine(_week_start(start.date(), rule.first_day), time()) + timedelta(weeks=step)
        if frequency == "daily":
            return datetime.combine(start.date(), time()) + timedelta(days=step)
        if frequency == "hourly":
            return start.replace(minute=0, second=0, microsecond=0) + timedelta(hours=step)
        if frequency == "minutely":
            return start.replace(second=0, microsecond=0) + timedelta(minutes=step)
        return start.replace(microsecond=0) + timedelta(seconds=step)
    except (ValueError, OverflowError):
        return None


def _period_index(rule: Rule, start: datetime, moment: datetime) -> int:
    """The index of the period that holds *moment* (or the one before it), at least 0."""
    frequency = rule.frequency
    if frequency == "yearly":
        units = moment.year - start.year
    elif frequency == "monthly":
        units = (moment.year * 12 + moment.month) - (start.year * 12 + start.month)
    elif frequency == "weekly":
        units = (_week_start(moment.date(), rule.first_day) - _week_start(start.date(), rule.first_day)).days // 7
    elif frequency == "daily":
        units = (moment.date() - start.date()).days
    else:
        size = {"hourly": 3600, "minutely": 60, "secondly": 1}[frequency]
        base = _period_start(rule, start, 0) or start
        units = int((moment - base).total_seconds() // size)
    return max(0, units // rule.interval)


def occurrences(
    rule: Rule,
    start: datetime,
    *,
    before: datetime,
    after: datetime | None = None,
    include_start: bool = True,
) -> Iterator[datetime]:
    """The rule's start times (naive, local), ascending and below *before*.

    With *include_start*, *start* comes first even if the rule would not give it,
    and it counts toward ``count``. *after* lets a rule without ``count`` skip the
    periods that end before it. ``rule.until`` must already be local.
    """
    until = rule.until
    made = 0
    if include_start:
        if until is not None and start > until:
            return
        if start >= before:
            return
        made += 1
        yield start
        if rule.count is not None and made >= rule.count:
            return
    index = _period_index(rule, start, after) if after is not None and rule.count is None else 0
    for _ in range(MAX_PERIODS):
        period = _period_start(rule, start, index)
        if period is None or period >= before or (until is not None and period > until):
            return
        for moment in _candidates(rule, start, period):
            if moment < start or (include_start and moment == start):
                continue
            if (until is not None and moment > until) or moment >= before:
                return
            made += 1
            yield moment
            if rule.count is not None and made >= rule.count:
                return
        index += 1


# ------------------------------------------------------------------ instances


@dataclass(frozen=True)
class Instance:
    #: The recurrence id (LocalDateTime in the event's zone), or None for a single event.
    id: str | None
    start: datetime  # aware, UTC
    end: datetime  # aware, UTC
    #: The instance's properties: the event's, with its override applied.
    props: Mapping[str, Any]


_SERIES_KEYS = ("recurrenceRule", "recurrenceRules", "excludedRecurrenceRules", "recurrenceOverrides")


def apply_patch(base: Mapping[str, Any], patch: Mapping[str, Any]) -> dict[str, Any]:
    """*base* with a JSCalendar PatchObject applied (keys are JSON pointers; null removes)."""
    out = copy.deepcopy(dict(base))
    for path, value in patch.items():
        if not isinstance(path, str) or not path:
            continue
        parts = [part.replace("~1", "/").replace("~0", "~") for part in path.lstrip("/").split("/")]
        target: dict[str, Any] = out
        for part in parts[:-1]:
            nested = target.get(part)
            if not isinstance(nested, dict):
                nested = {}
                target[part] = nested
            target = nested
        if value is None:
            target.pop(parts[-1], None)
        else:
            target[parts[-1]] = copy.deepcopy(value)
    return out


def recurs(event: Mapping[str, Any]) -> bool:
    return bool(event.get("recurrenceRule") or event.get("recurrenceRules") or event.get("recurrenceOverrides"))


def _span(props: Mapping[str, Any], local_start: datetime, zone: tzinfo) -> tuple[datetime, datetime]:
    duration = parse_duration(props.get("duration"))
    begin = to_utc(local_start, zone)
    end = to_utc(local_start + timedelta(days=duration.days), zone) + timedelta(seconds=duration.seconds)
    return begin, max(begin, end)


def _overlaps(begin: datetime, end: datetime, low: datetime, high: datetime) -> bool:
    return begin < high and (end > low or (end == begin and begin >= low))


def instances(
    event: Mapping[str, Any],
    range_start: datetime,
    range_end: datetime,
    *,
    zone: tzinfo | str | None = None,
    limit: int = MAX_INSTANCES,
) -> list[Instance]:
    """The instances of *event* that overlap ``[range_start, range_end)``, sorted by start.

    *zone* is used for floating times and all-day events (default UTC). A
    zero-length instance counts when ``range_start <= start < range_end``.
    """
    fallback = resolve_zone(zone, UTC) if isinstance(zone, str) else (zone or UTC)
    event_zone = resolve_zone(event.get("timeZone"), fallback)
    parsed = parse_local(event.get("start"))
    if parsed is None:
        return []
    start = to_local(parsed[0].replace(tzinfo=UTC), event_zone) if parsed[1] else parsed[0]
    low, high = range_start.astimezone(UTC), range_end.astimezone(UTC)
    if not recurs(event):
        begin, end = _span(event, start, event_zone)
        own = parse_local(event.get("recurrenceId"))
        if not _overlaps(begin, end, low, high):
            return []
        return [Instance(local_text(own[0]) if own else None, begin, end, event)]

    series = {key: value for key, value in event.items() if key not in _SERIES_KEYS}
    longest = parse_duration(event.get("duration")).rough()
    overrides: dict[datetime, Mapping[str, Any]] = {}
    raw_overrides = event.get("recurrenceOverrides")
    for key, patch in (raw_overrides.items() if isinstance(raw_overrides, Mapping) else []):
        when = parse_local(key)
        if when is None:
            continue
        moment = to_local(when[0].replace(tzinfo=UTC), event_zone) if when[1] else when[0]
        overrides[moment] = patch if isinstance(patch, Mapping) else {}
    before = to_local(high, event_zone) + _FAR
    after = to_local(low, event_zone) - longest - _FAR
    found: set[datetime] = set()
    rules = _rules(event, "recurrenceRule", "recurrenceRules")
    if rules:
        for rule in rules:
            if rule.until is not None and rule.until_utc:
                rule = replace(rule, until=to_local(rule.until.replace(tzinfo=UTC), event_zone), until_utc=False)
            for moment in occurrences(rule, start, before=before, after=after):
                found.add(moment)
                if len(found) > limit * 4:
                    break
    else:
        found.add(start)  # only overrides: the start plus the added instances
    for rule in _rules(event, "excludedRecurrenceRules"):
        if rule.until is not None and rule.until_utc:
            rule = replace(rule, until=to_local(rule.until.replace(tzinfo=UTC), event_zone), until_utc=False)
        for moment in occurrences(rule, start, before=before, after=after, include_start=False):
            found.discard(moment)

    out: list[Instance] = []
    for moment in sorted(found):
        if moment in overrides:
            continue
        begin, end = _span(series, moment, event_zone)
        if _overlaps(begin, end, low, high):
            out.append(Instance(local_text(moment), begin, end, series))
    for moment, patch in overrides.items():
        if patch.get("excluded") is True:
            continue
        props = apply_patch(series, patch) if patch else series
        zone_here = resolve_zone(props.get("timeZone"), fallback)
        moved = parse_local(patch.get("start")) if "start" in patch else None
        if moved is not None:
            local = to_local(moved[0].replace(tzinfo=UTC), zone_here) if moved[1] else moved[0]
        else:
            local = to_local(to_utc(moment, event_zone), zone_here)
        begin, end = _span(props, local, zone_here)
        if _overlaps(begin, end, low, high):
            out.append(Instance(local_text(moment), begin, end, props))
    out.sort(key=lambda item: (item.start, item.end, item.id or ""))
    return out[:limit]
