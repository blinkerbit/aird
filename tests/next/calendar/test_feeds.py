"""ICS feeds: filling a calendar, following changes, skipping clashes, failing safely (no network)."""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from aird.net.safe_fetch import FetchTimeout
from aird.next import flags
from aird.next.calendar import busy, feeds
from aird.next.core import timers
from aird.next.core.timers import TimerDefer
from tests.next.calendar.fakes import FakeFetcher, FakeStalwart, jmap_for, prepare_database

URL = "https://feeds.example/team.ics"
NOW = datetime(2026, 12, 10, 9, 0, tzinfo=UTC)


def ics(n: int) -> bytes:
    return f"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-VERSION:{n}\r\nEND:VCALENDAR\r\n".encode()


def ev(uid: str, start: str = "2026-12-14T09:00:00", **fields):
    """An event as CalendarEvent/parse gives it: nulls, alerts, raw iCalendar, DTSTAMP."""
    return {
        "@type": "Event", "version": "2.0", "uid": uid, "start": start, "timeZone": "Europe/London", "duration": "PT1H",
        "title": uid.upper(), "updated": "2026-12-10T08:00:00Z", "id": None, "blobId": None, "calendarIds": None,
        "isDraft": None, "isOrigin": None, "alerts": {"k1": {"@type": "Alert", "trigger": {"@type": "OffsetTrigger", "offset": "-PT10M"}}},
        "iCalendar": {"name": "vevent", "convertedProperties": {}}, **fields,
    }  # fmt: skip


@pytest.fixture
def env(tmp_path, monkeypatch):
    import aird.constants as constants

    path = str(tmp_path / "aird.sqlite3")
    prepare_database(path)
    monkeypatch.setattr(constants, "DB_PATH", path)
    fake, fetcher, now = FakeStalwart(), FakeFetcher(), [NOW]
    feeds.use(fetcher=fetcher, jmap=jmap_for(fake), clock=lambda: now[0])
    monkeypatch.setattr(feeds, "_plugin_allowed", lambda owner: True)
    on = {feeds.FLAG, flags.NEXT_TIMERS}
    monkeypatch.setattr(flags, "enabled", lambda name: name in on)
    yield SimpleNamespace(fake=fake, fetcher=fetcher, now=now, path=path, flags=on)
    feeds.use()


def subscribe(**body):
    return feeds.create_subscription("ana", {"url": URL, "name": "Team", **body})


def pending_timers(path):
    conn = sqlite3.connect(path)
    try:
        return [t for t in timers.timers_for(conn, "ana", feeds.REFRESH_KIND) if t["state"] == "pending"]
    finally:
        conn.close()


async def run(subscription_id: str) -> datetime | None:
    """Run the refresh timer once; when it asks to run again."""
    try:
        await feeds.refresh_timer({"id": "t", "kind": feeds.REFRESH_KIND, "owner": "ana", "payload": {"subscriptionId": subscription_id}})
    except TimerDefer as deferred:
        return deferred.due_at
    return None


async def test_a_feed_fills_its_own_calendar_then_follows_changes(env):
    sub = subscribe(url="webcal://feeds.example/team.ics", color="#3366CC")
    assert sub["url"] == URL and sub["state"] == "pending" and sub["createdCalendar"] and sub["color"] == "#3366cc"
    calendar = env.fake.calendars[sub["calendarId"]]
    assert (calendar["name"], calendar["includeInAvailability"], calendar["color"]) == ("Team", "none", "#3366cc")
    [timer] = pending_timers(env.path)
    assert timer["payload"] == {"subscriptionId": sub["id"]} and timer["dueAt"] == "2026-12-10T09:00:00Z"

    env.fake.feeds[ics(1)] = [ev("a"), ev("b"), ev("c", recurrenceRule={"frequency": "weekly"},
                              recurrenceOverrides={"2026-12-21T09:00:00": {"alerts": None, "title": "Moved", "start": "2026-12-21T15:00:00"}})]  # fmt: skip
    env.fetcher.serve(URL, ics(1), headers={"ETag": '"v1"'})
    assert await run(sub["id"]) == NOW + timedelta(days=1)
    stored = env.fake.in_calendar(sub["calendarId"])
    assert sorted(stored) == ["a", "b", "c"]
    for event in stored.values():
        assert event["useDefaultAlerts"] is False and "alerts" not in event and "iCalendar" not in event
        assert event["calendarIds"] == {sub["calendarId"]: True} and event["title"]
    assert stored["c"]["recurrenceOverrides"] == {"2026-12-21T09:00:00": {"title": "Moved", "start": "2026-12-21T15:00:00"}}
    now = feeds.get_subscription("ana", sub["id"])
    assert (now["state"], now["eventCount"], now["skippedCount"], now["lastFetched"], now["lastError"]) == ("ok", 3, 0, "2026-12-10T09:00:00Z", None)
    first_ids = {uid: e["id"] for uid, e in stored.items()}

    sets = env.fake.names().count("CalendarEvent/set")
    env.now[0] = NOW + timedelta(days=1)
    assert await run(sub["id"]) == NOW + timedelta(days=2)
    assert env.fetcher.requests[-1][1]["If-None-Match"] == '"v1"'
    assert env.fake.names().count("CalendarEvent/set") == sets and env.fake.names().count("CalendarEvent/parse") == 1

    # b moved, c dropped, d new; a only got a new DTSTAMP (feeds stamp every download).
    env.fake.feeds[ics(2)] = [ev("a", updated="2026-12-11T08:00:00Z"), ev("b", start="2026-12-15T10:00:00"), ev("d")]
    env.fetcher.serve(URL, ics(2), headers={"ETag": '"v2"'})
    await run(sub["id"])
    stored = env.fake.in_calendar(sub["calendarId"])
    assert sorted(stored) == ["a", "b", "d"]
    assert stored["a"]["id"] == first_ids["a"] and stored["b"]["id"] != first_ids["b"]
    assert stored["b"]["start"] == "2026-12-15T10:00:00"
    assert feeds.get_subscription("ana", sub["id"])["eventCount"] == 3


