"""Booking over HTTP: owner API, public API, guest shell; every JSON reply checked against the wire schema."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
from unittest import mock

import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags
from aird.next.booking import limits, routes, service
from aird.plugins.access import PLUGIN_BOOKING, set_assignment
from tests.next.booking import fakes
from tests.next.booking.support import check_wire

XSRF = "0123456789abcdef0123456789abcdef"
THU_0900 = "2026-12-10T03:30:00Z"
THU_1100 = "2026-12-10T05:30:00Z"


class _TestAuth:
    """Signed in as the X-Test-User header."""

    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


def _signed_in(handler: type) -> type:
    return type(handler.__name__, (_TestAuth, handler), {})


class BookingApiTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-booking-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        path = os.path.join(self.tmp, "aird.sqlite3")
        fakes.prepare_database(path)
        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch.dict(os.environ, {"AIRD_COOKIE_SECRET": fakes.SECRET}),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.flags_on = {flags.BOOKING}
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.addCleanup(self.db.close)
        self.world = fakes.make_world()
        service.use(self.world.services)
        self.addCleanup(service.use, None)
        super().setUp()

    def get_app(self):
        table = []
        for pattern, handler, *rest in routes():
            table.append((pattern, _signed_in(handler), *rest))
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    # --- calling -------------------------------------------------------------------

    def call(self, path, method="GET", body=None, *, user="ana", xsrf=None, headers=None, expect=None, raw=False):
        if xsrf is None:
            xsrf = method != "GET"
        sent = {"Accept": "application/json", **(headers or {})}
        if user:
            sent["X-Test-User"] = user
        if xsrf:
            sent["Cookie"] = f"_xsrf={XSRF}"
            sent["X-XSRFToken"] = XSRF
        if body is not None and not isinstance(body, (str, bytes)):
            body = json.dumps(body)
        if body is None and method in ("POST", "PUT", "PATCH"):
            body = "{}"
        response = self.fetch(path, method=method, body=body, headers=sent, follow_redirects=False, raise_error=False)
        if raw:
            return response
        data = json.loads(response.body) if response.body else None
        if response.code >= 400:
            check_wire("ApiError", data)
        elif expect:
            check_wire(expect, data)
        return response, data

    def setup_page(self, **page_fields):
        _, page = self.call("/api/book/my/pages", "POST", {"title": "Talk to Ana", "slug": "ana", "timeZone": "Asia/Kolkata", **page_fields}, expect="BookingPage")
        _, mtype = self.call(f"/api/book/my/pages/{page['id']}/types", "POST", {"title": "Intro call", "slug": "intro", "minNoticeMinutes": 0}, expect="BookingType")
        return page, mtype

    def book(self, start=THU_0900, *, email="bo@guest.example", ip="198.51.100.7", headers=None):
        payload = {"start": start, "name": "Bo Guest", "email": email, "timeZone": "Europe/London", "answers": {}, "website": ""}
        return self.call(
            "/api/book/pages/ana/types/intro/bookings",
            "POST",
            payload,
            user=None,
            headers={"X-Forwarded-For": ip, **(headers or {})},
            expect="BookingGuestView",
        )

    # --- owners --------------------------------------------------------------------

    def test_owner_api(self):
        response, data = self.call("/api/book/my/pages", user=None)
        assert response.code == 401 and data == {"error": "auth_required"}
        response, data = self.call("/api/book/my/pages", expect="BookingPageList")
        assert response.code == 200 and data == {"pages": []}

        page, mtype = self.setup_page()
        assert page["url"] == "/book/ana" and mtype["url"] == "/book/ana/intro"
        # A new page comes with a 30-minute meeting, so it can be booked at once.
        assert [(t["slug"], t["durationMinutes"], t["active"]) for t in page["types"]] == [("30min", 30, True)]
        response, data = self.call(f"/api/book/my/pages/{page['id']}", "PATCH", {"title": "Ana's hours", "version": 1}, expect="BookingPage")
        assert response.code == 200 and data["title"] == "Ana's hours" and data["version"] == 2
        response, data = self.call(f"/api/book/my/pages/{page['id']}", "PATCH", {"title": "Stale", "version": 1})
        assert response.code == 409 and data == {"error": "conflict", "detail": "version"}

        response, hours = self.call(f"/api/book/my/pages/{page['id']}/availability", expect="BookingAvailability")
        assert hours["version"] == 2
        hours["weekly"]["sat"] = [{"start": "10:00", "end": "12:00"}]
        response, saved = self.call(f"/api/book/my/pages/{page['id']}/availability", "PUT", hours, expect="BookingAvailability")
        assert response.code == 200 and saved["weekly"]["sat"] == [{"start": "10:00", "end": "12:00"}]
        # The reply's version is what the next save sends; the copy it replaced is refused.
        assert saved["version"] == 3
        response, data = self.call(f"/api/book/my/pages/{page['id']}/availability", "PUT", hours)
        assert response.code == 409 and data == {"error": "conflict", "detail": "version"}
        response, again = self.call(f"/api/book/my/pages/{page['id']}/availability", "PUT", saved, expect="BookingAvailability")
        assert response.code == 200 and again["version"] == 4
        response, data = self.call(f"/api/book/my/pages/{page['id']}/availability", "PUT", {"timeZone": "UTC"})
        assert response.code == 400 and data["error"] == "bad_request"

        response, data = self.call(f"/api/book/my/types/{mtype['id']}", "PATCH", {"durationMinutes": 45}, expect="BookingType")
        assert response.code == 200 and data["durationMinutes"] == 45
        response, data = self.call(f"/api/book/my/types/{mtype['id']}", "PATCH", {"durationMinutes": 1})
        assert response.code == 400 and data == {"error": "bad_request", "detail": "durationMinutes: must be from 5 to 720"}

        # Someone else's page does not exist for them.
        response, data = self.call(f"/api/book/my/pages/{page['id']}", user="bo")
        assert response.code == 404 and data == {"error": "not_found"}

        _, extra = self.call(f"/api/book/my/pages/{page['id']}/types", "POST", {"title": "Spare"}, expect="BookingType")
        response, data = self.call(f"/api/book/my/types/{extra['id']}", "DELETE", expect="BookingDeleted")
        assert response.code == 200 and data == {"deleted": extra["id"]}

    def test_owner_bookings(self):
        self.setup_page()
        _, booked = self.book()
        response, data = self.call("/api/book/my/bookings", expect="BookingList")
        assert [b["id"] for b in data["bookings"]] == [booked["id"]]
        response, data = self.call(f"/api/book/my/bookings/{booked['id']}", expect="BookingHostView")
        assert data["guest"]["email"] == "bo@guest.example" and data["state"] == "confirmed"
        response, data = self.call(f"/api/book/my/bookings/{booked['id']}", user="bo")
        assert response.code == 404
        response, data = self.call(f"/api/book/my/bookings/{booked['id']}/cancel", "POST", {"reason": "Away"}, expect="BookingHostView")
        assert data["state"] == "cancelled" and data["cancelledBy"] == "host" and data["cancelReason"] == "Away"
        response, data = self.call("/api/book/my/bookings?state=nope")
        assert response.code == 400

    def test_owner_approves_and_declines_requests(self):
        _, mtype = self.setup_page()
        response, data = self.call(f"/api/book/my/types/{mtype['id']}", "PATCH", {"requireApproval": True, "version": 1}, expect="BookingType")
        assert data["requireApproval"] is True
        response, first = self.book()
        assert response.code == 202 and first["state"] == "requested" and "icsUrl" not in first
        response, second = self.book(THU_1100, email="cy@guest.example")
        assert response.code == 202

        for action in ("approve", "decline"):
            path = f"/api/book/my/bookings/{first['id']}/{action}"
            response, data = self.call(path, "POST", {}, xsrf=False)
            assert response.code == 403 and data == {"error": "xsrf_stale"}
            response, data = self.call(path, "POST", {}, user="bo")
            assert response.code == 404 and data == {"error": "not_found"}
            response, data = self.call(path, "POST", {}, user=None)
            assert response.code == 401

        response, data = self.call(f"/api/book/my/bookings/{first['id']}/approve", "POST", {}, expect="BookingHostView")
        assert response.code == 200 and data["state"] == "confirmed" and data["needsApproval"] is True
        response, data = self.call(f"/api/book/my/bookings/{second['id']}/decline", "POST", {"reason": "Busy"}, expect="BookingHostView")
        assert response.code == 200 and data["state"] == "declined" and data["cancelReason"] == "Busy"
        response, data = self.call(f"/api/book/my/bookings/{second['id']}/approve", "POST", {})
        assert response.code == 409 and data == {"error": "conflict", "detail": "not_requested"}
        response, data = self.call(f"/api/book/my/bookings/{second['id']}/decline", "POST", {"reason": 5})
        assert response.code == 400

    def test_owner_writes_need_xsrf_and_sane_bodies(self):
        response, data = self.call("/api/book/my/pages", "POST", {"title": "x"}, xsrf=False)
        assert response.code == 403 and data == {"error": "xsrf_stale"}
        response, data = self.call("/api/book/my/pages", "POST", "{nope")
        assert response.code == 400 and data == {"error": "bad_request", "detail": "invalid_json"}
        response, data = self.call("/api/book/my/pages", "POST", json.dumps({"title": "x" * 70000}))
        assert response.code == 413 and data == {"error": "too_large"}

    def test_the_plugin_assignment_gates_owners_and_their_pages(self):
        self.setup_page()
        set_assignment(self.db, PLUGIN_BOOKING, "none")
        self.db.commit()
        response, data = self.call("/api/book/my/pages")
        assert response.code == 403 and data == {"error": "forbidden", "detail": "plugin_not_allowed"}
        self.world.blocked.add("ana")
        response, data = self.call("/api/book/pages/ana", user=None)
        assert response.code == 404 and data == {"error": "not_found"}

    def test_everything_is_off_without_the_flag(self):
        self.setup_page()
        self.flags_on.clear()
        for path in ("/api/book/my/pages", "/api/book/pages/ana", "/api/book/pages/ana/types/intro/slots"):
            response, data = self.call(path, user=None)
            assert response.code == 404 and data == {"error": "disabled"}
        response = self.call("/book/ana", user=None, raw=True)
        assert response.code == 404 and b'data-view="missing"' in response.body

    # --- guests --------------------------------------------------------------------

    def test_guest_flow(self):
        self.setup_page()
        response, page = self.call("/api/book/pages/ana", user=None, expect="BookingPublicPage")
        assert response.code == 200 and [t["slug"] for t in page["types"]] == ["30min", "intro"]
        response, mtype = self.call("/api/book/pages/ana/types/intro", user=None, expect="BookingPublicType")
        assert mtype["host"] == {"name": fakes.HOST_NAME} and mtype["requireEmailConfirmation"] is False
        response, slots = self.call(
            "/api/book/pages/ana/types/intro/slots?from=2026-12-10&to=2026-12-11&tz=Europe/London", user=None, expect="BookingSlots"
        )
        assert [day["date"] for day in slots["days"]] == ["2026-12-10", "2026-12-11"] and THU_0900 in slots["days"][0]["slots"]

        response, booked = self.book()
        assert response.code == 201 and booked["state"] == "confirmed"
        response, data = self.book(email="cy@guest.example")
        assert response.code == 409 and data == {"error": "conflict", "detail": "slot_taken"}

        token = booked["manageUrl"].rsplit("/", 1)[-1]
        response, view = self.call(f"/api/book/manage/{token}", user=None, expect="BookingGuestView")
        assert view == booked
        response, data = self.call(f"/api/book/manage/{token}/slots?from=2026-12-10&to=2026-12-10&tz=UTC", user=None, expect="BookingSlots")
        assert THU_0900 in data["days"][0]["slots"]
        response, moved = self.call(f"/api/book/manage/{token}/reschedule", "POST", {"start": THU_1100}, user=None, expect="BookingGuestView")
        assert response.code == 200 and moved["start"] == THU_1100

        response = self.call(f"/api/book/manage/{token}/event.ics", user=None, raw=True)
        assert response.code == 200 and response.headers["Content-Type"].startswith("text/calendar")
        assert b"METHOD:PUBLISH" in response.body and response.headers["Cache-Control"] == "no-store"

        response, cancelled = self.call(f"/api/book/manage/{token}/cancel", "POST", {}, user=None, expect="BookingGuestView")
        assert cancelled["state"] == "cancelled" and cancelled["cancelledBy"] == "guest"

        forged = token[:-4] + ("AAAA" if not token.endswith("AAAA") else "BBBB")
        response, data = self.call(f"/api/book/manage/{forged}", user=None)
        assert response.code == 404 and data == {"error": "not_found"}
        response = self.call(f"/api/book/manage/{forged}/event.ics", user=None, raw=True)
        assert response.code == 404 and json.loads(response.body) == {"error": "not_found"}

    def test_email_confirmation_flow(self):
        self.setup_page(requireEmailConfirmation=True)
        response, held = self.book()
        assert response.code == 202 and held["state"] == "unconfirmed" and "manageUrl" not in held
        link = next(
            line.split(": ", 1)[1]
            for line in self.world.mailer.last("guest.confirm").text.splitlines()
            if line.startswith("Confirm booking: ")
        )
        token = link.rsplit("/", 1)[-1]
        response, view = self.call(f"/api/book/confirm/{token}", user=None, expect="BookingGuestView")
        assert view["state"] == "unconfirmed"
        response, view = self.call(f"/api/book/confirm/{token}", "POST", {}, user=None, expect="BookingGuestView")
        assert response.code == 200 and view["state"] == "confirmed" and view["manageUrl"]

    def test_public_writes_must_come_from_this_site(self):
        self.setup_page()
        response, data = self.book(headers={"Origin": "https://evil.example"})
        assert response.code == 403 and data == {"error": "forbidden", "detail": "bad_origin"}
        response, data = self.book(headers={"Sec-Fetch-Site": "cross-site"})
        assert response.code == 403 and data == {"error": "forbidden", "detail": "cross_site"}
        response, data = self.call(
            "/api/book/pages/ana/types/intro/bookings", "POST", {"start": THU_0900}, user=None, xsrf=False
        )
        assert response.code == 403 and data == {"error": "xsrf_stale"}
        response, data = self.book(headers={"Origin": self.get_url("").rstrip("/"), "Sec-Fetch-Site": "same-origin"})
        assert response.code == 201
        assert self.world.mailer.kinds() == ["guest.booked", "host.booked"]

    def test_rate_limits_answer_429_with_retry_after(self):
        self.setup_page()
        with mock.patch.dict(limits.LIMITS, {"slots_ip": ((2, 600),)}):
            for _ in range(2):
                response, _ = self.call("/api/book/pages/ana/types/intro/slots", user=None, headers={"X-Forwarded-For": "203.0.113.5"})
                assert response.code == 200
            response, data = self.call("/api/book/pages/ana/types/intro/slots", user=None, headers={"X-Forwarded-For": "203.0.113.5"})
            assert response.code == 429 and data["error"] == "rate_limited" and data["retryAfter"] > 0
            assert int(response.headers["Retry-After"]) >= 1
            response, _ = self.call("/api/book/pages/ana/types/intro/slots", user=None, headers={"X-Forwarded-For": "203.0.113.6"})
            assert response.code == 200

    def test_bad_guest_input(self):
        self.setup_page()
        response, data = self.call(
            "/api/book/pages/ana/types/intro/bookings",
            "POST",
            {"start": THU_0900, "name": "Bo", "email": "bo@guest.example\r\nBcc: victim@example.com", "timeZone": "UTC"},
            user=None,
        )
        assert response.code == 400 and data == {"error": "bad_request", "detail": "email: not a valid email address"}
        response, data = self.call("/api/book/pages/ana/types/intro/slots?tz=Mars/Base", user=None)
        assert response.code == 400 and data["detail"] == "tz: not a known time zone"
        response, data = self.call("/api/book/pages/nobody/types/intro", user=None)
        assert response.code == 404 and data == {"error": "not_found"}

    def test_calendar_trouble_is_503(self):
        self.setup_page()
        self.world.calendar.fail.add("free_busy")
        response, data = self.call("/api/book/pages/ana/types/intro/slots", user=None)
        assert response.code == 503 and data == {"error": "unavailable", "detail": "host_calendar_unavailable"}

    # --- the guest page shell ----------------------------------------------------------------

    def test_guest_shell(self):
        self.setup_page()
        response = self.call("/book/ana", user=None, raw=True)
        body = response.body.decode()
        assert response.code == 200 and response.headers["Content-Type"].startswith("text/html")
        assert 'data-section="booking"' in body and 'data-view="page"' in body and 'data-page="ana"' in body
        assert response.headers["Cache-Control"] == "no-store" and response.headers["Referrer-Policy"] == "no-referrer"
        assert "noindex" in response.headers["X-Robots-Tag"] and "Content-Security-Policy" in response.headers
        assert "_xsrf=" in response.headers.get("Set-Cookie", "")
        assert "<title>Talk to Ana - Aird</title>" in body and "<noscript>" in body

        response = self.call("/book/ana/intro", user=None, raw=True)
        assert response.code == 200 and b'data-view="type"' in response.body and b'data-type="intro"' in response.body
        token = "bk_abcdefgh." + "A" * 32
        response = self.call(f"/book/manage/{token}", user=None, raw=True)
        assert response.code == 200 and b'data-view="manage"' in response.body and token.encode() not in response.body
        response = self.call("/book/nobody", user=None, raw=True)
        assert response.code == 404 and b'data-view="missing"' in response.body

    def test_guest_shell_takes_the_foundations_asset_tags(self):
        self.setup_page()

        def fake(handler, entry):
            return f'<script type="module" src="/next/{entry}.js" nonce="{handler.get_csp_nonce()}"></script>'

        with mock.patch("aird.next.core.assets.public_entry_tags", fake):
            response = self.call("/book/ana", user=None, raw=True)
        assert b'<script type="module" src="/next/booking.js" nonce="' in response.body

    def test_a_link_that_does_not_work_says_so_without_the_app(self):
        """A 404 loads no script and no stylesheet: its words and look are in the page itself."""
        page, _ = self.setup_page()
        self.call(f"/api/book/my/pages/{page['id']}/types", "POST", {"title": "Hidden", "slug": "hidden", "active": False}, expect="BookingType")
        script = '<script type="module" src="/next/booking.js"></script>'
        sheet = '<link rel="stylesheet" href="/static/app/app-test.css">'
        with (
            mock.patch("aird.next.core.assets.public_entry_tags", lambda handler, entry: script),
            mock.patch("aird.next.core.assets.app_stylesheet_tag", lambda: sheet),
        ):
            mistyped = self.call("/book/nobody", user=None, raw=True)
            no_type = self.call("/book/ana/nothing", user=None, raw=True)
            type_off = self.call("/book/ana/hidden", user=None, raw=True)
            working = self.call("/book/ana/intro", user=None, raw=True)
            self.flags_on.clear()
            switched_off = self.call("/book/ana", user=None, raw=True)
        assert working.code == 200 and script.encode() in working.body
        for response in (mistyped, no_type, type_off, switched_off):
            body = response.body.decode()
            assert response.code == 404 and 'data-view="missing"' in body
            assert "<h1>This booking link doesn&#x27;t work</h1>" in body
            assert "Ask the person who sent it for a new link." in body
            assert "<style>" in body and "prefers-color-scheme:dark" in body
            assert "<script" not in body and "<noscript>" not in body and "<link" not in body
            assert response.headers["Cache-Control"] == "no-store" and "noindex" in response.headers["X-Robots-Tag"]
            assert "Content-Security-Policy" in response.headers
