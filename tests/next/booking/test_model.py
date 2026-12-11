"""Checking what owners and guests send: slugs, addresses, hours, meeting types, the guest form."""

from __future__ import annotations

from datetime import date

import pytest

from aird.next.booking import model
from aird.next.booking.model import Invalid


@pytest.mark.parametrize("value", ["ana", "ana-rao", "a1", "x" * 48])
def test_good_slugs(value):
    assert model.slug(value) == value


@pytest.mark.parametrize("value", ["", "-ana", "ana-", "Ana Rao", "ana_rao", "x" * 49, "manage", "api", "confirm", 7])
def test_bad_slugs(value):
    with pytest.raises(Invalid):
        model.slug(value)


def test_slugs_are_lowercased():
    assert model.slug("  Ana ") == "ana"


@pytest.mark.parametrize(
    "value",
    [
        "bo@example.com\r\nBcc: victim@example.com",
        "bo@example.com\nBcc: victim@example.com",
        "Bo <bo@example.com>",
        '"bo"@example.com',
        "bo@example.com, eve@example.com",
        "bo example@example.com",
        "bo@localhost",
        "bo@exa mple.com",
        "bø@example.com",
        "",
        None,
        "a" * 250 + "@example.com",
    ],
)
def test_addresses_that_could_inject_headers_are_refused(value):
    with pytest.raises(Invalid):
        model.email_address(value)


def test_address_domain_is_lowercased():
    assert model.email_address(" Bo.Guest+x@Example.COM ") == "Bo.Guest+x@example.com"


def test_one_line_removes_breaks_and_invisible_controls():
    assert model.one_line("Bo\r\nBcc: x@y.z", 100) == "Bo Bcc: x@y.z"
    assert model.one_line("Bo Guest‮​", 100) == "Bo Guest"
    assert model.one_line("  a   b  ", 100) == "a b"
    assert model.one_line("x" * 10, 4) == "xxxx"


def test_multi_line_keeps_line_breaks_only():
    assert model.multi_line("one\r\ntwo\rthree\x07\n\n\n\nfour", 100) == "one\ntwo\nthree\n\nfour"


def test_time_zones():
    assert model.time_zone("Asia/Kolkata") == "Asia/Kolkata"
    assert model.time_zone("UTC") == "UTC"
    for bad in ("Mars/Olympus", "../etc/passwd", "", None, "Asia/Kolkata\n"):
        with pytest.raises(Invalid):
            model.time_zone(bad)


def test_old_zone_names_are_taken_as_the_current_ones():
    """Chrome still reports Asia/Calcutta; booking stores and sends Asia/Kolkata."""
    from aird.next.booking import timeutil

    assert model.time_zone("Asia/Calcutta") == "Asia/Kolkata"
    assert model.time_zone("Europe/Kiev") == "Europe/Kyiv"
    assert timeutil.zone_name("America/Buenos_Aires") == "America/Argentina/Buenos_Aires"
    assert timeutil.zone("Asia/Calcutta") is not None and timeutil.zone("Asia/Calcutta").key == "Asia/Kolkata"
    assert timeutil.zone_name("Mars/Olympus") is None and timeutil.zone("Mars/Olympus") is None
    assert timeutil.zone_name(None) is None and timeutil.zone_name("Asia/Calcutta\n") is None
    for old, current in timeutil.RENAMED_ZONES.items():
        assert timeutil.zone_name(old) == current and timeutil.zone_name(current) == current


def test_old_zone_names_are_the_same_table_as_the_web_apps():
    import re
    from pathlib import Path

    from aird.next.booking import timeutil

    source = (Path(__file__).resolve().parents[3] / "web/src/lib/time/index.ts").read_text(encoding="utf-8")
    table = source.split("export const RENAMED_ZONES", 1)[1].split("};", 1)[0]
    assert dict(re.findall(r"'([^']+)': '([^']+)'", table)) == dict(timeutil.RENAMED_ZONES)


def test_weekly_hours_and_exceptions():
    weekly = model.weekly({"mon": [{"start": "09:00", "end": "12:00"}, {"start": "13:00", "end": "24:00"}], "tue": []})
    assert weekly[0] == ((540, 720), (780, 1440)) and weekly[1] == () and len(weekly) == 7
    with pytest.raises(Invalid):
        model.weekly({"mon": [{"start": "12:00", "end": "09:00"}]})
    with pytest.raises(Invalid):
        model.weekly({"mon": [{"start": "09:00", "end": "12:00"}, {"start": "11:00", "end": "13:00"}]})
    with pytest.raises(Invalid):
        model.weekly({"funday": []})
    exceptions = model.exceptions([{"date": "2026-12-25", "intervals": []}])
    assert exceptions == {date(2026, 12, 25): ()}
    with pytest.raises(Invalid):
        model.exceptions([{"date": "2026-12-25", "intervals": []}, {"date": "2026-12-25", "intervals": []}])
    assert model.weekly_json(weekly)["mon"] == [{"start": "09:00", "end": "12:00"}, {"start": "13:00", "end": "24:00"}]


