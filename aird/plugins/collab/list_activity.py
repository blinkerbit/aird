"""Who changed what in a list, what is new for each person, and change alerts.

Every write to list items goes through :func:`snapshot` before and
:func:`record_item` after (``lists_db`` and ``list_sync.apply_op`` do this), so
each change has a person, whichever app or API made it. Rows are kept
:data:`KEEP_DAYS` days.

What a person sees as new is the *net* change since they last looked
(:func:`net_changes`): check then uncheck is nothing, an edit back to the old
text is nothing, an item added and deleted in between never shows, and their
own changes never count.

Alerts wait for a pause (:data:`QUIET_MS` after the last change, at most
:data:`LONGEST_MS` after the first; :func:`send_due_alerts` runs on worker 0)
and are worked out from the net change when sent.

End-to-end lists (:mod:`aird.next.lists.e2ee`): the before and after values
kept here are the sealed values as written (never clipped), so the activity
log holds no plain text; the device opens them. The server can't word their
alerts, so they say "Asha changed a list" and carry the sealed text the
writing device sent (``push``); "Shared with you" names no title.
"""

from __future__ import annotations

import json
import logging
import secrets
import sqlite3
import time
from typing import Any

logger = logging.getLogger(__name__)

ACTIVITY_SCHEMA = """
CREATE TABLE IF NOT EXISTS list_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list_id TEXT NOT NULL,
    item_id TEXT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    field TEXT,
    before TEXT,
    after TEXT,
    text TEXT,
    item_json TEXT,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_list_activity_list_at ON list_activity(list_id, at);
CREATE TABLE IF NOT EXISTS list_seen (
    list_id TEXT NOT NULL,
    username TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (list_id, username)
);
CREATE TABLE IF NOT EXISTS list_alert_queue (
    list_id TEXT PRIMARY KEY,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL
);
"""

KEEP_DAYS = 30
QUIET_MS = 2 * 60 * 1000
LONGEST_MS = 10 * 60 * 1000
ENTRY_LIMIT = 300
ACTOR_PREFIX = "next:"
#: Fields compared for the net change, and the action each change is recorded as.
#: The Planner's (docs/planner-api.md §2): status, priority, start, repeat and assignees.
FIELDS = ("done", "text", "notes", "due", "status", "priority", "start", "repeat", "assignees")
#: Planner fields: the action each is recorded as, and the mark it makes.
PLANNER_ACTIONS = {"status": "status", "priority": "priority", "start": "start", "repeat": "repeat", "assignees": "assign"}
_ITEM_COLUMNS = "id, list_id, text, done, notes, due_at, kind, depth, order_key, labels_json, collapsed"
_PLANNER_COLUMNS = ", status, priority, start_at, repeat_rule"


def now_ms() -> int:
    return int(time.time() * 1000)


def actor_name(actor: str) -> str:
    name = str(actor or "").strip()
    if name.startswith(ACTOR_PREFIX):
        name = name[len(ACTOR_PREFIX):]
    return name


def snapshot(conn: sqlite3.Connection, item_id: str) -> dict[str, Any] | None:
    """An item as it is now, for :func:`record_item`; None if it isn't there."""
    planner = True
    try:
        row = conn.execute(f"SELECT {_ITEM_COLUMNS}{_PLANNER_COLUMNS} FROM list_items WHERE id = ?", (item_id,)).fetchone()
    except sqlite3.OperationalError:
        planner = False
        try:
            row = conn.execute(f"SELECT {_ITEM_COLUMNS} FROM list_items WHERE id = ?", (item_id,)).fetchone()
        except sqlite3.Error:
            return None
    except sqlite3.Error:
        return None
    if row is None:
        return None
    try:
        labels = json.loads(row["labels_json"] or "[]")
    except (TypeError, ValueError):
        labels = []
    extra: dict[str, Any] = {"status": "", "priority": "", "start": "", "repeat": "", "assignees": ""}
    if planner:
        stored = str(row["status"] or "")
        extra = {
            "status": "done" if row["done"] else (stored if stored in ("todo", "doing", "blocked") else "todo"),
            "priority": str(row["priority"] or "none"),
            "start": str(row["start_at"] or ""),
            "repeat": str(row["repeat_rule"] or ""),
            "assignees": _assignee_text(conn, item_id),
        }
    return {
        **extra,
        "id": str(row["id"]),
        "list_id": str(row["list_id"]),
        "text": str(row["text"] or ""),
        "done": bool(row["done"]),
        "notes": str(row["notes"] or ""),
        "due": str(row["due_at"] or ""),
        "kind": str(row["kind"] or "checkbox"),
        "depth": int(row["depth"] or 0),
        "order": str(row["order_key"] or ""),
        "labels": labels if isinstance(labels, list) else [],
        "collapsed": bool(row["collapsed"]),
    }


