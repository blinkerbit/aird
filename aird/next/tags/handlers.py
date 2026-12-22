"""HTTP for the new web app's Tags (anyone signed in; writes need the XSRF header).

``GET    /api/next/tags``                  ``{tags: [Tag], shared: [SharedTag], abac: [{name, color}]}``
``POST   /api/next/tags``                  ``{name, color?, people?}`` → 201 ``Tag``
``PATCH  /api/next/tags/<id>``             ``{name?, color?, people?}`` → ``Tag`` (yours only)
``DELETE /api/next/tags/<id>``             → ``{deleted: true}``
``GET    /api/next/tags/<id>/items``       → ``Items`` (yours, or one you are on)
``DELETE /api/next/tags/<id>/items?kind=<kind>&key=<key>``: untag one thing → ``{removed: true}``
``GET    /api/next/tags/abac?name=<name>`` → ``AbacItems``

``POST   /api/next/tags/<id>/items``       ``{kind, key}``: put an automatic tag back on something it was taken off → ``{restored: true}``
``GET    /api/next/tags/groups/<group id>`` → ``Group`` (names only for its own members)
``GET    /api/next/tags/auto``             ``{rules: [AutoRule], hidden}``: the automatic tags
``PUT    /api/next/tags/auto/<key>``       ``{on}`` → ``AutoRule`` (off takes it off everything; on puts it back)
``GET    /api/next/tags/auto/item?kind=&key=`` → ``{tags: [key…], removed: [key…]}`` on one of your items
``GET    /api/refs/groups?q=[&sealed=1]``  ``{groups: [{id, name, kind, members, token}]}``: groups you are in
``GET|PUT /api/admin/tags/auto``           ``{off: [key…]}``: the admin's switch, for everyone (admins only)
``POST   /api/next/tags/seal``             ``{tags: [{id, name, nameSpace, version}]}`` (≤ 50) → ``{sealed, stale, skipped, refused}``:
                                         the end-to-end migration (flag ``e2ee``; 404 ``disabled`` without it)

End to end (flag ``e2ee``, :mod:`aird.next.tags.e2ee`): ``POST``/``PATCH`` take a
sealed ``name`` with ``nameSpace`` (``self:<you>`` or ``tag:<id>``, end to end
now; 400 ``nameSpace``, 409 ``not_e2e``) and refuse a plain name where the
tag's name space is end to end (422 ``plain_rejected``). Answers carry
``nameSpace`` beside a sealed name, ``nameLocked`` (with fallback words) for
people who can't open it, and ``"e2e": "required-app-update"`` for old Android
apps.

Tags (``PATCH``/``POST``) also take ``groups: [group id…]`` and ``except:
[username…]`` (see :mod:`aird.next.tags.groups`; detail ``groups``, ``loop``,
``depth`` or ``except`` when refused). Automatic tags take only ``color``
(detail ``automatic`` otherwise) and can't be deleted.

Records are described in :mod:`aird.next.tags.store`. Errors: 400
``bad_request`` (detail: the field), 404 ``not_found`` (no such tag, or not
yours), 409 ``conflict`` (you have a tag by that name, ignoring case).
"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.tags import e2ee, store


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


def _agent(handler: NextJsonHandler) -> str:
    return str(handler.request.headers.get("User-Agent") or "")


class TagsHandler(_TagsHandler):
    def get(self) -> None:
        agent = _agent(self)

        def work(conn: sqlite3.Connection) -> dict[str, Any]:
            found = store.overview(conn, self.username)
            for group in ("tags", "shared"):
                found[group] = [e2ee.for_app(tag, agent) for tag in found[group]]
            return found

        self.run(work)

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
        agent = _agent(self)

        def work(conn: sqlite3.Connection) -> dict[str, Any]:
            found = store.items(conn, self.username, int(tag_id))
            found["tag"] = e2ee.for_app(found["tag"], agent)
            return found

        self.run(work)

    def post(self, tag_id: str) -> None:
        body = self.json_body()
        self.run(lambda conn: (store.put_back(conn, self.username, int(tag_id), body.get("kind"), body.get("key")), {"restored": True})[1])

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


class GroupHandler(_TagsHandler):
    def get(self, group_id: str) -> None:
        from aird.next.tags import groups

        if groups.parse(group_id) is None:
            raise ApiError(404, "not_found", "group")

        def work(conn: sqlite3.Connection) -> dict[str, Any]:
            # Only a group's own members may see who is in it; to anyone else it isn't there.
            if not groups.is_member(conn, self.username, group_id):
                raise store.TagsError(404, "not_found", "group")
            return groups.info(conn, group_id, self.username)

        self.run(work)


class RefGroupsHandler(_TagsHandler):
    """``GET /api/refs/groups?q=``: the groups you are in, for the ``@@`` picker."""

    def get(self) -> None:
        from aird.next.tags import groups

        query = self.get_query_argument("q", "")[:100]
        # sealed=1: the browser opens sealed names and matches them itself.
        sealed = self.get_query_argument("sealed", "") == "1" and e2ee.on()
        agent = _agent(self)
        self.run(lambda conn: {"groups": [e2ee.for_app(g, agent) for g in groups.search(conn, self.username, query, sealed=sealed)]})


class SealHandler(_TagsHandler):
    """``POST /api/next/tags/seal``: the end-to-end migration's batches (flag ``e2ee``)."""

    def post(self) -> None:
        if not e2ee.on():
            raise ApiError(404, "disabled", "e2ee")
        body = self.json_body()

        def work(conn: sqlite3.Connection) -> dict[str, Any]:
            try:
                return e2ee.seal_batch(conn, self.username, body)
            except e2ee.NameRefused as exc:
                raise store.TagsError(exc.status, exc.code, exc.detail) from None

        self.run(work)


