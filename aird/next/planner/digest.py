"""The Planner's daily digest and overdue alerts (docs/planner-api.md §8), run on worker 0.

:func:`send_digests` (every minute): each person with a ``digestTime`` gets
one in-app entry ("Your day: N due, M overdue") once a day, at that time in
their zone (up to :data:`LATE_HOURS` late, if the server was down). With
``digestEmail`` it also sends an email (``aird.mail.send.send_system``, a text
and an HTML part): tasks overdue and due today, with their times in the
person's zone, named for plain lists; tasks of end-to-end lists are counted
("3 tasks in 2 encrypted lists"), never named; and an absolute link to
``/planner`` (the server's public base URL). Nothing is sent on a day with
nothing due or overdue.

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


def _plural(count: int, word: str) -> str:
    return f"{count} {word}{'s' if count != 1 else ''}"


#: Day and month names for the email (English, whatever the server's locale).
_DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _when(row: sqlite3.Row, zone: Any, *, today: bool) -> str:
    """When a task is due, in the person's zone: "16:00" today, "Mon 21 Dec, 09:00" before; no time for a day-only task."""
    from aird.next.lists import tasks as line_tasks

    day = line_tasks.due_day(row, zone)
    if day is None:
        return ""
    due = line_tasks.parse_stamp(row["due_at"])
    clock = "" if str(row["due_date"] or "") or due is None else due.astimezone(zone).strftime("%H:%M")
    if today:
        return clock
    label = f"{_DAYS[day.weekday()]} {day.day} {_MONTHS[day.month - 1]}"
    return f"{label}, {clock}" if clock else label


def _base_url() -> str:
    try:
        from aird.services.email_service import public_base_url

        return public_base_url().rstrip("/")
    except Exception:  # noqa: BLE001
        return ""


def _site() -> str:
    try:
        from aird.services.email_service import site_name

        return site_name()
    except Exception:  # noqa: BLE001
        return "Aird"


def _zone_label(zone: Any) -> str:
    return str(getattr(zone, "key", "") or "UTC")


def _text(title: str, groups: list[tuple[str, list[dict[str, str]], int]], hidden: str, link: str) -> str:
    lines: list[str] = [title, ""]
    for heading, entries, more in groups:
        lines.append(f"{heading}:")
        for entry in entries:
            parts = [entry["title"], *(part for part in (entry["when"], entry["list"]) if part)]
            lines.append("- " + " · ".join(parts))
        if more:
            lines.append(f"- and {more} more")
        lines.append("")
    if hidden:
        lines += [hidden, ""]
    lines.append(f"Open the Planner: {link}")
    return "\n".join(lines).rstrip() + "\n"


