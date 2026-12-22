"""Lists as the web engine's records: ``List`` and ``ListGroup`` (one person's
index, account ``me``) and ``ListItem`` (one list's items, account = the list id).

Built from the same tables and access rules as the old Lists page
(:mod:`aird.plugins.collab.lists_db`), with camelCase fields. Each record holds
exactly what a reader sees, so its digest changes exactly when what they see
changes (see :mod:`aird.next.lists.states`).
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable
from typing import Any

from aird.plugins.collab import chat_access, lists_db

ME = "me"
TYPE_LIST = "List"
TYPE_GROUP = "ListGroup"
TYPE_ITEM = "ListItem"
TYPES = (TYPE_LIST, TYPE_GROUP, TYPE_ITEM)

#: Item kinds, as stored.
KINDS = ("checkbox", "bullet", "paragraph")
#: Deepest indent the old engine allows (and so the server keeps).
MAX_DEPTH = 5


def _labels(raw: Any) -> list[str]:
    try:
        value = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for tag in value:
        name = str(tag or "").strip().lstrip("#")
        if name and name not in out:
            out.append(name)
    return out


def _stamp(value: Any) -> str | None:
    text = str(value or "").strip()
    return text or None


def item_rows(conn: sqlite3.Connection, list_id: str) -> list[sqlite3.Row]:
    """A list's items in reading order: by order key (plain text order), then age, then id."""
    return conn.execute(
        "SELECT * FROM list_items WHERE list_id = ? "
        "ORDER BY COALESCE(order_key, printf('%020d', sort_order)), created_at, id",
        (list_id,),
    ).fetchall()


def item_record(
    row: sqlite3.Row,
    members: list[str],
    events: int,
    groups: tuple[list[dict[str, Any]], list[str]] | None = None,
    planner: tuple[dict[str, Any] | None, dict[str, int] | None] | None = None,
) -> dict[str, Any]:
    """One line's record. *planner*: (its assignees, blockers and comment count; its sub-task counts) while the
    ``planner`` flag is on, which adds the Planner's fields (docs/planner-api.md §2); None leaves them out."""
    kind = lists_db.item_kind(row["kind"])
    text = str(row["text"] or "")
    # The old sync engine stores an empty item as a single space.
    if text == " ":
        text = ""
    record = {
        "id": str(row["id"]),
        "listId": str(row["list_id"]),
        "kind": kind,
        "text": text,
        "done": bool(row["done"]) if kind == "checkbox" else False,
        "depth": max(0, min(MAX_DEPTH, int(row["depth"] or 0))),
        "order": str(row["order_key"] or f"{int(row['sort_order'] or 0):020d}"),
        "collapsed": bool(row["collapsed"]),
        "labels": _labels(row["labels_json"]),
        "notes": str(row["notes"] or ""),
        "dueAt": _stamp(row["due_at"]) if kind == "checkbox" else None,
        "remindAt": _stamp(row["remind_at"]) if kind == "checkbox" else None,
        "members": sorted(members, key=str.casefold),
        # Groups on the line's people ({id, kind, name, members, state}; the same for every reader) and exceptions.
        "groups": groups[0] if groups else [],
        "except": groups[1] if groups else [],
        "eventCount": int(events),
        "createdAt": str(row["created_at"] or ""),
        "updatedAt": str(row["updated_at"] or ""),
    }
    if planner is not None:
        from aird.next.lists import tasks

        record.update(tasks.fields(row, kind, planner[0], planner[1]))
    return record


def _planner_on() -> bool:
    from aird.next.lists import tasks

    return tasks.on()


def _chunks(values: list[str], size: int = 400) -> list[list[str]]:
    return [values[start : start + size] for start in range(0, len(values), size)]


def _line_groups(conn: sqlite3.Connection, list_id: str) -> dict[str, tuple[list[dict[str, Any]], list[str]]]:
    """Groups and exceptions on each line's people, by line id (only lines that have some)."""
    return _line_groups_of(conn, [list_id])


