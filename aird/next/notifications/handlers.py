"""HTTP for the Notifications feed (see docs/blinks-notifications-api.md).

``GET  /api/next/notifications[?filter=&before=&limit=]``
``GET  /api/next/notifications/unread``
``POST /api/next/notifications/read``   ``{ids} | {group} | {all: true}``
``GET  /api/next/notifications/muted``
``POST /api/next/notifications/mute``   ``{group, muted}``
"""

from __future__ import annotations

import re
import sqlite3
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.notifications import store

_GROUP_RE = re.compile(r"^[a-z][a-z0-9_.-]{0,40}:[A-Za-z0-9_.:-]{1,150}$")


def _conn() -> sqlite3.Connection:
    conn = store.db()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


def _limit(value: str) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        raise ApiError(400, "bad_request", "limit") from None


class FeedHandler(NextJsonHandler):
    def get(self) -> None:
        conn = _conn()
        try:
            try:
                reply = store.page(
                    conn,
                    self.username,
                    filter_=self.get_query_argument("filter", "all"),
                    before=self.get_query_argument("before", ""),
                    limit=_limit(self.get_query_argument("limit", "50")),
                )
            except ValueError as problem:
                raise ApiError(400, "bad_request", str(problem)) from None
            self.send_json(reply)
        finally:
            conn.close()


class UnreadHandler(NextJsonHandler):
    def get(self) -> None:
        conn = _conn()
        try:
            self.send_json({"unread": store.unread_count(conn, self.username)})
        finally:
            conn.close()


class ReadHandler(NextJsonHandler):
    def post(self) -> None:
        body = self.json_body()
        ids = body.get("ids")
        group = body.get("group")
        everything = body.get("all") is True
        if ids is not None and not (isinstance(ids, list) and all(isinstance(i, str) for i in ids)):
            raise ApiError(400, "bad_request", "ids")
        if group is not None and not (isinstance(group, str) and _GROUP_RE.match(group)):
            raise ApiError(400, "bad_request", "group")
        if not (ids or group or everything):
            raise ApiError(400, "bad_request", "expected_ids_group_or_all")
        conn = _conn()
        try:
            unread = store.mark_read(conn, self.username, ids=ids, group=group or "", everything=everything)
            self.send_json({"unread": unread})
        finally:
            conn.close()


class MutedHandler(NextJsonHandler):
    def get(self) -> None:
        conn = _conn()
        try:
            self.send_json({"groups": store.muted_groups(conn, self.username)})
        finally:
            conn.close()


class MuteHandler(NextJsonHandler):
    def post(self) -> None:
        body = self.json_body()
        group = body.get("group")
        muted = body.get("muted")
        if not (isinstance(group, str) and _GROUP_RE.match(group)) or not isinstance(muted, bool):
            raise ApiError(400, "bad_request", "expected_group_and_muted")
        conn = _conn()
        try:
            groups = store.set_muted(conn, self.username, group, muted)
            self.send_json({"groups": groups})
        finally:
            conn.close()


def routes() -> list[tuple[str, Any]]:
    return [
        (r"/api/next/notifications", FeedHandler),
        (r"/api/next/notifications/unread", UnreadHandler),
        (r"/api/next/notifications/read", ReadHandler),
        (r"/api/next/notifications/muted", MutedHandler),
        (r"/api/next/notifications/mute", MuteHandler),
    ]
