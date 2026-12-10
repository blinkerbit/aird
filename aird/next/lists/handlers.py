"""HTTP for the new web app's Lists: the engine's calls, list previews.

Engine calls (POST, JSON, XSRF header; ``lists`` flag and plugin):

``/api/next/lists/get``          ``{type, account, ids|null, properties?}``
``/api/next/lists/query``        ``{type, account, position?, limit?, withRecords?, properties?}``
``/api/next/lists/changes``      ``{type, account, sinceState}``
``/api/next/lists/queryChanges`` ``{type, account, sinceQueryState}``
``/api/next/lists/set``          ``{type, account, create?, update?, destroy?, sentAt?}``
``/api/next/lists/nudge``        ``{ids}``: lists changed outside the engine (the old
                                 page's unsent edits, sent on the first visit); their
                                 current states come back as live frames to the caller,
                                 and the engine fetches what changed.

Types and accounts are described in :mod:`aird.next.lists.store`. ``changes``
and ``queryChanges`` answer ``{"cannotCalculateChanges": true}`` when the
state is unknown; the engine then reloads.

``GET /api/next/lists/search?q=<text>[&limit=20]``: ``{hits: [{kind: list|item,
listId, itemId, title, listTitle, updatedAt}]}`` for the app-wide search.

``GET /api/next/lists/find?item=<itemId>``: ``{listId, itemId}`` for an item in a
list the reader may open (404 otherwise).

``GET /api/next/lists/<id>/preview[?item=<itemId>]``: what the list preview
page shows (title, the first 40 items, a link to open the list).
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.lists import FLAG, PLUGIN, live, records, store

logger = logging.getLogger(__name__)


def _conn() -> sqlite3.Connection:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


class _ListsHandler(NextJsonHandler):
    flag = FLAG
    plugin = PLUGIN
    max_body_bytes = 2 * 1024 * 1024

    def run(self, work: Callable[[store.Ctx], Any], *, publish: bool = False) -> None:
        conn = _conn()
        try:
            ctx = store.Ctx(conn=conn, main=self.db_conn, username=self.username)
            try:
                reply = work(ctx)
            except store.StoreError as exc:
                raise ApiError(exc.status, exc.code, exc.detail) from None
            if publish:
                try:
                    live.announce(ctx)
                except Exception:
                    logger.exception("lists: live update failed")
            self.send_json(reply)
        finally:
            conn.close()

    def _args(self) -> tuple[dict[str, Any], str, str]:
        body = self.json_body()
        type_ = str(body.get("type") or "")
        account = str(body.get("account") or "")
        return body, type_, account


class GetHandler(_ListsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(lambda ctx: store.get(ctx, type_, account, body.get("ids"), body.get("properties")))


class QueryHandler(_ListsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(
            lambda ctx: store.query(
                ctx,
                type_,
                account,
                position=_int(body.get("position"), 0),
                limit=_int(body.get("limit"), 500),
                with_records=bool(body.get("withRecords")),
                properties=body.get("properties"),
            )
        )


class ChangesHandler(_ListsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(lambda ctx: store.changes(ctx, type_, account, str(body.get("sinceState") or "")))


class QueryChangesHandler(_ListsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(lambda ctx: store.query_changes(ctx, type_, account, str(body.get("sinceQueryState") or "")))


class SetHandler(_ListsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(
            lambda ctx: store.set_(
                ctx, type_, account, body.get("create"), body.get("update"), body.get("destroy"), body.get("sentAt")
            ),
            publish=True,
        )


class NudgeHandler(_ListsHandler):
    """Lists changed outside the engine (the old page's edits, sent on the first visit): send the caller their states."""

    def post(self) -> None:
        ids = self.json_body().get("ids")
        if not isinstance(ids, list) or not ids:
            raise ApiError(400, "bad_request", "ids")
        wanted = [str(list_id) for list_id in ids[:50]]
        self.run(lambda ctx: {"nudged": live.nudge(ctx, wanted)})


class SearchHandler(_ListsHandler):
    """Lists and lines containing ``q`` (the app-wide search)."""

    def get(self) -> None:
        text = self.get_query_argument("q", "")[:200]
        limit = _int(self.get_query_argument("limit", "20"), 20)
        self.run(lambda ctx: {"hits": store.search(ctx, text, limit)})


class FindHandler(_ListsHandler):
    """Which list an item is in (links such as ``/lists?note=<itemId>`` name only the item)."""

    def get(self) -> None:
        item_id = self.get_query_argument("item", "")
        if not store.ID_RE.match(item_id):
            raise ApiError(400, "bad_request", "item")

        def find(ctx: store.Ctx) -> dict[str, str]:
            row = ctx.conn.execute("SELECT list_id FROM list_items WHERE id = ?", (item_id,)).fetchone()
            list_row = records.list_row(ctx.conn, str(row["list_id"])) if row is not None else None
            if not records.may_view(ctx.conn, list_row, ctx.username):
                raise store.StoreError(404, "not_found", "item")
            return {"listId": str(row["list_id"]), "itemId": item_id}

        self.run(find)


class PreviewHandler(_ListsHandler):
    """What ``/lists/<id>/preview`` shows: only to people who may open the list."""

    def get(self, list_id: str) -> None:
        item = self.get_query_argument("item", "")
        conn = _conn()
        try:
            from aird.plugins.collab import lists_db

            found = lists_db.list_preview(conn, list_id, self.username, item)
        finally:
            conn.close()
        if not found:
            raise ApiError(404, "not_found", "list")
        self.send_json(
            {
                "title": str(found.get("title") or ""),
                "openPath": str(found.get("open_path") or f"/lists?id={list_id}"),
                "items": [
                    {
                        "text": str(row.get("text") or ""),
                        "kind": str(row.get("kind") or "checkbox"),
                        "done": bool(row.get("done")),
                        "depth": int(row.get("depth") or 0),
                    }
                    for row in found.get("items") or []
                ],
                "more": int(found.get("more") or 0),
            }
        )


def _int(value: Any, default: int) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/lists/get", GetHandler),
        (r"/api/next/lists/query", QueryHandler),
        (r"/api/next/lists/changes", ChangesHandler),
        (r"/api/next/lists/queryChanges", QueryChangesHandler),
        (r"/api/next/lists/set", SetHandler),
        (r"/api/next/lists/nudge", NudgeHandler),
        (r"/api/next/lists/find", FindHandler),
        (r"/api/next/lists/search", SearchHandler),
        (r"/api/next/lists/([A-Za-z0-9_-]{1,64})/preview", PreviewHandler),
    ]
