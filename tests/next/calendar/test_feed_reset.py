"""``POST /api/next/calendar/feed/reset``: a new private feed link, the old one 404s (docs/planner-api.md §5)."""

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
from aird.db.config import save_json_server_config
from aird.handlers.mail_handlers import CalendarFeedHandler
from aird.mail import store
from aird.next import flags
from aird.next.calendar import routes
from tests.next.calendar.fakes import prepare_database

XSRF = "0123456789abcdef0123456789abcdef"


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class FeedResetTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-feed-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.path = os.path.join(self.tmp, "aird.sqlite3")
        prepare_database(self.path)
        self.flags_on = {"planner"}
        for patcher in (
            mock.patch.object(constants, "DB_PATH", self.path),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.services.email_service.public_base_url", lambda: "https://aird.example.com"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {}), *rest) for pattern, handler, *rest in routes()]
        table.append((r"/calendar/feed/([A-Za-z0-9_-]+)\.ics", CalendarFeedHandler))
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def reset(self, user: str | None = "ana"):
        headers = {"Cookie": f"_xsrf={XSRF}", "X-XSRFToken": XSRF, "Accept": "application/json"}
        if user:
            headers["X-Test-User"] = user
        response = self.fetch("/api/next/calendar/feed/reset", method="POST", body="{}", headers=headers, raise_error=False)
        return response.code, json.loads(response.body) if response.body else None

    def feed(self, url: str) -> int:
        return self.fetch(url.replace("https://aird.example.com", ""), raise_error=False).code

    def test_reset_makes_a_new_link_and_the_old_one_404s(self):
        old = f"https://aird.example.com/calendar/feed/{store.ensure_feed_token(self.db, 'ana')}.ics"
        assert self.feed(old) == 200
        code, data = self.reset()
        assert code == 200 and data["url"] != old
        assert data["url"].startswith("https://aird.example.com/calendar/feed/") and data["url"].endswith(".ics")
        assert data["webcalUrl"] == data["url"].replace("https://", "webcal://", 1)
        assert self.feed(old) == 404 and self.feed(data["url"]) == 200
        # The settings page shows the new one.
        assert store.ensure_feed_token(self.db, "ana") in data["url"]

    def test_only_with_the_planner_for_that_person(self):
        assert self.reset(user=None)[0] == 401
        self.flags_on = set()
        assert self.reset()[1]["error"] == "disabled"
        self.flags_on = {"planner"}
        save_json_server_config(self.db, "planner_preview", {"people": ["ben"]})
        assert self.reset()[1]["error"] == "disabled"
        assert self.reset(user="ben")[0] == 200
