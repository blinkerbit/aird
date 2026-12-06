"""Outlook-style repeat rules, stored as iCalendar RRULE."""

from __future__ import annotations

import calendar
from datetime import datetime, timedelta, timezone

_DAY_ORDER = ("SU", "MO", "TU", "WE", "TH", "FR", "SA")
_WEEKDAY = {"MO": 0, "TU": 1, "WE": 2, "TH": 3, "FR": 4, "SA": 5, "SU": 6}
_DAY_NAME = {
    "MO": "Monday",
    "TU": "Tuesday",
    "WE": "Wednesday",
    "TH": "Thursday",
    "FR": "Friday",
    "SA": "Saturday",
    "SU": "Sunday",
}
_NTH_NAME = {1: "first", 2: "second", 3: "third", 4: "fourth", -1: "last"}
_MONTH_NAME = (
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
)
_WEEKDAYS = ("MO", "TU", "WE", "TH", "FR")
_WEEKENDS = ("SA", "SU")


def build_rrule(spec: dict | None) -> str:
    """Turn a repeat form into an RRULE. Empty means the event does not repeat."""
    if not isinstance(spec, dict):
        return ""
    freq = str(spec.get("freq") or "none").strip().lower()
    if freq in ("", "none", "never"):
        return ""
    interval = _interval(spec.get("interval"))
    if freq == "daily":
        mode = str(spec.get("daily_mode") or "every").strip().lower()
        if mode == "weekday":
            parts = ["FREQ=WEEKLY", "BYDAY=MO,TU,WE,TH,FR"]
        else:
            parts = ["FREQ=DAILY", f"INTERVAL={interval}"]
    elif freq == "weekly":
        days = _days(spec.get("by_day"))
        if not days:
            raise ValueError("Pick at least one day")
        parts = ["FREQ=WEEKLY", f"INTERVAL={_interval(spec.get('interval'))}", f"BYDAY={','.join(days)}"]
    elif freq == "monthly":
        parts = ["FREQ=MONTHLY", f"INTERVAL={interval}", *_monthly_parts(spec)]
    elif freq == "yearly":
        parts = ["FREQ=YEARLY", f"INTERVAL={interval}", *_yearly_parts(spec)]
    else:
        raise ValueError("Unknown repeat")
    parts.extend(_end_parts(spec))
    return ";".join(parts)


def describe_rrule(rule: str) -> str:
    spec = _parse(rule)
    if not spec:
        return ""
    freq = spec.get("FREQ", "")
    interval = int(spec.get("INTERVAL") or 1)
    days = _byday_names(spec.get("BYDAY") or "")
    if freq == "DAILY":
        text = "Every day" if interval == 1 else f"Every {interval} days"
    elif freq == "WEEKLY" and set(days) == set(_WEEKDAYS) and interval == 1:
        text = "Every weekday"
    elif freq == "WEEKLY" and set(days) == set(_WEEKENDS) and interval == 1:
        text = "Every weekend"
    elif freq == "WEEKLY":
        names = ", ".join(_DAY_NAME[day] for day in days)
        week = "week" if interval == 1 else f"{interval} weeks"
        text = f"Every {week} on {names}" if names else f"Every {week}"
    elif freq == "MONTHLY" and spec.get("BYMONTHDAY"):
        month = "month" if interval == 1 else f"{interval} months"
        text = f"Day {spec['BYMONTHDAY']} of every {month}"
    elif freq == "MONTHLY" and spec.get("BYDAY"):
        nth, day = _ordinal(spec["BYDAY"])
        month = "month" if interval == 1 else f"{interval} months"
        text = f"The {_NTH_NAME.get(nth, nth)} {_DAY_NAME.get(day, day)} of every {month}"
    elif freq == "YEARLY" and spec.get("BYMONTHDAY"):
        month = _MONTH_NAME[int(spec.get("BYMONTH") or 1)]
        year = "" if interval == 1 else f", every {interval} years"
        text = f"Every {month} {spec['BYMONTHDAY']}{year}"
    elif freq == "YEARLY" and spec.get("BYDAY"):
        nth, day = _ordinal(spec["BYDAY"])
        month = _MONTH_NAME[int(spec.get("BYMONTH") or 1)]
        year = "" if interval == 1 else f", every {interval} years"
        text = f"The {_NTH_NAME.get(nth, nth)} {_DAY_NAME.get(day, day)} of {month}{year}"
    else:
        text = "Repeats"
    if spec.get("COUNT"):
        text += f", {spec['COUNT']} times"
    elif spec.get("UNTIL"):
        text += f", until {_until_label(spec['UNTIL'])}"
    return text


