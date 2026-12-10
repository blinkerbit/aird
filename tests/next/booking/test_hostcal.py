"""The host's calendar on Stalwart, as the host: JMAP requests, replies and failures (no network)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
import requests

from aird.mail.stalwart import StalwartError
from aird.next.booking.hostcal import (
    CALENDARS,
    PRINCIPALS,
    BusyTime,
    CachedFreeBusy,
    EventRef,
    EventSpec,
    HostCalendarError,
    StalwartHostCalendar,
    busy_pairs,
    event_body,
)

START = datetime(2026, 12, 10, 3, 30, tzinfo=UTC)


def spec(**changes) -> EventSpec:
    base = dict(
        uid="bk_abc@aird.example",
        sequence=0,
        title="Intro call with Bo Guest",
        description="Booked through Aird by Bo Guest <bo@guest.example>.",
        start=START,
        duration_minutes=30,
        host_time_zone="Asia/Kolkata",
        host_name="Ana Rao",
        host_email="ana@aird.example",
        guest_name="Bo Guest",
        guest_email="bo@guest.example",
        location="Aird Meet: https://aird.example/meet/booked-0001",
        join_url="https://aird.example/meet/booked-0001",
    )
    base.update(changes)
    return EventSpec(**base)


ME = "mailto:ana@aird.example"
#: The host's own events (the busy ones fall in the hour from START): a weekly meeting that began weeks
#: ago, a short call, and three that are not busy: cancelled, declined by the host, and marked free.
EVENTS = {
    "w": {"id": "w", "uid": "x@y", "calendarIds": {"b": True}, "start": "2026-11-12T09:30:00", "timeZone": "Asia/Kolkata",
          "duration": "PT30M", "recurrenceRule": {"frequency": "weekly"}, "title": "Weekly"},
    "s": {"id": "s", "uid": "z@y", "calendarIds": {"b": True}, "start": "2026-12-10T03:30:00", "timeZone": "Etc/UTC", "duration": "PT15M"},
    "c": {"id": "c", "uid": "c@y", "calendarIds": {"b": True}, "start": "2026-12-10T05:00:00", "timeZone": "Etc/UTC", "duration": "PT1H",
          "status": "cancelled"},
    "d": {"id": "d", "uid": "d@y", "calendarIds": {"b": True}, "start": "2026-12-10T06:00:00", "timeZone": "Etc/UTC", "duration": "PT1H",
          "participants": {"me": {"calendarAddress": ME, "participationStatus": "declined"}}},
    "f": {"id": "f", "uid": "f@y", "calendarIds": {"b": True}, "start": "2026-12-10T08:00:00", "timeZone": "Etc/UTC", "duration": "PT1H",
          "freeBusyStatus": "free"},
}  # fmt: skip


class FakeJmap:
    """Answers like Stalwart for the host's mailbox; records every call."""

    def __init__(self) -> None:
        self.sessions = 0
        self.calls: list[tuple[str, dict]] = []
        self.fail_next: list[Exception] = []
        self.replies: dict[str, dict] = {}
        self.events = {key: dict(value) for key, value in EVENTS.items()}

    def jmap_session(self, address, secret):
        self.sessions += 1
        assert (address, secret) == ("ana@aird.example", "app-secret")
        return "http://127.0.0.1:28080/jmap/", {
            "primaryAccounts": {CALENDARS: "c"},
            "accounts": {"c": {"accountCapabilities": {PRINCIPALS: {"currentUserPrincipalId": "p7"}}}},
        }

    def jmap_user(self, address, secret, using, calls, *, api=None):
        assert api == "http://127.0.0.1:28080/jmap/"
        if self.fail_next:
            raise self.fail_next.pop(0)
        out = []
        for name, args, cid in calls:
            self.calls.append((name, args))
            if name == "Calendar/get":
                out.append((name, {"list": [{"id": "a", "isDefault": False}, {"id": "b", "isDefault": True}]}, cid))
            elif name in self.replies:
                out.append((name, self.replies[name], cid))
            elif name == "CalendarEvent/get":
                ids = list(self.events) if args.get("ids") is None else args["ids"]
                out.append((name, {"state": "s1", "list": [self.events[i] for i in ids if i in self.events], "notFound": []}, cid))
            elif name == "CalendarEvent/query":
                out.append((name, {"ids": sorted(self.events), "total": len(self.events), "position": 0}, cid))
            elif name == "CalendarEvent/changes":
                out.append((name, {"oldState": "s1", "newState": "s1", "created": [], "updated": [], "destroyed": [], "hasMoreChanges": False}, cid))
            elif name == "ParticipantIdentity/get":
                out.append((name, {"list": [{"id": "a", "calendarAddress": ME}]}, cid))
            elif name == "CalendarEvent/set" and "create" in args:
                out.append((name, {"created": {"booking": {"id": "ev42"}}}, cid))
            elif name == "CalendarEvent/set" and "update" in args:
                out.append((name, {"updated": {key: None for key in args["update"]}}, cid))
            elif name == "CalendarEvent/set" and "destroy" in args:
                out.append((name, {"destroyed": list(args["destroy"])}, cid))
        return out


