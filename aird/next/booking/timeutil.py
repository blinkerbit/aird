"""Instants, dates and time zones as booking stores and sends them.

Instants are UTC ``YYYY-MM-DDTHH:MM:SSZ`` strings (they sort as text), dates are
``YYYY-MM-DD`` and wall-clock times are ``HH:MM``. Time zones are IANA names;
an old name a browser still reports (Chrome says ``Asia/Calcutta``) is taken as
the current one (:data:`RENAMED_ZONES`), which is what booking stores and sends.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from types import MappingProxyType
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

UTC = timezone.utc

#: Zones IANA renamed whose old names browsers still report, and their current
#: names. The same table as ``RENAMED_ZONES`` in ``web/src/lib/time/index.ts``.
RENAMED_ZONES = MappingProxyType(
    {
        "Africa/Asmera": "Africa/Asmara",
        "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
        "America/Catamarca": "America/Argentina/Catamarca",
        "America/Coral_Harbour": "America/Atikokan",
        "America/Cordoba": "America/Argentina/Cordoba",
        "America/Godthab": "America/Nuuk",
        "America/Indianapolis": "America/Indiana/Indianapolis",
        "America/Jujuy": "America/Argentina/Jujuy",
        "America/Louisville": "America/Kentucky/Louisville",
        "America/Mendoza": "America/Argentina/Mendoza",
        "Asia/Calcutta": "Asia/Kolkata",
        "Asia/Katmandu": "Asia/Kathmandu",
        "Asia/Rangoon": "Asia/Yangon",
        "Asia/Saigon": "Asia/Ho_Chi_Minh",
        "Atlantic/Faeroe": "Atlantic/Faroe",
        "Europe/Kiev": "Europe/Kyiv",
        "Pacific/Enderbury": "Pacific/Kanton",
        "Pacific/Ponape": "Pacific/Pohnpei",
        "Pacific/Truk": "Pacific/Chuuk",
    }
)

_ZONE_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_+\-]*(/[A-Za-z0-9_+\-]+){0,2}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_CLOCK = re.compile(r"^(\d{2}):(\d{2})$")


def now_utc() -> datetime:
    return datetime.now(UTC)


def to_iso(value: datetime) -> str:
    """UTC instant as ``YYYY-MM-DDTHH:MM:SSZ``."""
    if value.tzinfo is None:
        raise ValueError("naive datetime")
    return value.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(text: object) -> datetime | None:
    """An instant with an explicit offset or ``Z``, as UTC; None when it is not one."""
    if not isinstance(text, str) or not 16 <= len(text) <= 40:
        return None
    raw = text.strip()
    if raw.endswith(("Z", "z")):
        raw = raw[:-1] + "+00:00"
    try:
        value = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if value.tzinfo is None:
        return None
    return value.astimezone(UTC)


def parse_date(text: object) -> date | None:
    if not isinstance(text, str) or not _DATE.match(text):
        return None
    try:
        return date.fromisoformat(text)
    except ValueError:
        return None


def parse_clock(text: object) -> int | None:
    """``HH:MM`` as minutes after midnight; ``24:00`` is 1440. None when invalid."""
    if not isinstance(text, str):
        return None
    match = _CLOCK.match(text)
    if not match:
        return None
    hours, minutes = int(match.group(1)), int(match.group(2))
    if hours == 24 and minutes == 0:
        return 1440
    if hours > 23 or minutes > 59:
        return None
    return hours * 60 + minutes


def clock(minutes: int) -> str:
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


@lru_cache(maxsize=1)
def _known_zones() -> frozenset[str]:
    return frozenset(available_timezones()) | {"UTC"}


def zone_name(name: object) -> str | None:
    """The current IANA name for zone *name* (an old name gives its new one), or None when it is not a known zone."""
    if not isinstance(name, str) or not _ZONE_NAME.match(name):
        return None
    known = _known_zones()
    current = RENAMED_ZONES.get(name, name)
    if current in known:
        return current
    return name if name in known else None  # a zone database older than the rename


def zone(name: object) -> ZoneInfo | None:
    """The zone *name* names (old names included), or None when it is not a known zone."""
    current = zone_name(name)
    return None if current is None else _zone(current)


@lru_cache(maxsize=512)
def _zone(name: str) -> ZoneInfo | None:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return None


def local_day_start(day: date, tz: ZoneInfo) -> datetime:
    """The first instant of *day* in *tz* (midnight, or the first valid time on a DST day)."""
    naive = datetime(day.year, day.month, day.day)
    return naive.replace(tzinfo=tz).astimezone(UTC)


def duration_text(minutes: int) -> str:
    """ISO 8601 duration such as ``PT1H30M``."""
    hours, rest = divmod(int(minutes), 60)
    out = "PT"
    if hours:
        out += f"{hours}H"
    if rest or not hours:
        out += f"{rest}M"
    return out


def days(start: date, end: date) -> list[date]:
    """Every date from *start* to *end*, both included."""
    count = (end - start).days
    return [start + timedelta(days=i) for i in range(count + 1)] if count >= 0 else []
