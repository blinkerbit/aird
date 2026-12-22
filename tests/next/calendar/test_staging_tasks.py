"""Planner task entries as the staging Stalwart reads them. Skipped unless AIRD_CALENDAR_STAGING=1 (see test_staging.py).

Proves what busy.py relies on: Stalwart reads ``TRANSP:TRANSPARENT`` as JMAP
``freeBusyStatus: "free"`` and ``DTSTART;VALUE=DATE`` as a whole day, so Aird's
free/busy and booking never count a task. Only ``CalendarEvent/parse`` is
used (nothing is stored).
"""

from __future__ import annotations

import os

import pytest

from aird.mail.calendar import render_event
from aird.next.calendar import busy, feeds
from tests.next.calendar.test_staging import host, utc  # noqa: F401  (the fixture)

pytestmark = pytest.mark.skipif(
    os.environ.get("AIRD_CALENDAR_STAGING") != "1", reason="needs the staging Stalwart (AIRD_CALENDAR_STAGING=1)"
)


def test_task_entries_are_free_and_whole_days(host):  # noqa: F811
    jmap, session, _made = host
    timed = {"username": "host", "source": "list", "source_id": "t1", "title": "\u2610 Call", "free": True,
             "starts_at": "2027-03-17T09:00:00+00:00", "ends_at": "2027-03-17T09:15:00+00:00", "description": ""}
    whole = {**timed, "source_id": "t2", "all_day": True, "starts_at": "2027-03-18T00:00:00+00:00", "ends_at": "2027-03-19T00:00:00+00:00"}
    for entry, expect_whole in ((timed, False), (whole, True)):
        parsed = feeds.parse_feed(jmap, session, session.account_id, render_event(entry).encode())
        event = parsed[0]
        assert str(event.get("freeBusyStatus") or "").lower() == "free"
        assert bool(event.get("showWithoutTime")) is expect_whole
        assert busy.busy_from([event], utc("2027-03-16T00:00:00Z"), utc("2027-03-20T00:00:00Z")) == []