def calendar(fake: FakeJmap, *, url="http://127.0.0.1:28080", credentials=("ana@aird.example", "app-secret")) -> StalwartHostCalendar:
    return StalwartHostCalendar(credentials=lambda host: credentials, base_url=lambda: url, client_factory=lambda base: fake)


def http_error(status: int) -> requests.HTTPError:
    response = requests.Response()
    response.status_code = status
    return requests.HTTPError(response=response)


def test_the_event_is_the_hosts_with_the_guest_as_participant():
    body = event_body(spec(), "b")
    assert body["calendarIds"] == {"b": True} and body["uid"] == "bk_abc@aird.example"
    assert (body["start"], body["timeZone"], body["duration"]) == ("2026-12-10T09:00:00", "Asia/Kolkata", "PT30M")
    host, guest = body["participants"]["host"], body["participants"]["guest"]
    assert host["roles"] == {"owner": True, "attendee": True, "chair": True} and host["email"] == "ana@aird.example"
    assert guest["roles"] == {"attendee": True} and guest["sendTo"] == {"imip": "mailto:bo@guest.example"}
    assert body["virtualLocations"]["meet"]["uri"] == "https://aird.example/meet/booked-0001"
    assert body["replyTo"] == {"imip": "mailto:ana@aird.example"} and body["freeBusyStatus"] == "busy"
    plain = event_body(spec(location="", join_url=""), "b")
    assert "locations" not in plain and "virtualLocations" not in plain


def test_free_busy_expands_the_hosts_own_events():
    fake = FakeJmap()
    busy = calendar(fake).free_busy_sync("ana", START, START + timedelta(days=8))
    assert busy == [
        BusyTime(datetime(2026, 12, 10, 3, 30, tzinfo=UTC), datetime(2026, 12, 10, 3, 45, tzinfo=UTC), "z@y"),
        BusyTime(datetime(2026, 12, 10, 4, 0, tzinfo=UTC), datetime(2026, 12, 10, 4, 30, tzinfo=UTC), "x@y"),
        BusyTime(datetime(2026, 12, 17, 4, 0, tzinfo=UTC), datetime(2026, 12, 17, 4, 30, tzinfo=UTC), "x@y"),  # every week
    ]
    names = [name for name, _ in fake.calls]
    assert "Principal/getAvailability" not in names  # UTC all-day events, declines counted
    assert ("CalendarEvent/get", {"accountId": "c", "ids": ["c", "d", "f", "s", "w"], "properties": None}) in fake.calls
    assert busy_pairs(busy, ignore_uid="x@y") == [(busy[0].start, busy[0].end)]


