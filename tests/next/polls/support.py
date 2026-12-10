"""Polls over HTTP: a fresh Aird database with a few people, Polls' routes, live updates and notifications recorded."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
from typing import Any
from unittest import mock

import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags

XSRF = "0123456789abcdef0123456789abcdef"
PEOPLE = ("ana", "ben", "cleo", "Dee")


def prepare_database(path: str) -> None:
    """Aird's tables, the collab tables and Polls' own, plus :data:`PEOPLE`."""
    from aird.db import init_db
    from aird.next import polls
    from aird.plugins.collab.schema import ensure_collab_schema

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        ensure_collab_schema(conn)
        polls.ensure_schema(conn)
        for name in PEOPLE:
            conn.execute(
                "INSERT INTO users (username, password_hash, role, created_at, active) VALUES (?,?,?,?,1)",
                (name, "-", "user", "2026-01-01T00:00:00+00:00"),
            )
        conn.commit()
    finally:
        conn.close()


class _TestAuth:
    """Signed in as the X-Test-User header."""

    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class PollsHttpTest(tornado.testing.AsyncHTTPTestCase):
    """Base class: ``self.engine(call, user=…, **body)`` calls ``/api/next/polls/<call>``."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-polls-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        path = os.path.join(self.tmp, "aird.sqlite3")
        prepare_database(path)
        self.flags_on = {"polls"}
        #: (username, topic, changed, accountId) of every live_state sent.
        self.published: list[tuple[str, str, dict[str, str], str | None]] = []
        #: (kind, id, poll still there) of every old-style collab_update fan-out.
        self.fanned: list[tuple[str, str, bool]] = []
        #: Whether each fan-out asked notify_changed to publish the new topics too.
        self.fanned_new_topics: list[bool] = []
        #: (poll id, actor, preview, recipients) of every chat notification.
        self.told: list[tuple[str, str, str, set[str]]] = []

        def publish(username, topic, changed, *, account_id=None):
            self.published.append((username, topic, dict(changed), account_id))
            return True

        def fan(conn, kind, artifact_id, *, new_topics=True):
            there = conn.execute("SELECT 1 FROM polls WHERE id = ?", (artifact_id,)).fetchone() is not None
            self.fanned.append((kind, artifact_id, there))
            self.fanned_new_topics.append(new_topics)

        def tell(_conn, *, kind, artifact_id, actor, preview, recipients=None):
            self.told.append((artifact_id, actor, preview, set(recipients or ())))

        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.next.live.publish_state", publish),
            mock.patch("aird.plugins.collab.live.notify_changed", fan),
            mock.patch("aird.plugins.collab.live.notify_event", tell),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        from aird.next.polls import routes

        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def call(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana") -> tuple[int, Any]:
        headers = {"Accept": "application/json"}
        if user:
            headers["X-Test-User"] = user
        if method != "GET":
            headers["Cookie"] = f"_xsrf={XSRF}"
            headers["X-XSRFToken"] = XSRF
            body = json.dumps(body if body is not None else {})
        response = self.fetch(path, method=method, body=body, headers=headers, follow_redirects=False, raise_error=False)
        return response.code, (json.loads(response.body) if response.body else None)

    def engine(self, call: str, *, user: str | None = "ana", expect: int = 200, **body: Any) -> Any:
        body.setdefault("type", "Poll")
        body.setdefault("account", "me")
        code, data = self.call(f"/api/next/polls/{call}", "POST", body, user=user)
        assert code == expect, (code, data)
        return data

    def make_poll(self, question: str = "Where to eat?", options: Any = ("Dosa", "Pizza", "Thali"), *, user: str = "ana", **props: Any) -> dict[str, Any]:
        data = self.engine("set", user=user, create={"new": {"question": question, "options": list(options), **props}})
        assert not data["notCreated"], data["notCreated"]
        return data["created"]["new"]

    def poll(self, poll_id: str, *, user: str = "ana") -> dict[str, Any] | None:
        found = self.engine("get", user=user, ids=[poll_id])["list"]
        return found[0] if found else None

    def update(self, poll_id: str, *, user: str = "ana", **patch: Any) -> dict[str, Any]:
        return self.engine("set", user=user, update={poll_id: patch})

    def vote(self, poll_id: str, *picks: str, user: str = "ana") -> dict[str, Any]:
        return self.update(poll_id, user=user, myVotes=list(picks))

    def ids(self, *, user: str = "ana") -> list[str]:
        return self.engine("query", user=user)["ids"]