def _assignee_text(conn: sqlite3.Connection, item_id: str) -> str:
    try:
        rows = conn.execute("SELECT username FROM list_item_assignees WHERE item_id = ?", (item_id,)).fetchall()
    except sqlite3.Error:
        return ""
    return ",".join(sorted((str(row[0]) for row in rows), key=str.casefold))


def _value(field: str, item: dict[str, Any]) -> str:
    value = item.get(field)
    if field == "done":
        return "1" if value else "0"
    return str(value or "")


def _restore_shape(item: dict[str, Any]) -> dict[str, Any]:
    return {
        "text": item["text"],
        "kind": item["kind"],
        "done": item["done"],
        "depth": item["depth"],
        "order": item["order"],
        "notes": item["notes"],
        "labels": item["labels"],
    }


def _clip(text: str, size: int = 500) -> str:
    """Kept text, clipped; a sealed value (an end-to-end line) is kept whole or it couldn't be opened."""
    from aird.next.lists import e2ee

    return text if e2ee.sealed_ok(text) else text[:size]


def _e2e(conn: sqlite3.Connection, list_id: str) -> bool:
    from aird.next.lists import e2ee

    return e2ee.is_e2e(conn, list_id)


def _insert(
    conn: sqlite3.Connection,
    list_id: str,
    item_id: str | None,
    actor: str,
    action: str,
    *,
    field: str | None = None,
    before: str | None = None,
    after: str | None = None,
    text: str = "",
    item_json: str | None = None,
    at: int | None = None,
) -> None:
    conn.execute(
        "INSERT INTO list_activity (list_id, item_id, actor, action, field, before, after, text, item_json, at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        (list_id, item_id, actor, action, field, before, after, _clip(text), item_json, at or now_ms()),
    )


def _queue(conn: sqlite3.Connection, list_id: str, at: int) -> None:
    conn.execute(
        "INSERT INTO list_alert_queue (list_id, first_at, last_at) VALUES (?, ?, ?) "
        "ON CONFLICT(list_id) DO UPDATE SET last_at = excluded.last_at",
        (list_id, at, at),
    )


def record_item(
    conn: sqlite3.Connection,
    list_id: str,
    item_id: str,
    actor: str,
    before: dict[str, Any] | None,
    after: dict[str, Any] | None = None,
    *,
    look: bool = True,
) -> None:
    """Record what changed between *before* and the item now (or *after*).

    Call it inside the writer's transaction, before its commit. Never raises:
    a list change must not fail because its history could not be written.
    """
    try:
        _record_item(conn, list_id, item_id, actor_name(actor), before, snapshot(conn, item_id) if look else after)
    except sqlite3.Error:
        logger.debug("list activity: could not record %s", item_id, exc_info=True)


def _record_item(
    conn: sqlite3.Connection,
    list_id: str,
    item_id: str,
    actor: str,
    before: dict[str, Any] | None,
    after: dict[str, Any] | None,
) -> None:
    if not actor or (before is None and after is None):
        return
    at = now_ms()
    wrote = False
    if before is None and after is not None:
        _insert(conn, list_id, item_id, actor, "add", field="text", after=after["text"], text=after["text"], at=at)
        wrote = True
    elif before is not None and after is None:
        _insert(
            conn,
            list_id,
            item_id,
            actor,
            "delete",
            before=before["text"],
            text=before["text"],
            item_json=json.dumps(_restore_shape(before)),
            at=at,
        )
        wrote = True
    elif before is not None and after is not None:
        text = after["text"]
        if before["done"] != after["done"]:
            _insert(
                conn, list_id, item_id, actor, "check" if after["done"] else "uncheck",
                field="done", before=_value("done", before), after=_value("done", after), text=text, at=at,
            )
            wrote = True
        if before["text"] != after["text"]:
            _insert(conn, list_id, item_id, actor, "edit", field="text", before=before["text"], after=after["text"], text=text, at=at)
            wrote = True
        if before["notes"] != after["notes"]:
            _insert(conn, list_id, item_id, actor, "note", field="notes", before=before["notes"], after=after["notes"], text=text, at=at)
            wrote = True
        if before["due"] != after["due"]:
            _insert(conn, list_id, item_id, actor, "due", field="due", before=before["due"], after=after["due"], text=text, at=at)
            wrote = True
        if before["labels"] != after["labels"]:
            _insert(
                conn, list_id, item_id, actor, "labels", field="labels",
                before=json.dumps(before["labels"]), after=json.dumps(after["labels"]), text=text, at=at,
            )
            wrote = True
        for name, action in PLANNER_ACTIONS.items():
            old_value, new_value = str(before.get(name) or ""), str(after.get(name) or "")
            if old_value == new_value:
                continue
            if name == "status" and before["done"] != after["done"] and {old_value, new_value} & {"done"}:
                # A tick says it already ("check" / "uncheck").
                continue
            _insert(conn, list_id, item_id, actor, action, field=name, before=old_value, after=new_value, text=text, at=at)
            wrote = True
        if (before["order"], before["depth"]) != (after["order"], after["depth"]):
            _insert(conn, list_id, item_id, actor, "move", field="order", text=text, at=at)
    if wrote:
        _queue(conn, list_id, at)


