"""HTTP for the new web app's Polls.

Engine calls (POST, JSON, XSRF header; ``polls`` flag and plugin), one type
``Poll`` in account ``me`` (see :mod:`aird.next.polls.store`):

``/api/next/polls/get``          ``{type, account, ids|null, properties?}``
``/api/next/polls/query``        ``{type, account, position?, limit?, withRecords?, properties?}``
``/api/next/polls/changes``      ``{type, account, sinceState}``
``/api/next/polls/queryChanges`` ``{type, account, sinceQueryState}``
``/api/next/polls/set``          ``{type, account, create?, update?, destroy?}``

``changes`` and ``queryChanges`` answer ``{"cannotCalculateChanges": true}``
for an unknown state; the engine then reloads.

``GET /api/next/polls/search?q=<text>[&limit=20]``: ``{hits: [{id, question,
slug, organizer, closesAt, updatedAt}]}`` for the app-wide search (end-to-end
polls are left out: the device searches them).

End-to-end polls (``e2ee`` flag; :mod:`aird.next.polls.e2ee`):

``POST /api/next/polls/e2ee/claim``
    ``{id}`` for a new end-to-end poll (see :mod:`aird.next.lists.e2ee_handlers`).
``PUT /api/next/polls/e2ee/migrate`` (device-signed)
    ``{polls: [{id, ifMatch, question, options: [{id, label}]}]}``, at most 50:
    the caller's own polls, sealed in place (option ids and votes kept). A poll
    changed since ``ifMatch`` (its ``updatedAt``) is skipped and reported in
    ``conflicts``. Its short name becomes random. Answers ``{done, conflicts, refused}``.

The old Android app gets ``"e2e": "required-app-update"`` on end-to-end records.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.keys.http import KeysHandler
from aird.next.polls import FLAG, PLUGIN, e2ee, live, records, store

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
            if e2ee.on() and isinstance(reply, dict) and e2ee.shared.old_android(self.request.headers.get("User-Agent")):
                reply = e2ee.shared.mark_old_android(reply, _sealed_in(reply))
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


class SearchHandler(_PollsHandler):
    """Polls whose question, short name or an option contains ``q`` (the app-wide search)."""

    def get(self) -> None:
        text = self.get_query_argument("q", "")[:200]
        limit = _int(self.get_query_argument("limit", "20"), 20)
        self.run(lambda ctx: {"hits": store.search(ctx, text, limit)})


def _sealed_in(reply: dict[str, Any]) -> set[str]:
    """Ids of end-to-end poll records in an engine answer."""
    found: set[str] = set()
    groups: list[Any] = [reply.get("list"), reply.get("records")]
    for name in ("created", "updated"):
        if isinstance(reply.get(name), dict):
            groups.append(list(reply[name].values()))
    for group in groups:
        for record in group if isinstance(group, list) else []:
            if isinstance(record, dict) and record.get("e2e") is True:
                found.add(str(record.get("id") or ""))
    return found


class ClaimHandler(_PollsHandler):
    flag = e2ee.FLAG

    def post(self) -> None:
        from aird.next import flags, keys

        if not flags.enabled(FLAG):
            raise ApiError(404, "disabled", FLAG)
        conn = _conn()
        try:
            if not keys.is_on(conn, self.username):
                raise ApiError(409, "not_on", "e2ee")
            self.send_json({"id": e2ee.shared.claim(conn, e2ee.KIND, self.username)})
        finally:
            conn.close()


class SyncHandler(_PollsHandler):
    """Polls just shared into a chat (or taken off one): who holds an end-to-end poll's key follows."""

    flag = e2ee.FLAG

    def post(self) -> None:
        from aird.next import flags
        from aird.next.polls import records

        if not flags.enabled(FLAG):
            raise ApiError(404, "disabled", FLAG)
        ids = self.json_body().get("ids")
        if not isinstance(ids, list) or not ids:
            raise ApiError(400, "bad_request", "ids")
        conn = _conn()
        try:
            synced: list[str] = []
            for poll_id in e2ee.e2e_ids(conn, [str(i) for i in ids[:50]]):
                if records.may_view(conn, records.poll_row(conn, poll_id), self.username):
                    e2ee.changed(conn, poll_id)
                    synced.append(poll_id)
            self.send_json({"synced": sorted(synced)})
        finally:
            conn.close()


