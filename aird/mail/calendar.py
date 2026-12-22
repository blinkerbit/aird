"""Aird events as iCalendar, plus copies on Stalwart and connected calendars."""

from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone

from aird.mail import caldav
from aird.mail.address import mailbox_address
from aird.mail.settings import public_host, stalwart_configured
from aird.mail import store

logger = logging.getLogger(__name__)


def _parse(value: str) -> datetime:
    text = (value or "").strip()
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        parsed = datetime.now(timezone.utc)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _ics_time(value: datetime) -> str:
    return value.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _day(value: str) -> date | None:
    """The calendar day of a stored time: its own date as written (``2026-12-26`` or ``2026-12-26T00:00:00+00:00``)."""
    text = (value or "").strip()[:10]
    try:
        return date.fromisoformat(text)
    except ValueError:
        return None


def _escape(value: str) -> str:
    return (
        (value or "")
        .replace("\\", "\\\\")
        .replace("\n", "\\n")
        .replace(",", "\\,")
        .replace(";", "\\;")
    )


def _fold(line: str) -> str:
    if len(line) <= 73:
        return line
    parts = [line[:73]]
    rest = line[73:]
    while rest:
        parts.append(" " + rest[:72])
        rest = rest[72:]
    return "\r\n".join(parts)


def event_uid(event: dict) -> str:
    domain = (mailbox_address(event.get("username") or "") or "aird.local").split("@", 1)[-1]
    return f"aird-{event.get('source')}-{event.get('source_id')}-{event.get('username')}@{domain}"


def render_ics(events: list[dict], calendar_name: str) -> str:
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Aird//Calendar//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        _fold(f"X-WR-CALNAME:{_escape(calendar_name)}"),
    ]
    for event in events:
        lines.extend(_vevent(event))
    lines.append("END:VCALENDAR")
    return "\r\n".join(lines) + "\r\n"


def series_uid(event: dict) -> str:
    domain = (mailbox_address(event.get("username") or "") or "aird.local").split("@", 1)[-1]
    source = str(event.get("source") or "list-event")
    source_id = str(event.get("source_id") or event.get("id") or "event")
    return f"aird-{source}-{source_id}@{domain}"


def render_request(
    event: dict,
    organizer: str,
    attendees: list[str],
    addresses: dict | None = None,
) -> str:
    """One iCalendar invite every attendee can accept."""
    uid = series_uid({**event, "username": organizer})
    body = _vevent({**event, "username": organizer}, uid=uid)
    extras: list[str] = []

    def _addr(name: str) -> str:
        if addresses and addresses.get(name):
            return str(addresses[name])
        return mailbox_address(name) or ""

    org = _addr(organizer)
    if org:
        extras.append(_fold(f"ORGANIZER;CN={_escape(organizer)}:mailto:{org}"))
    for name in attendees:
        addr = _addr(name)
        if not addr:
            continue
        status = "ACCEPTED" if str(name).casefold() == str(organizer).casefold() else "NEEDS-ACTION"
        extras.append(_fold(f"ATTENDEE;CN={_escape(name)};RSVP=TRUE;PARTSTAT={status}:mailto:{addr}"))
    alarm = body.index("BEGIN:VALARM") if "BEGIN:VALARM" in body else len(body) - 1
    for line in reversed(extras):
        body.insert(alarm, line)
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Aird//Calendar//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:REQUEST",
        *body,
        "END:VCALENDAR",
    ]
    return "\r\n".join(lines) + "\r\n"


def render_event(event: dict) -> str:
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Aird//Calendar//EN",
        "CALSCALE:GREGORIAN",
        *_vevent(event),
        "END:VCALENDAR",
    ]
    return "\r\n".join(lines) + "\r\n"


def _list_link(event: dict) -> str:
    def _match(part: str) -> str:
        text = part.strip().rstrip(".,)")
        if not text.startswith(("https://", "http://")):
            return ""
        if "/lists/" in text and "/preview" in text:
            return text
        # A Planner task entry: <public base>/lists?note=<itemId> (docs/planner-api.md §5).
        if "/lists?note=" in text:
            return text
        return ""

    found = _match(str(event.get("url") or ""))
    if found:
        return found
    for line in str(event.get("description") or "").splitlines():
        for part in line.split():
            found = _match(part)
            if found:
                return found
    return ""


def _when_lines(event: dict) -> list[str]:
    """DTSTART/DTEND: whole days (``VALUE=DATE``, the end the day after the last) or UTC times."""
    if event.get("all_day"):
        first = _day(str(event.get("starts_at") or "")) or _parse(event.get("starts_at") or "").date()
        last = _day(str(event.get("ends_at") or ""))
        end = last if last is not None and last > first else first + timedelta(days=1)
        return [f"DTSTART;VALUE=DATE:{first.strftime('%Y%m%d')}", f"DTEND;VALUE=DATE:{end.strftime('%Y%m%d')}"]
    start = _parse(event.get("starts_at") or "")
    end_at = _parse(event.get("ends_at") or "")
    if end_at <= start:
        end_at = start + timedelta(minutes=15)
    return [f"DTSTART:{_ics_time(start)}", f"DTEND:{_ics_time(end_at)}"]


