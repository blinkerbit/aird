"""Busy times read as the person: filtering, calendars' includeInAvailability, and the synced copy."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest import mock

import pytest

from aird.next.calendar import busy
from aird.next.calendar.busy import BusyReader, BusyTime, busy_from, busy_state, participation, trim
from aird.next.calendar.jmap import JmapError
from tests.next.calendar.fakes import ADDRESS, FakeStalwart, http_error, jmap_for

ME = frozenset({ADDRESS})
DAY = datetime(2026, 12, 10, tzinfo=UTC)


def at(hour: int, minute: int = 0, day: int = 10) -> datetime:
    return datetime(2026, 12, day, hour, minute, tzinfo=UTC)


def single(hour: int, **fields):
    return {"uid": f"u{hour}", "start": f"2026-12-10T{hour:02d}:00:00", "timeZone": "Etc/UTC", "duration": "PT1H", **fields}


def me(status: str | None = None, **fields):
    found = {"calendarAddress": f"mailto:{ADDRESS}", **fields}
    if status:
        found["participationStatus"] = status
    return found


def spans(found):
    return [(b.start, b.end, b.tentative) for b in found]


def test_what_is_busy():
    events = [
        single(8),
        single(9, status="cancelled"),
        single(10, freeBusyStatus="free"),
        single(11, participants={"x": me("declined")}),
        single(12, participants={"x": me("delegated")}),
        single(13, participants={"x": me("tentative")}),
        single(14, participants={"x": me("needs-action")}),
        single(15, participants={"x": me(roles={"owner": True})}),
        single(16, status="tentative"),
        single(17, participants={"y": {"calendarAddress": "mailto:bo@example.com", "participationStatus": "declined"}}),
        single(18, organizerCalendarAddress=f"MAILTO:{ADDRESS.upper()}", participants={"y": {"calendarAddress": "mailto:bo@example.com"}}),
    ]
    found = busy_from(events, DAY, DAY + timedelta(days=1), addresses=[ADDRESS])
    assert spans(found) == [
        (at(8), at(9), False),
        (at(13), at(14), True),
        (at(14), at(15), True),
        (at(15), at(16), False),
        (at(16), at(17), True),
        (at(17), at(18), False),  # someone else declined; it is still the person's event
        (at(18), at(19), False),
    ]
    assert [b.uid for b in found][:2] == ["u8", "u13"]


def test_a_weekly_meeting_is_busy_every_week_not_only_the_first():
    weekly = {
        "uid": "standup", "start": "2026-11-17T10:00:00", "timeZone": "Asia/Kolkata", "duration": "PT1H",
        "recurrenceRule": {"frequency": "weekly"},
    }  # fmt: skip
    found = busy_from([weekly], at(0, day=15), at(0, day=16))
    assert spans(found) == [(at(4, 30, day=15), at(5, 30, day=15), False)]


def test_one_instance_declined_or_cancelled():
    daily = {
        "uid": "d", "start": "2026-12-09T09:00:00", "timeZone": "Etc/UTC", "duration": "PT1H",
        "recurrenceRule": {"frequency": "daily", "count": 4}, "participants": {"x": me("accepted")},
        "recurrenceOverrides": {
            "2026-12-10T09:00:00": {"participants/x/participationStatus": "declined"},
            "2026-12-11T09:00:00": {"status": "cancelled"},
        },
    }  # fmt: skip
    found = busy_from([daily], at(0, day=9), at(0, day=13), addresses=[ADDRESS])
    assert [b.start.day for b in found] == [9, 12]


def test_calendars_count_as_their_include_in_availability_says():
    events = [
        single(8, calendarIds={"work": True}),
        single(9, calendarIds={"feed": True}),
        single(10, calendarIds={"shared": True}),
        single(11, calendarIds={"shared": True}, participants={"x": me("accepted")}),
        single(12, calendarIds={"shared": True}, participants={"x": me("needs-action")}),
        single(13, calendarIds={"feed": True, "work": True}),
        single(14, calendarIds={"new": True}),
        single(15, calendarIds={"shared": True}, participants={"o": {"calendarAddress": "mailto:bo@aird.example",
                                                                     "roles": {"owner": True}}}),  # someone else's
        single(16, calendarIds={"shared": True}, participants={"x": me("tentative")}),
    ]  # fmt: skip
    calendars = {"work": "all", "feed": "none", "shared": "attending"}
    found = busy_from(events, DAY, DAY + timedelta(days=1), calendars=calendars, addresses=[ADDRESS])
    assert [b.start.hour for b in found] == [8, 10, 11, 13, 14, 16]


def test_attending_calendars_decide_instance_by_instance():
    series = {
        "uid": "s", "calendarIds": {"shared": True}, "start": "2026-12-07T09:00:00", "timeZone": "Etc/UTC", "duration": "PT1H",
        "recurrenceRule": {"frequency": "daily", "count": 5}, "participants": {"x": me("needs-action")},
        "recurrenceOverrides": {"2026-12-10T09:00:00": {"participants/x/participationStatus": "accepted"}},
    }  # fmt: skip
    found = busy_from([series], at(0, day=7), at(0, day=12), calendars={"shared": "attending"}, addresses=[ADDRESS])
    assert spans(found) == [(at(9), at(10), False)]
    found = busy_from([series], at(0, day=7), at(0, day=12), calendars={"shared": "all"}, addresses=[ADDRESS])
    assert len(found) == 5 and [b.tentative for b in found] == [True, True, True, False, True]  # unanswered: tentative


def test_floating_and_all_day_events_use_the_zone_given():
    events = [
        {"uid": "f", "start": "2026-12-10T09:00:00", "duration": "PT1H"},
        {"uid": "a", "start": "2026-12-11T00:00:00", "duration": "P1D", "showWithoutTime": True},
    ]
    found = busy_from(events, DAY, DAY + timedelta(days=2), zone="Asia/Kolkata")
    assert spans(found) == [(at(3, 30), at(4, 30), False), (at(18, 30), at(18, 30, day=11), False)]
    in_new_york = [dict(event, calendarIds={"x": True}) for event in events]  # a calendar with its own zone wins
    found = busy_from(in_new_york, DAY, DAY + timedelta(days=3), zone="Asia/Kolkata", zones={"x": "America/New_York"})
    assert spans(found) == [(at(14), at(15), False), (at(5, day=11), at(5, day=12), False)]


def test_busy_times_are_clipped_to_the_range():
    found = busy_from([single(8, duration="PT3H")], at(9), at(10))
    assert spans(found) == [(at(9), at(10), False)]


def test_participation_reads_any_of_the_persons_addresses():
    props = {"participants": {"x": {"sendTo": {"imip": "mailto:Ana.Alias@Aird.Example"}, "participationStatus": "DECLINED"}}}
    assert participation(props, frozenset({"ana.alias@aird.example"})) == "declined"
    assert busy_state(props, frozenset({"ana.alias@aird.example"})) == (False, False)
    assert participation({"participants": {"x": me()}}, ME) == "needs-action"
    assert participation({}, ME) is None


def test_trim_keeps_what_busy_needs_and_drops_titles():
    event = single(8, title="Secret", description="x", participants={"x": me("accepted", name="Ana")},
                   recurrenceOverrides={"2026-12-11T08:00:00": {"title": "y", "status": "cancelled", "participants/x/participationStatus": "declined"}})  # fmt: skip
    kept = trim(event)
    assert "title" not in kept and "description" not in kept
    assert kept["participants"] == {"x": {"calendarAddress": f"mailto:{ADDRESS}", "participationStatus": "accepted"}}
    assert kept["recurrenceOverrides"] == {"2026-12-11T08:00:00": {"status": "cancelled", "participants/x/participationStatus": "declined"}}


# ----------------------------------------------------------- read as the person


@pytest.fixture
def fake():
    made = FakeStalwart()
    made.add_event("w", uid="weekly", start="2026-11-12T09:30:00", timeZone="Asia/Kolkata", duration="PT30M",
                   recurrenceRule={"frequency": "weekly"})  # fmt: skip
    made.add_event("s", **single(8))
    return made


@pytest.fixture
def clock():
    now = [1000.0]
    with mock.patch.object(busy.time, "monotonic", lambda: now[0]):
        yield now


def test_the_copy_is_loaded_once_then_kept_current_with_changes(fake, clock):
    reader = BusyReader(jmap_for(fake))
    first = reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    assert spans(first) == [(at(4), at(4, 30), False), (at(8), at(9), False)]
    assert fake.names().count("CalendarEvent/query") == 1
    assert ("CalendarEvent/get", {"accountId": "c", "ids": ["s", "w"], "properties": None}) in fake.calls

    reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    assert fake.names().count("CalendarEvent/changes") == 0  # within CHECK_EVERY: the copy is used

    fake.add_event("n", **single(12))
    fake.change_event("s", start="2026-12-10T07:00:00")
    fake.remove_event("w")
    clock[0] += busy.CHECK_EVERY + 1
    found = reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    assert spans(found) == [(at(7), at(8), False), (at(12), at(13), False)]
    assert fake.names().count("CalendarEvent/changes") == 1 and fake.names().count("CalendarEvent/query") == 1

    fake.add_event("m", **single(15))
    assert len(reader.busy_times("ana", DAY, DAY + timedelta(days=1), fresh=True)) == 3  # fresh: ask now


def test_a_write_by_aird_is_seen_at_once(fake, clock):
    reader = BusyReader(jmap_for(fake))
    day = (DAY, DAY + timedelta(days=1))
    reader.changed("ana")  # no copy yet: nothing to mark
    reader.busy_times("ana", *day)
    fake.add_event("n", **single(12))
    assert len(reader.busy_times("ana", *day)) == 2  # within CHECK_EVERY: the copy is used
    reader.changed("ana")
    assert len(reader.busy_times("ana", *day)) == 3
    reader.busy_times("ana", *day)
    assert fake.names().count("CalendarEvent/changes") == 1


def test_a_write_made_while_reading_is_not_lost(fake, clock):
    reader = BusyReader(jmap_for(fake))
    day = (DAY, DAY + timedelta(days=1))
    reader.busy_times("ana", *day)
    answer = fake.m_CalendarEvent_changes

    def late(args):
        reply = answer(args)
        fake.add_event("n", **single(12))  # lands just after the server answered
        reader.changed("ana")
        return reply

    fake.m_CalendarEvent_changes = late
    reader.changed("ana")
    assert len(reader.busy_times("ana", *day)) == 2
    fake.m_CalendarEvent_changes = answer
    assert len(reader.busy_times("ana", *day)) == 3  # still within CHECK_EVERY, but that write is pending


def test_changes_the_server_cannot_give_mean_a_full_reload(fake, clock):
    reader = BusyReader(jmap_for(fake))
    reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    fake.forget_changes = True
    fake.add_event("n", **single(12))
    found = reader.busy_times("ana", DAY, DAY + timedelta(days=1), fresh=True)
    assert len(found) == 3 and fake.names().count("CalendarEvent/query") == 2


def test_a_new_calendar_is_looked_up_before_its_events_count(fake, clock):
    reader = BusyReader(jmap_for(fake))
    reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    fake.calendars["feed"] = {"id": "feed", "name": "Holidays", "includeInAvailability": "none"}
    fake.add_event("h", **single(12, calendarIds={"feed": True}))
    found = reader.busy_times("ana", DAY, DAY + timedelta(days=1), fresh=True)
    assert [b.start.hour for b in found] == [4, 8]
    calendar_reads = fake.names().count("Calendar/get")
    reader.busy_times("ana", DAY, DAY + timedelta(days=1), fresh=True)
    assert fake.names().count("Calendar/get") == calendar_reads  # known now: not read again


def test_the_persons_addresses_come_from_their_identities(fake, clock):
    fake.identities.append({"id": "b", "calendarAddress": "mailto:ana.alias@aird.example"})
    fake.add_event("d", **single(12, participants={"x": {"calendarAddress": "mailto:ana.alias@aird.example", "participationStatus": "declined"}}))
    found = BusyReader(jmap_for(fake)).busy_times("ana", DAY, DAY + timedelta(days=1))
    assert [b.start.hour for b in found] == [4, 8]


def test_floating_events_use_their_calendars_zone_then_the_one_given(fake, clock):
    fake.calendars["b"]["timeZone"] = "Asia/Kolkata"
    fake.calendars["a"] = {**fake.calendars["b"], "id": "a", "isDefault": False, "timeZone": None}
    fake.calendars["n"] = {**fake.calendars["b"], "id": "n", "isDefault": False, "timeZone": "Not/AZone"}
    fake.add_event("f", uid="f", start="2026-12-10T12:00:00", duration="PT1H")  # in b
    fake.add_event("g", uid="g", start="2026-12-10T15:00:00", duration="PT1H", calendarIds={"a": True})
    fake.add_event("h", uid="h", start="2026-12-10T18:00:00", duration="PT1H", calendarIds={"n": True})
    reader = BusyReader(jmap_for(fake))
    found = set(spans(reader.busy_times("ana", DAY, DAY + timedelta(days=1))))
    assert {(at(6, 30), at(7, 30), False), (at(9, 30), at(10, 30), False), (at(12, 30), at(13, 30), False)} <= found
    found = set(spans(reader.busy_times("ana", DAY, DAY + timedelta(days=1), zone="Europe/London")))
    assert {(at(6, 30), at(7, 30), False), (at(15), at(16), False), (at(18), at(19), False)} <= found  # f keeps b's zone


def test_failures(fake, clock):
    with pytest.raises(JmapError) as info:
        BusyReader(jmap_for(fake)).busy_times("bo", DAY, DAY + timedelta(days=1))
    assert info.value.reason == "no_mailbox"
    reader = BusyReader(jmap_for(fake))
    reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    fake.fail_next = [http_error(401)]
    with pytest.raises(JmapError) as info:
        reader.busy_times("ana", DAY, DAY + timedelta(days=1), fresh=True)
    assert info.value.reason == "credential_rejected"
    fake.fail_next = [http_error(502)]
    assert len(reader.busy_times("ana", DAY, DAY + timedelta(days=1), fresh=True)) == 2  # one retry, fresh session


def test_only_recent_people_are_kept(fake, clock):
    reader = BusyReader(jmap_for(fake), keep=1)
    reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    with pytest.raises(JmapError):
        reader.busy_times("bo", DAY, DAY + timedelta(days=1))
    reader.busy_times("ana", DAY, DAY + timedelta(days=1))
    assert fake.names().count("CalendarEvent/query") == 2  # ana's copy was let go for bo's


async def test_the_async_form_runs_in_a_thread(fake, monkeypatch):
    monkeypatch.setattr(busy, "_reader", BusyReader(jmap_for(fake)))
    found = await busy.busy_times_async("ana", DAY, DAY + timedelta(days=1))
    assert found == [BusyTime(at(4), at(4, 30), "weekly"), BusyTime(at(8), at(9), "u8")]