def _line_groups_of(conn: sqlite3.Connection, list_ids: list[str]) -> dict[str, tuple[list[dict[str, Any]], list[str]]]:
    from aird.next.tags import groups as tag_groups

    out: dict[str, tuple[list[dict[str, Any]], list[str]]] = {}
    rows: list[Any] = []
    excepted: list[Any] = []
    try:
        for chunk in _chunks(sorted(set(list_ids))):
            marks = ",".join("?" for _ in chunk)
            rows += conn.execute(
                "SELECT g.item_id, g.group_id, g.title, g.created_by FROM collab_people_groups g "
                f"JOIN list_items i ON i.id = g.item_id WHERE g.kind = 'line' AND i.list_id IN ({marks}) ORDER BY g.added_at, g.group_id",
                chunk,
            ).fetchall()
            excepted += conn.execute(
                "SELECT e.item_id, e.username FROM collab_people_except e "
                f"JOIN list_items i ON i.id = e.item_id WHERE e.kind = 'line' AND i.list_id IN ({marks})",
                chunk,
            ).fetchall()
    except sqlite3.OperationalError:
        return out
    for row in rows:
        shown = tag_groups.info(conn, str(row[1]), "", via=str(row[3] or ""), title=str(row[2] or ""))
        shown.pop("people", None)
        out.setdefault(str(row[0]), ([], []))[0].append(shown)
    for row in excepted:
        out.setdefault(str(row[0]), ([], []))[1].append(str(row[1]))
    for _groups, names in out.values():
        names.sort(key=str.casefold)
    return out


def _members_by_item(conn: sqlite3.Connection, list_id: str) -> dict[str, list[str]]:
    return _members_of(conn, [list_id])


def _members_of(conn: sqlite3.Connection, list_ids: list[str]) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    try:
        for chunk in _chunks(sorted(set(list_ids))):
            marks = ",".join("?" for _ in chunk)
            for row in conn.execute(f"SELECT item_id, username FROM list_item_members WHERE list_id IN ({marks})", chunk):
                name = str(row[1] or "").strip()
                if name:
                    out.setdefault(str(row[0]), []).append(name)
    except sqlite3.OperationalError:
        pass
    return out


def _item_event_counts(conn: sqlite3.Connection, list_ids: list[str]) -> dict[str, int]:
    per_item: dict[str, int] = {}
    try:
        for chunk in _chunks(sorted(set(list_ids))):
            marks = ",".join("?" for _ in chunk)
            for item_id, count in conn.execute(
                f"SELECT item_id, COUNT(*) FROM list_events WHERE list_id IN ({marks}) AND item_id IS NOT NULL AND item_id != '' "
                "GROUP BY item_id",
                chunk,
            ):
                per_item[str(item_id)] = int(count)
    except sqlite3.OperationalError:
        pass
    return per_item


def _event_counts(conn: sqlite3.Connection, list_id: str) -> tuple[dict[str, int], int]:
    per_item: dict[str, int] = {}
    whole = 0
    try:
        for item_id, count in conn.execute(
            "SELECT COALESCE(item_id, ''), COUNT(*) FROM list_events WHERE list_id = ? GROUP BY COALESCE(item_id, '')",
            (list_id,),
        ):
            if item_id:
                per_item[str(item_id)] = int(count)
            else:
                whole += int(count)
    except sqlite3.OperationalError:
        pass
    return per_item, whole


def items(conn: sqlite3.Connection, list_id: str) -> list[dict[str, Any]]:
    """Every item of *list_id*, in reading order (the caller checks access)."""
    members = _members_by_item(conn, list_id)
    events, _whole = _event_counts(conn, list_id)
    groups = _line_groups(conn, list_id)
    rows = item_rows(conn, list_id)
    planner = None
    if _planner_on():
        from aird.next.lists import tasks

        # A few queries for the whole list, never one per line.
        planner = (tasks.parts(conn, [list_id]), tasks.subtasks(rows))
    return [
        item_record(
            row,
            members.get(str(row["id"]), []),
            events.get(str(row["id"]), 0),
            groups.get(str(row["id"])),
            (planner[0].get(str(row["id"])), planner[1].get(str(row["id"]))) if planner is not None else None,
        )
        for row in rows
    ]