def test_create_update_and_cancel_without_stalwarts_own_invitations():
    fake = FakeJmap()
    cal = calendar(fake)
    ref = cal.create_event_sync("ana", spec())
    assert ref == EventRef("ev42", "c")
    name, args = fake.calls[-1]
    assert args["sendSchedulingMessages"] is False and args["create"]["booking"]["calendarIds"] == {"b": True}
    cal.update_event_sync("ana", ref, spec(start=START + timedelta(hours=2), sequence=1, join_url=""))
    patch = fake.calls[-1][1]["update"]["ev42"]
    assert patch["start"] == "2026-12-10T11:00:00" and patch["sequence"] == 1 and patch["virtualLocations"] is None
    assert fake.calls[-1][1]["sendSchedulingMessages"] is False
    cal.cancel_event_sync("ana", ref)
    assert fake.calls[-1][1] == {"accountId": "c", "sendSchedulingMessages": False, "destroy": ["ev42"]}
    assert fake.sessions == 1  # the session is reused


def test_a_chosen_calendar_wins_over_the_default():
    fake = FakeJmap()
    calendar(fake).create_event_sync("ana", spec(calendar_id="a"))
    assert fake.calls[-1][1]["create"]["booking"]["calendarIds"] == {"a": True}


def test_refusals_become_host_calendar_errors():
    fake = FakeJmap()
    fake.replies["CalendarEvent/set"] = {"notCreated": {"booking": {"type": "invalidProperties", "description": "bad start"}}}
    with pytest.raises(HostCalendarError) as info:
        calendar(fake).create_event_sync("ana", spec())
    assert info.value.reason == "rejected"
    fake.replies["CalendarEvent/set"] = {"notDestroyed": {"ev42": {"type": "notFound"}}}
    calendar(fake).cancel_event_sync("ana", EventRef("ev42", "c"))  # already gone is fine


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        (http_error(401), "credential_rejected"),
        (http_error(403), "credential_rejected"),
        (requests.ConnectionError(), "unreachable"),
        (requests.Timeout(), "unreachable"),
        (StalwartError("forbidden"), "rejected"),
    ],
)
def test_transport_failures(error, reason):
    fake = FakeJmap()
    cal = calendar(fake)
    cal.free_busy_sync("ana", START, START + timedelta(hours=1))  # session and events cached
    fake.fail_next = [error, error]  # a refused /changes is followed by one full reload
    with pytest.raises(HostCalendarError) as info:
        cal.free_busy_sync("ana", START, START + timedelta(hours=1), fresh=True)
    assert info.value.reason == reason
    fake.fail_next = [error]
    with pytest.raises(HostCalendarError) as info:
        cal.create_event_sync("ana", spec())
    assert info.value.reason == reason


def test_one_retry_with_a_fresh_session_after_a_server_error():
    fake = FakeJmap()
    cal = calendar(fake)
    cal.free_busy_sync("ana", START, START + timedelta(hours=1))
    fake.fail_next = [http_error(500)]
    assert len(cal.free_busy_sync("ana", START, START + timedelta(hours=1), fresh=True)) == 2
    assert fake.sessions == 2


def test_no_credential_no_server_and_the_staging_guard(monkeypatch):
    with pytest.raises(HostCalendarError) as info:
        calendar(FakeJmap(), credentials=None).free_busy_sync("ana", START, START + timedelta(hours=1))
    assert info.value.reason == "no_mailbox"
    with pytest.raises(HostCalendarError) as info:
        calendar(FakeJmap(), url="").free_busy_sync("ana", START, START + timedelta(hours=1))
    assert info.value.reason == "not_configured"
    monkeypatch.setenv("AIRD_STAGING", "1")
    with pytest.raises(HostCalendarError) as info:
        calendar(FakeJmap(), url="https://mail.myaird.example").free_busy_sync("ana", START, START + timedelta(hours=1))
    assert info.value.reason == "staging_guard"
    assert calendar(FakeJmap()).free_busy_sync("ana", START, START + timedelta(hours=1))  # loopback staging port