def expand_between(
    start: datetime,
    end: datetime,
    rule: str,
    *,
    window_start: datetime | None = None,
    window_end: datetime | None = None,
    limit: int = 30,
) -> list[tuple[datetime, datetime]]:
    """Occurrences that overlap the window. A blank rule is the single event."""
    start = _aware(start)
    end = _aware(end)
    if end <= start:
        end = start + timedelta(minutes=15)
    if not str(rule or "").strip():
        return [(start, end)]
    spec = _parse(rule)
    if not spec:
        return [(start, end)]
    now = datetime.now(timezone.utc)
    window_start = _aware(window_start) if window_start else now - timedelta(hours=12)
    window_end = _aware(window_end) if window_end else now + timedelta(days=180)
    until = _until_dt(spec.get("UNTIL") or "")
    if until and until < window_end:
        window_end = until
    count = int(spec["COUNT"]) if spec.get("COUNT") else None
    duration = end - start
    shown: list[tuple[datetime, datetime]] = []
    produced = 0

    def take(when: datetime) -> bool:
        nonlocal produced
        if when < start:
            return True
        if until and when > until:
            return False
        produced += 1
        if count and produced > count:
            return False
        if when <= window_end and when + duration >= window_start and len(shown) < limit:
            shown.append((when, when + duration))
        if count and produced >= count:
            return False
        return True

    freq = spec.get("FREQ")
    interval = max(1, int(spec.get("INTERVAL") or 1))
    if freq == "DAILY":
        when = start
        for _ in range(2000):
            if when > window_end and (count is None or produced >= (count or 0)):
                break
            if not take(when):
                break
            when += timedelta(days=interval)
            if count is None and when > window_end:
                break
    elif freq == "WEEKLY":
        wanted = [_WEEKDAY[day] for day in _byday_names(spec.get("BYDAY") or "") if day in _WEEKDAY]
        if not wanted:
            wanted = [start.weekday()]
        anchor = start.date() - timedelta(days=(start.weekday() + 1) % 7)
        for step in range(0, 520):
            week = anchor + timedelta(weeks=step * interval)
            if count is None and _at(week, start) > window_end + timedelta(days=7):
                break
            stop = False
            for weekday in sorted(wanted):
                # Sunday is weekday 6. The week starts on Sunday, so Sunday is offset 0.
                offset = (weekday + 1) % 7
                when = _at(week + timedelta(days=offset), start)
                if when < start:
                    continue
                if not take(when):
                    stop = True
                    break
            if stop:
                break
    elif freq == "MONTHLY":
        for step in range(0, 240):
            month = _add_months(start, step * interval)
            when = _monthly_when(start, month, spec)
            if when is None:
                continue
            if count is None and when > window_end:
                break
            if not take(when):
                break
    elif freq == "YEARLY":
        month_no = int(spec.get("BYMONTH") or start.month)
        for step in range(0, 50):
            year = start.year + step * interval
            month = start.replace(year=year, month=month_no, day=1)
            when = _monthly_when(start, month, spec)
            if when is None:
                continue
            if count is None and when > window_end:
                break
            if not take(when):
                break
    else:
        return [(start, end)]
    return shown or [(start, end)]


def series_deadline(start: datetime, end: datetime, rule: str) -> datetime:
    """When the series is over. Open-ended series stay bookable for two years."""
    start = _aware(start)
    end = _aware(end)
    spec = _parse(rule)
    if not spec:
        return end + timedelta(days=1)
    if spec.get("UNTIL"):
        return _until_dt(spec["UNTIL"]) + timedelta(days=1)
    if spec.get("COUNT"):
        count = int(spec["COUNT"])
        found = expand_between(
            start,
            end,
            rule,
            window_start=start - timedelta(days=1),
            window_end=start + timedelta(days=3660),
            limit=max(count, 1),
        )
        if found:
            return found[-1][1] + timedelta(days=1)
    return start + timedelta(days=730)


def _monthly_parts(spec: dict) -> list[str]:
    mode = str(spec.get("monthly_mode") or "day").strip().lower()
    if mode == "nth":
        return [f"BYDAY={_nth(spec.get('nth'))}{_one_day(spec.get('nth_day'))}"]
    return [f"BYMONTHDAY={_month_day(spec.get('month_day'))}"]


def _yearly_parts(spec: dict) -> list[str]:
    month = int(spec.get("year_month") or 0)
    if month < 1 or month > 12:
        raise ValueError("Pick a month")
    mode = str(spec.get("yearly_mode") or "day").strip().lower()
    if mode == "nth":
        return [f"BYMONTH={month}", f"BYDAY={_nth(spec.get('nth'))}{_one_day(spec.get('nth_day'))}"]
    return [f"BYMONTH={month}", f"BYMONTHDAY={_month_day(spec.get('month_day'))}"]


