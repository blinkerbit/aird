"""Aird events as iCalendar, plus copies on Stalwart and connected calendars."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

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
        if text.startswith(("https://", "http://")) and "/lists/" in text and "/preview" in text:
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


def _vevent(event: dict, uid: str = "") -> list[str]:
    start = _parse(event.get("starts_at") or "")
    end = _parse(event.get("ends_at") or "")
    if end <= start:
        end = start + timedelta(minutes=15)
    uid = uid or event_uid(event)
    body = [
        "BEGIN:VEVENT",
        _fold(f"UID:{uid}"),
        f"DTSTAMP:{_ics_time(datetime.now(timezone.utc))}",
        f"DTSTART:{_ics_time(start)}",
        f"DTEND:{_ics_time(end)}",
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
    body.extend(
        [
            "BEGIN:VALARM",
            "ACTION:DISPLAY",
            _fold(f"DESCRIPTION:{_escape(event.get('title') or 'Aird')}"),
            "TRIGGER:PT0S",
            "END:VALARM",
            "END:VEVENT",
        ]
    )
    return body


def save_event(conn, **kwargs) -> dict:
    event = store.upsert_event(conn, **kwargs)
    if event:
        publish(conn, event)
    return event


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