def record_list(conn: sqlite3.Connection, list_id: str, actor: str, action: str, *, before: str = "", after: str = "", item_id: str | None = None, text: str = "") -> None:
    """A change without an item snapshot: ``rename`` (titles), ``move`` (a reorder) or ``members``."""
    try:
        name = actor_name(actor)
        if not name:
            return
        at = now_ms()
        # Not queued for an alert: these never make a mark (they show in Activity).
        _insert(conn, list_id, item_id, name, action, before=before or None, after=after or None, text=text, at=at)
    except sqlite3.Error:
        logger.debug("list activity: could not record %s on %s", action, list_id, exc_info=True)


# ---- seen


def seen_at(conn: sqlite3.Connection, list_id: str, username: str) -> int | None:
    row = conn.execute(
        "SELECT seen_at FROM list_seen WHERE list_id = ? AND username = ?", (list_id, username)
    ).fetchone()
    return int(row[0]) if row else None


def mark_seen(conn: sqlite3.Connection, list_id: str, username: str, at: int | None = None) -> int:
    when = at or now_ms()
    conn.execute(
        "INSERT INTO list_seen (list_id, username, seen_at) VALUES (?, ?, ?) "
        "ON CONFLICT(list_id, username) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)",
        (list_id, username, when),
    )
    conn.commit()
    return seen_at(conn, list_id, username) or when