def task_records(conn: sqlite3.Connection, rows: list[sqlite3.Row]) -> list[dict[str, Any]]:
    """Records of *rows*, lines from any number of lists (My tasks), loaded together: a few queries per 400 lists."""
    if not rows:
        return []
    list_ids = sorted({str(row["list_id"]) for row in rows})
    members = _members_of(conn, list_ids)
    events = _item_event_counts(conn, list_ids)
    groups = _line_groups_of(conn, list_ids)
    planner = None
    if _planner_on():
        from aird.next.lists import tasks

        nested: dict[str, dict[str, int]] = {}
        for chunk in _chunks(list_ids):
            marks = ",".join("?" for _ in chunk)
            outline = conn.execute(
                f"SELECT id, list_id, kind, done, depth FROM list_items WHERE list_id IN ({marks}) "
                "ORDER BY list_id, COALESCE(order_key, printf('%020d', sort_order)), created_at, id",
                chunk,
            ).fetchall()
            by_list: dict[str, list[Any]] = {}
            for line in outline:
                by_list.setdefault(str(line["list_id"]), []).append(line)
            for lines in by_list.values():
                nested.update(tasks.subtasks(lines))
        planner = (tasks.parts(conn, list_ids), nested)
    return [
        item_record(
            row,
            members.get(str(row["id"]), []),
            events.get(str(row["id"]), 0),
            groups.get(str(row["id"])),
            (planner[0].get(str(row["id"])), planner[1].get(str(row["id"]))) if planner is not None else None,
        )
        for row in rows
    ]


# --------------------------------------------------------------------------- lists