def _html(title: str, groups: list[tuple[str, list[dict[str, str]], int]], hidden: str, link: str, zone: str) -> str:
    """The email's HTML part: every value escaped; the link absolute (the server's public base URL)."""
    from html import escape

    def row(entry: dict[str, str]) -> str:
        meta = " · ".join(escape(part) for part in (entry["when"], entry["list"]) if part)
        return f'<li><span class="task">{escape(entry["title"])}</span>' + (f'<span class="meta">{meta}</span>' if meta else "") + "</li>"

    parts: list[str] = []
    for heading, entries, more in groups:
        tone = " late" if heading == "Overdue" else ""
        rows = "".join(row(entry) for entry in entries)
        if more:
            rows += f'<li class="more">and {more} more</li>'
        parts.append(f'<h2 class="group{tone}">{escape(heading)}</h2><ul>{rows}</ul>')
    if hidden:
        parts.append(f'<p class="hidden">{escape(hidden)}</p>')
    parts.append(f'<p><a class="btn" href="{escape(link)}">Open the Planner</a></p>')
    parts.append(f'<p class="muted">Times are in {escape(zone)}.</p>')
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{escape(title)}</title>
<style>
body{{margin:0;background:#f0f4f8;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e293b}}
.wrap{{max-width:520px;margin:32px auto;padding:0 16px}}
.card{{background:#fff;border-radius:12px;box-shadow:0 4px 24px rgba(15,23,42,.08);overflow:hidden}}
.head{{background:#2563eb;color:#fff;padding:24px}}
.head h1{{margin:0;font-size:1.25rem;font-weight:600}}
.body{{padding:8px 24px 24px;font-size:15px;line-height:1.5}}
.group{{margin:20px 0 6px;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:#475569}}
.group.late{{color:#b42318}}
ul{{margin:0;padding:0;list-style:none}}
li{{padding:8px 0;border-bottom:1px solid #e2e8f0}}
.task{{display:block;font-weight:500}}
.meta{{display:block;color:#64748b;font-size:13px}}
.more,.hidden{{color:#475569}}
.btn{{display:inline-block;margin:20px 0 4px;padding:12px 22px;background:#2563eb;color:#fff!important;text-decoration:none;border-radius:8px;font-weight:600}}
.muted{{color:#64748b;font-size:13px}}
.foot{{padding:16px 24px 24px;font-size:12px;color:#94a3b8;border-top:1px solid #e2e8f0}}
</style></head><body><div class="wrap"><div class="card">
<div class="head"><h1>{escape(title)}</h1></div>
<div class="body">{"".join(parts)}</div>
<div class="foot">{escape(_site())}</div>
</div></div></body></html>"""


def digest_for(conn: sqlite3.Connection, username: str, zone: Any, now: datetime | None = None) -> dict[str, Any] | None:
    """What *username*'s digest says now: ``{title, body, text, html}`` (the email's parts), or None when there is nothing.

    Overdue tasks first, then today's, each with when it is due in *zone*; tasks of
    end-to-end lists are only counted.
    """
    from aird.next.lists import e2ee
    from aird.next.planner import tasks

    found = tasks.due_counts(conn, username, zone, now)
    due, overdue, lists = found["due"], found["overdue"], found["lists"]
    if not due and not overdue:
        return None
    sealed = e2ee.e2e_ids(conn, {str(row["list_id"]) for row in due + overdue})
    title = _words(len(due), len(overdue))
    named: list[str] = []
    groups: list[tuple[str, list[dict[str, str]], int]] = []
    hidden_tasks = 0
    hidden_lists: set[str] = set()
    for heading, rows, today in (("Overdue", overdue, False), ("Due today", due, True)):
        plain = [row for row in rows if str(row["list_id"]) not in sealed]
        hidden = [row for row in rows if str(row["list_id"]) in sealed]
        hidden_tasks += len(hidden)
        hidden_lists |= {str(row["list_id"]) for row in hidden}
        if not plain:
            continue
        entries = [
            {"title": _title(row), "when": _when(row, zone, today=today), "list": str(lists[str(row["list_id"])]["title"] or "")}
            for row in plain[:NAMED]
        ]
        named += [entry["title"] for entry in entries]
        groups.append((heading, entries, max(0, len(plain) - NAMED)))
    hidden_words = ""
    if hidden_tasks:
        hidden_words = f"{_plural(hidden_tasks, 'task')} in {_plural(len(hidden_lists), 'encrypted list')}."
    link = f"{_base_url()}/planner"
    if named:
        body = ", ".join(named[:3]) + (f" and {len(named) - 3} more" if len(named) > 3 else "")
    else:
        body = f"{_plural(hidden_tasks, 'task')} in {_plural(len(hidden_lists), 'list')}"
    if named and hidden_tasks:
        body += f", and {hidden_tasks} in encrypted lists"
    return {
        "title": title,
        "body": body,
        "text": _text(title, groups, hidden_words, link),
        "html": _html(title, groups, hidden_words, link, _zone_label(zone)),
    }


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


def _send_mail(address: str, subject: str, text: str, html: str | None = None) -> bool:
    from aird.mail.send import send_system

    return bool(send_system(address, subject, text, html_body=html))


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
                    _send_mail(address, found["title"], found["text"], found["html"])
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
