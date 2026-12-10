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

from aird.plugins.collab import lists_db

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


def item_record(row: sqlite3.Row, members: list[str], events: int) -> dict[str, Any]:
    kind = lists_db.item_kind(row["kind"])
    text = str(row["text"] or "")
    # The old sync engine stores an empty item as a single space.
    if text == " ":
        text = ""
    return {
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
        "eventCount": int(events),
        "createdAt": str(row["created_at"] or ""),
        "updatedAt": str(row["updated_at"] or ""),
    }


def _members_by_item(conn: sqlite3.Connection, list_id: str) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    try:
        for row in conn.execute(
            "SELECT item_id, username FROM list_item_members WHERE list_id = ?", (list_id,)
        ):
            name = str(row["username"] or "").strip()
            if name:
                out.setdefault(str(row["item_id"]), []).append(name)
    except sqlite3.OperationalError:
        pass
    return out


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
    return [item_record(row, members.get(str(row["id"]), []), events.get(str(row["id"]), 0)) for row in item_rows(conn, list_id)]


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
    return {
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
    }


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


def visible_list_rows(conn: sqlite3.Connection, username: str) -> list[sqlite3.Row]:
    """Lists *username* may open, as the old page offered them (newest first, at most 200 looked at)."""
    rows = conn.execute("SELECT * FROM collab_lists ORDER BY updated_at DESC LIMIT 200").fetchall()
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
    return [_list_record(conn, main, row, username, item_shares=item_shares, list_shares=list_shares) for row in rows]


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
