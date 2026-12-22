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

Comments on lines (``planner`` flag; :mod:`aird.next.lists.comments`):
``GET|POST /api/next/lists/<listId>/items/<itemId>/comments``,
``PATCH|DELETE /api/next/lists/<listId>/comments/<id>``.

Who changed what (see docs/blinks-notifications-api.md):
``GET /api/next/lists/activity?list=<id>``, ``POST /api/next/lists/seen
{listId}``, ``GET /api/next/lists/unread``.

End-to-end lists (``e2ee`` flag; :mod:`aird.next.lists.e2ee`): ``search``
leaves them out (the device searches them), ``preview`` answers 409 ``e2e``
(the page opens the list in the app instead), and the old Android app
(``AirdAndroid`` without ``e2ee/1``) gets ``"e2e": "required-app-update"`` on
their records. The claim and migration routes are in
:mod:`aird.next.lists.e2ee_handlers`.
"""

from __future__ import annotations

import logging
import re
import sqlite3
from collections.abc import Callable
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.lists import FLAG, PLUGIN, e2ee, live, records, store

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

    def run(self, work: Callable[[store.Ctx], Any], *, publish: bool = False, records_of: tuple[str, str] | None = None) -> None:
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
            if records_of is not None and e2ee.on() and e2ee.old_android(self.request.headers.get("User-Agent")):
                reply = _for_old_android(conn, reply, *records_of)
            self.send_json(reply)
        finally:
            conn.close()

    def _args(self) -> tuple[dict[str, Any], str, str]:
        body = self.json_body()
        type_ = str(body.get("type") or "")
        account = str(body.get("account") or "")
        return body, type_, account


def _for_old_android(conn: sqlite3.Connection, reply: Any, type_: str, account: str) -> Any:
    """The old Android app can't open sealed values: end-to-end records say ``"e2e": "required-app-update"``."""
    if type_ == records.TYPE_ITEM:
        if e2ee.is_e2e(conn, account):
            return e2ee.mark_old_android(reply, set(), all_records=True)
        return reply
    if type_ == records.TYPE_LIST:
        found: set[str] = set()
        for group in (reply.get("list"), (reply.get("records") or {}).get("list") if isinstance(reply.get("records"), dict) else None):
            for record in group or []:
                if isinstance(record, dict) and record.get("e2e") is True:
                    found.add(str(record.get("id") or ""))
        for name in ("created", "updated"):
            for record in (reply.get(name) or {}).values() if isinstance(reply.get(name), dict) else []:
                if isinstance(record, dict) and record.get("e2e") is True:
                    found.add(str(record.get("id") or ""))
        return e2ee.mark_old_android(reply, found)
    return reply


class GetHandler(_ListsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(lambda ctx: store.get(ctx, type_, account, body.get("ids"), body.get("properties")), records_of=(type_, account))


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
            ),
            records_of=(type_, account),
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
            records_of=(type_, account),
        )


class NudgeHandler(_ListsHandler):
    """Lists changed outside the engine (the old page's edits, sent on the first visit): send the caller their states."""

    def post(self) -> None:
        ids = self.json_body().get("ids")
        if not isinstance(ids, list) or not ids:
            raise ApiError(400, "bad_request", "ids")
        wanted = [str(list_id) for list_id in ids[:50]]

        def nudged(ctx: store.Ctx) -> dict[str, list[str]]:
            sent = live.nudge(ctx, wanted)
            # Shared into a chat (or changed elsewhere): who holds an end-to-end list's key follows.
            for list_id in e2ee.e2e_ids(ctx.conn, sent):
                e2ee.changed(ctx.conn, list_id)
            return {"nudged": sent}

        self.run(nudged)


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
        if found.get("e2e"):
            # Sealed: only the app (with the keys) can show it; preview.render_page sends people there.
            raise ApiError(409, "e2e", str(found.get("open_path") or f"/lists?id={list_id}"))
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


_LIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _readable(ctx: store.Ctx, list_id: str) -> None:
    if not _LIST_ID_RE.match(list_id or ""):
        raise store.StoreError(400, "bad_request", "list")
    row = records.list_row(ctx.conn, list_id)
    if row is None or not records.may_view(ctx.conn, row, ctx.username):
        raise store.StoreError(404, "not_found")


class ActivityHandler(_ListsHandler):
    """``GET /api/next/lists/activity?list=<id>``: who changed what, and what is new for you."""

    def get(self) -> None:
        from aird.plugins.collab import list_activity

        list_id = self.get_query_argument("list", "")

        def work(ctx: store.Ctx) -> Any:
            _readable(ctx, list_id)
            return list_activity.activity(ctx.conn, list_id, ctx.username)

        self.run(work)


class SeenHandler(_ListsHandler):
    """``POST /api/next/lists/seen {listId}``: you have looked at the list now."""

    def post(self) -> None:
        from aird.next.notifications import live as notify_live
        from aird.next.notifications import store as notifications
        from aird.plugins.collab import list_activity

        list_id = str(self.json_body().get("listId") or "")

        def work(ctx: store.Ctx) -> Any:
            _readable(ctx, list_id)
            seen = list_activity.mark_seen(ctx.conn, list_id, ctx.username)
            notifications.mark_read(ctx.conn, ctx.username, group=f"list:{list_id}")
            notify_live.lists_changed(ctx.username)
            return {"seenAt": seen, "unread": {"total": list_activity.unread(ctx.conn, ctx.username)["total"]}}

        self.run(work)


class UnreadHandler(_ListsHandler):
    """``GET /api/next/lists/unread``: ``{total, lists: [{id, count}]}``."""

    def get(self) -> None:
        from aird.plugins.collab import list_activity

        self.run(lambda ctx: list_activity.unread(ctx.conn, ctx.username))


class CommentsHandler(_ListsHandler):
    """``GET|POST /api/next/lists/<listId>/items/<itemId>/comments`` (see :mod:`aird.next.lists.comments`)."""

    def get(self, list_id: str, item_id: str) -> None:
        from aird.next.lists import comments

        conn = _conn()
        try:
            self.send_json(comments.list_comments(conn, list_id, item_id, self.username))
        finally:
            conn.close()

    def post(self, list_id: str, item_id: str) -> None:
        from aird.next.lists import comments

        body = self.json_body()
        conn = _conn()
        try:
            made = comments.add(conn, list_id, item_id, self.username, body)
            comments.announce(conn, self.username, list_id, item_id)
            self.send_json(made)
        finally:
            conn.close()


class CommentHandler(_ListsHandler):
    """``PATCH|DELETE /api/next/lists/<listId>/comments/<id>``."""

    def patch(self, list_id: str, comment_id: str) -> None:
        from aird.next.lists import comments

        body = self.json_body()
        conn = _conn()
        try:
            changed = comments.edit(conn, list_id, comment_id, self.username, body)
            row = conn.execute("SELECT item_id FROM list_item_comments WHERE id = ?", (comment_id,)).fetchone()
            if row is not None:
                comments.announce(conn, self.username, list_id, str(row[0]))
            self.send_json(changed)
        finally:
            conn.close()

    def delete(self, list_id: str, comment_id: str) -> None:
        from aird.next.lists import comments

        conn = _conn()
        try:
            item_id = comments.remove(conn, list_id, comment_id, self.username)
            comments.announce(conn, self.username, list_id, item_id)
            self.send_json({"deleted": comment_id})
        finally:
            conn.close()


def routes() -> list[tuple[str, type]]:
    from aird.next.lists import e2ee_handlers

    return [
        *e2ee_handlers.routes(),
        (r"/api/next/lists/([A-Za-z0-9_-]{1,64})/items/([A-Za-z0-9_-]{1,64})/comments", CommentsHandler),
        (r"/api/next/lists/([A-Za-z0-9_-]{1,64})/comments/([A-Za-z0-9_-]{1,64})", CommentHandler),
        (r"/api/next/lists/activity", ActivityHandler),
        (r"/api/next/lists/seen", SeenHandler),
        (r"/api/next/lists/unread", UnreadHandler),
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
