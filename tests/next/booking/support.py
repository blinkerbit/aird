"""Helpers shared by the booking tests: wire-schema checks and quick pages, types and guests."""

from __future__ import annotations

from functools import lru_cache
from typing import Any

from aird.next.booking import service
from tests.next.booking import fakes

try:
    import fastjsonschema
except ImportError:  # scripts/pytest-next.sh provides it
    fastjsonschema = None


@lru_cache(maxsize=None)
def _validator(name: str):
    schema_uri, definitions = fakes.wire_definitions()
    if name not in definitions:
        raise KeyError(f"no wire definition {name}")
    return fastjsonschema.compile({"$schema": schema_uri, "definitions": definitions, "$ref": f"#/definitions/{name}"})


def check_wire(name: str, data: Any) -> Any:
    """Validate *data* as wire definition *name* (shared or proposed in wire_booking.json); returns it."""
    if fastjsonschema is not None:
        _validator(name)(data)
    return data


def make_page(conn, owner: str = fakes.HOST, default_type: bool = False, **fields: Any) -> dict[str, Any]:
    data = {"title": "Talk to Ana", "slug": "ana", "timeZone": "Asia/Kolkata", **fields}
    return service.create_page(conn, owner, data, default_type=default_type)


def make_type(conn, page_id: str, owner: str = fakes.HOST, **fields: Any) -> dict[str, Any]:
    data = {"title": "Intro call", "slug": "intro", "durationMinutes": 30, "minNoticeMinutes": 0, **fields}
    return service.create_type(conn, owner, page_id, data)


def guest(start: str, **fields: Any) -> dict[str, Any]:
    return {"start": start, "name": "Bo Guest", "email": "bo@guest.example", "timeZone": "Europe/London", **fields}