def members(conn: sqlite3.Connection, list_id: str) -> set[str]:
    """People a list's changes count for: its organizer, participants, item members, chats and tags."""
    from aird.plugins.collab.live import audience_names

    names = set(audience_names(conn, "list", list_id))
    row = conn.execute("SELECT organizer FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if row is not None:
        names.add(str(row[0] or ""))
    return {name.strip() for name in names if name and name.strip()}


def start_baselines(conn: sqlite3.Connection, list_id: str, names: set[str]) -> None:
    """Give members who never looked a starting point just before the latest burst of changes."""
    if not names:
        return
    row = conn.execute(
        "SELECT MIN(at) FROM list_activity WHERE list_id = ? AND at >= ?", (list_id, now_ms() - LONGEST_MS)
    ).fetchone()
    start = int(row[0]) - 1 if row and row[0] is not None else now_ms() - 5000
    conn.executemany(
        "INSERT OR IGNORE INTO list_seen (list_id, username, seen_at) VALUES (?, ?, ?)",
        [(list_id, name, start) for name in sorted(names)],
    )
    conn.commit()


def after_change(conn: sqlite3.Connection, list_id: str) -> None:
    """Run after any list write: set baselines and tell members their counts may have moved."""
    try:
        names = members(conn, list_id)
        start_baselines(conn, list_id, names)
    except sqlite3.Error:
        logger.debug("list activity: baselines for %s failed", list_id, exc_info=True)
        return
    try:
        from aird.next.notifications import live as notify_live

        for name in names:
            notify_live.lists_changed(name)
    except Exception:
        logger.debug("list activity: unread ping for %s failed", list_id, exc_info=True)


def tell_shared(conn: sqlite3.Connection, list_id: str, actor: str, names: set[str]) -> None:
    """People just given a list: "Shared with you" in Notifications, and nothing counted as new yet."""
    who = actor_name(actor)
    people = {name for name in names if name and name.casefold() != who.casefold()}
    if not people:
        return
    try:
        row = conn.execute("SELECT title FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
        title = str(row[0] or "List") if row else "List"
        if _e2e(conn, list_id):
            # The title is sealed, and the new person has no key for it yet.
            title = "A list"
        at = now_ms()
        for name in people:
            mark_seen(conn, list_id, name, at)
        from aird.next.notifications import store as notifications

        for name in sorted(people):
            notifications.put(
                conn,
                name,
                kind="list.shared",
                group=f"list:{list_id}:shared",
                title=title,
                body="Shared with you",
                url=f"/lists?id={list_id}",
                actors=[who],
                push=True,
            )
    except Exception:
        logger.debug("list activity: telling people about %s failed", list_id, exc_info=True)


# ---- net change


def _rows_since(conn: sqlite3.Connection, list_id: str, since: int) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM list_activity WHERE list_id = ? AND at > ? ORDER BY at, id", (list_id, since)
    ).fetchall()


def _current(conn: sqlite3.Connection, item_ids: list[str]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for item_id in item_ids:
        item = snapshot(conn, item_id)
        if item is not None:
            out[item_id] = item
    return out


def net_changes(conn: sqlite3.Connection, list_id: str, viewer: str, since: int | None = None) -> dict[str, Any]:
    """``{seenAt, changes, marks, removed}`` for *viewer* (see docs/blinks-notifications-api.md)."""
    seen = seen_at(conn, list_id, viewer) if since is None else since
    if seen is None:
        return {"seenAt": None, "changes": 0, "marks": [], "removed": []}
    rows = _rows_since(conn, list_id, seen)
    by_item: dict[str, list[sqlite3.Row]] = {}
    for row in rows:
        if row["item_id"]:
            by_item.setdefault(str(row["item_id"]), []).append(row)
    current = _current(conn, list(by_item))
    me = viewer.casefold()
    marks: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []
    for item_id, item_rows in by_item.items():
        others = [row for row in item_rows if str(row["actor"]).casefold() != me]
        if not others:
            continue
        added_here = item_rows[0]["action"] == "add"
        now = current.get(item_id)
        if now is None:
            if added_here:
                continue
            gone = [row for row in item_rows if row["action"] == "delete"]
            if not gone or str(gone[-1]["actor"]).casefold() == me:
                continue
            last = gone[-1]
            try:
                item = json.loads(last["item_json"] or "{}")
            except (TypeError, ValueError):
                item = {}
            removed.append({"itemId": item_id, "by": str(last["actor"]), "at": int(last["at"]), "text": str(last["text"] or ""), "item": item})
            continue
        if added_here and str(item_rows[0]["actor"]).casefold() != me:
            last = others[-1]
            marks.append({"itemId": item_id, "change": "added", "by": str(last["actor"]), "at": int(last["at"])})
            continue
        changed: list[tuple[str, sqlite3.Row, str]] = []
        for field in FIELDS:
            touched = [row for row in item_rows if row["field"] == field and row["action"] != "add"]
            if not touched or str(touched[-1]["actor"]).casefold() == me:
                continue
            first_before = str(touched[0]["before"] or "")
            if first_before == _value(field, now):
                continue
            changed.append((field, touched[-1], first_before))
        if not changed:
            continue
        latest = max((entry[1] for entry in changed), key=lambda row: (int(row["at"]), int(row["id"])))
        mark: dict[str, Any] = {"itemId": item_id, "by": str(latest["actor"]), "at": int(latest["at"])}
        fields = {entry[0] for entry in changed}
        if "text" in fields:
            mark["change"] = "edited"
            mark["before"] = next(entry[2] for entry in changed if entry[0] == "text")
        elif len(fields) > 1:
            mark["change"] = "changed"
        else:
            field = next(iter(fields))
            mark["change"] = {
                "done": "checked" if now["done"] else "unchecked",
                "notes": "notes",
                "due": "due",
                "status": "status",
                "priority": "priority",
                "start": "start",
                "repeat": "repeat",
                "assignees": "assigned",
            }[field]
        marks.append(mark)
    marks.sort(key=lambda mark: -mark["at"])
    removed.sort(key=lambda entry: -entry["at"])
    return {"seenAt": seen, "changes": len(marks) + len(removed), "marks": marks, "removed": removed}


def entries(conn: sqlite3.Connection, list_id: str, limit: int = ENTRY_LIMIT) -> list[dict[str, Any]]:
    since = now_ms() - KEEP_DAYS * 86400 * 1000
    rows = conn.execute(
        "SELECT * FROM list_activity WHERE list_id = ? AND at > ? ORDER BY at DESC, id DESC LIMIT ?",
        (list_id, since, limit),
    ).fetchall()
    out = []
    for row in rows:
        entry: dict[str, Any] = {
            "id": f"a_{row['id']}",
            "by": str(row["actor"]),
            "at": int(row["at"]),
            "action": str(row["action"]),
            "itemId": str(row["item_id"]) if row["item_id"] else None,
            "text": str(row["text"] or ""),
        }
        shown = ("edit", "rename", "note", "due", "repeat-done", *PLANNER_ACTIONS.values())
        if row["action"] in shown and row["before"] is not None:
            entry["before"] = str(row["before"])
        if row["action"] in shown and row["after"] is not None:
            entry["after"] = str(row["after"])
        out.append(entry)
    return out


def display_names(conn: sqlite3.Connection, usernames: set[str]) -> list[dict[str, str]]:
    names = sorted(name for name in usernames if name)
    if not names:
        return []
    found: dict[str, str] = {}
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "display_name" in cols:
            marks = ",".join("?" for _ in names)
            for row in conn.execute(f"SELECT username, display_name FROM users WHERE username IN ({marks})", names):
                if row[1]:
                    found[str(row[0])] = str(row[1])
    except sqlite3.Error:
        pass
    return [{"username": name, "name": found.get(name, name)} for name in names]


def activity(conn: sqlite3.Connection, list_id: str, viewer: str) -> dict[str, Any]:
    """The reply of ``GET /api/next/lists/activity``."""
    net = net_changes(conn, list_id, viewer)
    found = entries(conn, list_id)
    people = {entry["by"] for entry in found}
    people |= {mark["by"] for mark in net["marks"]}
    people |= {entry["by"] for entry in net["removed"]}
    return {"listId": list_id, **net, "entries": found, "people": display_names(conn, people)}


def unread(conn: sqlite3.Connection, username: str) -> dict[str, Any]:
    """``{total, lists: [{id, count}]}``: lists *username* is a member of with something new."""
    rows = conn.execute(
        "SELECT s.list_id AS list_id, s.seen_at AS seen_at FROM list_seen s "
        "WHERE s.username = ? AND EXISTS (SELECT 1 FROM list_activity a WHERE a.list_id = s.list_id "
        "AND a.at > s.seen_at AND a.actor != ? COLLATE NOCASE)",
        (username, username),
    ).fetchall()
    lists = []
    for row in rows:
        list_id = str(row["list_id"])
        if username.casefold() not in {name.casefold() for name in members(conn, list_id)}:
            continue
        count = net_changes(conn, list_id, username, since=int(row["seen_at"]))["changes"]
        if count:
            lists.append({"id": list_id, "count": count})
    return {"total": sum(entry["count"] for entry in lists), "lists": lists}


# ---- alerts

_VERBS = {
    "checked": "checked",
    "unchecked": "unchecked",
    "added": "added",
    "edited": "edited",
    "removed": "removed",
    "notes": "updated",
    "due": "updated",
    "changed": "updated",
    "status": "updated",
    "priority": "updated",
    "start": "updated",
    "repeat": "updated",
    "assigned": "updated",
}
_VERB_ORDER = ("checked", "added", "edited", "removed", "unchecked", "updated")


def _short(text: str, size: int = 40) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= size else text[: size - 1].rstrip() + "…"


def _join(parts: list[str]) -> str:
    if len(parts) <= 1:
        return "".join(parts)
    return ", ".join(parts[:-1]) + " and " + parts[-1]


def _things(names: list[str]) -> str:
    if len(names) <= 3:
        return _join(names)
    return _join(names[:2] + [f"{len(names) - 2} more"])


def alert_text(conn: sqlite3.Connection, net: dict[str, Any], names: dict[str, str]) -> str:
    """"Asha checked Milk and Eggs and added Bread", or "Asha, Ravi and 1 other made 9 changes"."""
    people: list[str] = []
    for entry in sorted(net["marks"] + net["removed"], key=lambda entry: -entry["at"]):
        if entry["by"] not in people:
            people.append(entry["by"])
    if not people:
        return ""
    labels = [names.get(person, person) for person in people]
    if len(people) > 1:
        who = _join(labels) if len(labels) <= 2 else f"{labels[0]}, {labels[1]} and {len(labels) - 2} other{'s' if len(labels) > 3 else ''}"
        return f"{who} made {net['changes']} changes"
    texts: dict[str, list[str]] = {}
    current = _current(conn, [mark["itemId"] for mark in net["marks"]])
    for mark in sorted(net["marks"], key=lambda mark: mark["at"]):
        item = current.get(mark["itemId"])
        texts.setdefault(_VERBS[mark["change"]], []).append(_short(item["text"] if item else ""))
    for entry in sorted(net["removed"], key=lambda entry: entry["at"]):
        texts.setdefault("removed", []).append(_short(entry["text"]))
    phrases = [f"{verb} {_things(texts[verb])}" for verb in _VERB_ORDER if verb in texts]
    return f"{labels[0]} {_join(phrases)}"


def _due(conn: sqlite3.Connection, now: int) -> list[str]:
    rows = conn.execute(
        "SELECT list_id FROM list_alert_queue WHERE last_at <= ? OR first_at <= ?", (now - QUIET_MS, now - LONGEST_MS)
    ).fetchall()
    return [str(row[0]) for row in rows]


def send_due_alerts(conn: sqlite3.Connection, now: int | None = None) -> int:
    """Send the alerts whose wait is over. Returns how many people were told."""
    from aird.next.notifications import store as notifications

    when = now or now_ms()
    told = 0
    for list_id in _due(conn, when):
        conn.execute("DELETE FROM list_alert_queue WHERE list_id = ?", (list_id,))
        conn.commit()
        row = conn.execute("SELECT title FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
        if row is None:
            continue
        title = str(row[0] or "List")
        group = f"list:{list_id}"
        names = members(conn, list_id)
        start_baselines(conn, list_id, names)
        sealed = _sealed_alert(conn, list_id)
        for name in sorted(names):
            net = net_changes(conn, list_id, name)
            if not net["changes"]:
                notifications.take_back(conn, name, group, kind="list.changes")
                continue
            actors = []
            for entry in sorted(net["marks"] + net["removed"], key=lambda entry: -entry["at"]):
                if entry["by"] not in actors:
                    actors.append(entry["by"])
            labels = {person["username"]: person["name"] for person in display_names(conn, set(actors))}
            if sealed is not None:
                # End-to-end: general words here; the device that changed it sealed the detail.
                notifications.put(
                    conn,
                    name,
                    kind="list.changes",
                    group=group,
                    actors=actors,
                    title=sealed["fallback_title"],
                    body=sealed_alert_text(net, labels),
                    url=f"/lists?id={list_id}",
                    count=net["changes"],
                    replace=True,
                    push=True,
                    sealed=sealed["push"],
                )
                told += 1
                continue
            body = alert_text(conn, net, labels)
            notifications.put(
                conn,
                name,
                kind="list.changes",
                group=group,
                actors=actors,
                title=title,
                body=body,
                url=f"/lists?id={list_id}",
                count=net["changes"],
                replace=True,
                push=True,
            )
            told += 1
    return told


def _sealed_alert(conn: sqlite3.Connection, list_id: str) -> dict[str, Any] | None:
    """For an end-to-end list: ``{fallback_title, push}`` (push: the newest sealed alert a device sent, or None)."""
    if not _e2e(conn, list_id):
        return None
    from aird.next.lists import e2ee

    return {"fallback_title": e2ee.FALLBACK_TITLE, "push": e2ee.push_of(conn, e2ee.KIND, list_id, "alert")}


def sealed_alert_text(net: dict[str, Any], names: dict[str, str]) -> str:
    """"Asha changed a list", "Asha and Ravi changed a list" (no titles or lines: they are sealed)."""
    people: list[str] = []
    for entry in sorted(net["marks"] + net["removed"], key=lambda entry: -entry["at"]):
        if entry["by"] not in people:
            people.append(entry["by"])
    labels = [names.get(person, person) for person in people]
    if not labels:
        return "A list changed"
    if len(labels) > 2:
        who = f"{labels[0]}, {labels[1]} and {len(labels) - 2} other{'s' if len(labels) > 3 else ''}"
    else:
        who = _join(labels)
    return f"{who} changed a list"


def prune(conn: sqlite3.Connection, now: int | None = None) -> None:
    when = now or now_ms()
    conn.execute("DELETE FROM list_activity WHERE at < ?", (when - KEEP_DAYS * 86400 * 1000,))
    conn.commit()


def state_token() -> str:
    return secrets.token_hex(6)
