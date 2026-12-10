"""HTTP for the new web app's Polls.

Engine calls (POST, JSON, XSRF header; ``polls`` flag and plugin), one type
``Poll`` in account ``me`` (see :mod:`aird.next.polls.store`):

``/api/next/polls/get``          ``{type, account, ids|null, properties?}``
``/api/next/polls/query``        ``{type, account, position?, limit?, withRecords?, properties?}``
``/api/next/polls/changes``      ``{type, account, sinceState}``
``/api/next/polls/queryChanges`` ``{type, account, sinceQueryState}``
``/api/next/polls/set``          ``{type, account, create?, update?, destroy?}``
``/api/next/polls/nudge``        ``{}``: polls changed elsewhere (the old page and chat
                                 still send only ``collab_update``); a new state comes
                                 back as a live frame and the engine fetches what changed.

``changes`` and ``queryChanges`` answer ``{"cannotCalculateChanges": true}``
for an unknown state; the engine then reloads.

``GET /api/next/polls/search?q=<text>[&limit=20]``: ``{hits: [{id, question,
slug, organizer, closesAt, updatedAt}]}`` for the app-wide search.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.polls import FLAG, PLUGIN, live, store

logger = logging.getLogger(__name__)


def _conn() -> sqlite3.Connection:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


def _int(value: Any, default: int) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


class _PollsHandler(NextJsonHandler):
    flag = FLAG
    plugin = PLUGIN
    max_body_bytes = 512 * 1024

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
                    logger.exception("polls: live update failed")
            self.send_json(reply)
        finally:
            conn.close()

    def _args(self) -> tuple[dict[str, Any], str, str]:
        body = self.json_body()
        return body, str(body.get("type") or ""), str(body.get("account") or "")


class GetHandler(_PollsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(lambda ctx: store.get(ctx, type_, account, body.get("ids"), body.get("properties")))


class QueryHandler(_PollsHandler):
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


class ChangesHandler(_PollsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(lambda ctx: store.changes(ctx, type_, account, str(body.get("sinceState") or "")))


class QueryChangesHandler(_PollsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(lambda ctx: store.query_changes(ctx, type_, account, str(body.get("sinceQueryState") or "")))


class SetHandler(_PollsHandler):
    def post(self) -> None:
        body, type_, account = self._args()
        self.run(
            lambda ctx: store.set_(ctx, type_, account, body.get("create"), body.get("update"), body.get("destroy")),
            publish=True,
        )


class NudgeHandler(_PollsHandler):
    """The page heard that polls changed elsewhere (the old ``collab_update``): send it a new state."""

    def post(self) -> None:
        self.json_body()
        self.run(lambda ctx: (live.nudge(ctx), {"nudged": True})[1])


class SearchHandler(_PollsHandler):
    """Polls whose question, short name or an option contains ``q`` (the app-wide search)."""

    def get(self) -> None:
        text = self.get_query_argument("q", "")[:200]
        limit = _int(self.get_query_argument("limit", "20"), 20)
        self.run(lambda ctx: {"hits": store.search(ctx, text, limit)})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/polls/get", GetHandler),
        (r"/api/next/polls/query", QueryHandler),
        (r"/api/next/polls/changes", ChangesHandler),
        (r"/api/next/polls/queryChanges", QueryChangesHandler),
        (r"/api/next/polls/set", SetHandler),
        (r"/api/next/polls/nudge", NudgeHandler),
        (r"/api/next/polls/search", SearchHandler),
    ]
