"""The calendar server against the throwaway staging Stalwart. Skipped unless AIRD_CALENDAR_STAGING=1.

Uses host@booking.test from the booking staging kit (``python -m tests.next.booking.staging_kit``)
and its hidden Aird app password, as the app does. Then::

    AIRD_CALENDAR_STAGING=1 AIRD_TEST_WORKERS=1 scripts/pytest-next.sh tests/next/calendar/test_staging.py

Real here: Stalwart's storage, parsing (CalendarEvent/parse) and changes. The
feed itself is served from memory: the safe fetcher refuses loopback addresses.
Only 127.0.0.1:28xxx is used (AIRD_STAGING=1). Everything made is removed.
"""

from __future__ import annotations

import json
import os
import secrets
from datetime import datetime
from unittest import mock

import pytest

from aird.next import contracts, flags
from aird.next.calendar import busy, feeds, freebusy
from aird.next.calendar.busy import BusyReader
from aird.next.calendar.jmap import CALENDARS, PersonJmap
from aird.next.core.timers import TimerDefer
from tests.next.booking import staging_kit
from tests.next.calendar.fakes import FakeFetcher, prepare_database

pytestmark = pytest.mark.skipif(
    os.environ.get("AIRD_CALENDAR_STAGING") != "1", reason="needs the staging Stalwart (AIRD_CALENDAR_STAGING=1)"
)

STALWART = "http://127.0.0.1:28080"
URL = "https://feeds.example/staging.ics"


