"""Lists for the web engine: get, query, changes, queryChanges and set.

Three record types (see :mod:`aird.next.lists.records`): ``List`` and
``ListGroup`` in account ``me`` (the reader's index), and ``ListItem`` in the
account named by a list id. Every write goes through the same functions the
old Lists page used (:mod:`aird.plugins.collab.list_sync` for the outline,
:mod:`aird.plugins.collab.lists_db` for details, sharing and groups), so
reminders, calendar copies, notifications and access rules behave the same.

What is new:

* Item ids are chosen by the client (a creation id that is a valid id is kept),
  so an item typed offline keeps its id when it reaches the server.
* Order keys are plain text keys compared character by character, the order
  the database and every reader already use (see ``web/src/apps/lists/data/order.ts``).
* Every content change carries the time it was made (``editedAt``, the
  device's clock) and the request the time it was sent (``sentAt``, the same
  clock). The server turns the edit time into its own clock (now minus how
  long ago the device says it was made), so devices with wrong clocks still
  order edits correctly. Per item and field (text, done, notes, due and
  reminder times, kind, labels) the newest edit wins: an edit that reaches
  the server after a newer one (typed offline, say) is dropped for that field.
  Edit times are kept in ``next_list_edits``.
"""

from __future__ import annotations

import re
import sqlite3
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from aird.next.lists import records, states
from aird.next.lists.records import ME, TYPE_GROUP, TYPE_ITEM, TYPE_LIST
from aird.plugins.collab import lists_db, list_sync

ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
ORDER_RE = re.compile(r"^[!-~]{1,200}$")
MAX_SET = 200
TEXT_MAX = 8000
#: Fields where the newest edit wins (see the module docstring).
NEWEST_WINS = ("text", "done", "notes", "dueAt", "remindAt", "kind", "labels")
#: Ops this package writes to the old op log say who made them as ``next:<username>``.
ACTOR_PREFIX = "next:"

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_list_edits (
    item_id TEXT NOT NULL,
    field TEXT NOT NULL,
    edited_at INTEGER NOT NULL,
    PRIMARY KEY (item_id, field)
);
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)

ITEM_STRUCTURE = frozenset({"depth", "order", "collapsed", "labels", "kind", "members"})
ITEM_CONTENT = frozenset({"text", "done", "notes", "dueAt", "remindAt"})
ITEM_FIELDS = ITEM_STRUCTURE | ITEM_CONTENT | {"editedAt"}
LIST_FIELDS = frozenset({"title", "notes", "visibility", "participants", "readOnly", "allowForward", "groupId", "tagIds", "kind"})
GROUP_FIELDS = frozenset({"name", "sortOrder", "participants"})


