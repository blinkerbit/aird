"""Booking's wire definitions (proposed in wire_booking.json) against the shared contract."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from aird.next import contracts

PROPOSED = json.loads(Path(__file__).with_name("wire_booking.json").read_text(encoding="utf-8"))["definitions"]


@pytest.mark.parametrize("name", sorted(PROPOSED))
def test_definitions_match_the_contract_once_added(name):
    shared = contracts.wire_schema()["definitions"]
    if name in shared:
        assert shared[name] == PROPOSED[name], f"{name} differs from tests/next/booking/wire_booking.json"


def test_proposed_definitions_only_refer_to_known_definitions():
    known = set(PROPOSED) | set(contracts.wire_schema()["definitions"])
    text = json.dumps(PROPOSED)
    refs = {part.split('"', 1)[0] for part in text.split('"$ref": "#/definitions/')[1:]}
    assert refs <= known, refs - known


def test_timer_kind_and_entity_kind_exist():
    shared = contracts.wire_schema()["definitions"]
    assert "booking.reminder" in shared["TimerKind"]["enum"]
    assert "booking.booking" in json.dumps(shared["EntityKind"])
