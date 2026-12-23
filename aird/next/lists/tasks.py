"""Planner fields on list lines: status, priority, dates, repeat, assignees, dependencies (docs/planner-api.md §2, §3).

Everything here is behind the ``planner`` flag (:func:`on`): with it off the
records carry none of these fields and the store refuses them as unknown.

Storage (columns and tables made by ``aird.plugins.collab.schema.ensure_planner_columns``):

==================  ==========================================
``status``          ``list_items.status`` (NULL: todo, or done when ticked)
``priority``        ``list_items.priority``
``startAt``         ``list_items.start_at``
``dueDate``         ``list_items.due_date``
``repeat``          ``list_items.repeat_rule``
``allMustFinish``   ``list_items.all_must_finish``
``assignees``       ``list_item_assignees`` (``done_at`` per person)
``blockedBy``       ``list_item_deps``
``commentCount``    ``list_item_comments``
==================  ==========================================

Who made a line is kept in ``next_list_item_creators`` (for "<name> took a
task" and My tasks' ``created`` scope); older lines fall back to the op log,
then the list's organizer.

**Done and status are one thing.** The stored status may be stale when an
older path ticks a line (the old sync engine), so :func:`status_of` reads
``done`` first: a ticked line is ``done``, an unticked one is its stored status
unless that says done.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
from collections.abc import Iterable, Mapping, Sequence
from datetime import date, datetime, timedelta, timezone
from typing import Any

logger = logging.getLogger(__name__)

STATUSES = ("todo", "doing", "blocked", "done")
PRIORITIES = ("none", "low", "normal", "high", "urgent")
ROLES = ("owner", "editor", "commenter", "viewer")
#: Roles the owner may give (the organizer is always the owner).
SETTABLE_ROLES = ("editor", "commenter", "viewer")
VIEWS = ("outline", "board", "timeline", "workload")
#: How notifications word a status.
STATUS_WORDS = {"todo": "to do", "doing": "doing", "blocked": "blocked", "done": "done"}
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MAX_ASSIGNEES = 50
MAX_DEPS = 50
REPEAT_MAX = 200
_REPEAT_KEYS = frozenset({"FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYMONTH", "COUNT", "UNTIL", "WKST"})
_FREQS = frozenset({"DAILY", "WEEKLY", "MONTHLY", "YEARLY"})
_BYDAY_RE = re.compile(r"^(?:[+-]?[1-5])?(?:MO|TU|WE|TH|FR|SA|SU)$")
#: The time a day-only due date stands for when nobody sent one (as the web does).
DAY_TIME = (9, 0)
#: General words for alerts about end-to-end lists (the device's sealed push carries the real ones).
SEALED_BODY = "Open the list to see it"
CREATORS_SCHEMA = """
CREATE TABLE IF NOT EXISTS next_list_item_creators (
    item_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
"""


def on() -> bool:
    """Whether the ``planner`` flag is on (checked on every call)."""
    from aird.next import planner

    return planner.on()


def allows(conn: sqlite3.Connection | None, username: str) -> bool:
    from aird.next import planner

    return planner.allows(conn, username)


def _now() -> datetime:
    """The clock (tests patch this)."""
    return datetime.now(timezone.utc)


def now_iso() -> str:
    return _now().isoformat()


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(CREATORS_SCHEMA)


def _ensure(conn: sqlite3.Connection) -> None:
    for statement in CREATORS_SCHEMA.split(";"):
        if statement.strip():
            conn.execute(statement)


def _cell(row: Any, name: str, default: Any = None) -> Any:
    try:
        return row[name]
    except (IndexError, KeyError):
        return default


def _same(left: str, right: str) -> bool:
    return str(left or "").strip().casefold() == str(right or "").strip().casefold()


# --------------------------------------------------------------------------- checks


def valid_status(value: Any) -> bool:
    return isinstance(value, str) and value in STATUSES


def valid_priority(value: Any) -> bool:
    return isinstance(value, str) and value in PRIORITIES


def clean_date(value: Any) -> tuple[bool, str | None]:
    """(valid, 'YYYY-MM-DD' or None to clear)."""
    if value is None or value == "":
        return True, None
    if not isinstance(value, str) or not DATE_RE.match(value):
        return False, None
    try:
        return True, date.fromisoformat(value).isoformat()
    except ValueError:
        return False, None


def clean_repeat(value: Any) -> tuple[bool, str | None]:
    """(valid, RRULE body or None to clear). ``RRULE:`` in front is dropped; keys are upper-cased."""
    if value is None or value == "":
        return True, None
    if not isinstance(value, str) or len(value) > REPEAT_MAX:
        return False, None
    text = value.strip()
    if text.upper().startswith("RRULE:"):
        text = text[6:]
    parts: list[str] = []
    seen: dict[str, str] = {}
    for part in text.split(";"):
        if not part.strip():
            continue
        key, sep, raw = part.partition("=")
        key = key.strip().upper()
        raw = raw.strip().upper()
        if not sep or key not in _REPEAT_KEYS or key in seen or not raw:
            return False, None
        seen[key] = raw
        parts.append(f"{key}={raw}")
    if seen.get("FREQ") not in _FREQS:
        return False, None
    for key in ("INTERVAL", "COUNT", "BYMONTHDAY", "BYMONTH"):
        if key in seen:
            try:
                number = int(seen[key])
            except ValueError:
                return False, None
            limits = {"INTERVAL": (1, 999), "COUNT": (1, 9999), "BYMONTHDAY": (-31, 31), "BYMONTH": (1, 12)}[key]
            if not limits[0] <= number <= limits[1] or number == 0:
                return False, None
    if "BYDAY" in seen and not all(_BYDAY_RE.match(token) for token in seen["BYDAY"].split(",")):
        return False, None
    if "UNTIL" in seen and not re.match(r"^\d{8}(T\d{6}Z?)?$", seen["UNTIL"]):
        return False, None
    return True, ";".join(parts)


def _zone(name: str | None) -> Any:
    from zoneinfo import ZoneInfo

    try:
        return ZoneInfo(str(name or "UTC"))
    except Exception:  # noqa: BLE001 - a bad zone counts as UTC
        return timezone.utc


def zone_of(conn: sqlite3.Connection | None, username: str) -> Any:
    """The zone *username* saved in their Planner settings, else UTC."""
    from aird.next.planner import store as planner_store

    return _zone(planner_store.zone_name(conn, username))


def day_start(day: str, zone: Any) -> str:
    """09:00 of *day* in *zone*, as a UTC ISO time: what a day-only due date stands for."""
    when = date.fromisoformat(day)
    local = datetime(when.year, when.month, when.day, DAY_TIME[0], DAY_TIME[1], tzinfo=zone)
    return local.astimezone(timezone.utc).isoformat()


def parse_stamp(value: Any) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    try:
        when = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=timezone.utc)


def due_day(row: Any, zone: Any) -> date | None:
    """The day a line is due in *zone*: its ``dueDate``, else its ``dueAt`` there."""
    stored = str(_cell(row, "due_date") or "")
    due = parse_stamp(_cell(row, "due_at"))
    if due is None:
        return None
    if stored:
        try:
            return date.fromisoformat(stored)
        except ValueError:
            pass
    return due.astimezone(zone).date()


# --------------------------------------------------------------------------- reading


def status_of(row: Any) -> str:
    """The line's status: ``done`` when ticked; otherwise the stored status unless it says done (see the module docstring)."""
    if bool(_cell(row, "done")):
        return "done"
    stored = str(_cell(row, "status") or "")
    return stored if stored in ("todo", "doing", "blocked") else "todo"


def priority_of(row: Any) -> str:
    stored = str(_cell(row, "priority") or "")
    return stored if stored in PRIORITIES else "none"


def _chunks(values: Sequence[str], size: int = 400) -> Iterable[list[str]]:
    for start in range(0, len(values), size):
        yield list(values[start : start + size])


def parts(conn: sqlite3.Connection, list_ids: Iterable[str]) -> dict[str, dict[str, Any]]:
    """Assignees, blockers and comment counts of every line of *list_ids*, by line id (a few queries for all)."""
    ids = sorted({str(i) for i in list_ids if i})
    out: dict[str, dict[str, Any]] = {}
    if not ids:
        return out

    def slot(item_id: str) -> dict[str, Any]:
        return out.setdefault(str(item_id), {"assignees": [], "blockedBy": [], "commentCount": 0})

    for chunk in _chunks(ids):
        marks = ",".join("?" for _ in chunk)
        try:
            for row in conn.execute(
                f"SELECT a.item_id, a.username, a.done_at FROM list_item_assignees a JOIN list_items i ON i.id = a.item_id "
                f"WHERE i.list_id IN ({marks})",
                chunk,
            ):
                slot(row[0])["assignees"].append({"user": str(row[1]), "doneAt": str(row[2]) if row[2] else None})
            for row in conn.execute(
                f"SELECT d.item_id, d.blocked_by FROM list_item_deps d JOIN list_items i ON i.id = d.item_id WHERE i.list_id IN ({marks})",
                chunk,
            ):
                slot(row[0])["blockedBy"].append(str(row[1]))
            for row in conn.execute(
                f"SELECT item_id, COUNT(*) FROM list_item_comments WHERE list_id IN ({marks}) GROUP BY item_id", chunk
            ):
                slot(row[0])["commentCount"] = int(row[1])
        except sqlite3.OperationalError:
            # The Planner's tables aren't there (an old database in a test): no parts.
            return out
    for entry in out.values():
        entry["assignees"].sort(key=lambda person: person["user"].casefold())
        entry["blockedBy"].sort()
    return out


def subtasks(rows: Sequence[Any]) -> dict[str, dict[str, int]]:
    """``{done, total}`` of the checkbox lines nested under each checkbox line, from rows in reading order."""
    out: dict[str, dict[str, int]] = {}
    stack: list[tuple[int, str, bool]] = []
    for row in rows:
        depth = max(0, int(_cell(row, "depth") or 0))
        while stack and stack[-1][0] >= depth:
            stack.pop()
        checkbox = _kind(row) == "checkbox"
        if checkbox:
            for _depth, ancestor, is_task in stack:
                if is_task:
                    counts = out.setdefault(ancestor, {"done": 0, "total": 0})
                    counts["total"] += 1
                    counts["done"] += 1 if _cell(row, "done") else 0
        stack.append((depth, str(row["id"]), checkbox))
    return out


def _kind(row: Any) -> str:
    from aird.plugins.collab import lists_db

    return lists_db.item_kind(_cell(row, "kind"))


def fields(row: Any, kind: str, part: Mapping[str, Any] | None, sub: Mapping[str, int] | None) -> dict[str, Any]:
    """The Planner fields of one line's record (defaults for lines that aren't tasks)."""
    task = kind == "checkbox"
    part = part or {}
    due = str(_cell(row, "due_at") or "").strip()
    return {
        "status": status_of(row) if task else "todo",
        "priority": priority_of(row) if task else "none",
        "startAt": (str(_cell(row, "start_at") or "").strip() or None) if task else None,
        "dueDate": (str(_cell(row, "due_date") or "").strip() or None) if task and due else None,
        "repeat": (str(_cell(row, "repeat_rule") or "").strip() or None) if task and due else None,
        "assignees": [dict(person) for person in part.get("assignees", [])] if task else [],
        "allMustFinish": bool(_cell(row, "all_must_finish")) if task else False,
        "blockedBy": list(part.get("blockedBy", [])) if task else [],
        "commentCount": int(part.get("commentCount", 0)),
        "subtasks": dict(sub) if task and sub else None,
    }


def assignees(conn: sqlite3.Connection, item_id: str) -> list[dict[str, Any]]:
    """``[{user, doneAt}]`` of one line, by name."""
    try:
        rows = conn.execute("SELECT username, done_at FROM list_item_assignees WHERE item_id = ?", (item_id,)).fetchall()
    except sqlite3.OperationalError:
        return []
    people = [{"user": str(row[0]), "doneAt": str(row[1]) if row[1] else None} for row in rows]
    people.sort(key=lambda person: person["user"].casefold())
    return people


def assignee_names(conn: sqlite3.Connection, item_id: str) -> list[str]:
    return [person["user"] for person in assignees(conn, item_id)]


def members(conn: sqlite3.Connection, item_id: str) -> list[str]:
    try:
        rows = conn.execute("SELECT username FROM list_item_members WHERE item_id = ?", (item_id,)).fetchall()
    except sqlite3.OperationalError:
        return []
    return sorted({str(row[0]) for row in rows if row[0]}, key=str.casefold)


def people_of(conn: sqlite3.Connection, item_id: str) -> list[str]:
    """The people of a task (docs/planner-api.md): its assignees; else its line people; else the list's organizer."""
    names = assignee_names(conn, item_id)
    if names:
        return names
    names = members(conn, item_id)
    if names:
        return names
    row = conn.execute(
        "SELECT l.organizer FROM list_items i JOIN collab_lists l ON l.id = i.list_id WHERE i.id = ?", (item_id,)
    ).fetchone()
    return [str(row[0])] if row is not None and row[0] else []


def note_creator(conn: sqlite3.Connection, item_id: str, username: str) -> None:
    """Remember who made a line (not committed)."""
    try:
        _ensure(conn)
        conn.execute(
            "INSERT OR IGNORE INTO next_list_item_creators (item_id, username, created_at) VALUES (?,?,?)",
            (item_id, username, int(_now().timestamp() * 1000)),
        )
    except sqlite3.Error:
        logger.debug("planner: could not note who made %s", item_id, exc_info=True)


def creators(conn: sqlite3.Connection, item_ids: Iterable[str]) -> dict[str, str]:
    """Who made each line: as noted, else the op log's insert, else the list's organizer."""
    ids = sorted({str(i) for i in item_ids if i})
    out: dict[str, str] = {}
    if not ids:
        return out
    for chunk in _chunks(ids):
        marks = ",".join("?" for _ in chunk)
        try:
            for row in conn.execute(f"SELECT item_id, username FROM next_list_item_creators WHERE item_id IN ({marks})", chunk):
                out[str(row[0])] = str(row[1])
        except sqlite3.OperationalError:
            pass
        missing = [item_id for item_id in chunk if item_id not in out]
        if missing:
            more = ",".join("?" for _ in missing)
            try:
                for row in conn.execute(
                    f"SELECT block_id, actor_id FROM list_ops WHERE action = 'INSERT' AND block_id IN ({more}) ORDER BY hlc", missing
                ):
                    name = str(row[1] or "")
                    if name.startswith("next:"):
                        name = name[5:]
                    if name and name != "unknown":
                        out.setdefault(str(row[0]), name)
            except sqlite3.OperationalError:
                pass
        missing = [item_id for item_id in chunk if item_id not in out]
        if missing:
            more = ",".join("?" for _ in missing)
            for row in conn.execute(
                f"SELECT i.id, l.organizer FROM list_items i JOIN collab_lists l ON l.id = i.list_id WHERE i.id IN ({more})", missing
            ):
                out[str(row[0])] = str(row[1] or "")
    return out


# --------------------------------------------------------------------------- assignees


def _assignee_rows(conn: sqlite3.Connection, item_id: str) -> dict[str, tuple[str, str | None]]:
    """casefolded name -> (name as stored, done_at)."""
    try:
        rows = conn.execute("SELECT username, done_at FROM list_item_assignees WHERE item_id = ?", (item_id,)).fetchall()
    except sqlite3.OperationalError:
        return {}
    return {str(row[0]).casefold(): (str(row[0]), str(row[1]) if row[1] else None) for row in rows}


def add_assignee(conn: sqlite3.Connection, item_id: str, username: str, by: str) -> bool:
    """Add *username* (not committed). Returns whether they were added."""
    if str(username).casefold() in _assignee_rows(conn, item_id):
        return False
    conn.execute(
        "INSERT OR IGNORE INTO list_item_assignees (item_id, username, done_at, assigned_by, created_at) VALUES (?,?,?,?,?)",
        (item_id, username, None, by, now_iso()),
    )
    return True


def remove_assignee(conn: sqlite3.Connection, item_id: str, username: str) -> bool:
    gone = conn.execute(
        "DELETE FROM list_item_assignees WHERE item_id = ? AND lower(username) = lower(?)", (item_id, username)
    ).rowcount
    return bool(gone)


def set_finished(conn: sqlite3.Connection, item_id: str, username: str, finished: bool) -> None:
    conn.execute(
        "UPDATE list_item_assignees SET done_at = ? WHERE item_id = ? AND lower(username) = lower(?)",
        (now_iso() if finished else None, item_id, username),
    )


def finish_everyone(conn: sqlite3.Connection, item_id: str) -> None:
    """The task is done: everyone who hadn't finished has now (not committed)."""
    try:
        conn.execute("UPDATE list_item_assignees SET done_at = ? WHERE item_id = ? AND done_at IS NULL", (now_iso(), item_id))
    except sqlite3.OperationalError:
        return


def clear_finishes(conn: sqlite3.Connection, item_id: str) -> None:
    try:
        conn.execute("UPDATE list_item_assignees SET done_at = NULL WHERE item_id = ?", (item_id,))
    except sqlite3.OperationalError:
        return


def everyone_finished(conn: sqlite3.Connection, item_id: str) -> bool:
    rows = _assignee_rows(conn, item_id)
    return bool(rows) and all(done for _name, done in rows.values())


def prune_assignees(conn: sqlite3.Connection, list_id: str) -> list[str]:
    """People who can't open the list any more come off its open tasks (committed). Returns the lines changed."""
    from aird.plugins.collab import lists_db

    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if row is None:
        return []
    try:
        found = conn.execute(
            "SELECT a.item_id, a.username FROM list_item_assignees a JOIN list_items i ON i.id = a.item_id "
            "WHERE i.list_id = ? AND i.done = 0",
            (list_id,),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    if not found:
        return []
    allowed: dict[str, bool] = {}
    changed: set[str] = set()
    for item_id, name in found:
        key = str(name).casefold()
        if key not in allowed:
            allowed[key] = bool(lists_db._user_may_view(conn, row, str(name)))
        if not allowed[key]:
            conn.execute("DELETE FROM list_item_assignees WHERE item_id = ? AND username = ?", (item_id, name))
            changed.add(str(item_id))
    if changed:
        conn.commit()
        for item_id in sorted(changed):
            lists_db._sync_list_calendar(conn, "", item_id)
    return sorted(changed)


def drop_rows(conn: sqlite3.Connection, *, item_ids: Iterable[str] = (), list_id: str = "") -> None:
    """Lines (or a whole list) were deleted: their assignees, dependencies, comments and creator rows go (not committed)."""
    ids = [str(i) for i in item_ids if i]
    try:
        if list_id:
            ids += [str(r[0]) for r in conn.execute("SELECT id FROM list_items WHERE list_id = ?", (list_id,)).fetchall()]
            conn.execute("DELETE FROM list_item_comments WHERE list_id = ?", (list_id,))
        for chunk in _chunks(sorted(set(ids))):
            marks = ",".join("?" for _ in chunk)
            conn.execute(f"DELETE FROM list_item_assignees WHERE item_id IN ({marks})", chunk)
            conn.execute(f"DELETE FROM list_item_deps WHERE item_id IN ({marks}) OR blocked_by IN ({marks})", chunk + chunk)
            conn.execute(f"DELETE FROM list_item_comments WHERE item_id IN ({marks})", chunk)
            try:
                conn.execute(f"DELETE FROM next_list_item_creators WHERE item_id IN ({marks})", chunk)
            except sqlite3.OperationalError:
                pass
    except sqlite3.OperationalError:
        return


# --------------------------------------------------------------------------- dependencies


def check_deps(conn: sqlite3.Connection, list_id: str, item_id: str, wanted: Any) -> list[str] | None:
    """The blockers to keep (ids in the same list, not itself, no loops), or None when *wanted* is bad."""
    if not isinstance(wanted, list) or len(wanted) > MAX_DEPS or not all(isinstance(entry, str) for entry in wanted):
        return None
    ids = list(dict.fromkeys(entry for entry in wanted if entry))
    if item_id in ids:
        return None
    if not ids:
        return []
    marks = ",".join("?" for _ in ids)
    found = {str(r[0]) for r in conn.execute(f"SELECT id FROM list_items WHERE list_id = ? AND id IN ({marks})", (list_id, *ids))}
    if found != set(ids):
        return None
    edges: dict[str, set[str]] = {}
    try:
        for row in conn.execute(
            "SELECT d.item_id, d.blocked_by FROM list_item_deps d JOIN list_items i ON i.id = d.item_id WHERE i.list_id = ?",
            (list_id,),
        ):
            if str(row[0]) != item_id:
                edges.setdefault(str(row[0]), set()).add(str(row[1]))
    except sqlite3.OperationalError:
        edges = {}
    edges[item_id] = set(ids)
    # A loop: following "blocked by" from the line comes back to it.
    seen: set[str] = set()
    todo = list(ids)
    while todo:
        current = todo.pop()
        if current == item_id:
            return None
        if current in seen:
            continue
        seen.add(current)
        todo.extend(edges.get(current, ()))
    return ids


def set_deps(conn: sqlite3.Connection, item_id: str, ids: list[str]) -> bool:
    """Replace a line's blockers (not committed). Returns whether they changed."""
    before = {str(r[0]) for r in conn.execute("SELECT blocked_by FROM list_item_deps WHERE item_id = ?", (item_id,))}
    if before == set(ids):
        return False
    conn.execute("DELETE FROM list_item_deps WHERE item_id = ?", (item_id,))
    conn.executemany("INSERT OR IGNORE INTO list_item_deps (item_id, blocked_by) VALUES (?,?)", [(item_id, dep) for dep in ids])
    return True


# --------------------------------------------------------------------------- repeat


def _shift(value: Any, days: int, zone: Any) -> str | None:
    """*value* moved by *days* on the wall clock of *zone* (so 09:00 stays 09:00 across a clock change)."""
    when = parse_stamp(value)
    if when is None:
        return None
    local = when.astimezone(zone).replace(tzinfo=None) + timedelta(days=days)
    return local.replace(tzinfo=zone).astimezone(timezone.utc).isoformat()


def roll_forward(row: Any, zone: Any, today: date | None = None) -> dict[str, Any] | None:
    """Where a repeating task moves when it is ticked: ``{due_at, due_date, start_at, remind_at, repeat_rule, done_day}``.

    The rule's next date after the current due date, skipping dates before
    *today* (in *zone*). None when the series is over (``COUNT`` used up, past
    ``UNTIL``) or the task can't repeat (no due time, no rule).
    """
    from aird.plugins.collab import recurrence

    rule = str(_cell(row, "repeat_rule") or "").strip()
    due = parse_stamp(_cell(row, "due_at"))
    if not rule or due is None:
        return None
    spec = {key.upper(): value for key, _sep, value in (part.partition("=") for part in rule.split(";")) if key}
    count = int(spec["COUNT"]) if str(spec.get("COUNT") or "").isdigit() else None
    if count is not None and count <= 1:
        return None
    local = due.astimezone(zone)
    stored_day = str(_cell(row, "due_date") or "")
    try:
        base = date.fromisoformat(stored_day) if stored_day else local.date()
    except ValueError:
        base = local.date()
    today = today or _now().astimezone(zone).date()
    # Expanded on the wall clock (a naive time read as UTC), so weekdays are the zone's own.
    start = datetime(base.year, base.month, base.day, local.hour, local.minute, tzinfo=timezone.utc)
    after = max(base + timedelta(days=1), today)
    window_start = datetime(after.year, after.month, after.day, tzinfo=timezone.utc) + timedelta(minutes=1)
    expand_parts: list[str] = []
    for part in rule.split(";"):
        key, _sep, value = part.partition("=")
        key, value = key.strip().upper(), value.strip().upper()
        if key == "COUNT":
            continue
        if key == "UNTIL" and re.match(r"^\d{8}T\d{6}Z$", value):
            # A UTC end said on the zone's wall clock, as the rule is expanded there
            # (the end of 31 Jan in Kolkata is 18:29:59 UTC, but 23:59:59 on the wall).
            end = datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc).astimezone(zone)
            part = f"UNTIL={end.strftime('%Y%m%dT%H%M%S')}Z"
        expand_parts.append(part)
    expand_rule = ";".join(expand_parts)
    found = recurrence.expand_between(
        start,
        start + timedelta(minutes=1),
        expand_rule,
        window_start=window_start,
        window_end=window_start + timedelta(days=3700),
        limit=1,
    )
    if not found or found[0][0] < window_start - timedelta(minutes=1):
        return None
    next_day = found[0][0].date()
    step = (next_day - base).days
    if step <= 0:
        return None
    new_rule = rule
    if count is not None:
        new_rule = ";".join(f"COUNT={count - 1}" if part.upper().startswith("COUNT=") else part for part in rule.split(";"))
    return {
        "due_at": _shift(_cell(row, "due_at"), step, zone),
        "due_date": next_day.isoformat() if stored_day else None,
        "start_at": _shift(_cell(row, "start_at"), step, zone) if _cell(row, "start_at") else None,
        "remind_at": _shift(_cell(row, "remind_at"), step, zone) if _cell(row, "remind_at") else None,
        "repeat_rule": new_rule,
        "done_day": base.isoformat(),
    }


# --------------------------------------------------------------------------- notifications


def _short(text: str, size: int = 80) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= size else text[: size - 1].rstrip() + "…"


def display_name(conn: sqlite3.Connection, username: str) -> str:
    from aird.plugins.collab import list_activity

    found = list_activity.display_names(conn, {username})
    return found[0]["name"] if found else username


def _task_place(conn: sqlite3.Connection, item_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT i.id, i.list_id, i.text, l.title, l.organizer FROM list_items i JOIN collab_lists l ON l.id = i.list_id WHERE i.id = ?",
        (item_id,),
    ).fetchone()
    if row is None:
        return None
    from aird.next.lists import e2ee
    from aird.next.lists.refs import line_url

    list_id = str(row[1])
    sealed = e2ee.is_e2e(conn, list_id)
    text = str(row[2] or "").strip()
    return {
        "item_id": str(row[0]),
        "list_id": list_id,
        "organizer": str(row[4] or ""),
        "sealed": sealed,
        "body": SEALED_BODY if sealed else (f"{_short(text.splitlines()[0] if text else '')} · {_short(str(row[3] or ''), 40)}"),
        "url": line_url(list_id, str(row[0])),
        "space": e2ee.space(list_id),
    }


def _checked_push(push: Any, space: str) -> dict[str, Any] | None:
    if push is None:
        return None
    from aird.next import keys

    checked = keys.sealed_push(push)
    return checked if checked is not None and checked.get("space") == space else None


def tell(
    conn: sqlite3.Connection,
    item_id: str,
    names: Iterable[str],
    *,
    kind: str,
    title: str,
    actor: str,
    group: str = "",
    push: Any = None,
    body: str | None = None,
    many: str = "",
) -> list[str]:
    """Put one Planner alert about a task in each of *names*' feeds (never *actor*). Returns who was told.

    Only for lists whose organizer the Planner applies to. On end-to-end lists
    the body is general words and *push* (the device's sealed push) carries the real ones.
    """
    place = _task_place(conn, item_id)
    if place is None or not allows(conn, place["organizer"]):
        return []
    from aird.next.notifications import store as feed

    sealed = _checked_push(push, place["space"]) if place["sealed"] else None
    told: list[str] = []
    for name in sorted({str(n) for n in names if n and not _same(n, actor)}, key=str.casefold):
        item = feed.put(
            conn,
            name,
            kind=kind,
            group=group or f"list:{place['list_id']}:task:{item_id}",
            title=title,
            body=place["body"] if (body is None or place["sealed"]) else body,
            url=place["url"],
            actors=[actor] if actor else [],
            push=True,
            many=many,
            sealed=sealed,
        )
        if item is not None:
            told.append(name)
    return told


def tell_status(conn: sqlite3.Connection, item_id: str, actor: str, status: str, push: Any = None) -> list[str]:
    """"<name> marked a task <status>": the task's people and creator, for tasks that have people of their own."""
    if not assignee_names(conn, item_id) and not members(conn, item_id):
        # A plain checklist: its change alert (list_activity) says it already.
        return []
    names = set(people_of(conn, item_id)) | set(creators(conn, [item_id]).values())
    who = display_name(conn, actor)
    return tell(conn, item_id, names, kind="list.status", title=f"{who} marked a task {STATUS_WORDS.get(status, status)}", actor=actor, push=push)


def tell_assigned(conn: sqlite3.Connection, item_id: str, actor: str, names: Iterable[str], push: Any = None) -> list[str]:
    who = display_name(conn, actor)
    return tell(conn, item_id, names, kind="list.assigned", title=f"{who} assigned you a task", actor=actor, push=push)


def tell_taken(conn: sqlite3.Connection, item_id: str, actor: str, push: Any = None) -> list[str]:
    who = display_name(conn, actor)
    creator = creators(conn, [item_id]).get(item_id, "")
    return tell(conn, item_id, [creator], kind="list.taken", title=f"{who} took a task", actor=actor, push=push)


def json_list(raw: Any) -> list[Any]:
    try:
        value = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    return value if isinstance(value, list) else []