def _end_parts(spec: dict) -> list[str]:
    end = str(spec.get("end") or "never").strip().lower()
    if end == "count":
        try:
            count = int(spec.get("count") or 0)
        except (TypeError, ValueError) as err:
            raise ValueError("Occurrences must be a number") from err
        if count < 1 or count > 500:
            raise ValueError("Occurrences must be between 1 and 500")
        return [f"COUNT={count}"]
    if end == "until":
        raw = str(spec.get("until") or "").strip()
        if not raw:
            raise ValueError("Pick an end date")
        try:
            day = datetime.fromisoformat(raw[:10])
        except ValueError as err:
            raise ValueError("Invalid end date") from err
        return [f"UNTIL={day.strftime('%Y%m%d')}T235959Z"]
    return []


def _interval(value) -> int:
    try:
        number = int(value or 1)
    except (TypeError, ValueError) as err:
        raise ValueError("Repeat interval must be a number") from err
    if number < 1 or number > 99:
        raise ValueError("Repeat interval must be between 1 and 99")
    return number


def _month_day(value) -> int:
    try:
        day = int(value or 0)
    except (TypeError, ValueError) as err:
        raise ValueError("Day of the month must be a number") from err
    if day < 1 or day > 31:
        raise ValueError("Day of the month must be between 1 and 31")
    return day


def _nth(value) -> int:
    try:
        nth = int(value or 1)
    except (TypeError, ValueError) as err:
        raise ValueError("Pick a week of the month") from err
    if nth not in (1, 2, 3, 4, -1):
        raise ValueError("Pick a week of the month")
    return nth


def _one_day(value) -> str:
    day = str(value or "").strip().upper()[:2]
    if day not in _WEEKDAY:
        raise ValueError("Pick a day of the week")
    return day


def _days(value) -> list[str]:
    raw = value if isinstance(value, list) else str(value or "").split(",")
    found = []
    for item in raw:
        day = str(item or "").strip().upper()[:2]
        if day in _WEEKDAY and day not in found:
            found.append(day)
    return [day for day in _DAY_ORDER if day in found]


def _parse(rule: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in str(rule or "").split(";"):
        if "=" not in part:
            continue
        key, value = part.split("=", 1)
        key = key.strip().upper()
        if key:
            out[key] = value.strip()
    return out


def _byday_names(value: str) -> list[str]:
    days = []
    for token in str(value or "").split(","):
        letters = "".join(ch for ch in token.upper() if ch.isalpha())
        if letters in _WEEKDAY:
            days.append(letters)
    return [day for day in _DAY_ORDER if day in days]


def _ordinal(token: str) -> tuple[int, str]:
    text = str(token or "").split(",")[0].strip().upper()
    letters = "".join(ch for ch in text if ch.isalpha())
    number = "".join(ch for ch in text if ch.isdigit() or ch == "-")
    try:
        nth = int(number or "1")
    except ValueError:
        nth = 1
    return nth, letters


def _until_dt(value: str) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    if "T" not in text and len(text) == 8 and text.isdigit():
        text = f"{text[:4]}-{text[4:6]}-{text[6:8]}T23:59:59+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        parsed = datetime.now(timezone.utc)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _until_label(value: str) -> str:
    when = _until_dt(value)
    return f"{when.day} {_MONTH_NAME[when.month]} {when.year}"


def _at(day, start: datetime) -> datetime:
    clock = _aware(start)
    return datetime(
        day.year,
        day.month,
        day.day,
        clock.hour,
        clock.minute,
        clock.second,
        clock.microsecond,
        tzinfo=timezone.utc,
    )


def _aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _add_months(start: datetime, months: int) -> datetime:
    month_index = start.month - 1 + months
    year = start.year + month_index // 12
    month = month_index % 12 + 1
    return start.replace(year=year, month=month, day=1)


def _monthly_when(start: datetime, month: datetime, spec: dict) -> datetime | None:
    if spec.get("BYMONTHDAY"):
        day = int(spec["BYMONTHDAY"])
        last = calendar.monthrange(month.year, month.month)[1]
        if day > last:
            return None
        return month.replace(day=day, hour=start.hour, minute=start.minute, second=start.second, microsecond=start.microsecond)
    if spec.get("BYDAY"):
        nth, name = _ordinal(spec["BYDAY"])
        weekday = _WEEKDAY.get(name)
        if weekday is None:
            return None
        day = _nth_weekday(month.year, month.month, nth, weekday)
        if day is None:
            return None
        return month.replace(day=day, hour=start.hour, minute=start.minute, second=start.second, microsecond=start.microsecond)
    return month.replace(day=min(start.day, calendar.monthrange(month.year, month.month)[1]))


def _nth_weekday(year: int, month: int, nth: int, weekday: int) -> int | None:
    last = calendar.monthrange(year, month)[1]
    if nth == -1:
        for day in range(last, 0, -1):
            if datetime(year, month, day).weekday() == weekday:
                return day
        return None
    if nth < 1:
        return None
    seen = 0
    for day in range(1, last + 1):
        if datetime(year, month, day).weekday() == weekday:
            seen += 1
            if seen == nth:
                return day
    return None