def list_row(conn: sqlite3.Connection, list_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()


def may_view(conn: sqlite3.Connection, row: sqlite3.Row | None, username: str) -> bool:
    return bool(row is not None and lists_db._user_may_view(conn, row, username))


def may_edit_items(conn: sqlite3.Connection, row: sqlite3.Row, username: str) -> bool:
    return bool(lists_db._user_may_edit_items(conn, row, username))


def may_edit_item(conn: sqlite3.Connection, row: sqlite3.Row, item_id: str, username: str) -> bool:
    return bool(lists_db._user_may_edit_item(conn, row, item_id, username))


def _shares(conn: sqlite3.Connection) -> tuple[dict[str, int], dict[str, int]]:
    item_shares: dict[str, int] = {}
    list_shares: dict[str, int] = {}
    try:
        for list_id, count in conn.execute(
            "SELECT list_id, COUNT(DISTINCT item_id) FROM list_item_members GROUP BY list_id"
        ):
            item_shares[str(list_id)] = int(count)
    except sqlite3.OperationalError:
        pass
    try:
        for list_id, count in conn.execute(
            """SELECT p.list_id, COUNT(*) FROM list_participants p
               JOIN collab_lists l ON l.id = p.list_id
               WHERE lower(p.username) != lower(l.organizer)
               GROUP BY p.list_id"""
        ):
            list_shares[str(list_id)] = int(count)
    except sqlite3.OperationalError:
        pass
    return item_shares, list_shares


def _list_record(
    conn: sqlite3.Connection,
    main: sqlite3.Connection | None,
    row: sqlite3.Row,
    username: str,
    *,
    item_shares: dict[str, int],
    list_shares: dict[str, int],
    sealed: set[str] | None = None,
) -> dict[str, Any]:
    from aird.plugins.collab.status import is_active

    list_id = str(row["id"])
    rows = conn.execute("SELECT * FROM list_items WHERE list_id = ?", (list_id,)).fetchall()
    progress = lists_db._progress_from_items(rows)
    open_due = [
        str(item["due_at"])
        for item in rows
        if lists_db._row_kind(item) == "checkbox" and not item["done"] and item["due_at"]
    ]
    _per_item, list_events = _event_counts(conn, list_id)
    organizer = str(row["organizer"] or "")
    participants = sorted(lists_db._participants(conn, list_id) - {organizer}, key=str.casefold)
    tags, tag_ids = _tags(main, organizer, list_id, username)
    keys = row.keys()
    record: dict[str, Any] = {
        "id": list_id,
        "title": str(row["title"] or ""),
        "notes": str(row["notes"] or "") if "notes" in keys else "",
        "kind": "bullet" if str(row["kind"] or "") == "bullet" else "todo",
        "visibility": "private" if str(row["visibility"] or "") == "private" else "public",
        "organizer": organizer,
        "mine": organizer == username,
        "readOnly": bool(row["read_only"]) if "read_only" in keys else False,
        "allowForward": bool(row["allow_forward"]) if "allow_forward" in keys else False,
        "canEdit": bool(lists_db._user_may_edit_items(conn, row, username)),
        "mayShare": bool(organizer == username or ("allow_forward" in keys and row["allow_forward"])),
        "groupId": lists_db._filed_group_id(conn, list_id, username) or None,
        "participants": participants,
        "shareCount": int(list_shares.get(list_id, 0)),
        "itemShareCount": int(item_shares.get(list_id, 0)),
        "progress": {"done": int(progress["done"]), "total": int(progress["total"])},
        "active": bool(is_active("list", {"progress": progress})),
        "nextDue": min(open_due) if open_due else None,
        "itemCount": len(rows),
        "eventCount": int(list_events),
        "tags": tags,
        "tagIds": tag_ids,
        "slug": str(row["slug"] or "") if "slug" in keys else "",
        "createdAt": str(row["created_at"] or ""),
        "updatedAt": str(row["updated_at"] or ""),
        "chats": chat_access.chats(conn, "list", list_id, username),
        # Groups on the list's people ("@@Family · 5 people"; names only for the group's members) and exceptions.
        "groups": _people_groups(conn, "list", list_id, username),
        "except": _people_except(conn, "list", list_id),
    }
    if sealed is not None:
        # Only with the e2ee flag: whether its space is end-to-end (title, notes and lines are sealed).
        record["e2e"] = list_id in sealed
    if _planner_on():
        # The Planner's list fields (docs/planner-api.md §3, §5, §7).
        record["role"] = lists_db.list_role(conn, row, username) or "viewer"
        if organizer == username:
            record["roles"] = lists_db.participant_roles(conn, row)
        view = str(row["view"] or "") if "view" in keys else ""
        record["view"] = view if view in ("outline", "board", "timeline", "workload") else "outline"
        record["hideCalendarTitles"] = bool(row["hide_calendar_titles"]) if "hide_calendar_titles" in keys else False
        record["isTemplate"] = bool(row["is_template"]) if "is_template" in keys else False
    return record


def _people_groups(conn: sqlite3.Connection, kind: str, item_id: str, username: str) -> list[dict[str, Any]]:
    from aird.next.tags import groups as tag_groups

    try:
        return tag_groups.people_groups(conn, kind, item_id, username)
    except sqlite3.Error:
        return []


def _people_except(conn: sqlite3.Connection, kind: str, item_id: str) -> list[str]:
    from aird.next.tags import groups as tag_groups

    try:
        return tag_groups.people_except(conn, kind, item_id)
    except sqlite3.Error:
        return []


def _tags(main: sqlite3.Connection | None, organizer: str, list_id: str, username: str) -> tuple[list[dict[str, Any]], list[int]]:
    """Tags shown on a list (the organizer's shared ones and the reader's own) and the reader's own tag ids."""
    if main is None:
        return [], []
    try:
        from aird.db import user_tags as user_tags_db
        from aird.db.user_tag_collab import augment_detail_tag_ids, tags_for_resource_display

        shown = tags_for_resource_display(main, organizer, user_tags_db.KIND_LIST, list_id, username) or []
        detail = augment_detail_tag_ids(main, {"id": list_id, "organizer": organizer}, viewer=username, kind=user_tags_db.KIND_LIST) or {}
    except Exception:
        return [], []
    tags = [
        {
            "id": int(tag["id"]) if str(tag.get("id") or "").isdigit() else None,
            "name": str(tag.get("name") or ""),
            "label": str(tag.get("display_name") or tag.get("name") or ""),
            "color": str(tag.get("color") or ""),
        }
        for tag in shown
        if isinstance(tag, dict) and tag.get("name")
    ]
    ids = sorted({int(value) for value in (detail.get("tag_ids") or []) if str(value).isdigit()})
    return tags, ids


def _group_list_ids(conn: sqlite3.Connection, username: str) -> set[str]:
    """Lists one of *username*'s groups gives them: on the list's people, or on one of its lines' people."""
    from aird.next.tags import groups as tag_groups

    try:
        ids = set(tag_groups.people_item_ids(conn, "list", username))
        lines = sorted(tag_groups.people_item_ids(conn, "line", username))
        for start in range(0, len(lines), 500):
            chunk = lines[start : start + 500]
            marks = ",".join("?" for _ in chunk)
            ids.update(str(row[0]) for row in conn.execute(f"SELECT DISTINCT list_id FROM list_items WHERE id IN ({marks})", chunk))
    except sqlite3.Error:
        return set()
    return ids


def _candidate_list_ids(conn: sqlite3.Connection, username: str) -> set[str]:
    """Lists that might open for *username*: every way the access rule can say yes, as one query each.

    A superset (each is checked with :func:`lists_db._user_may_view` after):
    their own, public ones, ones they're on (as a person, on a line, in a
    shared list group), ones a chat or a group gives them, and ones a tag is
    linked to.
    """
    from aird.plugins.collab import chat_access

    ids: set[str] = set()
    queries = (
        ("SELECT id FROM collab_lists WHERE organizer = ?", (username,)),
        ("SELECT id FROM collab_lists WHERE lower(trim(visibility)) != 'private'", ()),
        ("SELECT list_id FROM list_participants WHERE lower(username) = lower(?)", (username,)),
        ("SELECT DISTINCT list_id FROM list_item_members WHERE username = ? COLLATE NOCASE", (username,)),
        (
            """SELECT i.list_id FROM list_group_items i
               JOIN list_groups g ON g.id = i.group_id AND g.owner_username = i.owner_username
               JOIN list_group_participants p ON p.group_id = g.id
               WHERE lower(p.username) = lower(?)""",
            (username,),
        ),
        ("SELECT DISTINCT resource_key FROM user_tag_links WHERE kind = 'list'", ()),
    )
    for sql, args in queries:
        try:
            ids.update(str(row[0]) for row in conn.execute(sql, args).fetchall() if row[0])
        except sqlite3.OperationalError:
            continue
    try:
        ids |= chat_access.live_item_ids(conn, "list", username)
    except Exception:  # noqa: BLE001 - chats are one way among several
        pass
    ids |= _group_list_ids(conn, username)
    return ids


def visible_list_rows(conn: sqlite3.Connection, username: str) -> list[sqlite3.Row]:
    """Every list *username* may open, newest first (a per-person query: no cap on the lists looked at)."""
    ids = sorted(_candidate_list_ids(conn, username))
    rows: list[sqlite3.Row] = []
    for chunk in _chunks(ids, 500):
        marks = ",".join("?" for _ in chunk)
        rows.extend(conn.execute(f"SELECT * FROM collab_lists WHERE id IN ({marks})", chunk).fetchall())
    rows.sort(key=lambda row: str(row["updated_at"] or ""), reverse=True)
    return [row for row in rows if lists_db._user_may_view(conn, row, username)]


def lists(conn: sqlite3.Connection, main: sqlite3.Connection | None, username: str, ids: Iterable[str] | None = None) -> list[dict[str, Any]]:
    """List records for *username*: all they may open, or those of *ids* they may open."""
    item_shares, list_shares = _shares(conn)
    if ids is None:
        rows = visible_list_rows(conn, username)
    else:
        rows = []
        for list_id in ids:
            row = list_row(conn, list_id)
            if row is not None and lists_db._user_may_view(conn, row, username):
                rows.append(row)
    from aird.next.lists import e2ee

    sealed = e2ee.e2e_ids(conn, [str(row["id"]) for row in rows]) if e2ee.on() else None
    return [_list_record(conn, main, row, username, item_shares=item_shares, list_shares=list_shares, sealed=sealed) for row in rows]


def order_lists(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The old page's index order: most recently changed first; titles, then ids, break ties."""
    ordered = sorted(records, key=lambda record: (record["title"].casefold(), record["id"]))
    # Python's sort is stable, also in reverse, so ties keep the title order.
    ordered.sort(key=lambda record: record["updatedAt"], reverse=True)
    return ordered


# --------------------------------------------------------------------------- groups


def groups(conn: sqlite3.Connection, username: str) -> list[dict[str, Any]]:
    """Groups *username* owns (in their order), then groups shared with them."""
    out: list[dict[str, Any]] = []
    for position, group in enumerate(lists_db._groups_for_user(conn, username)):
        group_id = str(group["id"])
        row = lists_db._group_row(conn, group_id)
        owner = str(row["owner_username"] or "") if row is not None else ""
        out.append(
            {
                "id": group_id,
                "name": str(group["name"] or ""),
                "owner": owner,
                "mine": bool(group.get("can_edit")),
                "sortOrder": int(group.get("sort_order") or 0),
                "position": position,
                "participants": lists_db._group_participants(conn, group_id),
            }
        )
    return out
