"""The Planner's daily digest and overdue alerts (docs/planner-api.md §8), run on worker 0.

:func:`send_digests` (every minute): each person with a ``digestTime`` gets
one in-app entry ("Your day: N due, M overdue") once a day, at that time in
their zone (up to :data:`LATE_HOURS` late, if the server was down). With
``digestEmail`` it also sends an email (``aird.mail.send.send_system``):
tasks due today and overdue, named for plain lists; tasks of end-to-end lists
are counted ("3 tasks in 2 lists") with a link, never named. Nothing is sent
on a day with nothing due or overdue.

:func:`send_overdue` (every few minutes): open tasks due before today (in each
of their people's zones) tell those people "A task is overdue", once per task
and due day, from the start of the day after. Only tasks due in the last
:data:`OVERDUE_DAYS` days count, so turning the Planner on doesn't send one
for every old task.
"""

from __future__ import annotations

import logging
import sqlite3
from datetime import datetime, timedelta
from typing import Any

from aird.next.planner import store

logger = logging.getLogger(__name__)

#: A digest is still sent this long after its time (the server was down at that time).
LATE_HOURS = 3
OVERDUE_DAYS = 2
#: Titles named in a digest at most.
NAMED = 20


def _zone(name: str | None) -> Any:
    from aird.next.lists.tasks import _zone as zone_of

    return zone_of(name)


def _now() -> datetime:
    from aird.next.lists import tasks

    return tasks._now()


def _title(row: sqlite3.Row) -> str:
    text = " ".join(str(row["text"] or "").split())
    return text if len(text) <= 120 else text[:119] + "…"


def _words(due: int, overdue: int) -> str:
    return f"Your day: {due} due, {overdue} overdue"


def digest_for(conn: sqlite3.Connection, username: str, zone: Any, now: datetime | None = None) -> dict[str, Any] | None:
    """What *username*'s digest says now: ``{title, body, text}`` (the email's text), or None when there is nothing."""
    from aird.next.lists import e2ee
    from aird.next.planner import tasks

    found = tasks.due_counts(conn, username, zone, now)
    due, overdue, lists = found["due"], found["overdue"], found["lists"]
    if not due and not overdue:
        return None
    sealed = e2ee.e2e_ids(conn, {str(row["list_id"]) for row in due + overdue})
    title = _words(len(due), len(overdue))
    named: list[str] = []
    lines: list[str] = [title, ""]
    hidden_tasks = 0
    hidden_lists: set[str] = set()
    for heading, rows in (("Due today", due), ("Overdue", overdue)):
        plain = [row for row in rows if str(row["list_id"]) not in sealed]
        hidden = [row for row in rows if str(row["list_id"]) in sealed]
        hidden_tasks += len(hidden)
        hidden_lists |= {str(row["list_id"]) for row in hidden}
        if not plain:
            continue
        lines.append(f"{heading}:")
        for row in plain[:NAMED]:
            list_title = str(lists[str(row["list_id"])]["title"] or "")
            lines.append(f"- {_title(row)} ({list_title})" if list_title else f"- {_title(row)}")
            named.append(_title(row))
        if len(plain) > NAMED:
            lines.append(f"- and {len(plain) - NAMED} more")
        lines.append("")
    if hidden_tasks:
        count = len(hidden_lists)
        lines.append(f"{hidden_tasks} task{'s' if hidden_tasks != 1 else ''} in {count} encrypted list{'s' if count != 1 else ''}.")
        lines.append("")
    try:
        from aird.services.email_service import public_base_url

        base = public_base_url().rstrip("/")
    except Exception:  # noqa: BLE001
        base = ""
    lines.append(f"Open the Planner: {base}/planner")
    if named:
        body = ", ".join(named[:3]) + (f" and {len(named) - 3} more" if len(named) > 3 else "")
    else:
        body = f"{hidden_tasks} task{'s' if hidden_tasks != 1 else ''} in {len(hidden_lists)} list{'s' if len(hidden_lists) != 1 else ''}"
    if named and hidden_tasks:
        body += f", and {hidden_tasks} in encrypted lists"
    return {"title": title, "body": body, "text": "\n".join(lines).rstrip() + "\n"}


