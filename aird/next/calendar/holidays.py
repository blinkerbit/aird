"""Public holidays: ``GET /api/calendar/holidays?country=IN&region=<code>&year=<yyyy>`` (flag ``calendar``).

The lists ship with Aird in ``holiday_data/<country>/<year>/<region>.json``
(``national.json`` for the country's own list). Each names the official
source it was copied from, and its notes say what was left out and why.
Nothing is fetched at run time.

* No ``region``: the national list. For India that is the central
  government's (DoPT): gazetted holidays are ``national``, restricted ones
  ``optional``.
* A ``region``: that state's or union territory's own list. Its public
  holidays are ``state``, its restricted or optional ones ``optional``.
  Workplaces in a state follow its list, so the national one is not mixed in.
  The one exception is a national day (26 January, 15 August, 2 October),
  marked ``everywhere`` in the national list: it is added when the region's
  list has nothing on that date (some lists leave out days that fall on a
  Sunday).
* A country, year or region without a list answers an empty list; the
  calendar then shows its own fixed national days.
* ``regions`` names the country's regions that have a list for any year.
"""

from __future__ import annotations

import json
import re
from functools import cache
from pathlib import Path
from typing import Any

from aird.next.core.http import ApiError

PLUGIN = "calendar"
DATA = Path(__file__).with_name("holiday_data")
NATIONAL = "national"
NATIONAL_KINDS = frozenset({"national", "optional"})
REGION_KINDS = frozenset({"state", "optional"})

_COUNTRY = re.compile(r"[A-Za-z]{2}")
_REGION = re.compile(r"[A-Za-z0-9]{1,3}")
_YEAR = re.compile(r"[0-9]{4}")

_data = DATA


def use(data: Path | None = None) -> None:
    """Read lists from *data* (tests), or the shipped ones."""
    global _data
    _data = data or DATA
    _holidays.cache_clear()
    _regions.cache_clear()


def _read(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


@cache
def _holidays(country: str, year: int, region: str) -> tuple[dict[str, Any], ...]:
    body = _read(_data / country / str(year) / f"{region or NATIONAL}.json")
    return tuple(body["holidays"]) if body else ()


@cache
def _regions(country: str) -> tuple[dict[str, str], ...]:
    body = _read(_data / country / "regions.json")
    if not body:
        return ()
    listed = {path.stem for path in (_data / country).glob("*/*.json")} - {NATIONAL}
    return tuple({"code": item["code"], "name": item["name"]} for item in body["regions"] if item["code"] in listed)


def parse(country: Any, region: Any, year: Any) -> tuple[str, str, int]:
    country = country.strip() if isinstance(country, str) else ""
    region = region.strip() if isinstance(region, str) else ""
    year = year.strip() if isinstance(year, str) else ""
    if not _COUNTRY.fullmatch(country):
        raise ApiError(400, "bad_request", "bad_country")
    if region and not _REGION.fullmatch(region):
        raise ApiError(400, "bad_request", "bad_region")
    if not _YEAR.fullmatch(year):
        raise ApiError(400, "bad_request", "bad_year")
    return country.upper(), region.upper(), int(year)


def answer(country: Any, region: Any, year: Any) -> dict[str, Any]:
    """The ``CalendarHolidayList`` reply. Reads files on first use (blocking)."""
    country, region, year = parse(country, region, year)
    national = _holidays(country, year, "")
    own = _holidays(country, year, region) if region else ()
    if not region:
        found = list(national)
    elif own:
        days = {item["date"] for item in own}
        found = [*own, *(item for item in national if item.get("everywhere") and item["date"] not in days)]
    else:
        found = []
    found.sort(key=lambda item: item["date"])
    return {
        "holidays": [{"date": item["date"], "name": item["name"], "kind": item["kind"]} for item in found],
        "regions": [dict(item) for item in _regions(country)],
    }