class StoreError(Exception):
    """An answer for the whole call: (HTTP status, ApiError code, detail)."""

    def __init__(self, status: int, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.status = status
        self.code = code
        self.detail = detail


@dataclass
class Ctx:
    #: The lists database (aird.plugins.collab.schema.collab_conn).
    conn: sqlite3.Connection
    #: Aird's main database (users, tags); None in some tests.
    main: sqlite3.Connection | None
    username: str
    #: Lists changed by this call (for live updates); filled by set().
    touched: set[str] = field(default_factory=set)
    #: Groups changed by this call.
    touched_groups: set[str] = field(default_factory=set)
    #: Whether the reader's index changed beyond the lists in `touched` (a list left or a group).
    index_changed: bool = False
    #: Usernames who lost or gained access (told even when no longer in the audience).
    also_tell: set[str] = field(default_factory=set)
    #: Server clock minus the device's clock, in ms (from the request's ``sentAt``).
    skew_ms: int = 0


# --------------------------------------------------------------------------- reading


def _check_type(type_: str, account: str) -> None:
    if type_ not in records.TYPES:
        raise StoreError(400, "bad_request", "unknown_type")
    if type_ in (TYPE_LIST, TYPE_GROUP) and account != ME:
        raise StoreError(404, "not_found", "unknown_account")
    if type_ == TYPE_ITEM and not ID_RE.match(account or ""):
        raise StoreError(404, "not_found", "unknown_account")


def scope(ctx: Ctx, type_: str, account: str) -> str:
    if type_ == TYPE_ITEM:
        return f"items:{account}"
    who = ctx.username.casefold()
    return f"lists:{who}" if type_ == TYPE_LIST else f"groups:{who}"


def _readable_list(ctx: Ctx, list_id: str) -> sqlite3.Row:
    row = records.list_row(ctx.conn, list_id)
    if not records.may_view(ctx.conn, row, ctx.username):
        # Missing and not shared with you look the same.
        raise StoreError(404, "not_found", "list")
    assert row is not None
    return row


def all_records(ctx: Ctx, type_: str, account: str) -> list[dict[str, Any]]:
    """Every record of the type the reader sees, in the order they are listed."""
    _check_type(type_, account)
    if type_ == TYPE_ITEM:
        _readable_list(ctx, account)
        return records.items(ctx.conn, account)
    if type_ == TYPE_LIST:
        return records.order_lists(records.lists(ctx.conn, ctx.main, ctx.username))
    return records.groups(ctx.conn, ctx.username)


def _current(ctx: Ctx, type_: str, account: str) -> tuple[list[dict[str, Any]], str]:
    found = all_records(ctx, type_, account)
    state = states.remember(ctx.conn, scope(ctx, type_, account), states.snapshot_of(found))
    return found, state


def _pick(found: list[dict[str, Any]], properties: Any) -> list[dict[str, Any]]:
    if not isinstance(properties, list) or not properties:
        return found
    wanted = {str(name) for name in properties} | {"id"}
    return [{key: value for key, value in record.items() if key in wanted} for record in found]


def get(ctx: Ctx, type_: str, account: str, ids: Any, properties: Any = None) -> dict[str, Any]:
    found, state = _current(ctx, type_, account)
    if ids is None:
        chosen = found
        missing: list[str] = []
    else:
        if not isinstance(ids, list):
            raise StoreError(400, "bad_request", "ids")
        by_id = {record["id"]: record for record in found}
        wanted = [str(record_id) for record_id in ids][:2000]
        chosen = [by_id[record_id] for record_id in wanted if record_id in by_id]
        missing = [record_id for record_id in wanted if record_id not in by_id]
    return {"list": _pick(chosen, properties), "notFound": missing, "state": state}


def query(ctx: Ctx, type_: str, account: str, *, position: int, limit: int, with_records: bool, properties: Any = None) -> dict[str, Any]:
    found, state = _current(ctx, type_, account)
    position = max(0, int(position or 0))
    limit = max(1, min(2000, int(limit or 500)))
    page = found[position : position + limit]
    reply: dict[str, Any] = {
        "ids": [record["id"] for record in page],
        "position": position,
        "total": len(found),
        "queryState": state,
        "canCalculateChanges": True,
    }
    if with_records:
        reply["records"] = {"list": _pick(page, properties), "notFound": [], "state": state}
    return reply


def changes(ctx: Ctx, type_: str, account: str, since: str) -> dict[str, Any]:
    found, state = _current(ctx, type_, account)
    if since == state:
        return {"oldState": since, "newState": state, "hasMoreChanges": False, "created": [], "updated": [], "destroyed": []}
    old = states.recall(ctx.conn, scope(ctx, type_, account), str(since or ""))
    if old is None:
        return {"cannotCalculateChanges": True, "newState": state}
    diff = states.changes_between(old, states.snapshot_of(found))
    return {
        "oldState": since,
        "newState": state,
        "hasMoreChanges": False,
        "created": diff.created,
        "updated": diff.updated,
        "destroyed": diff.destroyed,
    }


def query_changes(ctx: Ctx, type_: str, account: str, since: str) -> dict[str, Any]:
    found, state = _current(ctx, type_, account)
    if since == state:
        return {"oldQueryState": since, "newQueryState": state, "total": len(found), "removed": [], "added": []}
    old = states.recall(ctx.conn, scope(ctx, type_, account), str(since or ""))
    if old is None:
        return {"cannotCalculateChanges": True, "newQueryState": state}
    diff = states.order_changes(old.order, [record["id"] for record in found])
    return {
        "oldQueryState": since,
        "newQueryState": state,
        "total": len(found),
        "removed": diff.removed,
        "added": [{"id": record_id, "index": index} for record_id, index in diff.added],
    }


def search(ctx: Ctx, text: str, limit: int = 20) -> list[dict[str, Any]]:
    """Lists (title, description) and lines (text, notes) the reader may open that contain *text*."""
    needle = text.strip().casefold()
    if len(needle) < 2:
        return []
    limit = max(1, min(50, limit))
    hits: list[dict[str, Any]] = []
    readable = {str(row["id"]): row for row in records.visible_list_rows(ctx.conn, ctx.username)}
    for list_id, row in readable.items():
        if needle in str(row["title"] or "").casefold() or needle in str(row["notes"] or "").casefold():
            hits.append({"kind": "list", "listId": list_id, "itemId": None, "title": str(row["title"] or ""), "listTitle": str(row["title"] or ""), "updatedAt": str(row["updated_at"] or "")})
    if readable and len(hits) < limit:
        pattern = "%" + needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        marks = ",".join("?" for _ in readable)
        for item in ctx.conn.execute(
            f"SELECT id, list_id, text, updated_at FROM list_items WHERE list_id IN ({marks}) "
            "AND (lower(text) LIKE ? ESCAPE '\\' OR lower(notes) LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT ?",
            (*readable, pattern, pattern, limit * 2),
        ):
            row = readable[str(item["list_id"])]
            hits.append(
                {
                    "kind": "item",
                    "listId": str(item["list_id"]),
                    "itemId": str(item["id"]),
                    "title": str(item["text"] or "").strip().splitlines()[0][:200] if str(item["text"] or "").strip() else "",
                    "listTitle": str(row["title"] or ""),
                    "updatedAt": str(item["updated_at"] or ""),
                }
            )
    return hits[:limit]


# --------------------------------------------------------------------------- writing


@dataclass
class SetResult:
    created: dict[str, dict[str, Any]] = field(default_factory=dict)
    updated: dict[str, dict[str, Any] | None] = field(default_factory=dict)
    destroyed: list[str] = field(default_factory=list)
    not_created: dict[str, dict[str, Any]] = field(default_factory=dict)
    not_updated: dict[str, dict[str, Any]] = field(default_factory=dict)
    not_destroyed: dict[str, dict[str, Any]] = field(default_factory=dict)


def _err(kind: str, description: str = "", properties: list[str] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"type": kind}
    if description:
        out["description"] = description
    if properties:
        out["properties"] = properties
    return out


def set_(ctx: Ctx, type_: str, account: str, create: Any, update: Any, destroy: Any, sent_at: Any = None) -> dict[str, Any]:
    _check_type(type_, account)
    ctx.skew_ms = _skew(sent_at)
    create = create if isinstance(create, dict) else {}
    update = update if isinstance(update, dict) else {}
    destroy = destroy if isinstance(destroy, list) else []
    if len(create) + len(update) + len(destroy) > MAX_SET:
        raise StoreError(413, "too_large", "too_many_changes")
    before, old_state = _current(ctx, type_, account)
    result = SetResult()
    if type_ == TYPE_ITEM:
        _set_items(ctx, account, create, update, [str(x) for x in destroy], result)
    elif type_ == TYPE_LIST:
        _set_lists(ctx, create, update, [str(x) for x in destroy], result)
    else:
        _set_groups(ctx, create, update, [str(x) for x in destroy], result)
    try:
        after, new_state = _current(ctx, type_, account)
    except StoreError:
        # The list itself is gone for this reader (left or deleted in this call).
        after, new_state = [], ""
    by_id = {record["id"]: record for record in after}
    for creation_id, server in list(result.created.items()):
        record = by_id.get(str(server.get("id")))
        if record is not None:
            result.created[creation_id] = record
    for record_id in list(result.updated):
        result.updated[record_id] = by_id.get(record_id)
    del before
    return {
        "oldState": old_state,
        "newState": new_state or None,
        "created": result.created,
        "updated": result.updated,
        "destroyed": result.destroyed,
        "notCreated": result.not_created,
        "notUpdated": result.not_updated,
        "notDestroyed": result.not_destroyed,
    }


# ---- items


def _now_ms() -> int:
    return int(time.time() * 1000)


def _skew(sent_at: Any) -> int:
    """Server clock minus the device's clock (ms), from when the device says it sent the request."""
    if isinstance(sent_at, bool):
        return 0
    try:
        sent = int(sent_at)
    except (TypeError, ValueError):
        return 0
    return _now_ms() - sent if sent > 0 else 0


def _edit_time(ctx: Ctx, edited_at: Any) -> int:
    """When an edit was made, on the server's clock (ms); never later than now."""
    now = _now_ms()
    if isinstance(edited_at, bool):
        return now
    try:
        when = int(edited_at) + ctx.skew_ms
    except (TypeError, ValueError):
        return now
    return when if 0 < when <= now else now


def _newer_fields(conn: sqlite3.Connection, list_id: str, item_id: str, names: list[str], when: int) -> set[str]:
    """Of *names*, the fields of *item_id* last changed by an edit made after *when*."""
    if not names:
        return set()
    stored: dict[str, int] = {}
    marks = ",".join("?" for _ in names)
    for row in conn.execute(
        f"SELECT field, edited_at FROM next_list_edits WHERE item_id = ? AND field IN ({marks})",
        (item_id, *names),
    ):
        stored[str(row["field"])] = int(row["edited_at"])
    if "text" in names:
        # Text typed on the old Lists page (its op log; the clock is the server's).
        old = conn.execute(
            "SELECT hlc FROM list_ops WHERE list_id = ? AND block_id = ? AND action = 'UPDATE_CONTENT' "
            "AND actor_id NOT LIKE ? ORDER BY hlc DESC LIMIT 1",
            (list_id, item_id, ACTOR_PREFIX + "%"),
        ).fetchone()
        if old is not None:
            wall = list_sync._parse_hlc(str(old["hlc"]))[0]
            stored["text"] = max(stored.get("text", 0), wall)
    return {name for name, at in stored.items() if at > when}


def _note_edits(conn: sqlite3.Connection, item_id: str, names: list[str], when: int) -> None:
    conn.executemany(
        "INSERT INTO next_list_edits (item_id, field, edited_at) VALUES (?,?,?) "
        "ON CONFLICT(item_id, field) DO UPDATE SET edited_at = MAX(edited_at, excluded.edited_at)",
        [(item_id, name, when) for name in names],
    )


def _item_kind(value: Any) -> str | None:
    text = str(value or "").strip().lower()
    return text if text in records.KINDS else None


def _depth(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        depth = int(value)
    except (TypeError, ValueError):
        return None
    return depth if 0 <= depth <= records.MAX_DEPTH else None


def _labels(value: Any) -> list[str] | None:
    if not isinstance(value, list):
        return None
    out: list[str] = []
    for tag in value[:50]:
        name = str(tag or "").strip().lstrip("#")[:64]
        if name and name not in out:
            out.append(name)
    return out


def _stamp(value: Any) -> tuple[bool, str | None]:
    """(valid, ISO time or None to clear)."""
    if value is None or value == "":
        return True, None
    try:
        return True, lists_db.parse_stamp(value)
    except ValueError:
        return False, None


def _usernames(ctx: Ctx, value: Any) -> list[str] | None:
    """Real, active accounts named in *value*, as stored (ignoring case); None when *value* is bad."""
    if not isinstance(value, list):
        return None
    names: list[str] = []
    seen: set[str] = set()
    for raw in value[:100]:
        name = str(raw or "").strip()
        if not name or name.casefold() in seen:
            continue
        row = None
        if ctx.main is not None:
            try:
                row = ctx.main.execute(
                    "SELECT username, active FROM users WHERE username = ? COLLATE NOCASE", (name,)
                ).fetchone()
            except sqlite3.Error:
                row = None
        if ctx.main is not None and (row is None or not row[1]):
            return None
        stored = str(row[0]) if row is not None else name
        seen.add(stored.casefold())
        names.append(stored)
    return names


def _op(clock: list_sync.HybridClock, list_id: str, item_id: str, action: str, payload: dict[str, Any], actor: str, conn: sqlite3.Connection) -> dict[str, Any]:
    """Apply one op of the old engine, stamped with the server's clock (newest-wins is decided here, not there)."""
    op = {"opId": uuid.uuid4().hex, "blockId": item_id, "action": action, "payload": payload}
    return list_sync.apply_op(conn, list_id, op, clock=clock, actor_id=actor)


def _clock(conn: sqlite3.Connection, list_id: str) -> list_sync.HybridClock:
    clock = list_sync.HybridClock()
    tip = conn.execute("SELECT hlc FROM list_ops WHERE list_id = ? ORDER BY hlc DESC LIMIT 1", (list_id,)).fetchone()
    if tip:
        clock.receive(tip["hlc"])
    return clock


def _check_item_patch(patch: Mapping[str, Any]) -> list[str]:
    """Properties of *patch* that are not valid."""
    bad: list[str] = []
    for name, value in patch.items():
        if name not in ITEM_FIELDS:
            bad.append(name)
        elif name == "text" and not isinstance(value, str):
            bad.append(name)
        elif name in ("done", "collapsed") and not isinstance(value, bool):
            bad.append(name)
        elif name == "kind" and _item_kind(value) is None:
            bad.append(name)
        elif name == "depth" and _depth(value) is None:
            bad.append(name)
        elif name == "order" and not (isinstance(value, str) and ORDER_RE.match(value)):
            bad.append(name)
        elif name == "labels" and _labels(value) is None:
            bad.append(name)
        elif name == "notes" and not isinstance(value, str):
            bad.append(name)
        elif name in ("dueAt", "remindAt") and not _stamp(value)[0]:
            bad.append(name)
        elif name == "members" and not isinstance(value, list):
            bad.append(name)
    return bad


def _apply_item_details(ctx: Ctx, list_id: str, item_id: str, patch: Mapping[str, Any]) -> None:
    """Notes, due and reminder times, done and kind: the old item route's rules (reminders, calendar copies)."""
    args: dict[str, Any] = {}
    if "kind" in patch:
        args["kind"] = _item_kind(patch["kind"])
    if "done" in patch:
        args["done"] = bool(patch["done"])
    if "notes" in patch:
        args["notes"] = str(patch["notes"] or "")
    if "dueAt" in patch:
        args["due_at"] = _stamp(patch["dueAt"])[1]
        args["due_set"] = True
    if "remindAt" in patch:
        args["remind_at"] = _stamp(patch["remindAt"])[1]
        args["remind_set"] = True
    if args:
        lists_db.patch_item(ctx.conn, list_id, item_id, ctx.username, **args)


def _set_items(ctx: Ctx, list_id: str, create: dict[str, Any], update: dict[str, Any], destroy: list[str], result: SetResult) -> None:
    conn = ctx.conn
    row = _readable_list(ctx, list_id)
    full = records.may_edit_items(conn, row, ctx.username)
    known = {str(item["id"]) for item in records.item_rows(conn, list_id)}
    clock = _clock(conn, list_id)
    actor = ACTOR_PREFIX + ctx.username
    calendar: set[str] = set()
    changed = False

    for creation_id, raw in create.items():
        props = raw if isinstance(raw, dict) else {}
        if not full:
            result.not_created[creation_id] = _err("forbidden", "You can't add items to this list.")
            continue
        item_id = str(props.get("id") or creation_id)
        if not ID_RE.match(item_id):
            result.not_created[creation_id] = _err("invalidProperties", "id", ["id"])
            continue
        bad = _check_item_patch({key: value for key, value in props.items() if key not in ("id", "listId")})
        if bad:
            result.not_created[creation_id] = _err("invalidProperties", ", ".join(bad), bad)
            continue
        elsewhere = conn.execute("SELECT list_id FROM list_items WHERE id = ?", (item_id,)).fetchone()
        if elsewhere is not None and str(elsewhere["list_id"]) != list_id:
            result.not_created[creation_id] = _err("invalidProperties", "That id is taken.", ["id"])
            continue
        if elsewhere is None:
            kind = _item_kind(props.get("kind")) or "checkbox"
            payload = {
                "content": str(props.get("text") or "")[:TEXT_MAX],
                "type": kind,
                "depth": _depth(props.get("depth")) or 0,
                "isChecked": bool(props.get("done")) and kind == "checkbox",
                "isCollapsed": bool(props.get("collapsed")),
                "tags": _labels(props.get("labels")) or [],
            }
            if isinstance(props.get("order"), str):
                payload["order"] = props["order"]
            applied = _op(clock, list_id, item_id, "INSERT", payload, actor, conn)
            if not applied.get("ok"):
                result.not_created[creation_id] = _err("invalidProperties", str(applied.get("reason") or ""))
                continue
            conn.commit()
            known.add(item_id)
            details = {key: props[key] for key in ("notes", "dueAt", "remindAt") if props.get(key)}
            if details:
                _apply_item_details(ctx, list_id, item_id, details)
            if isinstance(props.get("members"), list) and props["members"]:
                _set_members(ctx, list_id, item_id, props["members"])
            calendar.add(item_id)
        # Already there (a retry after a lost answer): report it as made.
        result.created[creation_id] = {"id": item_id}
        changed = True

    for item_id, raw in update.items():
        patch = raw if isinstance(raw, dict) else {}
        if item_id not in known:
            result.not_updated[item_id] = _err("notFound")
            continue
        bad = _check_item_patch(patch)
        if bad:
            result.not_updated[item_id] = _err("invalidProperties", ", ".join(bad), bad)
            continue
        names = set(patch) - {"editedAt"}
        if names & ITEM_STRUCTURE and not full:
            result.not_updated[item_id] = _err("forbidden", "You can only change the items you were given.")
            continue
        if names & ITEM_CONTENT and not records.may_edit_item(conn, row, item_id, ctx.username):
            result.not_updated[item_id] = _err("forbidden", "This list is read-only for you.")
            continue
        when = _edit_time(ctx, patch.get("editedAt"))
        contested = [name for name in NEWEST_WINS if name in patch]
        older = _newer_fields(conn, list_id, item_id, contested, when)
        if older:
            # Someone changed these after this edit was made: theirs stays.
            patch = {name: value for name, value in patch.items() if name not in older}
        if "text" in patch:
            text = str(patch["text"])[:TEXT_MAX]
            _op(clock, list_id, item_id, "UPDATE_CONTENT", {"content": text}, actor, conn)
            calendar.add(item_id)
        move: dict[str, Any] = {}
        if "depth" in patch:
            move["depth"] = _depth(patch["depth"])
        if "order" in patch:
            move["order"] = str(patch["order"])
        if "collapsed" in patch:
            move["isCollapsed"] = bool(patch["collapsed"])
        if move:
            moved = _op(clock, list_id, item_id, "MOVE", move, actor, conn)
            if not moved.get("ok"):
                result.not_updated[item_id] = _err("invalidProperties", str(moved.get("reason") or ""))
                continue
        if "labels" in patch:
            _op(clock, list_id, item_id, "SET_TAGS", {"tags": _labels(patch["labels"]) or []}, actor, conn)
        _note_edits(conn, item_id, [name for name in contested if name not in older], when)
        conn.commit()
        _apply_item_details(ctx, list_id, item_id, patch)
        if "members" in patch:
            _set_members(ctx, list_id, item_id, patch["members"])
        result.updated[item_id] = None
        changed = True

    gone: list[tuple[str, list[tuple[str, str]]]] = []
    for item_id in destroy:
        if item_id not in known:
            result.not_destroyed[item_id] = _err("notFound")
            continue
        if not records.may_edit_item(conn, row, item_id, ctx.username):
            result.not_destroyed[item_id] = _err("forbidden", "This list is read-only for you.")
            continue
        refs = lists_db._drop_collab_rows(conn, item_id=item_id)
        _op(clock, list_id, item_id, "DELETE", {}, actor, conn)
        conn.execute("DELETE FROM next_list_edits WHERE item_id = ?", (item_id,))
        conn.commit()
        gone.append((item_id, refs))
        known.discard(item_id)
        calendar.discard(item_id)
        result.destroyed.append(item_id)
        changed = True

    for item_id, refs in gone:
        lists_db._purge_collab_calendars(conn, refs)
        lists_db._drop_list_calendar(conn, item_id)
    for item_id in calendar:
        lists_db._sync_list_calendar(conn, ctx.username, item_id)
    if changed:
        ctx.touched.add(list_id)


def _set_members(ctx: Ctx, list_id: str, item_id: str, raw: Any) -> None:
    names = _usernames(ctx, raw)
    if names is None:
        raise StoreError(400, "bad_request", "members")
    before = [str(row["username"]) for row in ctx.conn.execute("SELECT username FROM list_item_members WHERE item_id = ?", (item_id,))]
    lists_db.set_item_members(ctx.conn, list_id, item_id, ctx.username, names)
    ctx.also_tell |= _changed_names(before, names)


# ---- lists


def _check_list_props(props: Mapping[str, Any], *, creating: bool) -> list[str]:
    bad: list[str] = []
    for name, value in props.items():
        if name not in LIST_FIELDS:
            bad.append(name)
        elif name == "title" and not (isinstance(value, str) and value.strip() and len(value) <= 200):
            bad.append(name)
        elif name == "notes" and not isinstance(value, str):
            bad.append(name)
        elif name == "visibility" and value not in ("public", "private"):
            bad.append(name)
        elif name == "kind" and value not in ("todo", "bullet"):
            bad.append(name)
        elif name in ("readOnly", "allowForward") and not isinstance(value, bool):
            bad.append(name)
        elif name == "groupId" and not (value is None or (isinstance(value, str) and (value == "" or ID_RE.match(value)))):
            bad.append(name)
        elif name in ("participants", "tagIds") and not isinstance(value, list):
            bad.append(name)
    if creating and "title" not in props:
        bad.append("title")
    return bad


def _tag_ids(value: Any) -> list[int]:
    out: list[int] = []
    for raw in value if isinstance(value, list) else []:
        try:
            number = int(raw)
        except (TypeError, ValueError):
            continue
        if number > 0 and number not in out:
            out.append(number)
    return out


def _set_tags(ctx: Ctx, list_id: str, value: Any) -> None:
    if ctx.main is None:
        return
    from aird.db import user_tags as user_tags_db
    from aird.db.user_tag_collab import replace_artifact_tag_links

    replace_artifact_tag_links(
        ctx.main,
        owner_username=ctx.username,
        kind=user_tags_db.KIND_LIST,
        resource_key=list_id,
        tag_ids=_tag_ids(value),
    )


def _notify(ctx: Ctx, list_id: str, preview: str) -> None:
    from aird.plugins.collab.live import notify_event

    notify_event(ctx.conn, kind="list", artifact_id=list_id, actor=ctx.username, preview=preview)


def _set_lists(ctx: Ctx, create: dict[str, Any], update: dict[str, Any], destroy: list[str], result: SetResult) -> None:
    conn = ctx.conn
    for creation_id, raw in create.items():
        props = raw if isinstance(raw, dict) else {}
        bad = _check_list_props(props, creating=True)
        if bad:
            result.not_created[creation_id] = _err("invalidProperties", ", ".join(bad), bad)
            continue
        participants = None
        if "participants" in props:
            participants = _usernames(ctx, props["participants"])
            if participants is None:
                result.not_created[creation_id] = _err("invalidProperties", "participants", ["participants"])
                continue
        made = lists_db.create_list(
            conn,
            organizer=ctx.username,
            title=str(props["title"]).strip(),
            kind=str(props.get("kind") or "todo"),
            visibility=str(props.get("visibility") or "public"),
            items=[],
            participants=participants,
            notes=str(props.get("notes") or ""),
        )
        list_id = str(made.get("id") or "")
        if not list_id:
            result.not_created[creation_id] = _err("invalidProperties", "Could not create the list.")
            continue
        if props.get("groupId"):
            lists_db.set_list_group(conn, list_id, ctx.username, str(props["groupId"]))
        if props.get("readOnly") or props.get("allowForward"):
            lists_db.update_list(
                conn, list_id, ctx.username, read_only=props.get("readOnly"), allow_forward=props.get("allowForward")
            )
        if "tagIds" in props:
            _set_tags(ctx, list_id, props["tagIds"])
        result.created[creation_id] = {"id": list_id}
        ctx.touched.add(list_id)

    for list_id, raw in update.items():
        patch = raw if isinstance(raw, dict) else {}
        row = records.list_row(conn, list_id)
        if not records.may_view(conn, row, ctx.username):
            result.not_updated[list_id] = _err("notFound")
            continue
        assert row is not None
        bad = _check_list_props(patch, creating=False)
        if bad:
            result.not_updated[list_id] = _err("invalidProperties", ", ".join(bad), bad)
            continue
        mine = str(row["organizer"]) == ctx.username
        owner_fields = set(patch) - {"groupId"}
        if owner_fields and not mine:
            result.not_updated[list_id] = _err("forbidden", "Only the list's owner can change that.")
            continue
        if "groupId" in patch and not lists_db.set_list_group(conn, list_id, ctx.username, str(patch["groupId"] or "")):
            result.not_updated[list_id] = _err("invalidProperties", "groupId", ["groupId"])
            continue
        if owner_fields - {"tagIds"}:
            participants = None
            if "participants" in patch:
                participants = _usernames(ctx, patch["participants"])
                if participants is None:
                    result.not_updated[list_id] = _err("invalidProperties", "participants", ["participants"])
                    continue
                ctx.also_tell |= _changed_names(lists_db.shared_with_usernames(conn, list_id), participants)
            detail = lists_db.update_list(
                conn,
                list_id,
                ctx.username,
                title=patch.get("title"),
                kind=patch.get("kind"),
                visibility=patch.get("visibility"),
                participants=participants,
                notes=patch.get("notes"),
                allow_forward=patch.get("allowForward"),
                read_only=patch.get("readOnly"),
            )
            if not detail:
                result.not_updated[list_id] = _err("invalidProperties", "Could not update the list.")
                continue
            _notify(ctx, list_id, "Updated the list")
        if "tagIds" in patch:
            _set_tags(ctx, list_id, patch["tagIds"])
        result.updated[list_id] = None
        ctx.touched.add(list_id)

    for list_id in destroy:
        row = records.list_row(conn, list_id)
        if not records.may_view(conn, row, ctx.username):
            result.not_destroyed[list_id] = _err("notFound")
            continue
        assert row is not None
        from aird.next.lists import live

        # Everyone who could have it open, worked out while it is still there to ask about.
        audience = live.could_be_looking(conn, list_id)
        if str(row["organizer"]) == ctx.username:
            item_ids = [str(item["id"]) for item in records.item_rows(conn, list_id)]
            if not lists_db.delete_list(conn, list_id, ctx.username):
                result.not_destroyed[list_id] = _err("forbidden")
                continue
            with conn:
                conn.executemany("DELETE FROM next_list_edits WHERE item_id = ?", [(item_id,) for item_id in item_ids])
            states.forget_scope(conn, f"items:{list_id}")
            ctx.also_tell |= audience
        elif not lists_db.leave_shared_list(conn, list_id, ctx.username):
            result.not_destroyed[list_id] = _err("forbidden")
            continue
        result.destroyed.append(list_id)
        ctx.touched.add(list_id)
        ctx.index_changed = True


def _changed_names(before: list[str], after: list[str]) -> set[str]:
    """Names (as stored) that are in one of the two lists but not the other, ignoring case."""
    old = {name.casefold(): name for name in before if name}
    new = {name.casefold(): name for name in after if name}
    return {old[key] for key in old.keys() - new.keys()} | {new[key] for key in new.keys() - old.keys()}


# ---- groups


def _check_group_props(props: Mapping[str, Any], *, creating: bool) -> list[str]:
    bad: list[str] = []
    for name, value in props.items():
        if name not in GROUP_FIELDS:
            bad.append(name)
        elif name == "name" and not (isinstance(value, str) and value.strip() and len(value) <= 80):
            bad.append(name)
        elif name == "sortOrder" and (isinstance(value, bool) or not isinstance(value, int)):
            bad.append(name)
        elif name == "participants" and not isinstance(value, list):
            bad.append(name)
    if creating and "name" not in props:
        bad.append("name")
    return bad


def _set_groups(ctx: Ctx, create: dict[str, Any], update: dict[str, Any], destroy: list[str], result: SetResult) -> None:
    conn = ctx.conn
    for creation_id, raw in create.items():
        props = raw if isinstance(raw, dict) else {}
        bad = _check_group_props(props, creating=True)
        if bad:
            result.not_created[creation_id] = _err("invalidProperties", ", ".join(bad), bad)
            continue
        made = lists_db.create_group(conn, ctx.username, str(props["name"]))
        if not made:
            result.not_created[creation_id] = _err("invalidProperties", "name", ["name"])
            continue
        group_id = str(made["id"])
        if "sortOrder" in props:
            lists_db.update_group(conn, ctx.username, group_id, name=None, sort_order=int(props["sortOrder"]))
        if props.get("participants"):
            names = _usernames(ctx, props["participants"])
            if names is not None:
                lists_db.set_group_participants(conn, group_id, ctx.username, names)
                ctx.also_tell |= set(names)
        result.created[creation_id] = {"id": group_id}
        ctx.touched_groups.add(group_id)

    for group_id, raw in update.items():
        patch = raw if isinstance(raw, dict) else {}
        row = lists_db._group_row(conn, group_id)
        if row is None or not lists_db._same_name(row["owner_username"], ctx.username):
            result.not_updated[group_id] = _err("notFound")
            continue
        bad = _check_group_props(patch, creating=False)
        if bad:
            result.not_updated[group_id] = _err("invalidProperties", ", ".join(bad), bad)
            continue
        if "name" in patch or "sortOrder" in patch:
            lists_db.update_group(
                conn,
                ctx.username,
                group_id,
                name=patch.get("name"),
                sort_order=int(patch["sortOrder"]) if "sortOrder" in patch else None,
            )
        if "participants" in patch:
            names = _usernames(ctx, patch["participants"])
            if names is None:
                result.not_updated[group_id] = _err("invalidProperties", "participants", ["participants"])
                continue
            before = lists_db._group_participants(conn, group_id)
            lists_db.set_group_participants(conn, group_id, ctx.username, names)
            ctx.also_tell |= _changed_names(before, names)
        result.updated[group_id] = None
        ctx.touched_groups.add(group_id)

    for group_id in destroy:
        row = lists_db._group_row(conn, group_id)
        if row is None or not lists_db._same_name(row["owner_username"], ctx.username):
            result.not_destroyed[group_id] = _err("notFound")
            continue
        ctx.also_tell |= set(lists_db._group_participants(conn, group_id))
        if not lists_db.delete_group(conn, ctx.username, group_id):
            result.not_destroyed[group_id] = _err("forbidden")
            continue
        result.destroyed.append(group_id)
        ctx.touched_groups.add(group_id)


Reader = Callable[[Ctx], Any]
