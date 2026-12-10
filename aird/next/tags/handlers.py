"""HTTP for the new web app's Tags (anyone signed in; writes need the XSRF header).

``GET    /api/next/tags``                  ``{tags: [Tag], shared: [SharedTag], abac: [{name, color}]}``
``POST   /api/next/tags``                  ``{name, color?, people?}`` → 201 ``Tag``
``PATCH  /api/next/tags/<id>``             ``{name?, color?, people?}`` → ``Tag`` (yours only)
``DELETE /api/next/tags/<id>``             → ``{deleted: true}``
``GET    /api/next/tags/<id>/items``       → ``Items`` (yours, or one you are on)
``DELETE /api/next/tags/<id>/items?kind=<kind>&key=<key>``: untag one thing → ``{removed: true}``
``GET    /api/next/tags/abac?name=<name>`` → ``AbacItems``

Records are described in :mod:`aird.next.tags.store`. Errors: 400
``bad_request`` (detail: the field), 404 ``not_found`` (no such tag, or not
yours), 409 ``conflict`` (you have a tag by that name, ignoring case).
"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.tags import store


def _conn() -> sqlite3.Connection:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


class _TagsHandler(NextJsonHandler):
    max_body_bytes = 64 * 1024

    def run(self, work: Callable[[sqlite3.Connection], Any], *, status: int = 200) -> None:
        conn = _conn()
        try:
            try:
                reply = work(conn)
            except store.TagsError as exc:
                raise ApiError(exc.status, exc.code, exc.detail) from None
            self.send_json(reply, status)
        finally:
            conn.close()


class TagsHandler(_TagsHandler):
    def get(self) -> None:
        self.run(lambda conn: store.overview(conn, self.username))

    def post(self) -> None:
        body = self.json_body()
        self.run(lambda conn: store.create(conn, self.username, body), status=201)


class TagHandler(_TagsHandler):
    def patch(self, tag_id: str) -> None:
        body = self.json_body()
        self.run(lambda conn: store.update(conn, self.username, int(tag_id), body))

    def delete(self, tag_id: str) -> None:
        self.run(lambda conn: (store.delete(conn, self.username, int(tag_id)), {"deleted": True})[1])


class TagItemsHandler(_TagsHandler):
    def get(self, tag_id: str) -> None:
        self.run(lambda conn: store.items(conn, self.username, int(tag_id)))

    def delete(self, tag_id: str) -> None:
        kind = self.get_query_argument("kind", "")
        key = self.get_query_argument("key", "")
        self.run(lambda conn: (store.untag(conn, self.username, int(tag_id), kind, key), {"removed": True})[1])


class AbacItemsHandler(_TagsHandler):
    def get(self) -> None:
        name = self.get_query_argument("name", "").strip()[:64]
        if not name:
            raise ApiError(400, "bad_request", "name")
        self.run(lambda conn: store.abac_items(conn, self.username, name))


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/tags", TagsHandler),
        (r"/api/next/tags/abac", AbacItemsHandler),
        (r"/api/next/tags/([0-9]{1,12})", TagHandler),
        (r"/api/next/tags/([0-9]{1,12})/items", TagItemsHandler),
    ]
