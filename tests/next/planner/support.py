"""The Planner over HTTP: Lists' and the Planner's routes, the ``planner`` flag on, a pinned clock, alerts recorded."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from typing import Any
from unittest import mock

import tornado.web

import aird.constants as constants
from tests.next.lists.support import ListsHttpTest, _TestAuth

#: Tuesday 22 December 2026, 10:00 UTC.
NOW = datetime(2026, 12, 22, 10, 0, tzinfo=timezone.utc)


class PlannerHttpTest(ListsHttpTest):
    """``self.flags_on`` has ``lists`` and ``planner``; ``self.calendar`` lists the line ids the calendar hook saw."""

    now = NOW

    def setUp(self):
        super().setUp()
        self.flags_on = {"lists", "planner"}
        #: Line ids aird.mail.bridge.on_task was called for (builder B writes its body).
        self.calendar: list[str] = []
        #: Socket/push deliveries of Notifications (aird.notifications.engine.deliver).
        self.delivered: list[dict[str, Any]] = []

        def on_task(_conn, item_id, *, actor="", e2e=False):
            self.calendar.append(item_id)

        def deliver(**fields):
            self.delivered.append(fields)
            return "id"

        for patcher in (
            mock.patch("aird.mail.bridge.on_task", on_task),
            mock.patch("aird.next.lists.tasks._now", lambda: self.now),
            mock.patch("aird.notifications.engine.deliver", deliver),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def get_app(self):
        from aird.next.lists import routes as list_routes
        from aird.next.planner import routes as planner_routes

        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in [*list_routes(), *planner_routes()]]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    # --- helpers

    def conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(constants.DB_PATH)
        conn.row_factory = sqlite3.Row
        self.addCleanup(conn.close)
        return conn

    def item(self, list_id: str, item_id: str, *, user: str = "ana") -> dict[str, Any]:
        return next(item for item in self.items(list_id, user=user) if item["id"] == item_id)

    def change(self, list_id: str, item_id: str, *, user: str = "ana", **patch: Any) -> dict[str, Any]:
        """Update one line; the answer's record (or the SetError, under ``error``)."""
        data = self.update_item(list_id, item_id, user=user, **patch)
        if item_id in data["notUpdated"]:
            return {"error": data["notUpdated"][item_id]}
        return data["updated"][item_id]

    def task(self, title: str = "Plans", *texts: str, user: str = "ana", **props: Any) -> tuple[str, list[str]]:
        """A private list (unless *props* say otherwise) with checkbox lines; its id and the lines' ids."""
        made = self.make_list(title, user=user, **{"visibility": "private", **props})
        ids = [item["id"] for item in self.add_items(made["id"], *(texts or ("Book tickets",)), user=user)]
        return made["id"], ids

    def feed(self, user: str) -> list[dict[str, Any]]:
        from aird.next.notifications import store

        return store.page(self.conn(), user)["items"]

    def kinds(self, user: str) -> list[str]:
        return [item["kind"] for item in self.feed(user)]

    def delete(self, path: str, *, user: str = "ana") -> tuple[int, Any]:
        """``DELETE`` without a body (``self.call`` sends one with every write)."""
        import json

        from tests.next.lists.support import XSRF

        headers = {"Accept": "application/json", "X-Test-User": user, "Cookie": f"_xsrf={XSRF}", "X-XSRFToken": XSRF}
        response = self.fetch(path, method="DELETE", headers=headers, raise_error=False)
        return response.code, (json.loads(response.body) if response.body else None)

    def planner(self, path: str, method: str = "GET", body: Any = None, *, user: str = "ana", expect: int = 200) -> Any:
        code, data = self.call(f"/api/next/planner/{path}", method, body, user=user)
        assert code == expect, (code, data)
        return data


class PlannerE2EETest(PlannerHttpTest):
    """``e2ee`` on too; ana and ben have turned encryption on. ``self.e2e_list()`` makes an end-to-end list with one sealed line."""

    def setUp(self):
        super().setUp()
        self.flags_on = {"lists", "planner", "e2ee"}
        from aird.next.keys.schema import ensure_schema

        conn = sqlite3.connect(constants.DB_PATH)
        ensure_schema(conn)
        for name in ("ana", "ben"):
            conn.execute("INSERT INTO e2e_accounts (username, state, keyring_json, created_at, updated_at) VALUES (?, 'on', '{}', 1, 1)", (name,))
        conn.commit()
        conn.close()

    def e2e_list(self, **line: Any) -> tuple[str, str]:
        from tests.next.lists.test_e2ee import sealed

        code, data = self.call("/api/next/lists/e2ee/claim", "POST", {})
        assert code == 200, data
        list_id = data["id"]
        conn = self.conn()
        conn.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) VALUES (?, 'list', ?, 'e2e', 1, 1, 1, 1)",
            (f"list:{list_id}", list_id),
        )
        conn.commit()
        made = self.engine("set", type="List", account="me", create={"new": {"id": list_id, "title": sealed(), "visibility": "private", "participants": ["ben"]}})
        assert not made["notCreated"], made
        lines = self.engine("set", type="ListItem", account=list_id, create={"line-000001": {"text": sealed(), "order": "a0", **line}})
        assert not lines["notCreated"], lines
        return list_id, lines["created"]["line-000001"]["id"]
