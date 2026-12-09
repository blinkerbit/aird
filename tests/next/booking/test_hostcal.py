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


class FakeJmap:
    """Answers like Stalwart for the host's mailbox; records every call."""

    def __init__(self) -> None:
        self.sessions = 0
        self.calls: list[tuple[str, dict]] = []
        self.fail_next: list[Exception] = []
        self.replies: dict[str, dict] = {}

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
            elif name == "Principal/getAvailability":
                out.append(
                    (
                        name,
                        {
                            "list": [
                                {"utcStart": "2026-12-10T04:30:00Z", "utcEnd": "2026-12-10T05:00:00Z", "busyStatus": "confirmed", "event": {"uid": "x@y"}},
                                {"utcStart": "2026-12-10T06:00:00Z", "utcEnd": "2026-12-10T06:00:00Z"},
                                {"utcStart": "bad", "utcEnd": "2026-12-10T07:00:00Z"},
                                {"utcStart": "2026-12-10T08:00:00Z", "utcEnd": "2026-12-10T09:00:00Z"},
                            ]
                        },
                        cid,
                    )
                )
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


def test_free_busy_reads_the_hosts_availability():
    fake = FakeJmap()
    busy = calendar(fake).free_busy_sync("ana", START, START + timedelta(days=1))
    assert busy == [
        BusyTime(datetime(2026, 12, 10, 4, 30, tzinfo=UTC), datetime(2026, 12, 10, 5, 0, tzinfo=UTC), "x@y"),
        BusyTime(datetime(2026, 12, 10, 8, 0, tzinfo=UTC), datetime(2026, 12, 10, 9, 0, tzinfo=UTC), None),
    ]
    name, args = fake.calls[-1]
    assert name == "Principal/getAvailability"
    assert args == {
        "accountId": "c",
        "id": "p7",
        "utcStart": "2026-12-10T03:30:00Z",
        "utcEnd": "2026-12-11T03:30:00Z",
        "showDetails": True,
        "eventProperties": ["uid"],
    }
    assert busy_pairs(busy, ignore_uid="x@y") == [(busy[1].start, busy[1].end)]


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
    cal.free_busy_sync("ana", START, START + timedelta(hours=1))  # session cached
    fake.fail_next = [error]
    with pytest.raises(HostCalendarError) as info:
        cal.free_busy_sync("ana", START, START + timedelta(hours=1))
    assert info.value.reason == reason


def test_one_retry_with_a_fresh_session_after_a_server_error():
    fake = FakeJmap()
    cal = calendar(fake)
    cal.free_busy_sync("ana", START, START + timedelta(hours=1))
    fake.fail_next = [http_error(500)]
    assert len(cal.free_busy_sync("ana", START, START + timedelta(hours=1))) == 2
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


async def test_free_busy_cache():
    fake = FakeJmap()
    cal = calendar(fake)
    cache = CachedFreeBusy(ttl=60)
    end = START + timedelta(hours=1)
    await cache.get(cal, "ana", START, end)
    await cache.get(cal, "ana", START, end)
    asked = [name for name, _ in fake.calls].count("Principal/getAvailability")
    assert asked == 1
    await cache.get(cal, "ana", START, end, fresh=True)
    cache.forget("ana")
    await cache.get(cal, "ana", START, end)
    assert [name for name, _ in fake.calls].count("Principal/getAvailability") == 3