def _vevent(event: dict, uid: str = "") -> list[str]:
    uid = uid or event_uid(event)
    body = [
        "BEGIN:VEVENT",
        _fold(f"UID:{uid}"),
        f"DTSTAMP:{_ics_time(datetime.now(timezone.utc))}",
        *_when_lines(event),
        _fold(f"SUMMARY:{_escape(event.get('title') or 'Aird')}"),
    ]
    if event.get("description"):
        body.append(_fold(f"DESCRIPTION:{_escape(event['description'])}"))
    linked = _list_link(event)
    if linked:
        body.append(_fold(f"URL:{linked}"))
    if event.get("location"):
        body.append(_fold(f"LOCATION:{_escape(event['location'])}"))
    if event.get("rrule"):
        body.append(_fold(f"RRULE:{event['rrule']}"))
    if event.get("free"):
        # Never busy: free/busy, booking and other calendars' availability skip it (JMAP freeBusyStatus "free").
        body.extend(["TRANSP:TRANSPARENT", "X-MICROSOFT-CDO-BUSYSTATUS:FREE"])
    if not event.get("all_day"):
        # A whole-day entry gets no alarm (it would ring at midnight); Aird's own reminders cover tasks.
        body.extend(
            [
                "BEGIN:VALARM",
                "ACTION:DISPLAY",
                _fold(f"DESCRIPTION:{_escape(event.get('title') or 'Aird')}"),
                "TRIGGER:PT0S",
                "END:VALARM",
            ]
        )
    body.append("END:VEVENT")
    return body


def save_event(conn, *, all_day: bool = False, free: bool = False, **kwargs) -> dict:
    """Store a calendar copy and put it on the person's Stalwart and connected calendars.

    *all_day*: a whole-day entry on the dates of ``starts_at``/``ends_at`` (``DTSTART;VALUE=DATE``);
    *free*: it never counts as busy (``TRANSP:TRANSPARENT``). Both are kept on ``calendar_events``,
    so the ICS feed writes them too.
    """
    event = store.upsert_event(conn, all_day=all_day, free=free, **kwargs)
    if event:
        publish(conn, event)
    return event


def remove_event(conn, username: str, source: str, source_id: str) -> bool:
    """Take one person's copy off Aird and their calendars. Returns whether there was one."""
    event = store.delete_event(conn, username, source, source_id)
    if event is None:
        return False
    _delete_remote(conn, event)
    return True


def remove_source(conn, source: str, source_id: str) -> None:
    events = store.delete_source(conn, source, source_id)
    for event in events:
        _delete_remote(conn, event)


def publish(conn, event: dict) -> None:
    try:
        _push_stalwart(conn, event)
        _push_connections(conn, event)
    except Exception:
        logger.debug("calendar publish failed", exc_info=True)


def _delete_remote(conn, event: dict) -> None:
    try:
        _push_stalwart(conn, event, delete=True)
        _push_connections(conn, event, delete=True)
    except Exception:
        logger.debug("calendar delete failed", exc_info=True)


def _dav_target() -> tuple[str, bool]:
    """Talk to the local Stalwart listener. The public mail name is not reachable from this host."""
    from aird.mail.settings import stalwart_url

    url = (stalwart_url() or "").rstrip("/")
    if url:
        local = url.startswith("https://127.") or url.startswith("https://localhost") or url.startswith("http://127.")
        return url, not local
    return f"https://{public_host()}", True


def _push_stalwart(conn, event: dict, delete: bool = False) -> None:
    if not stalwart_configured():
        logger.warning("Stalwart is not configured, so the calendar event stayed local")
        return
    username = str(event.get("username") or "")
    from aird.mail.identity import delivery_mailbox

    row = delivery_mailbox(conn, username)
    if not row or not row.get("service_secret"):
        logger.warning("No Stalwart mailbox for %s, so the calendar event stayed local", username)
        return
    base, verify = _dav_target()
    collection = caldav.calendar_collection(base, row["address"], row["service_secret"], verify=verify)
    if not collection:
        return
    name = caldav.object_name(event_uid(event))
    if delete:
        caldav.delete_event(collection, row["address"], row["service_secret"], name, verify=verify)
        return
    caldav.put_event(
        collection,
        row["address"],
        row["service_secret"],
        name,
        render_event(event),
        verify=verify,
    )


def _push_connections(conn, event: dict, delete: bool = False) -> None:
    username = str(event.get("username") or "")
    name = caldav.object_name(event_uid(event))
    for item in store.list_connections(conn, username, reveal=True):
        if not item.get("url") or not item.get("auth_user") or not item.get("auth_secret"):
            continue
        if delete:
            caldav.delete_event(item["url"], item["auth_user"], item["auth_secret"], name)
        else:
            caldav.put_event(
                item["url"],
                item["auth_user"],
                item["auth_secret"],
                name,
                render_event(event),
            )


def feed_ics(conn, username: str) -> str:
    from aird.mail.identity import own_address

    address = own_address(conn, username) or username
    return render_ics(store.events_for_user(conn, username), address)