async def test_the_same_bytes_are_not_imported_again(env):
    sub = subscribe()
    env.fake.feeds[ics(1)] = [ev("a")]
    env.fetcher.serve(URL, ics(1))  # no ETag or Last-Modified
    await run(sub["id"])
    await run(sub["id"])
    assert env.fake.names().count("CalendarEvent/parse") == 1


async def test_instances_without_their_event_become_one_event(env):
    sub = subscribe()
    env.fake.feeds[ics(1)] = [
        ev("o", start="2026-12-16T10:00:00", title="Second", recurrenceId="2026-12-16T09:00:00", recurrenceIdTimeZone="Europe/London"),
        ev("o", start="2026-12-09T10:00:00", title="First", recurrenceId="2026-12-09T09:00:00", recurrenceIdTimeZone="Europe/London"),
    ]
    env.fetcher.serve(URL, ics(1))
    await run(sub["id"])
    [event] = env.fake.in_calendar(sub["calendarId"]).values()
    assert event["start"] == "2026-12-09T09:00:00" and "recurrenceId" not in event
    found = busy.busy_from([event], NOW - timedelta(days=5), NOW + timedelta(days=30))
    assert [(b.start.isoformat(), b.end.isoformat()) for b in found] == [
        ("2026-12-09T10:00:00+00:00", "2026-12-09T11:00:00+00:00"),
        ("2026-12-16T10:00:00+00:00", "2026-12-16T11:00:00+00:00"),
    ]
    assert event["recurrenceOverrides"]["2026-12-16T09:00:00"] == {"start": "2026-12-16T10:00:00", "title": "Second"}


async def test_a_uid_the_account_already_has_is_skipped_and_not_retried(env):
    env.fake.add_event("mine", uid="b", start="2026-12-14T09:00:00", title="My own copy")
    sub = subscribe()
    env.fake.feeds[ics(1)] = [ev("a"), ev("b")]
    env.fetcher.serve(URL, ics(1))
    await run(sub["id"])
    now = feeds.get_subscription("ana", sub["id"])
    assert (now["eventCount"], now["skippedCount"], now["state"]) == (1, 1, "ok")
    assert env.fake.events["mine"]["title"] == "My own copy"
    env.fake.feeds[ics(2)] = [ev("a", title="Renamed"), ev("b")]
    env.fetcher.serve(URL, ics(2))
    creates_before = sum(len(args.get("create") or {}) for name, args in env.fake.calls if name == "CalendarEvent/set")
    await run(sub["id"])
    creates = sum(len(args.get("create") or {}) for name, args in env.fake.calls if name == "CalendarEvent/set")
    assert creates - creates_before == 1  # only a; b is unchanged, so not tried again
    assert env.fake.events["mine"]["title"] == "My own copy"


async def test_an_event_a_stopped_run_left_behind_is_replaced(env):
    sub = subscribe()
    env.fake.add_event("left", uid="a", start="2026-12-14T09:00:00", calendarIds={sub["calendarId"]: True}, title="old")
    env.fake.feeds[ics(1)] = [ev("a"), ev("b")]
    env.fetcher.serve(URL, ics(1))
    await run(sub["id"])
    stored = env.fake.in_calendar(sub["calendarId"])
    assert sorted(stored) == ["a", "b"] and stored["a"]["title"] == "A" and "left" not in env.fake.events
    assert feeds.get_subscription("ana", sub["id"])["skippedCount"] == 0


