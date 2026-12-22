"""Copy meets, list reminders and Planner tasks onto the mailbox calendar."""

from __future__ import annotations

import logging
import sqlite3
from dataclasses import dataclass, field
from datetime import date, timedelta
from urllib.parse import quote

from aird.mail import store
from aird.mail.address import mailbox_address
from aird.mail.calendar import remove_event, remove_source, save_event
from aird.mail.otp import parse_stamp, stamp
from aird.services.email_service import public_base_url
from aird.utils.util import is_feature_enabled

logger = logging.getLogger(__name__)


def _enabled() -> bool:
    return is_feature_enabled("aird_mail", True)


def _cell(row, key: str, index: int = 0):
    if row is None:
        return None
    try:
        return row[key]
    except Exception:
        try:
            return row[index]
        except Exception:
            return None


def on_meet(conn, meet_id: str) -> None:
    """Meet now rooms are not calendar events (docs/meetings-plan.md): remove copies older releases made."""
    if not _enabled() or not meet_id:
        return
    try:
        remove_source(conn, "meet", meet_id)
    except Exception:
        logger.debug("meet calendar copy removal failed", exc_info=True)


def on_list_item(conn, actor: str, item_id: str) -> None:
    if not _enabled() or not item_id:
        return
    try:
        item = conn.execute("SELECT * FROM list_items WHERE id = ?", (item_id,)).fetchone()
        if not item:
            remove_source(conn, "list", item_id)
            return
        parent = conn.execute(
            "SELECT organizer, title FROM collab_lists WHERE id = ?",
            (_cell(item, "list_id"),),
        ).fetchone()
        when = _cell(item, "remind_at") or _cell(item, "due_at")
        done = bool(_cell(item, "done"))
        if done or not when or not parent:
            remove_source(conn, "list", item_id)
            return
        start = parse_stamp(str(when))
        if start is None:
            remove_source(conn, "list", item_id)
            return
        end = start + timedelta(minutes=15)
        title = str(_cell(item, "text") or "Reminder")
        list_title = str(_cell(parent, "title") or "List")
        names = {str(_cell(parent, "organizer") or ""), actor}
        remove_source(conn, "list", item_id)
        for name in names:
            if not name or not mailbox_address(name):
                continue
            save_event(
                conn,
                username=name,
                source="list",
                source_id=item_id,
                title=title,
                starts_at=stamp(start),
                ends_at=stamp(end),
                description=list_title,
                location="",
            )
    except Exception:
        logger.debug("list calendar sync failed", exc_info=True)


# --------------------------------------------------------------------------- Planner task entries
#
# docs/planner-api.md §5. With ``aird.next.planner.allows(conn, organizer)``, each of a task's
# people who has a mailbox gets one free entry: a whole day on ``due_date``, else 15 minutes at
# ``due_at``. One UID per person (``aird-list-<itemId>-<username>@…``), so a change rewrites the
# same entry; an entry that would come out the same is not sent again.

#: ``calendar_events.source`` of list lines (the old copies used it too, so the same UIDs carry on).
TASK_SOURCE = "list"
TASK_MARK = "\u2610"
#: The title when the task's words can't go to calendars (encrypted with none sent, or hidden).
HIDDEN_TITLE = "Aird task"
#: The description's first line on an encrypted list (its title is sealed).
SEALED_LIST = "Aird list"
TASK_MINUTES = 15
TITLE_MAX = 200


@dataclass(frozen=True)
class TaskEntry:
    """One person's calendar entry for a task, as stored on ``calendar_events``."""

    title: str
    starts_at: str
    ends_at: str
    description: str
    all_day: bool
    free: bool = True

    def same_as(self, event: dict) -> bool:
        return (
            str(event.get("title") or "") == self.title
            and str(event.get("starts_at") or "") == self.starts_at
            and str(event.get("ends_at") or "") == self.ends_at
            and str(event.get("description") or "") == self.description
            and bool(event.get("all_day")) == self.all_day
            and bool(event.get("free")) == self.free
            and not event.get("location")
            and not event.get("rrule")
        )


@dataclass
class TaskSync:
    """What one task's entries needed: usernames whose entry was (or would be) added, changed or removed."""

    added: list[str] = field(default_factory=list)
    changed: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)

    @property
    def people(self) -> set[str]:
        return {*self.added, *self.changed, *self.removed}


def _col(row, name: str, default=None):
    """A column read defensively: databases from before a Planner column answer *default*."""
    if row is None:
        return default
    try:
        keys = row.keys()
    except AttributeError:
        return default
    return row[name] if name in keys else default


