"""HTTP for the Planner (docs/planner-api.md §6). Every route needs the ``planner`` flag, the ``lists`` plugin,
and the Planner shown to the caller (``planner_preview``).

``GET  /api/next/planner/tasks``            My tasks (:mod:`aird.next.planner.tasks`).
``POST /api/next/planner/tasks/<itemId>``   ``{done?, status?, dueAt?, dueDate?, take?, drop?, finish?}``: a quick
                                            change through the same store path and checks as
                                            ``/api/next/lists/set``; answers the line.
``GET|PUT /api/next/planner/filters``       ``{filters: [{id, name, query}]}``.
``GET|PUT /api/next/planner/settings``      ``{digestTime, digestEmail, zone}`` (GET: ``zone`` null until saved).
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.planner import FLAG, store

logger = logging.getLogger(__name__)

PLUGIN = "lists"
#: What a quick change may hold.
CHANGE_KEYS = frozenset({"done", "status", "dueAt", "dueDate", "take", "drop", "finish"})


def _conn() -> sqlite3.Connection:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


class _PlannerHandler(NextJsonHandler):
    flag = FLAG
    plugin = PLUGIN

    def prepare(self) -> None:
        super().prepare()
        from aird.next import planner

        if self.current_user and not planner.preview_allows(self.db_conn, self.username):
            # Not shown to this person yet (planner_preview).
            raise ApiError(404, "disabled")


class TasksHandler(_PlannerHandler):
    def get(self) -> None:
        from aird.next.planner import tasks

        args = {name: self.get_query_argument(name, "") for name in ("scope", "from", "to", "zone", "includeDone", "cursor", "limit")}
        conn = _conn()
        try:
            try:
                reply = tasks.query(conn, self.username, args)
            except tasks.BadQuery as bad:
                raise ApiError(400, "bad_request", bad.detail) from None
        finally:
            conn.close()
        self.send_json(reply)


_CODES = {"bad_status", "bad_priority", "bad_repeat", "bad_date", "bad_dependency", "repeat_needs_due"}


def change(conn: sqlite3.Connection, main: sqlite3.Connection | None, username: str, item_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """One quick change through :func:`aird.next.lists.store.set_` (and its live updates); the line as it is now."""
    from aird.next.lists import live, records
    from aird.next.lists import store as lists_store

    unknown = set(body) - CHANGE_KEYS
    if unknown:
        raise ApiError(400, "bad_request", ",".join(sorted(unknown)))
    if not lists_store.ID_RE.match(item_id or ""):
        raise ApiError(404, "not_found", "item")
    found = conn.execute("SELECT list_id FROM list_items WHERE id = ?", (item_id,)).fetchone()
    row = records.list_row(conn, str(found[0])) if found is not None else None
    if not records.may_view(conn, row, username):
        raise ApiError(404, "not_found", "item")
    list_id = str(found[0])
    ctx = lists_store.Ctx(conn=conn, main=main, username=username)
    try:
        reply = lists_store.set_(ctx, records.TYPE_ITEM, list_id, None, {item_id: dict(body)}, None)
    except lists_store.StoreError as exc:
        raise ApiError(exc.status, exc.code, exc.detail) from None
    refused = (reply.get("notUpdated") or {}).get(item_id)
    if refused:
        kind = str(refused.get("type") or "")
        description = str(refused.get("description") or "")
        if kind == "forbidden":
            raise ApiError(403, "not_allowed", description)
        if kind == "notFound":
            raise ApiError(404, "not_found", "item")
        code = description if description in _CODES else "invalid"
        raise ApiError(422, code, ",".join(refused.get("properties") or []))
    try:
        live.announce(ctx)
    except Exception:  # noqa: BLE001
        logger.exception("planner: live update failed")
    record = (reply.get("updated") or {}).get(item_id)
    if record is None:
        record = next((item for item in records.items(conn, list_id) if item["id"] == item_id), None)
    if record is None:
        raise ApiError(404, "not_found", "item")
    return record


class TaskHandler(_PlannerHandler):
    def post(self, item_id: str) -> None:
        body = self.json_body()
        conn = _conn()
        try:
            record = change(conn, self.db_conn, self.username, item_id, body)
        finally:
            conn.close()
        self.send_json(record)


class FiltersHandler(_PlannerHandler):
    def get(self) -> None:
        conn = _conn()
        try:
            self.send_json({"filters": store.filters(conn, self.username)})
        finally:
            conn.close()

    def put(self) -> None:
        body = self.json_body()
        conn = _conn()
        try:
            try:
                saved = store.put_filters(conn, self.username, body.get("filters"))
            except store.Invalid as bad:
                raise ApiError(413 if bad.code in ("too_large",) else 422, bad.code, bad.detail) from None
        finally:
            conn.close()
        self.send_json({"filters": saved})


class SettingsHandler(_PlannerHandler):
    def get(self) -> None:
        conn = _conn()
        try:
            self.send_json({**store.settings(conn, self.username), "zone": store.saved_zone(conn, self.username)})
        finally:
            conn.close()

    def put(self) -> None:
        body = self.json_body()
        conn = _conn()
        try:
            try:
                saved = store.put_settings(conn, self.username, body)
            except store.Invalid as bad:
                raise ApiError(400 if bad.code == "bad_request" else 422, bad.code, bad.detail) from None
        finally:
            conn.close()
        self.send_json(saved)


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/planner/tasks", TasksHandler),
        (r"/api/next/planner/tasks/([A-Za-z0-9_-]{1,64})", TaskHandler),
        (r"/api/next/planner/filters", FiltersHandler),
        (r"/api/next/planner/settings", SettingsHandler),
    ]