async def test_events_the_server_refuses_are_counted(env):
    sub = subscribe()
    env.fake.feeds[ics(1)] = [ev("a"), ev("r", title="REFUSE"), {"@type": "Event", "title": "no uid"}]
    env.fetcher.serve(URL, ics(1))
    await run(sub["id"])
    now = feeds.get_subscription("ana", sub["id"])
    assert (now["eventCount"], now["skippedCount"], now["state"]) == (1, 1, "ok")


async def test_failures_back_off_and_keep_the_feed(env):
    sub = subscribe(refreshMinutes=60)
    env.fetcher.serve(URL, b"gone", status=404)
    assert await run(sub["id"]) == NOW + timedelta(minutes=15)
    assert await run(sub["id"]) == NOW + timedelta(minutes=30)
    assert await run(sub["id"]) == NOW + timedelta(minutes=60)  # never later than the regular refresh
    now = feeds.get_subscription("ana", sub["id"])
    assert (now["state"], now["lastError"], now["lastFetched"]) == ("error", "http_404", None)
    env.fake.feeds[ics(1)] = [ev("a")]
    env.fetcher.serve(URL, ics(1))
    assert await run(sub["id"]) == NOW + timedelta(minutes=60)
    now = feeds.get_subscription("ana", sub["id"])
    assert (now["state"], now["lastError"], now["eventCount"]) == ("ok", None, 1)


@pytest.mark.parametrize(
    ("setup", "code"),
    [
        (lambda env: env.fetcher.serve(URL, b"<html>login</html>"), "not_icalendar"),
        (lambda env: env.fetcher.pages.__setitem__(URL, FetchTimeout("slow", url=URL)), "timeout"),
        (lambda env: env.fetcher.serve(URL, b"BEGIN:VCALENDAR\r\n" + b"x" * feeds.MAX_FEED_BYTES), "too_large"),
        (lambda env: env.fetcher.serve(URL, ics(9)), "not_icalendar"),  # Stalwart could not parse it
        (lambda env: env.fake.calendars.clear(), "calendar_missing"),
    ],
)
async def test_feed_problems_are_recorded(env, setup, code):
    sub = subscribe()
    env.fake.feeds[ics(1)] = [ev("a")]
    env.fetcher.serve(URL, ics(1))
    setup(env)
    await run(sub["id"])
    now = feeds.get_subscription("ana", sub["id"])
    assert (now["state"], now["lastError"]) == ("error", code)


async def test_a_feed_with_too_many_events_is_refused(env, monkeypatch):
    monkeypatch.setattr(feeds, "MAX_FEED_EVENTS", 2)
    sub = subscribe()
    env.fake.feeds[ics(1)] = [ev("a"), ev("b"), ev("c")]
    env.fetcher.serve(URL, ics(1))
    await run(sub["id"])
    assert feeds.get_subscription("ana", sub["id"])["lastError"] == "too_many_events"
    assert env.fake.in_calendar(sub["calendarId"]) == {}


async def test_a_long_import_continues_in_the_next_run(env, monkeypatch):
    sub = subscribe()
    env.fake.feeds[ics(1)] = [ev("a"), ev("b"), ev("c")]
    env.fetcher.serve(URL, ics(1), headers={"ETag": '"v1"'})
    monkeypatch.setattr(feeds, "RUN_BUDGET_S", -1.0)
    assert await run(sub["id"]) == NOW + timedelta(seconds=5)
    assert feeds.get_subscription("ana", sub["id"])["state"] == "pending"
    monkeypatch.setattr(feeds, "RUN_BUDGET_S", 75.0)
    assert await run(sub["id"]) == NOW + timedelta(days=1)
    assert "If-None-Match" not in env.fetcher.requests[-1][1]
    assert sorted(env.fake.in_calendar(sub["calendarId"])) == ["a", "b", "c"]


async def test_when_a_run_does_nothing(env):
    sub = subscribe()
    env.fake.feeds[ics(1)] = [ev("a")]
    env.fetcher.serve(URL, ics(1))
    env.flags.discard(feeds.FLAG)
    assert await run(sub["id"]) == NOW + timedelta(hours=1)
    env.flags.add(feeds.FLAG)
    with feeds._lock(sub["id"]):
        assert await run(sub["id"]) == NOW + timedelta(seconds=60)  # another run holds the feed
    assert env.fake.in_calendar(sub["calendarId"]) == {}
    feeds.delete_subscription("ana", sub["id"], keep_events=False)
    assert await run(sub["id"]) is None
    assert await run("cs_missing") is None