def test_page_defaults():
    fields = model.page_fields({"title": "Talk", "timeZone": "Asia/Kolkata"}, default_slug="ana")
    assert fields.slug == "ana" and fields.active and not fields.require_confirmation
    assert fields.weekly[0] == ((540, 1020),) and fields.weekly[5] == ()
    with pytest.raises(Invalid):
        model.page_fields({"title": "Talk", "timeZone": "Asia/Kolkata"})  # no slug at all
    with pytest.raises(Invalid):
        model.page_fields({"title": "Talk", "timeZone": "Asia/Kolkata", "calendarId": "../x"}, default_slug="ana")


def test_meeting_type_defaults_and_partial_updates():
    fields = model.type_fields({"title": "Intro"})
    assert (fields.duration, fields.step, fields.min_notice, fields.horizon_days) == (30, 30, 240, 60)
    assert fields.location == {"kind": "meet", "detail": ""}
    longer = model.type_fields({"durationMinutes": 90}, fields)
    assert longer.title == "Intro" and longer.duration == 90 and longer.step == 30
    for bad in ({"durationMinutes": 2}, {"durationMinutes": "30"}, {"durationMinutes": True}, {"dailyCap": 101}):
        with pytest.raises(Invalid):
            model.type_fields({"title": "Intro", **bad})


def test_secret_types_get_a_random_slug():
    fields = model.type_fields({"title": "Board", "secret": True})
    assert len(fields.slug) == 10 and model.slug(fields.slug) == fields.slug


def test_locations():
    assert model.location({"kind": "meet", "detail": "ignored"}) == {"kind": "meet", "detail": ""}
    assert model.location({"kind": "phone"}) == {"kind": "phone", "detail": ""}
    assert model.location({"kind": "phone", "detail": "+91 98765 43210"})["detail"] == "+91 98765 43210"
    for bad in ({"kind": "zoom"}, {"kind": "in_person"}, {"kind": "phone", "detail": "call me maybe"}, "meet"):
        with pytest.raises(Invalid):
            model.location(bad)


def test_questions():
    asked = model.questions(
        [
            {"id": "topic", "label": "What about?", "kind": "textarea", "required": True},
            {"id": "size", "label": "Team size", "kind": "choice", "options": ["1-5", "6+"]},
        ]
    )
    assert asked[1]["options"] == ["1-5", "6+"] and asked[0]["required"] is True
    for bad in (
        [{"id": "email", "label": "x"}],
        [{"id": "a", "label": "x"}, {"id": "a", "label": "y"}],
        [{"id": "a", "label": "x", "kind": "choice", "options": []}],
        [{"id": "a", "label": "x", "kind": "file"}],
        [{"id": "a", "label": ""}],
        [{"id": "A B", "label": "x"}],
        [{"label": "x"}] * 11,
    ):
        with pytest.raises(Invalid):
            model.questions(bad)


QUESTIONS = [
    {"id": "topic", "label": "Topic", "kind": "text", "required": True},
    {"id": "size", "label": "Size", "kind": "choice", "required": False, "options": ["small", "large"]},
]


def form(**fields):
    data = {"start": "2026-12-10T04:00:00Z", "name": "Bo", "email": "bo@guest.example", "timeZone": "Europe/London"}
    data.update(fields)
    return model.guest_form(data, QUESTIONS, needs_phone=False)


def test_guest_form():
    made = form(answers={"topic": "Pricing\r\nBcc: x@y.z", "size": "large"})
    assert made.email == "bo@guest.example" and made.start.isoformat() == "2026-12-10T04:00:00+00:00"
    assert made.answers == [
        {"id": "topic", "label": "Topic", "value": "Pricing Bcc: x@y.z"},
        {"id": "size", "label": "Size", "value": "large"},
    ]


@pytest.mark.parametrize(
    "fields",
    [
        {"website": "http://spam.example"},
        {"answers": {}},
        {"answers": {"topic": "x", "size": "medium"}},
        {"answers": {"topic": "x", "other": "y"}},
        {"answers": {"topic": 5}},
        {"answers": ["topic"]},
        {"start": "2026-12-10T04:00:00"},
        {"start": "tomorrow"},
        {"name": " ​ "},
        {"email": "Bo <bo@guest.example>"},
        {"timeZone": "Nowhere/Town"},
    ],
)
def test_guest_form_refusals(fields):
    data = {"answers": {"topic": "x"}, **fields}
    with pytest.raises(Invalid):
        form(**data)


def test_guest_phone_when_the_host_calls():
    data = {"start": "2026-12-10T04:00:00Z", "name": "Bo", "email": "bo@guest.example", "timeZone": "UTC"}
    with pytest.raises(Invalid):
        model.guest_form(data, [], needs_phone=True)
    assert model.guest_form({**data, "phone": "+44 20 7946 0000"}, [], needs_phone=True).phone == "+44 20 7946 0000"