async def test_async_calls_run_off_the_loop():
    fake = FakeJmap()
    cal = calendar(fake)
    assert len(await cal.free_busy("ana", START, START + timedelta(hours=1))) == 2
    ref = await cal.create_event("ana", spec())
    await cal.update_event("ana", ref, spec(sequence=1))
    await cal.cancel_event("ana", ref)
    assert [name for name, _ in fake.calls].count("CalendarEvent/set") == 3


def test_aird_reads_its_own_writes():
    fake = FakeJmap()
    cal = calendar(fake)
    end = START + timedelta(hours=1)

    def changes():
        return [name for name, _ in fake.calls].count("CalendarEvent/changes")

    cal.free_busy_sync("ana", START, end)
    cal.free_busy_sync("ana", START, end)
    assert changes() == 0  # a copy under CHECK_EVERY old is used
    ref = cal.create_event_sync("ana", spec())
    cal.free_busy_sync("ana", START, end)
    cal.free_busy_sync("ana", START, end)
    assert changes() == 1  # after Aird's own write, once
    fake.fail_next = [http_error(502), http_error(502)]
    with pytest.raises(HostCalendarError):
        cal.update_event_sync("ana", ref, spec(sequence=1))
    cal.free_busy_sync("ana", START, end)
    assert changes() == 2  # a failed write may still have landed
    cal.cancel_event_sync("ana", ref)
    cal.free_busy_sync("ana", START, end)
    assert changes() == 3


async def test_free_busy_cache():
    fake = FakeJmap()
    cal = calendar(fake)
    cache = CachedFreeBusy(ttl=60)
    end = START + timedelta(hours=1)
    asked = []
    real = cal.free_busy

    async def counted(host, start, stop, *, zone=None, fresh=False):
        asked.append((zone, fresh))
        return await real(host, start, stop, zone=zone, fresh=fresh)

    cal.free_busy = counted
    await cache.get(cal, "ana", START, end, zone="Asia/Kolkata")
    await cache.get(cal, "ana", START, end, zone="Asia/Kolkata")
    assert asked == [("Asia/Kolkata", False)]
    await cache.get(cal, "ana", START, end, zone="Europe/London")  # another zone, another answer
    await cache.get(cal, "ana", START, end, zone="Asia/Kolkata", fresh=True)
    cache.forget("ana")  # booking changed ana's calendar: the next answer asks Stalwart for changes
    await cache.get(cal, "ana", START, end, zone="Asia/Kolkata")
    await cache.get(cal, "ana", START, end, zone="Asia/Kolkata")
    assert asked == [("Asia/Kolkata", False), ("Europe/London", False), ("Asia/Kolkata", True), ("Asia/Kolkata", True)]
    names = [name for name, _ in fake.calls]
    assert names.count("CalendarEvent/query") == 1 and names.count("CalendarEvent/changes") == 2



async def test_a_forget_stands_until_a_later_answer_arrives():
    fake = FakeJmap()
    cal = calendar(fake)
    cache = CachedFreeBusy(ttl=60)
    end = START + timedelta(hours=1)
    asked, meanwhile = [], []
    real = cal.free_busy

    async def counted(host, start, stop, *, zone=None, fresh=False):
        asked.append(fresh)
        if meanwhile:
            meanwhile.pop()()
        return await real(host, start, stop, zone=zone, fresh=fresh)

    cal.free_busy = counted
    cache.forget("ana")
    fake.fail_next = [http_error(502), http_error(502)]
    with pytest.raises(HostCalendarError):
        await cache.get(cal, "ana", START, end)
    meanwhile.append(lambda: cache.forget("ana"))  # booking changes the calendar while the answer is on its way
    await cache.get(cal, "ana", START, end)  # fresh: the failed read did not count
    await cache.get(cal, "ana", START, end)  # fresh again: that answer may predate the change
    await cache.get(cal, "ana", START, end)  # cached
    assert asked == [True, True, True]