def _address(conn: sqlite3.Connection, username: str) -> str:
    """Their own Aird mailbox, else their verified recovery email."""
    try:
        from aird.mail.identity import own_mailbox

        row = own_mailbox(conn, username)
        if row and row.get("address"):
            return str(row["address"])
    except Exception:  # noqa: BLE001
        logger.debug("planner: mailbox lookup failed for %s", username, exc_info=True)
    try:
        from aird.core import recovery_email

        state = recovery_email.current_state(conn, username)
        if state.get("verified") and state.get("email"):
            return str(state["email"])
    except Exception:  # noqa: BLE001
        logger.debug("planner: recovery email lookup failed for %s", username, exc_info=True)
    return ""


def _send_mail(address: str, subject: str, text: str) -> bool:
    from aird.mail.send import send_system

    return bool(send_system(address, subject, text))


def send_digests(conn: sqlite3.Connection, now: datetime | None = None) -> int:
    """Send the digests whose time has come. Returns how many were sent."""
    from aird.next import planner
    from aird.next.notifications import store as feed

    now = now or _now()
    sent = 0
    for username, digest_time, digest_email, zone_name, last in store.digest_people(conn):
        name = str(username)
        zone = _zone(str(zone_name or "UTC"))
        local = now.astimezone(zone)
        day = local.date().isoformat()
        if str(last or "") == day or not digest_time:
            continue
        hour, minute = (int(part) for part in str(digest_time).split(":"))
        at = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if not at <= local < at + timedelta(hours=LATE_HOURS):
            continue
        if not planner.allows(conn, name):
            continue
        if not store.mark_digest(conn, name, day):
            continue
        try:
            found = digest_for(conn, name, zone, now)
        except Exception:  # noqa: BLE001
            logger.warning("planner: digest for %s failed", name, exc_info=True)
            continue
        if found is None:
            continue
        feed.put(conn, name, kind="planner.digest", group="planner:digest", title=found["title"], body=found["body"], url="/planner", replace=True)
        if digest_email:
            address = _address(conn, name)
            if address:
                try:
                    _send_mail(address, found["title"], found["text"])
                except Exception:  # noqa: BLE001
                    logger.warning("planner: digest email for %s failed", name, exc_info=True)
        sent += 1
    return sent


def send_overdue(conn: sqlite3.Connection, now: datetime | None = None) -> int:
    """Tell people about their tasks that became overdue (see the module docstring). Returns how many were told."""
    from aird.next import planner
    from aird.next.lists import e2ee
    from aird.next.lists import tasks as line_tasks

    now = now or _now()
    since = (now - timedelta(days=OVERDUE_DAYS + 1)).isoformat()
    try:
        rows = conn.execute(
            "SELECT i.*, l.organizer AS list_organizer FROM list_items i JOIN collab_lists l ON l.id = i.list_id "
            "WHERE i.kind = 'checkbox' AND i.done = 0 AND i.due_at IS NOT NULL AND i.due_at != '' AND i.due_at >= ? AND i.due_at < ?",
            (since, now.isoformat()),
        ).fetchall()
    except sqlite3.OperationalError:
        return 0
    allowed: dict[str, bool] = {}
    zones: dict[str, Any] = {}
    told = 0
    for row in rows:
        organizer = str(row["list_organizer"] or "")
        if organizer not in allowed:
            allowed[organizer] = planner.allows(conn, organizer)
        if not allowed[organizer]:
            continue
        item_id = str(row["id"])
        for name in line_tasks.people_of(conn, item_id):
            if name not in zones:
                zones[name] = _zone(store.zone_name(conn, name))
            zone = zones[name]
            day = line_tasks.due_day(row, zone)
            today = now.astimezone(zone).date()
            if day is None or not (today - timedelta(days=OVERDUE_DAYS) <= day < today):
                continue
            if not store.overdue_claim(conn, item_id, day.isoformat(), name):
                continue
            sealed = e2ee.push_of(conn, e2ee.KIND, item_id, "remind") if e2ee.is_e2e(conn, str(row["list_id"])) else None
            if line_tasks.tell(
                conn,
                item_id,
                [name],
                kind="list.overdue",
                title="A task is overdue",
                actor="",
                group=f"list:{row['list_id']}:overdue:{item_id}",
                push=sealed,
            ):
                told += 1
    return told