class AutoHandler(_TagsHandler):
    def get(self) -> None:
        from aird.next.tags import auto

        self.run(lambda conn: auto.overview(conn, self.username))


class AutoRuleHandler(_TagsHandler):
    def put(self, key: str) -> None:
        from aird.next.tags import auto

        if key not in auto.RULES:
            raise ApiError(404, "not_found", "rule")
        on = self.json_body().get("on")
        if not isinstance(on, bool):
            raise ApiError(400, "bad_request", "on")

        def work(conn: sqlite3.Connection) -> dict[str, Any]:
            if on and key in auto.admin_off(conn):
                # The admin turned it off for everyone.
                raise store.TagsError(409, "conflict", "admin_off")
            return auto.set_off(conn, self.username, key, not on)

        self.run(work)


class AutoItemHandler(_TagsHandler):
    def get(self) -> None:
        from aird.next.tags import auto

        kind = self.get_query_argument("kind", "")
        key = self.get_query_argument("key", "")
        if kind not in auto.KINDS or not key.strip():
            raise ApiError(400, "bad_request", "item")

        def work(conn: sqlite3.Connection) -> dict[str, Any]:
            found = auto.state_tags_for(conn, self.username, kind, [key])
            return {"tags": next(iter(found.values()), []), "removed": auto.removed_on(conn, self.username, kind, key), "hidden": auto.hidden(conn, self.username)}

        self.run(work)


def _admin_handler() -> type:
    from aird.next.admin.base import AdminJsonHandler

    class AdminAutoHandler(AdminJsonHandler):
        """``GET|PUT /api/admin/tags/auto`` ``{off: [key…]}``: automatic tags the admin turned off for everyone."""

        def get(self) -> None:
            from aird.next.tags import auto

            conn = _conn()
            try:
                self.send_json({"off": sorted(auto.admin_off(conn)), "keys": list(auto.RULES)})
            finally:
                conn.close()

        def put(self) -> None:
            from aird.next.tags import auto

            off = self.json_body().get("off")
            if not isinstance(off, list) or not all(isinstance(key, str) for key in off):
                raise ApiError(400, "bad_request", "off")
            conn = _conn()
            try:
                try:
                    now = auto.set_admin_off(conn, off)
                except KeyError:
                    raise ApiError(400, "bad_request", "off") from None
                self.audit("tags_auto_off", ",".join(sorted(now)) or "none")
                self.send_json({"off": sorted(now), "keys": list(auto.RULES)})
            finally:
                conn.close()

    return AdminAutoHandler


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/tags", TagsHandler),
        (r"/api/next/tags/abac", AbacItemsHandler),
        (r"/api/next/tags/seal", SealHandler),
        (r"/api/next/tags/auto", AutoHandler),
        (r"/api/next/tags/auto/item", AutoItemHandler),
        (r"/api/next/tags/auto/([a-z0-9-]{1,40})", AutoRuleHandler),
        (r"/api/next/tags/groups/((?:chat|tag|org):[A-Za-z0-9_.:-]{1,80})", GroupHandler),
        (r"/api/next/tags/([0-9]{1,12})", TagHandler),
        (r"/api/next/tags/([0-9]{1,12})/items", TagItemsHandler),
        (r"/api/refs/groups", RefGroupsHandler),
        (r"/api/admin/tags/auto", _admin_handler()),
    ]
