"""Lists over HTTP: a fresh Aird database with a few people, Lists' routes, live updates recorded."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
import time
from typing import Any
from unittest import mock

import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags

XSRF = "0123456789abcdef0123456789abcdef"
#: Seeded people; "Dee" checks that names keep their stored case.
PEOPLE = ("ana", "ben", "cleo", "Dee")


def prepare_database(path: str) -> None:
    """Aird's tables, the collab tables and Lists' own, plus :data:`PEOPLE`."""
    from aird.db import init_db
    from aird.next import lists
    from aird.plugins.collab.schema import ensure_collab_schema

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        ensure_collab_schema(conn)
        lists.ensure_schema(conn)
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


def now_ms() -> int:
    return int(time.time() * 1000)


class ListsHttpTest(tornado.testing.AsyncHTTPTestCase):
    """Base class: ``self.engine(call, user=…, **body)`` calls ``/api/next/lists/<call>``."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-lists-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        path = os.path.join(self.tmp, "aird.sqlite3")
        prepare_database(path)
        self.flags_on = {"lists"}
        #: (username, topic, changed, accountId) of every live_state sent.
        self.published: list[tuple[str, str, dict[str, str], str | None]] = []
        #: (kind, id) of every old-style collab_update fan-out.
        self.fanned: list[tuple[str, str]] = []
        #: Whether each fan-out asked notify_changed to publish the new topics too.
        self.fanned_new_topics: list[bool] = []

        def fan(_conn, kind, artifact_id, *, new_topics=True):
            self.fanned.append((kind, artifact_id))
            self.fanned_new_topics.append(new_topics)

        def publish(username, topic, changed, *, account_id=None):
            self.published.append((username, topic, dict(changed), account_id))
            return True

        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.next.live.publish_state", publish),
            mock.patch("aird.plugins.collab.live.notify_changed", fan),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        from aird.next.lists import routes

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
        code, data = self.call(f"/api/next/lists/{call}", "POST", body, user=user)
        assert code == expect, (code, data)
        return data

    # --- quick writes --------------------------------------------------------------

    def make_list(self, title: str = "Groceries", *, user: str = "ana", **props: Any) -> dict[str, Any]:
        data = self.engine("set", user=user, type="List", account="me", create={"new": {"title": title, **props}})
        assert not data["notCreated"], data["notCreated"]
        return data["created"]["new"]

    def add_items(self, list_id: str, *texts: str, user: str = "ana", **props: Any) -> list[dict[str, Any]]:
        create = {}
        for index, text in enumerate(texts):
            create[f"item-{list_id[:6]}-{index:04d}"] = {"text": text, "order": f"a{index:04d}", **props}
        data = self.engine("set", user=user, type="ListItem", account=list_id, create=create)
        assert not data["notCreated"], data["notCreated"]
        return [data["created"][key] for key in create]

    def items(self, list_id: str, *, user: str = "ana") -> list[dict[str, Any]]:
        return self.engine("get", user=user, type="ListItem", account=list_id, ids=None)["list"]

    def update_item(self, list_id: str, item_id: str, *, user: str = "ana", sent_at: int | None = None, **patch: Any) -> dict[str, Any]:
        body: dict[str, Any] = {"type": "ListItem", "account": list_id, "update": {item_id: patch}}
        if sent_at is not None:
            body["sentAt"] = sent_at
        return self.engine("set", user=user, **body)