def _words(value, limit: int = TITLE_MAX) -> str:
    text = " ".join(str(value or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "\u2026"


def _rows(conn, sql: str, args: tuple) -> list:
    try:
        return conn.execute(sql, args).fetchall()
    except sqlite3.OperationalError:
        # A table the Planner adds is missing (a bare test database): nobody there.
        return []


def task_people(conn, item, organizer: str) -> list[str]:
    """The task's people: its assignees, else its line people, else the organizer (contract §5).

    On "everyone must finish" tasks, an assignee who has finished their part drops out.
    Names are kept once (ignoring case), in the order they were added.
    """
    item_id = str(_col(item, "id") or "")
    all_must = bool(_col(item, "all_must_finish", 0))
    assigned = _rows(
        conn,
        "SELECT username, done_at FROM list_item_assignees WHERE item_id = ? ORDER BY created_at, username",
        (item_id,),
    )
    if assigned:
        names = [str(row[0] or "") for row in assigned if not (all_must and row[1])]
    else:
        names = [str(row[0] or "") for row in _rows(conn, "SELECT username FROM list_item_members WHERE item_id = ? ORDER BY rowid", (item_id,))]
        if not any(name.strip() for name in names):
            names = [organizer]
    seen: set[str] = set()
    out: list[str] = []
    for raw in names:
        name = raw.strip()
        if name and name.casefold() not in seen:
            seen.add(name.casefold())
            out.append(name)
    return out


def _task_link(item_id: str) -> str:
    try:
        base = public_base_url().rstrip("/")
    except Exception:
        base = ""
    return f"{base}/lists?note={quote(item_id, safe='')}"


def task_entry(item, parent, *, e2e: bool) -> TaskEntry | None:
    """The entry for a task, the same for each of its people; None when it should have none.

    None: not a checkbox, done, no due date, or a template list's line.
    """
    if item is None or parent is None:
        return None
    if str(_col(item, "kind", "checkbox") or "checkbox") != "checkbox":
        return None
    if bool(_col(item, "done", 0)) or str(_col(item, "status", "") or "") == "done":
        return None
    if bool(_col(parent, "is_template", 0)):
        return None
    day = None
    raw_day = str(_col(item, "due_date", "") or "").strip()
    if raw_day:
        try:
            day = date.fromisoformat(raw_day[:10])
        except ValueError:
            day = None
    if day is not None:
        starts_at = f"{day.isoformat()}T00:00:00+00:00"
        ends_at = f"{(day + timedelta(days=1)).isoformat()}T00:00:00+00:00"
        all_day = True
    else:
        start = parse_stamp(str(_col(item, "due_at", "") or ""))
        if start is None:
            return None
        starts_at, ends_at, all_day = stamp(start), stamp(start + timedelta(minutes=TASK_MINUTES)), False
    hidden = bool(_col(parent, "hide_calendar_titles", 0))
    if hidden:
        words = ""
    elif e2e:
        # The device sends the line's words in plain for calendars only (calendar_title); the text stays sealed.
        words = _words(_col(item, "calendar_title", ""))
    else:
        words = _words(_col(item, "text", ""))
    list_title = SEALED_LIST if (e2e or hidden) else (_words(_col(parent, "title", "")) or SEALED_LIST)
    return TaskEntry(
        title=f"{TASK_MARK} {words or HIDDEN_TITLE}",
        starts_at=starts_at,
        ends_at=ends_at,
        description=f"{list_title}\n\n{_task_link(str(_col(item, 'id') or ''))}",
        all_day=all_day,
    )


def planned_entries(conn, item_id: str, *, e2e: bool | None = None) -> tuple[str, dict[str, TaskEntry]]:
    """(organizer, {username: entry}) for one line under the Planner's rules; organizer '' when the line is gone."""
    item = conn.execute("SELECT * FROM list_items WHERE id = ?", (item_id,)).fetchone()
    if item is None:
        return "", {}
    parent = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (_col(item, "list_id"),)).fetchone()
    if parent is None:
        return "", {}
    organizer = str(_col(parent, "organizer", "") or "")
    if e2e is None:
        e2e = _list_e2e(conn, str(_col(parent, "id") or ""))
    entry = task_entry(item, parent, e2e=bool(e2e))
    if entry is None:
        return organizer, {}
    return organizer, {name: entry for name in task_people(conn, item, organizer) if mailbox_address(name)}


def _list_e2e(conn, list_id: str) -> bool:
    try:
        from aird.plugins.collab import lists_db

        return bool(lists_db._e2e(conn, list_id))
    except Exception:
        return False


def sync_task(conn, item_id: str, *, e2e: bool | None = None, apply: bool = True) -> TaskSync:
    """Make the line's entries what the Planner's rules say; without *apply*, only say what would change.

    At most one remote write per person whose entry changes; unchanged entries are left alone.
    """
    _organizer, wanted = planned_entries(conn, item_id, e2e=e2e)
    have = {str(event.get("username") or ""): event for event in store.events_of_source(conn, TASK_SOURCE, item_id)}
    wanted_keys = {name.casefold(): name for name in wanted}
    result = TaskSync()
    for name, event in sorted(have.items()):
        if name.casefold() not in wanted_keys:
            result.removed.append(name)
            if apply:
                remove_event(conn, name, TASK_SOURCE, item_id)
    stored = {name.casefold(): event for name, event in have.items()}
    for name, entry in wanted.items():
        event = stored.get(name.casefold())
        if event is not None and entry.same_as(event):
            continue
        (result.changed if event is not None else result.added).append(name)
        if apply:
            save_event(
                conn,
                username=str(event.get("username")) if event is not None else name,
                source=TASK_SOURCE,
                source_id=item_id,
                title=entry.title,
                starts_at=entry.starts_at,
                ends_at=entry.ends_at,
                description=entry.description,
                location="",
                all_day=entry.all_day,
                free=entry.free,
            )
    return result


def _organizer_of(conn, item_id: str) -> str:
    row = conn.execute(
        "SELECT l.organizer FROM list_items i JOIN collab_lists l ON l.id = i.list_id WHERE i.id = ?",
        (item_id,),
    ).fetchone()
    return str(row[0] or "") if row is not None else ""


def planner_allows(conn, organizer: str) -> bool:
    if not organizer:
        return False
    try:
        from aird.next import planner

        return planner.allows(conn, organizer)
    except Exception:
        logger.debug("planner check failed", exc_info=True)
        return False


def on_task(conn, item_id: str, *, actor: str = "", e2e: bool = False) -> None:
    """Calendar entries for one list line, after any change to it (docs/planner-api.md §5).

    The one entry point for list lines: ``lists_db._sync_list_calendar`` and the
    end-to-end routes call it. *e2e* says the line's list is end-to-end (its text
    is sealed). When the Planner applies to the list's organizer, the task's people
    get free entries (:func:`sync_task`); otherwise today's behaviour stays: a
    15-minute copy for the organizer and *actor*.
    """
    if not _enabled() or not item_id:
        return
    try:
        organizer = _organizer_of(conn, item_id)
        if not organizer:
            # The line (or its list) is gone: so are its copies.
            remove_source(conn, TASK_SOURCE, item_id)
            return
        if planner_allows(conn, organizer):
            sync_task(conn, item_id, e2e=e2e)
            return
    except Exception:
        logger.debug("task calendar sync failed", exc_info=True)
        return
    if e2e:
        from aird.next.lists import e2ee

        e2ee.sync_calendar(conn, actor, item_id)
        return
    on_list_item(conn, actor, item_id)


def on_list_tasks(conn, list_id: str, *, actor: str = "") -> int:
    """:func:`on_task` for every line of one list that has, or had, an entry (its ``hideCalendarTitles``
    or its title changed). Returns how many lines were looked at."""
    if not _enabled() or not list_id:
        return 0
    ids = [str(_col(row, "id")) for row in conn.execute("SELECT * FROM list_items WHERE list_id = ?", (list_id,)).fetchall()
           if _col(row, "due_at") or _col(row, "due_date")]
    try:
        ids += [str(row[0]) for row in conn.execute(
            "SELECT DISTINCT source_id FROM calendar_events WHERE source = ? AND source_id IN "
            "(SELECT id FROM list_items WHERE list_id = ?)",
            (TASK_SOURCE, list_id),
        ).fetchall()]
    except sqlite3.OperationalError:
        pass  # no calendar copies yet
    ids = list(dict.fromkeys(ids))
    e2e = _list_e2e(conn, list_id)
    for item_id in ids:
        on_task(conn, item_id, actor=actor, e2e=e2e)
    return len(ids)


def on_list_item_removed(conn, item_id: str) -> None:
    if not _enabled() or not item_id:
        return
    try:
        remove_source(conn, "list", item_id)
    except Exception:
        logger.debug("list calendar delete failed", exc_info=True)
