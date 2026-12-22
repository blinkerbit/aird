"""HTTP for end-to-end lists (only with the ``e2ee`` and ``lists`` flags; see :mod:`aird.next.lists.e2ee`).

``POST /api/next/lists/e2ee/claim``
    ``{id}``: a fresh id for an end-to-end list the caller is about to make. The
    device makes epoch 1 of ``list:<id>`` (just the caller, until the list
    exists), seals the title and creates the list with ``{id, title: sealed}``.
    409 ``not_on`` for someone who hasn't turned encryption on.
    With ``{kind: "comment"}`` (``planner`` flag): an id for a comment the caller
    is about to write on an end-to-end list; the body is sealed for field
    ``comment:<id>`` and sent with that ``id`` (:mod:`aird.next.lists.comments`).

``GET /api/next/lists/e2ee/events?list=<id>``
    ``{events: [{id, title}]}``: the meetings on one of the caller's own lists
    whose titles are still plain, for the migration to seal (lines and the
    list come from the engine's records).

``PUT /api/next/lists/e2ee/migrate`` (device-signed, docs/e2ee-format.md §3.0 and §11)
    Moves the caller's own lists to end-to-end, at most :data:`BATCH` records a
    call::

        {lists:  [{id, ifMatch, title, notes}],
         items:  [{listId, id, ifMatch, text, notes, labels, remindPush?}],
         events: [{listId, id, title}]}

    ``ifMatch`` is the record's ``updatedAt`` as last read: a record changed
    since is skipped and reported in ``conflicts`` (read it again, seal, send
    again). Every value must be sealed (or empty), the list must be the caller's
    and its space end-to-end already. In the same transaction the server
    deletes the plain copies: the op log and activity rows of each line, and
    when the list itself is sent (last), every op log and activity row of the
    list; its short name becomes random. Answers
    ``{done: {lists, items, events}, conflicts: {id: updatedAt}, refused: {id: code}}``.
    Rate-limited like every migration (``keys.check_migration_rate``).
"""

from __future__ import annotations

import json
import logging
import sqlite3
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.keys.http import KeysHandler
from aird.next.lists import FLAG as LISTS_FLAG
from aird.next.lists import PLUGIN, e2ee

logger = logging.getLogger(__name__)

#: Records in one migration call (lists, lines and events together).
BATCH = 50


def _conn() -> sqlite3.Connection:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


def _lists_on() -> None:
    from aird.next import flags

    if not flags.enabled(LISTS_FLAG):
        raise ApiError(404, "disabled", LISTS_FLAG)


class ClaimHandler(NextJsonHandler):
    flag = e2ee.FLAG
    plugin = PLUGIN

    def post(self) -> None:
        from aird.next import keys

        _lists_on()
        kind = str(self.json_body().get("kind") or "list") if self.request.body else "list"
        if kind not in ("list", "comment"):
            raise ApiError(400, "bad_request", "kind")
        conn = _conn()
        try:
            if not keys.is_on(conn, self.username):
                raise ApiError(409, "not_on", "e2ee")
            if kind == "comment":
                from aird.next.lists import comments, tasks

                if not tasks.on():
                    raise ApiError(404, "disabled", "planner")
                self.send_json({"id": e2ee.claim(conn, comments.CLAIM_KIND, self.username)})
                return
            self.send_json({"id": e2ee.claim(conn, e2ee.KIND, self.username)})
        finally:
            conn.close()