def utc(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


@pytest.fixture
def host(monkeypatch, tmp_path):
    import aird.constants as constants

    values = staging_kit.load()
    monkeypatch.setenv("AIRD_STAGING", "1")
    path = str(tmp_path / "aird.sqlite3")
    prepare_database(path)
    monkeypatch.setattr(constants, "DB_PATH", path)
    address = f"host@{staging_kit.DOMAIN}"
    jmap = PersonJmap(
        credentials=lambda person: (address, values["HOST_AIRD_SECRET"]) if person == "host" else None,
        base_url=lambda: STALWART,
    )
    session = jmap.session("host")
    made: dict[str, list[str]] = {"events": [], "calendars": []}
    yield jmap, session, made
    account = session.account_id
    if made["events"]:
        jmap.request(session, [("CalendarEvent/set", {"accountId": account, "destroy": made["events"], "sendSchedulingMessages": False}, "d")])
    if made["calendars"]:
        jmap.request(session, [("Calendar/set", {"accountId": account, "destroy": made["calendars"], "onDestroyRemoveEvents": True}, "d")])


def create(jmap, session, made, **event) -> str:
    body = {"@type": "Event", "calendarIds": {session.default_calendar: True}, "useDefaultAlerts": False, **event}
    got = jmap.request(session, [("CalendarEvent/set", {"accountId": session.account_id, "sendSchedulingMessages": False, "create": {"e": body}}, "s")])
    event_id = got["CalendarEvent/set"]["created"]["e"]["id"]
    made["events"].append(event_id)
    return event_id


def availability(jmap, session, start: str, end: str, run: str) -> list[tuple[str, str, str, str]]:
    """Stalwart's own view (Principal/getAvailability, what booking used before), for comparison."""
    got = jmap.request(
        session,
        [("Principal/getAvailability", {"accountId": session.account_id, "id": session.principal_id, "utcStart": start,
                                         "utcEnd": end, "showDetails": True, "eventProperties": ["uid"]}, "a")],
        using=[CALENDARS, "urn:ietf:params:jmap:principals", "urn:ietf:params:jmap:principals:availability"],
    )  # fmt: skip
    rows = []
    for item in got["Principal/getAvailability"].get("list") or []:
        uid = (item.get("event") or {}).get("uid") or ""
        if uid.endswith(run):
            rows.append((item["utcStart"], item["utcEnd"], item.get("busyStatus"), uid.rsplit("-", 1)[0]))
    return sorted(rows)


def test_busy_times_on_stalwart(host):
    jmap, session, made = host
    run = secrets.token_hex(3)
    me = f"mailto:host@{staging_kit.DOMAIN}"
    create(jmap, session, made, uid=f"weekly-{run}", title="Weekly", start="2019-01-01T10:00:00", timeZone="Asia/Kolkata", duration="PT1H",
           recurrenceRule={"@type": "RecurrenceRule", "frequency": "weekly"},
           recurrenceOverrides={"2027-03-23T10:00:00": {"excluded": True}, "2027-03-30T10:00:00": {"start": "2027-03-30T15:00:00"}})  # fmt: skip
    create(jmap, session, made, uid=f"free-{run}", title="Free", start="2027-03-17T09:00:00", timeZone="Etc/UTC", duration="PT1H", freeBusyStatus="free")
    create(jmap, session, made, uid=f"maybe-{run}", title="Maybe", start="2027-03-18T09:00:00", timeZone="Etc/UTC", duration="PT1H", status="tentative")
    create(jmap, session, made, uid=f"off-{run}", title="Day off", start="2027-03-19T00:00:00", duration="P1D", showWithoutTime=True)
    create(jmap, session, made, uid=f"plural-{run}", title="RFC 8984 rules", start="2027-03-01T07:00:00", timeZone="Etc/UTC",
           duration="PT30M", recurrenceRules=[{"@type": "RecurrenceRule", "frequency": "weekly"}])  # fmt: skip
    got = jmap.request(session, [("Calendar/set", {"accountId": session.account_id, "create": {"k": {
        "name": f"Travel {run}", "timeZone": "America/New_York", "includeInAvailability": "all"}}}, "c")])  # fmt: skip
    travel = got["Calendar/set"]["created"]["k"]["id"]
    made["calendars"].append(travel)
    create(jmap, session, made, uid=f"trip-{run}", title="Away", start="2027-03-24T00:00:00", duration="P1D", showWithoutTime=True,
           calendarIds={travel: True})  # fmt: skip
    create(jmap, session, made, uid=f"declined-{run}", title="Declined", start="2027-03-22T12:00:00", timeZone="Etc/UTC", duration="PT1H",
           organizerCalendarAddress="mailto:boss@example.com",
           participants={"o": {"@type": "Participant", "calendarAddress": "mailto:boss@example.com", "roles": {"owner": True}},
                         "h": {"@type": "Participant", "calendarAddress": me, "roles": {"attendee": True}, "participationStatus": "declined"}})  # fmt: skip
    start, end = "2027-03-15T00:00:00Z", "2027-04-01T00:00:00Z"

    found = BusyReader(jmap).busy_times("host", utc(start), utc(end), zone="Asia/Kolkata")
    ours = sorted((b.start, b.end, b.uid.rsplit("-", 1)[0], b.tentative) for b in found if b.uid and b.uid.endswith(run))
    assert ours == [
        (utc("2027-03-15T07:00:00Z"), utc("2027-03-15T07:30:00Z"), "plural", False),
        (utc("2027-03-16T04:30:00Z"), utc("2027-03-16T05:30:00Z"), "weekly", False),  # a series from 2019
        (utc("2027-03-18T09:00:00Z"), utc("2027-03-18T10:00:00Z"), "maybe", True),
        (utc("2027-03-18T18:30:00Z"), utc("2027-03-19T18:30:00Z"), "off", False),  # the whole day, in the zone given
        (utc("2027-03-22T07:00:00Z"), utc("2027-03-22T07:30:00Z"), "plural", False),
        (utc("2027-03-24T04:00:00Z"), utc("2027-03-25T04:00:00Z"), "trip", False),  # in its calendar's zone
        (utc("2027-03-29T07:00:00Z"), utc("2027-03-29T07:30:00Z"), "plural", False),
        (utc("2027-03-30T09:30:00Z"), utc("2027-03-30T10:30:00Z"), "weekly", False),  # moved; 23 March excluded
    ]

    # Stalwart agrees on repeats, exclusions, moves, free, tentative and a calendar's own zone. On a
    # calendar without a zone (the default) it puts a day off in UTC, it lists a declined meeting, and it
    # keeps RFC 8984's plural recurrenceRules but treats that event as a single one (1 March only).
    theirs = availability(jmap, session, start, end, run)
    print("Principal/getAvailability:", theirs)
    assert ("2027-03-24T04:00:00Z", "2027-03-25T04:00:00Z", "confirmed", "trip") in theirs
    assert ("2027-03-19T00:00:00Z", "2027-03-20T00:00:00Z", "confirmed", "off") in theirs
    assert ("2027-03-22T12:00:00Z", "2027-03-22T13:00:00Z", "unavailable", "declined") in theirs
    assert not [row for row in theirs if row[3] == "plural"]


async def test_free_busy_on_stalwart(host):
    jmap, session, made = host
    run = secrets.token_hex(3)
    utc_ = {"timeZone": "Etc/UTC"}
    create(jmap, session, made, uid=f"a-{run}", title="Private A", start="2027-04-05T09:00:00", duration="PT1H", **utc_)
    create(jmap, session, made, uid=f"b-{run}", title="Private B", start="2027-04-05T09:30:00", duration="PT1H", **utc_)
    create(jmap, session, made, uid=f"c-{run}", title="Private C", start="2027-04-05T10:30:00", duration="PT30M", **utc_)
    create(jmap, session, made, uid=f"f-{run}", title="Private free", start="2027-04-05T13:00:00", duration="PT1H",
           freeBusyStatus="free", **utc_)  # fmt: skip
    create(jmap, session, made, uid=f"w-{run}", title="Private weekly", start="2027-03-01T15:00:00", duration="PT1H",
           recurrenceRule={"@type": "RecurrenceRule", "frequency": "weekly"}, **utc_)  # fmt: skip
    freebusy.use(reader=BusyReader(jmap))
    try:
        with mock.patch.object(freebusy, "_resolve_all", lambda entries: dict.fromkeys(entries, "host")):  # resolve: unit-tested
            reply = await freebusy.answer("host", [f"host@{staging_kit.DOMAIN}"], "2027-04-05T00:00:00Z", "2027-04-13T00:00:00Z")
    finally:
        freebusy.use()
    try:
        import fastjsonschema

        fastjsonschema.compile(contracts.definition("FreeBusy"))(reply)
    except ImportError:
        pass
    assert reply["people"][f"host@{staging_kit.DOMAIN}"] == {"status": "ok", "busy": [
        {"start": "2027-04-05T09:00:00Z", "end": "2027-04-05T11:00:00Z"},  # overlapping and touching: one block
        {"start": "2027-04-05T15:00:00Z", "end": "2027-04-05T16:00:00Z"},
        {"start": "2027-04-12T15:00:00Z", "end": "2027-04-12T16:00:00Z"},
    ]}  # fmt: skip
    assert "Private" not in json.dumps(reply) and run not in json.dumps(reply)


def ics(run: str, version: int) -> bytes:
    stamp = f"DTSTAMP:2026120{version}T000000Z\r\n"
    weekly_title = "Weekly from the feed" if version == 1 else "Weekly, renamed"
    parts = [
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Aird staging//EN\r\n",
        f"BEGIN:VEVENT\r\nUID:weekly-{run}\r\n{stamp}DTSTART;TZID=Europe/London:20261201T090000\r\nDURATION:PT1H\r\n"
        f"RRULE:FREQ=WEEKLY;COUNT=6\r\nEXDATE;TZID=Europe/London:20261215T090000\r\nSUMMARY:{weekly_title}\r\n"
        "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:x\r\nEND:VALARM\r\nEND:VEVENT\r\n",
        f"BEGIN:VEVENT\r\nUID:weekly-{run}\r\nRECURRENCE-ID;TZID=Europe/London:20261208T090000\r\n{stamp}"
        "DTSTART;TZID=Europe/London:20261208T140000\r\nDURATION:PT1H\r\nSUMMARY:Moved\r\nEND:VEVENT\r\n",
        f"BEGIN:VEVENT\r\nUID:loose-{run}\r\nRECURRENCE-ID;TZID=Europe/London:20261209T090000\r\n{stamp}"
        "DTSTART;TZID=Europe/London:20261209T100000\r\nDURATION:PT1H\r\nSUMMARY:Loose 1\r\nEND:VEVENT\r\n",
        f"BEGIN:VEVENT\r\nUID:loose-{run}\r\nRECURRENCE-ID;TZID=Europe/London:20261216T090000\r\n{stamp}"
        "DTSTART;TZID=Europe/London:20261216T100000\r\nDURATION:PT1H\r\nSUMMARY:Loose 2\r\nEND:VEVENT\r\n",
    ]
    if version == 1:
        parts.append(f"BEGIN:VEVENT\r\nUID:drop-{run}\r\n{stamp}DTSTART:20261211T100000Z\r\nDTEND:20261211T110000Z\r\nSUMMARY:Dropped later\r\nEND:VEVENT\r\n")
    else:
        parts.append(f"BEGIN:VEVENT\r\nUID:new-{run}\r\n{stamp}DTSTART:20261212T100000Z\r\nDTEND:20261212T110000Z\r\nSUMMARY:New\r\nEND:VEVENT\r\n")
    return ("".join(parts) + "END:VCALENDAR\r\n").encode()


async def test_a_feed_round_trip(host, monkeypatch):
    jmap, session, made = host
    run = secrets.token_hex(3)
    fetcher = FakeFetcher()
    feeds.use(fetcher=fetcher, jmap=jmap)
    monkeypatch.setattr(feeds, "_plugin_allowed", lambda owner: True)
    monkeypatch.setattr(flags, "enabled", lambda name: name in {feeds.FLAG, flags.NEXT_TIMERS})
    try:
        sub = feeds.create_subscription("host", {"url": URL, "name": f"Staging feed {run}", "refreshMinutes": 60})
        made["calendars"].append(sub["calendarId"])

        async def refresh():
            with pytest.raises(TimerDefer):
                await feeds.refresh_timer({"id": "t", "kind": feeds.REFRESH_KIND, "owner": "host", "payload": {"subscriptionId": sub["id"]}})

        def stored():
            got = jmap.request(session, [("CalendarEvent/query", {"accountId": session.account_id}, "q")])
            ids = got["CalendarEvent/query"]["ids"]
            events = jmap.request(session, [("CalendarEvent/get", {"accountId": session.account_id, "ids": ids, "properties": None}, "g")])
            mine = [e for e in events["CalendarEvent/get"]["list"] if sub["calendarId"] in (e.get("calendarIds") or {})]
            return {e["uid"].split("-")[0]: e for e in mine}

        fetcher.serve(URL, ics(run, 1))
        await refresh()
        now = feeds.get_subscription("host", sub["id"])
        assert (now["state"], now["eventCount"], now["skippedCount"], now["lastError"]) == ("ok", 3, 0, None)
        first = stored()
        assert sorted(first) == ["drop", "loose", "weekly"]
        assert all(not e.get("alerts") and e.get("useDefaultAlerts") is False for e in first.values())
        weekly = busy.busy_from([first["weekly"]], utc("2026-11-30T00:00:00Z"), utc("2027-02-01T00:00:00Z"))
        assert [b.start.isoformat() for b in weekly] == [
            "2026-12-01T09:00:00+00:00", "2026-12-08T14:00:00+00:00", "2026-12-22T09:00:00+00:00",
            "2026-12-29T09:00:00+00:00", "2027-01-05T09:00:00+00:00",
        ]  # fmt: skip
        loose = busy.busy_from([first["loose"]], utc("2026-11-30T00:00:00Z"), utc("2027-02-01T00:00:00Z"))
        assert [b.start.isoformat() for b in loose] == ["2026-12-09T10:00:00+00:00", "2026-12-16T10:00:00+00:00"]

        # The feed calendar is "none": its events never block the host's slots.
        found = BusyReader(jmap).busy_times("host", utc("2026-11-30T00:00:00Z"), utc("2027-02-01T00:00:00Z"))
        assert not [b for b in found if b.uid and b.uid.endswith(run)]

        fetcher.serve(URL, ics(run, 2))  # new DTSTAMPs everywhere, weekly renamed, drop gone, new added
        await refresh()
        second = stored()
        assert sorted(second) == ["loose", "new", "weekly"]
        assert second["loose"]["id"] == first["loose"]["id"]  # only its DTSTAMP changed: left alone
        assert second["weekly"]["id"] != first["weekly"]["id"] and second["weekly"]["title"] == "Weekly, renamed"
        assert feeds.get_subscription("host", sub["id"])["eventCount"] == 3

        feeds.delete_subscription("host", sub["id"], keep_events=False)
        calendars = jmap.request(session, [("Calendar/get", {"accountId": session.account_id, "ids": [sub["calendarId"]]}, "c")])
        assert calendars["Calendar/get"]["notFound"] == [sub["calendarId"]]
        made["calendars"].remove(sub["calendarId"])
    finally:
        feeds.use()


def test_principal_ids_are_the_mail_servers_account_ids(host):
    """principals.py lists mailboxes.stalwart_id (the management API's account id) as the JMAP principal id."""
    _jmap, session, _made = host
    url, auth = staging_kit.admin()
    accounts = {str(a.get("emailAddress") or "").lower(): str(a.get("id")) for a in staging_kit._get(url, auth, "Account", ["id", "emailAddress"])}
    assert accounts[f"host@{staging_kit.DOMAIN}"] == session.account_id == session.principal_id
