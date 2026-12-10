"""The calendar server over HTTP: subscriptions and import from URL, every JSON reply checked against the wire schema."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
from datetime import UTC, datetime, timedelta
from unittest import mock

import requests
import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags
from aird.next.calendar import feeds, routes
from aird.next.core import timers
from aird.next.core.timers import TimerDefer
from aird.plugins.access import PLUGIN_CALENDAR, set_assignment
from tests.next.calendar.fakes import FakeFetcher, FakeStalwart, check_wire, jmap_for, prepare_database

XSRF = "0123456789abcdef0123456789abcdef"
URL = "https://feeds.example/team.ics"
ICS = b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n"
NOW = datetime(2026, 12, 10, 9, 0, tzinfo=UTC)


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class CalendarApiTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-calendar-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.path = os.path.join(self.tmp, "aird.sqlite3")
        prepare_database(self.path)
        self.flags_on = {feeds.FLAG, flags.NEXT_TIMERS}
        for patcher in (
            mock.patch.object(constants, "DB_PATH", self.path),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(self.db.close)
        self.fake, self.fetcher, self.now = FakeStalwart(), FakeFetcher(), [NOW]
        feeds.use(fetcher=self.fetcher, jmap=jmap_for(self.fake), clock=lambda: self.now[0])
        self.addCleanup(feeds.use)
        super().setUp()

    def get_app(self):
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {}), *rest) for pattern, handler, *rest in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def call(self, path, method="GET", body=None, *, user="ana", expect=None):
        headers = {"Accept": "application/json"}
        if user:
            headers["X-Test-User"] = user
        if method != "GET":
            headers.update({"Cookie": f"_xsrf={XSRF}", "X-XSRFToken": XSRF})
        if body is not None and not isinstance(body, (str, bytes)):
            body = json.dumps(body)
        if body is None and method in ("POST", "PATCH"):
            body = "{}"
        response = self.fetch(path, method=method, body=body, headers=headers, raise_error=False)
        data = json.loads(response.body) if response.body else None
        if response.code >= 400:
            check_wire("ApiError", data)
        elif expect:
            check_wire(expect, data)
        return response, data

    def subscribe(self, **body):
        response, data = self.call("/api/calendar/subscriptions", "POST", {"url": URL, "name": "Team", **body}, expect="CalendarSubscription")
        assert response.code == 201, data
        return data

    def refresh(self, subscription_id):
        timer = {"id": "t", "kind": feeds.REFRESH_KIND, "owner": "ana", "payload": {"subscriptionId": subscription_id}}

        async def go():
            try:
                await feeds.refresh_timer(timer)
            except TimerDefer:
                pass

        self.io_loop.run_sync(go)

    def feed_timers(self):
        return [t for t in timers.timers_for(self.db, "ana", feeds.REFRESH_KIND) if t["state"] == "pending"]

    # ---------------------------------------------------------------------------------

    def test_signed_out_flag_off_and_plugin(self):
        response, data = self.call("/api/calendar/subscriptions", user=None)
        assert response.code == 401 and data == {"error": "auth_required"}
        self.flags_on.discard(feeds.FLAG)
        response, data = self.call("/api/calendar/subscriptions")
        assert response.code == 404 and data == {"error": "disabled"}
        self.flags_on.add(feeds.FLAG)
        set_assignment(self.db, PLUGIN_CALENDAR, "none")
        response, data = self.call("/api/calendar/subscriptions")
        assert response.code == 403 and data == {"error": "forbidden", "detail": "plugin_not_allowed"}

    def test_subscribe_list_change_refresh_and_remove(self):
        response, data = self.call("/api/calendar/subscriptions", expect="CalendarSubscriptionList")
        assert response.code == 200 and data == {"subscriptions": []}
        sub = self.subscribe(url="webcal://feeds.example/team.ics", refreshMinutes=360, color="#3366CC")
        assert sub["url"] == URL and sub["refreshMinutes"] == 360 and sub["state"] == "pending"
        assert self.fake.calendars[sub["calendarId"]]["includeInAvailability"] == "none"
        assert [t["dueAt"] for t in self.feed_timers()] == ["2026-12-10T09:00:00Z"]

        self.fake.feeds[ICS] = [{"@type": "Event", "uid": "a", "start": "2026-12-14T09:00:00", "timeZone": "Europe/London", "duration": "PT1H"}]
        self.fetcher.serve(URL, ICS)
        self.refresh(sub["id"])
        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}", expect="CalendarSubscription")
        assert (data["state"], data["eventCount"], data["lastFetched"]) == ("ok", 1, "2026-12-10T09:00:00Z")

        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}", "PATCH", {"name": "Team rota", "color": None, "refreshMinutes": 60}, expect="CalendarSubscription")
        assert (data["name"], data["color"], data["refreshMinutes"]) == ("Team rota", None, 60)
        calendar = self.fake.calendars[sub["calendarId"]]
        assert (calendar["name"], calendar["color"]) == ("Team rota", None)
        assert [t["dueAt"] for t in self.feed_timers()] == ["2026-12-10T10:00:00Z"]  # last fetch + 60 minutes

        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}/refresh", "POST", expect="CalendarSubscription")
        assert response.code == 202
        assert [t["dueAt"] for t in self.feed_timers()] == ["2026-12-10T09:00:00Z"]
        self.now[0] = NOW + timedelta(seconds=20)
        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}/refresh", "POST")
        assert response.code == 429 and data["error"] == "rate_limited" and data["retryAfter"] == 40
        assert response.headers["Retry-After"] == "40"

        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}?keepEvents=0", "DELETE")
        assert response.code == 204 and data is None
        assert sub["calendarId"] not in self.fake.calendars and self.feed_timers() == []
        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}")
        assert response.code == 404 and data == {"error": "not_found"}

    def test_into_an_existing_calendar_and_keeping_events(self):
        sub = self.subscribe(calendarId="b", name=None)
        assert (sub["calendarId"], sub["name"], sub["createdCalendar"]) == ("b", "Personal", False)
        self.fake.feeds[ICS] = [{"@type": "Event", "uid": "a", "start": "2026-12-14T09:00:00", "duration": "PT1H"}]
        self.fetcher.serve(URL, ICS)
        self.refresh(sub["id"])
        response, _ = self.call(f"/api/calendar/subscriptions/{sub['id']}?keepEvents=1", "DELETE")
        assert response.code == 204 and sorted(self.fake.in_calendar("b")) == ["a"]
        response, data = self.call("/api/calendar/subscriptions", "POST", {"url": URL, "calendarId": "nope"})
        assert response.code == 400 and data["detail"] == "unknown_calendar"
        self.fake.calendars["ro"] = {"id": "ro", "name": "Shared", "myRights": {"mayWriteAll": False, "mayWriteOwn": False}}
        response, data = self.call("/api/calendar/subscriptions", "POST", {"url": URL, "calendarId": "ro"})
        assert response.code == 403 and data["detail"] == "calendar_read_only"

    def test_bad_requests(self):
        cases = [
            ({"url": "ftp://feeds.example/a.ics", "name": "x"}, "bad_scheme"),
            ({"url": "https://me:pw@feeds.example/a.ics", "name": "x"}, "userinfo"),
            ({"url": "https://feeds.example:2525/a.ics", "name": "x"}, "bad_port"),
            ({"url": "http://10.0.0.8/a.ics", "name": "x"}, "blocked_address"),
            ({"name": "x"}, "bad_url"),
            ({"url": URL}, "name_required"),
            ({"url": URL, "name": "   "}, "name_required"),
            ({"url": URL, "name": "x" * 101}, "name_too_long"),
            ({"url": URL, "name": "x", "color": "red"}, "bad_color"),
            ({"url": URL, "name": "x", "refreshMinutes": 59}, "bad_refresh_minutes"),
            ({"url": URL, "name": "x", "refreshMinutes": 10081}, "bad_refresh_minutes"),
            ({"url": URL, "name": "x", "refreshMinutes": "60"}, "bad_refresh_minutes"),
            ({"url": URL, "name": "x", "refreshMinutes": True}, "bad_refresh_minutes"),
            ({"url": URL, "calendarId": "../b"}, "bad_calendar"),
        ]
        for body, detail in cases:
            response, data = self.call("/api/calendar/subscriptions", "POST", body)
            assert (response.code, data) == (400, {"error": "bad_request", "detail": detail}), body
        response, data = self.call("/api/calendar/subscriptions", "POST", "[1]")
        assert response.code == 400 and data["detail"] == "expected_object"
        sub = self.subscribe()
        response, data = self.call("/api/calendar/subscriptions", "POST", {"url": "webcal://feeds.example/team.ics", "name": "Again"})
        assert response.code == 409 and data["detail"] == "already_subscribed"
        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}", "PATCH", {"refreshMinutes": 5})
        assert response.code == 400 and data["detail"] == "bad_refresh_minutes"
        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}?keepEvents=yes", "DELETE")
        assert response.code == 400 and data["detail"] == "bad_keep_events"

    def test_limits(self):
        with mock.patch.object(feeds, "MAX_SUBSCRIPTIONS", 1):
            self.subscribe()
            response, data = self.call("/api/calendar/subscriptions", "POST", {"url": "https://feeds.example/2.ics", "name": "Two"})
            assert response.code == 409 and data["detail"] == "too_many_subscriptions"
        with mock.patch.object(feeds, "CREATE_LIMIT", (2, 3600)):
            response, data = self.call("/api/calendar/subscriptions", "POST", {"url": "https://feeds.example/3.ics", "name": "Three"})
            assert response.code == 429 and data["error"] == "rate_limited" and data["retryAfter"] > 0

    def test_other_people_see_nothing(self):
        sub = self.subscribe()
        for method, body in (("GET", None), ("PATCH", {"name": "Mine"}), ("DELETE", None)):
            response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}", method, body, user="bo")
            assert response.code == 404 and data == {"error": "not_found"}, method
        response, data = self.call("/api/calendar/subscriptions", user="bo", expect="CalendarSubscriptionList")
        assert data == {"subscriptions": []}

    def test_when_the_calendar_cannot_be_reached(self):
        self.fake.fail_next = [requests.ConnectionError()]
        response, data = self.call("/api/calendar/subscriptions", "POST", {"url": URL, "name": "Team"})
        assert response.code == 503 and data == {"error": "unavailable", "detail": "calendar_unavailable"}
        response, data = self.call("/api/calendar/subscriptions", "POST", {"url": URL, "name": "Team"}, user="cy")
        assert response.code == 409 and data == {"error": "conflict", "detail": "no_mailbox"}
        sub = self.subscribe()
        self.fake.fail_next = [requests.ConnectionError()]
        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}", "DELETE")
        assert response.code == 503
        response, data = self.call(f"/api/calendar/subscriptions/{sub['id']}", expect="CalendarSubscription")
        assert response.code == 200 and data["state"] == "pending"  # still there, unchanged

    def test_import_from_a_url(self):
        self.fetcher.serve(URL, ICS)
        response, data = self.call("/api/calendar/import-url", "POST", {"url": "webcal://feeds.example/team.ics"}, expect="CalendarImportUrlResult")
        assert response.code == 200 and data["type"] == "text/calendar" and data["size"] == len(ICS)
        assert self.fake.blobs[data["blobId"]] == ICS
        assert self.fake.calls[-1] == ("upload", {"url": "http://127.0.0.1:28080/jmap/upload/c/", "type": "text/calendar", "size": len(ICS)})
        problems = [
            (b"<html></html>", 200, 400, "not_icalendar"),
            (b"", 404, 400, "http_404"),
            (b"", 500, 502, "http_500"),
        ]
        for body, status, code, detail in problems:
            self.fetcher.serve(URL, body, status=status)
            response, data = self.call("/api/calendar/import-url", "POST", {"url": URL})
            assert (response.code, data.get("detail")) == (code, detail), detail
        response, data = self.call("/api/calendar/import-url", "POST", {"url": "https://feeds.example/missing.ics"})
        assert response.code == 502 and data == {"error": "unavailable", "detail": "network"}
        self.fetcher.serve(URL, b"BEGIN:VCALENDAR" + b"x" * feeds.MAX_FEED_BYTES)
        response, data = self.call("/api/calendar/import-url", "POST", {"url": URL})
        assert response.code == 413 and data == {"error": "too_large", "detail": "feed_too_large"}
        self.fetcher.serve(URL, ICS)
        response, data = self.call("/api/calendar/import-url", "POST", {"url": URL, "account": "zz"})
        assert response.code == 400 and data["detail"] == "unknown_account"
        response, data = self.call("/api/calendar/import-url", "POST", {"url": URL, "account": "c"}, expect="CalendarImportUrlResult")
        assert response.code == 200
        with mock.patch.object(feeds, "IMPORT_LIMIT", (1, 3600)):
            response, data = self.call("/api/calendar/import-url", "POST", {"url": URL})
            assert response.code == 429