async def test_a_person_without_the_plugin_is_not_refreshed(env, monkeypatch):
    sub = subscribe()
    monkeypatch.setattr(feeds, "_plugin_allowed", lambda owner: False)
    assert await run(sub["id"]) == NOW + timedelta(days=1)
    assert env.fetcher.requests == []


async def test_an_unexpected_failure_is_recorded_and_retried(env, monkeypatch):
    sub = subscribe()

    def broken(*args, **kwargs):
        raise RuntimeError("bug")

    monkeypatch.setattr(feeds, "events_by_uid", broken)
    env.fake.feeds[ics(1)] = [ev("a")]
    env.fetcher.serve(URL, ics(1))
    assert await run(sub["id"]) == NOW + feeds.ERROR_RETRY
    assert feeds.get_subscription("ana", sub["id"])["lastError"] == "internal"


def test_deleting_removes_the_calendar_aird_made_or_only_the_feeds_events(env):
    made = subscribe()
    env.fake.add_event("x", uid="x", start="2026-12-14T09:00:00", calendarIds={made["calendarId"]: True})
    feeds.delete_subscription("ana", made["id"], keep_events=False)
    assert made["calendarId"] not in env.fake.calendars and "x" not in env.fake.events
    assert pending_timers(env.path) == []

    kept = subscribe(url="https://feeds.example/other.ics")
    feeds.delete_subscription("ana", kept["id"], keep_events=True)
    assert kept["calendarId"] in env.fake.calendars
    assert feeds.list_subscriptions("ana") == []


async def test_a_feed_into_an_existing_calendar_never_touches_other_events(env):
    env.fake.add_event("own", uid="own", start="2026-12-14T09:00:00")
    sub = feeds.create_subscription("ana", {"url": URL, "calendarId": "b"})
    assert (sub["name"], sub["createdCalendar"], sub["calendarId"]) == ("Personal", False, "b")
    env.fake.feeds[ics(1)] = [ev("a"), ev("b")]
    env.fetcher.serve(URL, ics(1))
    await run(sub["id"])
    assert sorted(env.fake.in_calendar("b")) == ["a", "b", "own"]
    env.fake.feeds[ics(2)] = [ev("b")]
    env.fetcher.serve(URL, ics(2))
    await run(sub["id"])
    assert sorted(env.fake.in_calendar("b")) == ["b", "own"]
    feeds.delete_subscription("ana", sub["id"], keep_events=False)
    assert sorted(env.fake.in_calendar("b")) == ["own"] and "b" in env.fake.calendars


@pytest.mark.parametrize(
    ("given", "stored"),
    [
        ("webcal://Feeds.Example/a.ics#frag", "https://feeds.example/a.ics"),
        ("WEBCALS://feeds.example/a.ics?k=1", "https://feeds.example/a.ics?k=1"),
        ("  http://feeds.example:8080/a  ", "http://feeds.example:8080/a"),
    ],
)
def test_feed_urls(given, stored):
    assert feeds.normalize_url(given) == stored


@pytest.mark.parametrize(
    ("given", "code"),
    [
        ("ftp://feeds.example/a.ics", "bad_scheme"),
        ("https://user:pw@feeds.example/a.ics", "userinfo"),
        ("https://feeds.example:2525/a.ics", "bad_port"),
        ("http://127.0.0.1/a.ics", "blocked_address"),
        ("", "bad_url"),
        (42, "bad_url"),
    ],
)
def test_feed_urls_refused(env, given, code):
    with pytest.raises(feeds.FeedError) as info:
        feeds.normalize_url(given)
    assert info.value.code == code


def test_the_digest_ignores_download_stamps():
    a = feeds.clean_event(ev("a"))
    b = feeds.clean_event(ev("a", updated="2027-01-01T00:00:00Z"))
    assert feeds.digest(a) == feeds.digest(b)
    assert feeds.digest(a) != feeds.digest(feeds.clean_event(ev("a", title="Other")))


@pytest.mark.parametrize(
    ("code", "status", "detail"),
    [
        *[(code, 400, code) for code in ("bad_url", "noncanonical_ip", "bad_scheme", "bad_port", "userinfo", "blocked_address",
                                         "too_many_redirects", "not_icalendar", "http_404")],
        ("too_large", 413, "feed_too_large"),
        *[(code, 502, code) for code in ("dns", "network", "timeout", "http_503")],
    ],
)  # fmt: skip
def test_fetch_problems_say_whose_fault_it_is(code, status, detail):
    error = feeds._fetch_problem(feeds.FeedError(code))
    assert (error.status_code, error.detail) == (status, detail)