class PlainEventsHandler(NextJsonHandler):
    flag = e2ee.FLAG
    plugin = PLUGIN

    def get(self) -> None:
        _lists_on()
        list_id = self.get_query_argument("list", "")
        conn = _conn()
        try:
            row = conn.execute("SELECT organizer FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
            if row is None or str(row[0] or "") != self.username:
                raise ApiError(404, "not_found", "list")
            events = [
                {"id": str(event[0]), "title": str(event[1] or "")}
                for event in conn.execute("SELECT id, title FROM list_events WHERE list_id = ? ORDER BY starts_at", (list_id,))
                if not e2ee.sealed_ok(event[1])
            ]
        finally:
            conn.close()
        self.send_json({"events": events})


def _sealed_or_empty(value: Any) -> bool:
    return value in (None, "") or e2ee.sealed_ok(value)


def _labels_ok(value: Any) -> bool:
    return value is None or value == [] or (isinstance(value, list) and len(value) == 1 and e2ee.sealed_ok(value[0]))


class MigrateHandler(KeysHandler):
    plugin = PLUGIN
    max_body_bytes = 4 * 1024 * 1024

    def put(self) -> None:
        from aird.next import keys

        _lists_on()
        keys.check_migration_rate(self.username)
        self.active_device()
        body = self.json_body()
        lists = body.get("lists") or []
        items = body.get("items") or []
        events = body.get("events") or []
        if not all(isinstance(group, list) for group in (lists, items, events)):
            raise ApiError(422, "malformed", "batch")
        if len(lists) + len(items) + len(events) > BATCH:
            raise ApiError(413, "too_large", f"at most {BATCH} records")
        conn = _conn()
        try:
            reply = migrate(conn, self.username, lists=lists, items=items, events=events)
        finally:
            conn.close()
        self.send_json(reply)


def _owned_e2e_list(conn: sqlite3.Connection, list_id: str, username: str, cache: dict[str, str | None]) -> str | None:
    """None when *username* may move *list_id* now, else the refusal code."""
    if list_id in cache:
        return cache[list_id]
    row = conn.execute("SELECT organizer FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if row is None:
        code: str | None = "not_found"
    elif str(row[0] or "") != username:
        code = "not_owner"
    elif not e2ee.is_e2e(conn, list_id):
        code = "not_e2e"
    else:
        code = None
    cache[list_id] = code
    return code


def migrate(conn: sqlite3.Connection, username: str, *, lists: list[Any], items: list[Any], events: list[Any]) -> dict[str, Any]:
    """Seal one batch (see the module docstring); one transaction for the writes and the deletes."""
    from aird.plugins.collab.slugs import assign_slug, random_slug

    owned: dict[str, str | None] = {}
    done: dict[str, list[str]] = {"lists": [], "items": [], "events": []}
    conflicts: dict[str, str] = {}
    refused: dict[str, str] = {}
    calendar: list[str] = []
    event_ids: list[str] = []
    conn.execute("BEGIN IMMEDIATE")
    try:
        for raw in items:
            entry = raw if isinstance(raw, dict) else {}
            item_id, list_id = str(entry.get("id") or ""), str(entry.get("listId") or "")
            row = conn.execute("SELECT * FROM list_items WHERE id = ? AND list_id = ?", (item_id, list_id)).fetchone()
            if row is None:
                refused[item_id or "?"] = "not_found"
                continue
            code = _owned_e2e_list(conn, list_id, username, owned)
            if code:
                refused[item_id] = code
                continue
            if str(entry.get("ifMatch") or "") != str(row["updated_at"] or ""):
                conflicts[item_id] = str(row["updated_at"] or "")
                continue
            if not (_sealed_or_empty(entry.get("text")) and _sealed_or_empty(entry.get("notes")) and _labels_ok(entry.get("labels"))):
                refused[item_id] = "plain_rejected"
                continue
            conn.execute(
                "UPDATE list_items SET text = ?, notes = ?, labels_json = ? WHERE id = ?",
                (
                    str(entry.get("text") or "") or " ",
                    str(entry.get("notes") or ""),
                    json.dumps(list(entry.get("labels") or [])),
                    item_id,
                ),
            )
            # The plain copies: the op log's payloads and the activity's before/after texts.
            conn.execute("DELETE FROM list_ops WHERE list_id = ? AND block_id = ?", (list_id, item_id))
            conn.execute("DELETE FROM list_activity WHERE list_id = ? AND item_id = ?", (list_id, item_id))
            if isinstance(entry.get("remindPush"), dict):
                e2ee.keep_push(conn, e2ee.KIND, item_id, "remind", entry["remindPush"], owner=list_id, actor=username, space=e2ee.space(list_id))
            done["items"].append(item_id)
            calendar.append(item_id)
        for raw in events:
            entry = raw if isinstance(raw, dict) else {}
            event_id, list_id = str(entry.get("id") or ""), str(entry.get("listId") or "")
            row = conn.execute("SELECT id FROM list_events WHERE id = ? AND list_id = ?", (event_id, list_id)).fetchone()
            code = "not_found" if row is None else _owned_e2e_list(conn, list_id, username, owned)
            if code:
                refused[event_id or "?"] = code
                continue
            if not e2ee.sealed_ok(entry.get("title")):
                refused[event_id] = "plain_rejected"
                continue
            conn.execute("UPDATE list_events SET title = ? WHERE id = ?", (str(entry["title"]), event_id))
            done["events"].append(event_id)
            event_ids.append(event_id)
        for raw in lists:
            entry = raw if isinstance(raw, dict) else {}
            list_id = str(entry.get("id") or "")
            row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
            code = "not_found" if row is None else _owned_e2e_list(conn, list_id, username, owned)
            if code:
                refused[list_id or "?"] = code
                continue
            assert row is not None
            if str(entry.get("ifMatch") or "") != str(row["updated_at"] or ""):
                conflicts[list_id] = str(row["updated_at"] or "")
                continue
            if not (e2ee.sealed_ok(entry.get("title")) and _sealed_or_empty(entry.get("notes"))):
                refused[list_id] = "plain_rejected"
                continue
            conn.execute(
                "UPDATE collab_lists SET title = ?, notes = ? WHERE id = ?",
                (str(entry["title"]), str(entry.get("notes") or ""), list_id),
            )
            # Sent last for each list: every op log and activity row it still has goes, plain or not.
            conn.execute("DELETE FROM list_ops WHERE list_id = ?", (list_id,))
            conn.execute("DELETE FROM list_activity WHERE list_id = ?", (list_id,))
            assign_slug(conn, "collab_lists", list_id, str(entry["title"]), random_slug())
            done["lists"].append(list_id)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    from aird.plugins.collab import lists_db

    from aird.mail.bridge import on_task

    for item_id in calendar:
        on_task(conn, item_id, actor=username, e2e=True)
    for event_id in event_ids:
        try:
            people = lists_db._event_copy_names(conn, "list-event", event_id)
            if people:
                lists_db._copy_event_to_calendars(conn, event_id, people)
        except Exception:  # noqa: BLE001 - the sealed title stands either way
            logger.debug("lists e2ee: event copies of %s failed", event_id, exc_info=True)
    if done["lists"] or done["items"]:
        moved = {*done["lists"], *(_list_of(conn, i) for i in done["items"])}
        _announce(conn, username, moved)
        # Their old plain notification texts and "Linked from" names go too (a list moved after its space had a key).
        from aird.next.refs import blank

        blank.items_moved(conn, "list", moved)
    return {"done": done, "conflicts": conflicts, "refused": refused}


def _list_of(conn: sqlite3.Connection, item_id: str) -> str:
    row = conn.execute("SELECT list_id FROM list_items WHERE id = ?", (item_id,)).fetchone()
    return str(row[0]) if row is not None else ""


def _announce(conn: sqlite3.Connection, username: str, list_ids: set[str]) -> None:
    """Open tabs see the sealed values (their engines ask what changed)."""
    try:
        from aird.next.lists import live, store

        ctx = store.Ctx(conn=conn, main=None, username=username)
        ctx.touched |= {list_id for list_id in list_ids if list_id}
        live.announce(ctx)
    except Exception:  # noqa: BLE001
        logger.debug("lists e2ee: live update after a migration failed", exc_info=True)


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/lists/e2ee/claim", ClaimHandler),
        (r"/api/next/lists/e2ee/events", PlainEventsHandler),
        (r"/api/next/lists/e2ee/migrate", MigrateHandler),
    ]
