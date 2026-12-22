"""My tasks: every task a person can see, across all their lists (docs/planner-api.md §6).

:func:`query` answers ``GET /api/next/planner/tasks``. It reads every list the
person may open (:func:`aird.next.lists.records.visible_list_rows`, per person,
with no cap) and their checkbox lines in a few queries per 400 lists, then
picks by scope:

``assigned`` (default)
    Tasks assigned to them, plus tasks with no assignees where they are a line person.
``created``
    Tasks they made.
``all``
    Every task they can see that has a due date or is assigned to them.
``calendar``
    ``assigned``, plus tasks of lists they own that have no assignees, limited
    to ``from``–``to``; open tasks that are overdue are always in.

``from`` and ``to`` (``YYYY-MM-DD``, inclusive) are compared with each task's
due day in ``zone`` (its ``dueDate``, else its ``dueAt`` there). Tasks are in
due order (no due date last), then list and outline order. ``cursor`` is
opaque (the position of the next page).
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any

from aird.next.lists import records
from aird.next.lists import tasks as line_tasks

SCOPES = ("assigned", "created", "all", "calendar")
LIMIT_MAX = 500
LIMIT_DEFAULT = 200


class BadQuery(ValueError):
    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail


@dataclass
class Query:
    scope: str = "assigned"
    start: date | None = None
    end: date | None = None
    zone: Any = timezone.utc
    include_done: bool = False
    offset: int = 0
    limit: int = LIMIT_DEFAULT


def parse(args: dict[str, str]) -> Query:
    """The query from GET parameters; :class:`BadQuery` names what is wrong."""
    from zoneinfo import ZoneInfo

    out = Query()
    scope = args.get("scope") or "assigned"
    if scope not in SCOPES:
        raise BadQuery("scope")
    out.scope = scope
    for name in ("from", "to"):
        raw = args.get(name) or ""
        if raw:
            ok, day = line_tasks.clean_date(raw)
            if not ok or day is None:
                raise BadQuery(name)
            if name == "from":
                out.start = date.fromisoformat(day)
            else:
                out.end = date.fromisoformat(day)
    zone = args.get("zone") or "UTC"
    try:
        out.zone = ZoneInfo(zone)
    except Exception:  # noqa: BLE001
        raise BadQuery("zone") from None
    done = args.get("includeDone") or "0"
    if done not in ("0", "1", "true", "false"):
        raise BadQuery("includeDone")
    out.include_done = done in ("1", "true")
    cursor = args.get("cursor") or ""
    if cursor:
        if not (cursor.startswith("o") and cursor[1:].isdigit()):
            raise BadQuery("cursor")
        out.offset = int(cursor[1:])
    raw_limit = args.get("limit") or ""
    if raw_limit:
        if not raw_limit.isdigit() or not 1 <= int(raw_limit) <= LIMIT_MAX:
            raise BadQuery("limit")
        out.limit = int(raw_limit)
    return out


def _chunks(values: list[str], size: int = 400) -> Iterable[list[str]]:
    for start in range(0, len(values), size):
        yield values[start : start + size]


def _lines(conn: sqlite3.Connection, list_ids: list[str], include_done: bool) -> list[sqlite3.Row]:
    rows: list[sqlite3.Row] = []
    for chunk in _chunks(list_ids):
        marks = ",".join("?" for _ in chunk)
        sql = f"SELECT * FROM list_items WHERE list_id IN ({marks}) AND kind = 'checkbox'"
        if not include_done:
            sql += " AND done = 0"
        rows.extend(conn.execute(sql, chunk).fetchall())
    return rows


def _assigned(conn: sqlite3.Connection, list_ids: list[str]) -> dict[str, set[str]]:
    """Casefolded assignees by line id."""
    out: dict[str, set[str]] = {}
    for item_id, part in line_tasks.parts(conn, list_ids).items():
        if part["assignees"]:
            out[item_id] = {person["user"].casefold() for person in part["assignees"]}
    return out


def _line_people(conn: sqlite3.Connection, list_ids: list[str], username: str) -> set[str]:
    """Lines *username* is a line person of: named, or through one of their groups."""
    from aird.next.tags import groups as tag_groups

    mine: set[str] = set()
    for chunk in _chunks(list_ids):
        marks = ",".join("?" for _ in chunk)
        try:
            mine |= {
                str(row[0])
                for row in conn.execute(
                    f"SELECT item_id FROM list_item_members WHERE list_id IN ({marks}) AND username = ? COLLATE NOCASE", (*chunk, username)
                )
            }
        except sqlite3.OperationalError:
            pass
    try:
        mine |= set(tag_groups.people_item_ids(conn, "line", username))
    except sqlite3.Error:
        pass
    return mine


def _day(row: sqlite3.Row, zone: Any) -> date | None:
    return line_tasks.due_day(row, zone)


def _overdue(row: sqlite3.Row, zone: Any, now: datetime) -> bool:
    if row["done"]:
        return False
    if str(row["due_date"] or ""):
        day = _day(row, zone)
        return day is not None and day < now.astimezone(zone).date()
    due = line_tasks.parse_stamp(row["due_at"])
    return due is not None and due < now


def select(conn: sqlite3.Connection, username: str, query: Query, now: datetime | None = None) -> tuple[list[sqlite3.Row], dict[str, sqlite3.Row]]:
    """The lines *query* picks for *username*, in order, and the lists they may open (by id)."""
    now = now or line_tasks._now()
    lists = {str(row["id"]): row for row in records.visible_list_rows(conn, username)}
    list_ids = sorted(lists)
    if not list_ids:
        return [], lists
    rows = _lines(conn, list_ids, query.include_done)
    assigned = _assigned(conn, list_ids)
    me = username.casefold()
    lined = _line_people(conn, list_ids, username) if query.scope in ("assigned", "calendar") else set()
    made = line_tasks.creators(conn, [str(row["id"]) for row in rows]) if query.scope == "created" else {}
    picked: list[sqlite3.Row] = []
    for row in rows:
        item_id = str(row["id"])
        people = assigned.get(item_id, set())
        mine = me in people or (not people and item_id in lined)
        has_due = bool(str(row["due_at"] or "").strip())
        if query.scope == "assigned":
            keep = mine
        elif query.scope == "created":
            keep = made.get(item_id, "").casefold() == me
        elif query.scope == "all":
            keep = has_due or me in people
        else:
            owned = str(lists[str(row["list_id"])]["organizer"] or "") == username
            keep = has_due and (mine or (owned and not people))
        if not keep:
            continue
        if query.scope == "calendar":
            if _overdue(row, query.zone, now):
                picked.append(row)
                continue
        if query.start or query.end:
            day = _day(row, query.zone)
            if day is None or (query.start and day < query.start) or (query.end and day > query.end):
                continue
        picked.append(row)

    def order(row: sqlite3.Row) -> tuple[Any, ...]:
        due = line_tasks.parse_stamp(row["due_at"])
        return (
            0 if due else 1,
            due.timestamp() if due else 0.0,
            str(row["list_id"]),
            str(row["order_key"] or f"{int(row['sort_order'] or 0):020d}"),
            str(row["id"]),
        )

    picked.sort(key=order)
    return picked, lists


def query(conn: sqlite3.Connection, username: str, args: dict[str, str], now: datetime | None = None) -> dict[str, Any]:
    """The reply of ``GET /api/next/planner/tasks``."""
    from aird.next.lists import e2ee
    from aird.plugins.collab import lists_db

    asked = parse(args)
    picked, lists = select(conn, username, asked, now)
    page = picked[asked.offset : asked.offset + asked.limit]
    following = f"o{asked.offset + asked.limit}" if asked.offset + asked.limit < len(picked) else None
    shown = sorted({str(row["list_id"]) for row in page})
    sealed = e2ee.e2e_ids(conn, shown)
    info = {
        list_id: {
            "id": list_id,
            "title": str(lists[list_id]["title"] or ""),
            "e2e": list_id in sealed,
            "role": lists_db.list_role(conn, lists[list_id], username) or "viewer",
            "organizer": str(lists[list_id]["organizer"] or ""),
        }
        for list_id in shown
    }
    return {"items": records.task_records(conn, page), "lists": info, "cursor": following}


def due_counts(conn: sqlite3.Connection, username: str, zone: Any, now: datetime | None = None) -> dict[str, Any]:
    """For the digest: ``{due: [rows], overdue: [rows], lists}`` of the person's open tasks today in *zone*."""
    now = now or line_tasks._now()
    today = now.astimezone(zone).date()
    picked, lists = select(conn, username, Query(scope="calendar", start=today, end=today, zone=zone), now)
    due: list[sqlite3.Row] = []
    overdue: list[sqlite3.Row] = []
    for row in picked:
        if _overdue(row, zone, now) and _day(row, zone) != today:
            overdue.append(row)
        elif _day(row, zone) == today:
            due.append(row)
    return {"due": due, "overdue": overdue, "lists": lists}
