"""Repeating events: the shared cases (recurrence_cases.json, also read by the web app) and the edges."""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from aird.next.calendar.recurrence import (
    MAX_INSTANCES,
    Duration,
    apply_patch,
    instances,
    parse_duration,
    parse_local,
    parse_rule,
    recurs,
)

CASES = json.loads(Path(__file__).with_name("recurrence_cases.json").read_text(encoding="utf-8"))["cases"]


def utc(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def z(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def expand(event, start: str, end: str, zone=None):
    return [(i.id, z(i.start), z(i.end)) for i in instances(event, utc(start), utc(end), zone=zone)]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_shared_case(case):
    got = instances(case["event"], utc(case["from"]), utc(case["to"]), zone=case["zone"])
    assert [{"id": i.id, "start": z(i.start), "end": z(i.end)} for i in got] == case["expect"]


def test_the_cases_cover_the_rfc_examples_and_the_rules_promised():
    names = " | ".join(case["name"] for case in CASES)
    assert sum(case["name"].startswith("rfc5545") for case in CASES) >= 30
    for words in ("daylight-saving gap", "overlap", "bare date", "moved into the range", "non-Gregorian", "stalwart parse"):
        assert words in names, words
    for case in CASES:
        assert [e["start"] for e in case["expect"]] == sorted(e["start"] for e in case["expect"]), case["name"]


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("PT1H30M", Duration(0, 5400)),
        ("P1W", Duration(7, 0)),
        ("P1DT2H", Duration(1, 7200)),
        ("PT0S", Duration(0, 0)),
        ("PT45.5S", Duration(0, 45)),
        ("1 hour", Duration()),
        ("P", Duration()),
        (None, Duration()),
    ],
)
def test_durations(text, expected):
    assert parse_duration(text) == expected


def test_local_times():
    assert parse_local("2026-12-10T09:00:00") == (datetime(2026, 12, 10, 9), False)
    assert parse_local("2026-12-10T09:00:00Z") == (datetime(2026, 12, 10, 9), True)
    assert parse_local("2026-12-10") == (datetime(2026, 12, 10), False)
    assert parse_local("2026-02-30T09:00:00") is None
    assert parse_local("tomorrow") is None


def test_rules_that_cannot_be_used():
    assert parse_rule({"frequency": "fortnightly"}) is None
    assert parse_rule({"frequency": "monthly", "rscale": "hebrew"}) is None
    assert parse_rule({"frequency": "monthly", "rscale": "gregorian"}) is not None
    rule = parse_rule({"frequency": "weekly", "count": 0, "interval": -3, "byDay": [{"day": "xx"}, {"day": "mo"}]})
    assert rule.count is None and rule.interval == 1 and [day for day, _ in rule.by_day] == [0]


def test_patches_follow_json_pointers():
    base = {"title": "Standup", "participants": {"a": {"participationStatus": "accepted"}}, "locations": {"x": {}}}
    patched = apply_patch(base, {"participants/a/participationStatus": "declined", "locations": None, "title": "Moved"})
    assert patched == {"title": "Moved", "participants": {"a": {"participationStatus": "declined"}}}
    assert base["participants"]["a"]["participationStatus"] == "accepted"  # the base is not changed
    assert apply_patch({"a~b": {"c/d": 1}}, {"a~0b/c~1d": 2}) == {"a~b": {"c/d": 2}}


def test_what_counts_as_repeating():
    assert not recurs({"start": "2026-12-10T09:00:00"})
    assert recurs({"recurrenceRule": {"frequency": "daily"}})
    assert recurs({"recurrenceRules": [{"frequency": "daily"}]})
    assert recurs({"recurrenceOverrides": {"2026-12-11T09:00:00": {}}})


def test_an_event_without_a_usable_start_has_no_instances():
    assert instances({"duration": "PT1H"}, utc("2026-01-01T00:00:00Z"), utc("2027-01-01T00:00:00Z")) == []
    assert instances({"start": "soon"}, utc("2026-01-01T00:00:00Z"), utc("2027-01-01T00:00:00Z")) == []


def test_an_unknown_zone_falls_back_to_the_callers():
    event = {"start": "2026-12-10T09:00:00", "timeZone": "Custom Zone", "duration": "PT1H"}
    assert expand(event, "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z", zone="Asia/Kolkata") == [
        (None, "2026-12-10T03:30:00Z", "2026-12-10T04:30:00Z")
    ]
    assert expand(event, "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z") == [(None, "2026-12-10T09:00:00Z", "2026-12-10T10:00:00Z")]


def test_a_single_event_keeps_its_recurrence_id():
    event = {"start": "2026-12-10T10:00:00", "timeZone": "Europe/London", "recurrenceId": "2026-12-10T09:00:00", "duration": "PT1H"}
    assert expand(event, "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z") == [
        ("2026-12-10T09:00:00", "2026-12-10T10:00:00Z", "2026-12-10T11:00:00Z")
    ]


def test_a_cancelled_override_keeps_the_instance_with_its_status():
    event = {
        "start": "2026-12-07T09:00:00", "timeZone": "Etc/UTC", "duration": "PT1H", "recurrenceRule": {"frequency": "daily", "count": 3},
        "recurrenceOverrides": {"2026-12-08T09:00:00": {"status": "cancelled"}},
    }  # fmt: skip
    found = instances(event, utc("2026-12-07T00:00:00Z"), utc("2026-12-10T00:00:00Z"))
    assert [i.props.get("status") for i in found] == [None, "cancelled", None]


def test_old_daily_series_skip_ahead_quickly():
    event = {"start": "1990-01-01T09:00:00", "timeZone": "Europe/Berlin", "duration": "PT30M", "recurrenceRule": {"frequency": "daily"}}
    began = time.perf_counter()
    found = expand(event, "2026-12-10T00:00:00Z", "2026-12-12T00:00:00Z")
    assert found == [
        ("2026-12-10T09:00:00", "2026-12-10T08:00:00Z", "2026-12-10T08:30:00Z"),
        ("2026-12-11T09:00:00", "2026-12-11T08:00:00Z", "2026-12-11T08:30:00Z"),
    ]
    assert time.perf_counter() - began < 1.0


def test_a_counted_series_long_over_ends():
    event = {"start": "1990-01-01T09:00:00", "timeZone": "Etc/UTC", "duration": "PT30M", "recurrenceRule": {"frequency": "daily", "count": 3}}
    began = time.perf_counter()
    assert expand(event, "2026-12-10T00:00:00Z", "2026-12-12T00:00:00Z") == []
    assert time.perf_counter() - began < 1.0


def test_instances_are_capped():
    event = {"start": "2026-12-10T00:00:00", "timeZone": "Etc/UTC", "duration": "PT1M", "recurrenceRule": {"frequency": "minutely"}}
    found = instances(event, utc("2026-12-10T00:00:00Z"), utc("2027-12-10T00:00:00Z"))
    assert len(found) == MAX_INSTANCES
    assert instances(event, utc("2026-12-10T00:00:00Z"), utc("2026-12-11T00:00:00Z"), limit=10)[-1].start == utc("2026-12-10T00:09:00Z")


def test_ranges_in_any_zone():
    event = {"start": "2026-12-10T09:00:00", "timeZone": "Asia/Kolkata", "duration": "PT1H"}
    begin = datetime(2026, 12, 10, 9, tzinfo=UTC).astimezone()  # the machine's zone
    assert instances(event, begin - timedelta(hours=6), begin)[0].start == utc("2026-12-10T03:30:00Z")