class MigrateHandler(KeysHandler):
    plugin = PLUGIN
    max_body_bytes = 2 * 1024 * 1024

    def put(self) -> None:
        from aird.next import flags, keys

        if not flags.enabled(FLAG):
            raise ApiError(404, "disabled", FLAG)
        keys.check_migration_rate(self.username)
        self.active_device()
        polls = self.json_body().get("polls") or []
        if not isinstance(polls, list):
            raise ApiError(422, "malformed", "polls")
        if len(polls) > 50:
            raise ApiError(413, "too_large", "at most 50 polls")
        conn = _conn()
        try:
            reply = migrate(conn, self.username, polls)
            if reply["done"]:
                try:
                    ctx = store.Ctx(conn=conn, main=None, username=self.username)
                    ctx.touched |= set(reply["done"])
                    live.announce(ctx)
                except Exception:  # noqa: BLE001
                    logger.debug("polls: live update after a migration failed", exc_info=True)
        finally:
            conn.close()
        self.send_json(reply)


def migrate(conn: sqlite3.Connection, username: str, polls: list[Any]) -> dict[str, Any]:
    """Seal the caller's own polls in place (one transaction): question, and each option's label by its id."""
    from aird.plugins.collab.slugs import assign_slug, random_slug

    done: list[str] = []
    conflicts: dict[str, str] = {}
    refused: dict[str, str] = {}
    conn.execute("BEGIN IMMEDIATE")
    try:
        for raw in polls:
            entry = raw if isinstance(raw, dict) else {}
            poll_id = str(entry.get("id") or "")
            row = conn.execute("SELECT * FROM polls WHERE id = ?", (poll_id,)).fetchone()
            if row is None:
                refused[poll_id or "?"] = "not_found"
                continue
            if str(row["organizer"] or "") != username:
                refused[poll_id] = "not_owner"
                continue
            if not e2ee.is_e2e(conn, poll_id):
                refused[poll_id] = "not_e2e"
                continue
            # The record's updatedAt is the stored time to the second (records.iso);
            # the stored one may carry microseconds. Either matches.
            stored = str(row["updated_at"] or "")
            if str(entry.get("ifMatch") or "") not in {stored, records.iso(stored) or stored}:
                conflicts[poll_id] = records.iso(stored) or stored
                continue
            options = entry.get("options")
            have = {str(r[0]) for r in conn.execute("SELECT id FROM poll_options WHERE poll_id = ?", (poll_id,))}
            labels = {str(o.get("id") or ""): o.get("label") for o in options if isinstance(o, dict)} if isinstance(options, list) else {}
            if not e2ee.sealed_ok(entry.get("question")) or set(labels) != have or not all(e2ee.sealed_ok(v) for v in labels.values()):
                refused[poll_id] = "plain_rejected"
                continue
            conn.execute("UPDATE polls SET question = ? WHERE id = ?", (str(entry["question"]), poll_id))
            conn.executemany("UPDATE poll_options SET label = ? WHERE id = ? AND poll_id = ?", [(str(v), k, poll_id) for k, v in labels.items()])
            assign_slug(conn, "polls", poll_id, str(entry["question"]), random_slug())
            done.append(poll_id)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    if done:
        # Their old plain notification texts and "Linked from" names go too (a poll moved after its space had a key).
        from aird.next.refs import blank

        blank.items_moved(conn, "poll", done)
    return {"done": done, "conflicts": conflicts, "refused": refused}


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/polls/e2ee/claim", ClaimHandler),
        (r"/api/next/polls/e2ee/migrate", MigrateHandler),
        (r"/api/next/polls/e2ee/sync", SyncHandler),
        (r"/api/next/polls/get", GetHandler),
        (r"/api/next/polls/query", QueryHandler),
        (r"/api/next/polls/changes", ChangesHandler),
        (r"/api/next/polls/queryChanges", QueryChangesHandler),
        (r"/api/next/polls/set", SetHandler),
        (r"/api/next/polls/search", SearchHandler),
    ]
