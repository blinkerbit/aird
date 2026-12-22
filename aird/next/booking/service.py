"""Booking's core: owners' pages and meeting types, guests' slots and bookings.

Handlers call these functions; they raise :class:`BookingError` for anything a
caller should hear about. Outside dependencies (the host's calendar, mail,
timers, Meet rooms, the clock) live in :class:`Services`, so tests swap them.

How a booking is made (:func:`book`):

1. the page and meeting type are loaded, the guest's form is checked, and the
   rate limits for the IP address, the page and the guest's address are counted;
2. the requested start must be a slot the meeting type offers (hours, step,
   notice, horizon);
3. the host's free/busy is read again from Stalwart, uncached;
4. under SQLite's write lock (``BEGIN IMMEDIATE``, :func:`db.write`) Aird's own
   holds are checked for overlap, along with the daily cap and the guest's open
   bookings, and the booking is inserted. This is the per-host lock: two workers
   can never both hold overlapping times for one host;
5. a Meet room and the event in the host's calendar are created (as the host),
   the booking becomes ``confirmed``, emails go out and reminders are set.

With email confirmation on, step 5 waits until the guest follows the link in
the confirmation email; meanwhile the slot is held for ``CONFIRM_HOLD``.

A meeting type that asks the host to approve first ("approve first") stops
before step 5 too: the booking is ``requested`` (after the guest's email
confirmation, when the page wants one) and holds its slot until the host
approves it (:func:`approve`, then step 5) or declines it (:func:`decline`),
or until its start passes, when it expires. Only approved bookings reach the
host's calendar.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any

from aird.next.booking import availability, db, emails, ics, limits, model, reminders, tokens
from aird.next.booking.availability import Busy, Held, Intervals
from aird.next.booking.hostcal import (
    CachedFreeBusy,
    EventRef,
    EventSpec,
    HostCalendar,
    HostCalendarError,
    StalwartHostCalendar,
    busy_pairs,
    pad,
)
from aird.next.booking.rooms import MeetRooms, Room, Rooms
from aird.next.booking.timeutil import local_day_start, now_utc, parse_date, parse_iso, to_iso, zone, zone_name

logger = logging.getLogger(__name__)

#: How long an unconfirmed booking holds its slot.
CONFIRM_HOLD = timedelta(minutes=30)
#: A booking stuck in "holding" (worker died mid-way) is released after this.
STALE_HOLDING = timedelta(minutes=15)
#: Expired and failed bookings (guest details included) are deleted after this.
KEEP_ABANDONED = timedelta(days=7)
#: Longest date range one slots request may cover.
MAX_RANGE_DAYS = 42
#: Holds whose buffers could reach a slot: widest buffer (240) plus slack.
HELD_MARGIN = timedelta(hours=5)
IP_RETENTION_HOURS = 48


class BookingError(Exception):
    def __init__(self, status: int, code: str, detail: str = "", *, retry_after: float | None = None) -> None:
        super().__init__(f"{code}: {detail}" if detail else code)
        self.status = status
        self.code = code
        self.detail = detail
        self.retry_after = retry_after


def _not_found() -> BookingError:
    return BookingError(404, "not_found")


# --- services -----------------------------------------------------------------


def _base_url() -> str:
    from aird.services.email_service import public_base_url

    return public_base_url().rstrip("/")


def _host_name(host: str) -> str:
    try:
        from aird.db.users import display_names_for_usernames

        with db.session() as conn:
            return display_names_for_usernames(conn, [host]).get(host) or host
    except Exception:
        return host


def _host_email(host: str) -> str:
    try:
        from aird.mail.identity import own_address

        with db.session() as conn:
            return own_address(conn, host)
    except Exception:
        logger.warning("booking: no mailbox address for a host", exc_info=True)
        return ""


def _plugin_allowed(host: str) -> bool:
    from aird.plugins.access import PLUGIN_BOOKING, get_assignment, user_may_use_plugin

    with db.session() as conn:
        try:
            return bool(user_may_use_plugin(PLUGIN_BOOKING, host, conn))
        except sqlite3.Error:
            return get_assignment(None, PLUGIN_BOOKING)["scope"] == "all"


def _notify(host: str, **kwargs: Any) -> None:
    try:
        from aird.next import live

        live.notify(host, **kwargs)
    except Exception:
        logger.debug("booking notification failed", exc_info=True)
    try:
        from aird.next.notifications.feeders import on_booking

        on_booking(host, kwargs)
    except Exception:
        logger.debug("booking feed failed", exc_info=True)


@dataclass
class Services:
    calendar: HostCalendar
    mailer: emails.Mailer
    timers: reminders.TimerQueue
    rooms: Rooms
    now: Callable[[], datetime] = now_utc
    base_url: Callable[[], str] = _base_url
    host_name: Callable[[str], str] = _host_name
    host_email: Callable[[str], str] = _host_email
    plugin_allowed: Callable[[str], bool] = _plugin_allowed
    notify: Callable[..., None] = _notify
    freebusy: CachedFreeBusy = field(default_factory=CachedFreeBusy)


_services: Services | None = None


def services() -> Services:
    global _services
    if _services is None:
        pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="aird-booking")
        _services = Services(
            calendar=StalwartHostCalendar(pool),
            mailer=emails.SmtpMailer(pool),
            timers=reminders.FoundationTimers(),
            rooms=MeetRooms(),
        )
    return _services


def use(replacement: Services | None) -> None:
    """Swap the services (tests), or None to go back to the defaults."""
    global _services
    _services = replacement


# --- records ------------------------------------------------------------------


@dataclass(frozen=True)
class Page:
    id: str
    owner: str
    version: int
    created_at: str
    updated_at: str
    fields: model.PageFields

    def schedule(self) -> availability.Schedule:
        tz = zone(self.fields.time_zone)
        assert tz is not None
        return availability.Schedule(zone=tz, weekly=self.fields.weekly, exceptions=self.fields.exceptions)


@dataclass(frozen=True)
class MeetingType:
    id: str
    page_id: str
    version: int
    created_at: str
    updated_at: str
    fields: model.TypeFields


def _current_zone(name: str) -> str:
    """A stored zone under its current name (rows saved before old names were mapped)."""
    return zone_name(name) or name


def _page(row: sqlite3.Row) -> Page:
    return Page(
        id=row["id"],
        owner=row["owner"],
        version=int(row["version"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        fields=model.PageFields(
            title=row["title"],
            description=row["description"],
            slug=row["slug"],
            time_zone=_current_zone(row["time_zone"]),
            weekly=model.weekly(json.loads(row["weekly"])),
            exceptions=model.exceptions(json.loads(row["exceptions"])),
            require_confirmation=bool(row["require_confirmation"]),
            active=bool(row["active"]),
            calendar_id=row["calendar_id"],
        ),
    )


def _type(row: sqlite3.Row) -> MeetingType:
    return MeetingType(
        id=row["id"],
        page_id=row["page_id"],
        version=int(row["version"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        fields=model.TypeFields(
            title=row["title"],
            description=row["description"],
            slug=row["slug"],
            duration=int(row["duration"]),
            buffer_before=int(row["buffer_before"]),
            buffer_after=int(row["buffer_after"]),
            min_notice=int(row["min_notice"]),
            horizon_days=int(row["horizon_days"]),
            step=int(row["step"]),
            daily_cap=int(row["daily_cap"]),
            location=json.loads(row["location"]),
            questions=json.loads(row["questions"]),
            secret=bool(row["secret"]),
            active=bool(row["active"]),
            position=int(row["position"]),
            require_approval=bool(row["require_approval"]),
        ),
    )


def _types_of(conn: sqlite3.Connection, page_id: str) -> list[MeetingType]:
    rows = conn.execute(
        "SELECT * FROM booking_types WHERE page_id = ? ORDER BY position, created_at, rowid", (page_id,)
    ).fetchall()
    return [_type(row) for row in rows]


def _own_page(conn: sqlite3.Connection, owner: str, page_id: str) -> Page:
    row = conn.execute("SELECT * FROM booking_pages WHERE id = ? AND owner = ?", (page_id, owner)).fetchone()
    if row is None:
        raise _not_found()
    return _page(row)


def _own_type(conn: sqlite3.Connection, owner: str, type_id: str) -> tuple[Page, MeetingType]:
    row = conn.execute(
        "SELECT t.* FROM booking_types t JOIN booking_pages p ON p.id = t.page_id WHERE t.id = ? AND p.owner = ?",
        (type_id, owner),
    ).fetchone()
    if row is None:
        raise _not_found()
    mtype = _type(row)
    return _own_page(conn, owner, mtype.page_id), mtype


# --- JSON ---------------------------------------------------------------------


def type_json(mtype: MeetingType, page_slug: str) -> dict[str, Any]:
    f = mtype.fields
    return {
        "id": mtype.id,
        "pageId": mtype.page_id,
        "slug": f.slug,
        "title": f.title,
        "description": f.description,
        "durationMinutes": f.duration,
        "bufferBeforeMinutes": f.buffer_before,
        "bufferAfterMinutes": f.buffer_after,
        "minNoticeMinutes": f.min_notice,
        "horizonDays": f.horizon_days,
        "slotStepMinutes": f.step,
        "dailyCap": f.daily_cap,
        "location": dict(f.location),
        "questions": [dict(q) for q in f.questions],
        "secret": f.secret,
        "requireApproval": f.require_approval,
        "active": f.active,
        "position": f.position,
        "url": f"/book/{page_slug}/{f.slug}",
        "version": mtype.version,
        "createdAt": mtype.created_at,
        "updatedAt": mtype.updated_at,
    }


def _hours_json(page: Page) -> dict[str, Any]:
    return {
        "timeZone": page.fields.time_zone,
        "weekly": model.weekly_json(page.fields.weekly),
        "exceptions": model.exceptions_json(page.fields.exceptions),
    }


def availability_json(page: Page) -> dict[str, Any]:
    """The page's hours, with its version: what the next PUT sends back to refuse a stale write."""
    return {**_hours_json(page), "version": page.version}


def page_json(page: Page, types: list[MeetingType]) -> dict[str, Any]:
    f = page.fields
    return {
        "id": page.id,
        "slug": f.slug,
        "title": f.title,
        "description": f.description,
        **_hours_json(page),
        "requireEmailConfirmation": f.require_confirmation,
        "active": f.active,
        "calendarId": f.calendar_id,
        "url": f"/book/{f.slug}",
        "types": [type_json(t, f.slug) for t in types],
        "version": page.version,
        "createdAt": page.created_at,
        "updatedAt": page.updated_at,
    }


def privacy_note(host_name: str) -> dict[str, Any]:
    return {
        "text": (
            f"{host_name} will see your name, email address and answers, and the meeting goes into their "
            "calendar. Aird keeps these with the booking for them. Your IP address is used only to stop "
            f"abuse and is forgotten within {IP_RETENTION_HOURS // 24} days. You can cancel from the link "
            "in your confirmation email."
        ),
        "ipRetentionHours": IP_RETENTION_HOURS,
    }


def _public_location(location: Mapping[str, str]) -> dict[str, str]:
    out = {"kind": location["kind"]}
    if location["kind"] == "in_person" and location.get("detail"):
        out["detail"] = location["detail"]
    return out


def _public_type_summary(mtype: MeetingType, page_slug: str) -> dict[str, Any]:
    f = mtype.fields
    return {
        "slug": f.slug,
        "title": f.title,
        "description": f.description,
        "durationMinutes": f.duration,
        "location": _public_location(f.location),
        "url": f"/book/{page_slug}/{f.slug}",
    }


# --- owners: pages ----------------------------------------------------------------


def _slug_from(text: str) -> str:
    base = "".join(ch if ch.isascii() and ch.isalnum() else "-" for ch in text.lower())
    base = "-".join(part for part in base.split("-") if part)[:40].strip("-")
    return base or "meeting"


def _version_check(data: Mapping[str, Any], current: int) -> None:
    if "version" in data:
        wanted = data["version"]
        if isinstance(wanted, bool) or not isinstance(wanted, int):
            raise BookingError(400, "bad_request", "version: must be a whole number")
        if wanted != current:
            raise BookingError(409, "conflict", "version")


def _invalid(exc: model.Invalid) -> BookingError:
    return BookingError(400, "bad_request", exc.detail)


def list_pages(conn: sqlite3.Connection, owner: str) -> dict[str, Any]:
    rows = conn.execute("SELECT * FROM booking_pages WHERE owner = ? ORDER BY created_at, rowid", (owner,)).fetchall()
    pages = [_page(row) for row in rows]
    return {"pages": [page_json(p, _types_of(conn, p.id)) for p in pages]}


def get_page(conn: sqlite3.Connection, owner: str, page_id: str) -> dict[str, Any]:
    page = _own_page(conn, owner, page_id)
    return page_json(page, _types_of(conn, page.id))


#: The meeting type every new page starts with, so a fresh page is bookable.
DEFAULT_TYPE_SLUG = "30min"
DEFAULT_TYPE = model.type_fields({"title": "30-minute meeting", "durationMinutes": 30})


def create_page(
    conn: sqlite3.Connection, owner: str, data: Mapping[str, Any], *, default_type: bool = True
) -> dict[str, Any]:
    """A new page; with *default_type* (the API's way) it starts with one 30-minute meeting type."""
    default_slug = ""
    try:
        default_slug = model.slug(_slug_from(owner))
    except model.Invalid:
        default_slug = ""
    try:
        fields = model.page_fields(data, default_slug=default_slug)
    except model.Invalid as exc:
        raise _invalid(exc) from None
    page_id = tokens.new_id("pg")
    stamp = to_iso(services().now())
    try:
        with db.write(conn):
            conn.execute(
                "INSERT INTO booking_pages (id, owner, slug, title, description, time_zone, weekly, exceptions, "
                "require_confirmation, active, calendar_id, version, created_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?)",
                (
                    page_id, owner, fields.slug, fields.title, fields.description, fields.time_zone,
                    json.dumps(model.weekly_json(fields.weekly)), json.dumps(model.exceptions_json(fields.exceptions)),
                    int(fields.require_confirmation), int(fields.active), fields.calendar_id, stamp, stamp,
                ),
            )
            if default_type:
                # Like Calendly: a new page can be booked straight away, with a
                # 30-minute video call over the page's hours.
                _insert_type(conn, tokens.new_id("ty"), page_id, DEFAULT_TYPE_SLUG, DEFAULT_TYPE, stamp)
    except sqlite3.IntegrityError:
        raise BookingError(409, "conflict", "slug_taken") from None
    return get_page(conn, owner, page_id)


def update_page(conn: sqlite3.Connection, owner: str, page_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
    page = _own_page(conn, owner, page_id)
    _version_check(data, page.version)
    try:
        fields = model.page_fields(data, page.fields)
    except model.Invalid as exc:
        raise _invalid(exc) from None
    stamp = to_iso(services().now())
    try:
        with db.write(conn):
            cursor = conn.execute(
                "UPDATE booking_pages SET slug = ?, title = ?, description = ?, time_zone = ?, weekly = ?, "
                "exceptions = ?, require_confirmation = ?, active = ?, calendar_id = ?, version = version + 1, "
                "updated_at = ? WHERE id = ? AND owner = ? AND version = ?",
                (
                    fields.slug, fields.title, fields.description, fields.time_zone,
                    json.dumps(model.weekly_json(fields.weekly)), json.dumps(model.exceptions_json(fields.exceptions)),
                    int(fields.require_confirmation), int(fields.active), fields.calendar_id, stamp,
                    page_id, owner, page.version,
                ),
            )
            if cursor.rowcount != 1:
                raise BookingError(409, "conflict", "version")
    except sqlite3.IntegrityError:
        raise BookingError(409, "conflict", "slug_taken") from None
    return get_page(conn, owner, page_id)


def get_availability(conn: sqlite3.Connection, owner: str, page_id: str) -> dict[str, Any]:
    return availability_json(_own_page(conn, owner, page_id))


def put_availability(conn: sqlite3.Connection, owner: str, page_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
    wanted = {key: data[key] for key in ("timeZone", "weekly", "exceptions", "version") if key in data}
    if not {"timeZone", "weekly", "exceptions"} <= set(wanted):
        raise BookingError(400, "bad_request", "timeZone, weekly and exceptions are all required")
    update_page(conn, owner, page_id, wanted)
    return get_availability(conn, owner, page_id)


def _open_bookings(conn: sqlite3.Connection, column: str, value: str, now: datetime) -> int:
    row = conn.execute(
        f"SELECT COUNT(*) FROM booking_bookings WHERE {column} = ? AND state IN {db.HOLDING_SQL} "
        "AND ends_at > ?",
        (value, to_iso(now)),
    ).fetchone()
    return int(row[0])


def delete_page(conn: sqlite3.Connection, owner: str, page_id: str) -> dict[str, Any]:
    page = _own_page(conn, owner, page_id)
    with db.write(conn):
        if _open_bookings(conn, "page_id", page.id, services().now()):
            raise BookingError(409, "conflict", "open_bookings")
        conn.execute("DELETE FROM booking_types WHERE page_id = ?", (page.id,))
        conn.execute("DELETE FROM booking_pages WHERE id = ?", (page.id,))
    return {"deleted": page.id}


# --- owners: meeting types ---------------------------------------------------------


def _free_type_slug(conn: sqlite3.Connection, page_id: str, wanted: str, except_id: str = "") -> str:
    candidate = wanted
    for number in range(2, 100):
        row = conn.execute(
            "SELECT id FROM booking_types WHERE page_id = ? AND slug = ?", (page_id, candidate)
        ).fetchone()
        if row is None or row[0] == except_id:
            return candidate
        candidate = f"{wanted[:44]}-{number}"
    raise BookingError(409, "conflict", "slug_taken")


def _insert_type(
    conn: sqlite3.Connection, type_id: str, page_id: str, slug_value: str, fields: model.TypeFields, stamp: str
) -> None:
    conn.execute(
        "INSERT INTO booking_types (id, page_id, slug, title, description, duration, buffer_before, buffer_after, "
        "min_notice, horizon_days, step, daily_cap, location, questions, secret, require_approval, active, "
        "position, version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)",
        (
            type_id, page_id, slug_value, fields.title, fields.description, fields.duration,
            fields.buffer_before, fields.buffer_after, fields.min_notice, fields.horizon_days, fields.step,
            fields.daily_cap, json.dumps(fields.location), json.dumps(fields.questions), int(fields.secret),
            int(fields.require_approval), int(fields.active), fields.position, stamp, stamp,
        ),
    )


def create_type(conn: sqlite3.Connection, owner: str, page_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
    page = _own_page(conn, owner, page_id)
    try:
        fields = model.type_fields(data)
    except model.Invalid as exc:
        raise _invalid(exc) from None
    type_id = tokens.new_id("ty")
    stamp = to_iso(services().now())
    with db.write(conn):
        if conn.execute("SELECT COUNT(*) FROM booking_types WHERE page_id = ?", (page.id,)).fetchone()[0] >= 50:
            raise BookingError(409, "conflict", "too_many_types")
        explicit = bool(data.get("slug"))
        wanted = fields.slug or _slug_from(fields.title)
        slug_value = _free_type_slug(conn, page.id, wanted) if not explicit else wanted
        try:
            _insert_type(conn, type_id, page.id, slug_value, fields, stamp)
        except sqlite3.IntegrityError:
            raise BookingError(409, "conflict", "slug_taken") from None
    _, mtype = _own_type(conn, owner, type_id)
    return type_json(mtype, page.fields.slug)


def update_type(conn: sqlite3.Connection, owner: str, type_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
    page, mtype = _own_type(conn, owner, type_id)
    _version_check(data, mtype.version)
    try:
        fields = model.type_fields(data, mtype.fields)
    except model.Invalid as exc:
        raise _invalid(exc) from None
    stamp = to_iso(services().now())
    try:
        with db.write(conn):
            cursor = conn.execute(
                "UPDATE booking_types SET slug = ?, title = ?, description = ?, duration = ?, buffer_before = ?, "
                "buffer_after = ?, min_notice = ?, horizon_days = ?, step = ?, daily_cap = ?, location = ?, "
                "questions = ?, secret = ?, require_approval = ?, active = ?, position = ?, version = version + 1, "
                "updated_at = ? WHERE id = ? AND version = ?",
                (
                    fields.slug, fields.title, fields.description, fields.duration, fields.buffer_before,
                    fields.buffer_after, fields.min_notice, fields.horizon_days, fields.step, fields.daily_cap,
                    json.dumps(fields.location), json.dumps(fields.questions), int(fields.secret),
                    int(fields.require_approval), int(fields.active), fields.position, stamp, type_id, mtype.version,
                ),
            )
            if cursor.rowcount != 1:
                raise BookingError(409, "conflict", "version")
    except sqlite3.IntegrityError:
        raise BookingError(409, "conflict", "slug_taken") from None
    _, mtype = _own_type(conn, owner, type_id)
    return type_json(mtype, page.fields.slug)


def delete_type(conn: sqlite3.Connection, owner: str, type_id: str) -> dict[str, Any]:
    _page_record, mtype = _own_type(conn, owner, type_id)
    with db.write(conn):
        if _open_bookings(conn, "type_id", mtype.id, services().now()):
            raise BookingError(409, "conflict", "open_bookings")
        conn.execute("DELETE FROM booking_types WHERE id = ?", (mtype.id,))
    return {"deleted": mtype.id}


# --- bookings as rows ---------------------------------------------------------------


def _booking(conn: sqlite3.Connection, booking_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM booking_bookings WHERE id = ?", (booking_id,)).fetchone()


def _guest_state(row: sqlite3.Row, now: datetime) -> str:
    state = row["state"]
    if state == "holding":
        return "confirmed"  # being created; the reply that ends the request says confirmed or fails
    if state == "unconfirmed" and (parse_iso(row["hold_until"]) or now) <= now:
        return "expired"
    if state == "requested" and _started(row, now):
        return "expired"
    if state == "failed":
        return "cancelled"
    return state


def _started(row: sqlite3.Row, now: datetime) -> bool:
    return (parse_iso(row["starts_at"]) or now) <= now


def _join_url(row: sqlite3.Row, base: str) -> str:
    return f"{base}/meet/{row['meet_slug']}" if row["meet_slug"] else ""


def _location_view(row: sqlite3.Row, base: str) -> dict[str, str]:
    location = json.loads(row["location"])
    out = {"kind": location["kind"]}
    if location["kind"] == "meet":
        join = _join_url(row, base)
        if join:
            out["url"] = join
    elif location.get("detail"):
        out["detail"] = location["detail"]
    return out


def guest_view(row: sqlite3.Row, *, now: datetime, token: str | None = None) -> dict[str, Any]:
    svc = services()
    base = svc.base_url()
    state = _guest_state(row, now)
    start = parse_iso(row["starts_at"]) or now
    view: dict[str, Any] = {
        "id": row["id"],
        "state": state,
        "start": row["starts_at"],
        "end": row["ends_at"],
        "timeZone": _current_zone(row["guest_time_zone"]),
        "title": row["type_title"],
        "durationMinutes": int(row["duration"]),
        "host": {"name": svc.host_name(row["host"])},
        "page": {"slug": row["page_slug"], "title": row["page_title"], "url": f"/book/{row['page_slug']}"},
        "guest": {"name": row["guest_name"], "email": row["guest_email"]},
        "location": _location_view(row, base),
        "canReschedule": state == "confirmed" and start > now and int(row["reschedule_count"]) < limits.MAX_RESCHEDULES,
        "canCancel": state in ("confirmed", "unconfirmed", "requested") and start > now,
    }
    if state == "unconfirmed":
        view["holdExpiresAt"] = row["hold_until"]
        view["location"] = {"kind": json.loads(row["location"])["kind"]}
    if token and state != "unconfirmed":
        view["manageUrl"] = f"/book/manage/{token}"
        if state not in ("requested", "declined"):  # nothing in a calendar until the host approves
            view["icsUrl"] = f"/api/book/manage/{token}/event.ics"
    if state in ("cancelled", "declined") and row["cancelled_at"]:
        view["cancelledAt"] = row["cancelled_at"]
        view["cancelledBy"] = row["cancelled_by"] or "host"
    return view


def host_view(row: sqlite3.Row, *, now: datetime) -> dict[str, Any]:
    base = services().base_url()
    state = row["state"]
    if state == "unconfirmed" and (parse_iso(row["hold_until"]) or now) <= now:
        state = "expired"
    if state == "requested" and _started(row, now):
        state = "expired"
    view: dict[str, Any] = {
        "id": row["id"],
        "state": state,
        "start": row["starts_at"],
        "end": row["ends_at"],
        "title": row["type_title"],
        "durationMinutes": int(row["duration"]),
        "page": {"id": row["page_id"], "slug": row["page_slug"], "title": row["page_title"]},
        "type": {"id": row["type_id"], "slug": row["type_slug"], "title": row["type_title"]},
        "guest": {"name": row["guest_name"], "email": row["guest_email"], "timeZone": _current_zone(row["guest_time_zone"])},
        "answers": json.loads(row["answers"]),
        "location": _location_view(row, base),
        "rescheduleCount": int(row["reschedule_count"]),
        "needsApproval": bool(row["needs_approval"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }
    if row["guest_phone"]:
        view["guest"]["phone"] = row["guest_phone"]
    if row["meet_id"]:
        view["meet"] = {"id": row["meet_id"], "slug": row["meet_slug"], "url": _join_url(row, base)}
    if row["event_id"]:
        view["eventId"] = row["event_id"]
    if row["cancelled_at"]:
        view["cancelledAt"] = row["cancelled_at"]
        view["cancelledBy"] = row["cancelled_by"] or "host"
        if row["cancel_reason"]:
            view["cancelReason"] = row["cancel_reason"]
    return view


def list_bookings(conn: sqlite3.Connection, owner: str, query: Mapping[str, str]) -> dict[str, Any]:
    now = services().now()
    start = parse_iso(query.get("from")) if query.get("from") else now - timedelta(days=1)
    end = parse_iso(query.get("to")) if query.get("to") else (start or now) + timedelta(days=366)
    if start is None or end is None or end <= start:
        raise BookingError(400, "bad_request", "from and to are times such as 2026-12-15T00:00:00Z")
    states = [item for item in (query.get("state") or "").split(",") if item]
    if any(item not in db.STATES for item in states) or len(states) > len(db.STATES):
        raise BookingError(400, "bad_request", "state: unknown")
    sql = "SELECT * FROM booking_bookings WHERE host = ? AND starts_at >= ? AND starts_at < ?"
    args: list[Any] = [owner, to_iso(start), to_iso(end)]
    if states:
        sql += f" AND state IN ({', '.join('?' for _ in states)})"
        args.extend(states)
    else:
        sql += " AND state IN ('unconfirmed','requested','confirmed','cancelled','declined')"
    sql += " ORDER BY starts_at, rowid LIMIT 500"
    rows = conn.execute(sql, args).fetchall()
    return {"bookings": [host_view(row, now=now) for row in rows]}


def get_booking(conn: sqlite3.Connection, owner: str, booking_id: str) -> dict[str, Any]:
    row = _booking(conn, booking_id)
    if row is None or row["host"] != owner:
        raise _not_found()
    return host_view(row, now=services().now())


# --- guests: pages and slots ---------------------------------------------------------


def _public_page(conn: sqlite3.Connection, slug_value: str) -> Page:
    row = conn.execute("SELECT * FROM booking_pages WHERE slug = ?", (slug_value.lower(),)).fetchone()
    if row is None or not row["active"]:
        raise _not_found()
    page = _page(row)
    if not services().plugin_allowed(page.owner):
        raise _not_found()
    return page


def _public_type(conn: sqlite3.Connection, slug_value: str, type_slug: str) -> tuple[Page, MeetingType]:
    page = _public_page(conn, slug_value)
    row = conn.execute(
        "SELECT * FROM booking_types WHERE page_id = ? AND slug = ?", (page.id, type_slug.lower())
    ).fetchone()
    if row is None or not row["active"]:
        raise _not_found()
    return page, _type(row)


def public_page(conn: sqlite3.Connection, slug_value: str) -> dict[str, Any]:
    page = _public_page(conn, slug_value)
    name = services().host_name(page.owner)
    types = [t for t in _types_of(conn, page.id) if t.fields.active and not t.fields.secret]
    return {
        "slug": page.fields.slug,
        "title": page.fields.title,
        "description": page.fields.description,
        "timeZone": page.fields.time_zone,
        "host": {"name": name},
        "types": [_public_type_summary(t, page.fields.slug) for t in types],
        "privacy": privacy_note(name),
    }


def guest_page(conn: sqlite3.Connection, slug_value: str, type_slug: str = "") -> dict[str, str]:
    """What a ``/book/<page>[/<type>]`` address shows, for its HTML shell; :class:`BookingError` when nothing.

    A meeting type must be active too; a secret one counts (its link is how it is booked).
    """
    if type_slug:
        page, mtype = _public_type(conn, slug_value, type_slug)
        return {"slug": page.fields.slug, "type": mtype.fields.slug, "title": page.fields.title}
    page = _public_page(conn, slug_value)
    return {"slug": page.fields.slug, "title": page.fields.title}


def _needs_phone(mtype: MeetingType) -> bool:
    return mtype.fields.location["kind"] == "phone" and not mtype.fields.location.get("detail")


def public_type(conn: sqlite3.Connection, slug_value: str, type_slug: str) -> dict[str, Any]:
    page, mtype = _public_type(conn, slug_value, type_slug)
    name = services().host_name(page.owner)
    f = mtype.fields
    return {
        **_public_type_summary(mtype, page.fields.slug),
        "page": {"slug": page.fields.slug, "title": page.fields.title, "timeZone": page.fields.time_zone},
        "host": {"name": name},
        "questions": [dict(q) for q in f.questions],
        "asksPhone": _needs_phone(mtype),
        "minNoticeMinutes": f.min_notice,
        "horizonDays": f.horizon_days,
        "requireEmailConfirmation": page.fields.require_confirmation,
        "requireApproval": f.require_approval,
        "privacy": privacy_note(name),
    }


def _held(
    conn: sqlite3.Connection, host: str, start: datetime, end: datetime, now: datetime, *, exclude: str = ""
) -> list[Held]:
    rows = conn.execute(
        "SELECT starts_at, ends_at, block_start, block_end FROM booking_bookings "
        f"WHERE host = ? AND state IN {db.HOLDING_SQL} "
        "AND (state != 'unconfirmed' OR hold_until > ?) AND block_start < ? AND block_end > ? AND id != ?",
        (host, to_iso(now), to_iso(end), to_iso(start), exclude),
    ).fetchall()
    out = []
    for row in rows:
        values = [parse_iso(row[key]) for key in ("starts_at", "ends_at", "block_start", "block_end")]
        if all(values):
            out.append(Held(*values))  # type: ignore[arg-type]
    return out


def _taken(
    conn: sqlite3.Connection, type_id: str, first: date, last: date, now: datetime, *, exclude: str = ""
) -> dict[date, int]:
    rows = conn.execute(
        "SELECT local_date, COUNT(*) FROM booking_bookings WHERE type_id = ? "
        f"AND state IN {db.HOLDING_SQL} AND (state != 'unconfirmed' OR hold_until > ?) "
        "AND local_date >= ? AND local_date <= ? AND id != ? GROUP BY local_date",
        (type_id, to_iso(now), first.isoformat(), last.isoformat(), exclude),
    ).fetchall()
    return {date.fromisoformat(row[0]): int(row[1]) for row in rows}


def _range(query: Mapping[str, str], now: datetime) -> tuple[str, datetime, datetime, date, date]:
    tz_name = zone_name(query.get("tz") or query.get("timeZone") or "UTC")
    tz = zone(tz_name)
    if tz_name is None or tz is None:
        raise BookingError(400, "bad_request", "tz: not a known time zone")
    today = now.astimezone(tz).date()
    first = parse_date(query["from"]) if query.get("from") else today
    last = parse_date(query["to"]) if query.get("to") else (first or today) + timedelta(days=6)
    if first is None or last is None:
        raise BookingError(400, "bad_request", "from and to are dates such as 2026-12-15")
    if last < first or (last - first).days >= MAX_RANGE_DAYS:
        raise BookingError(400, "bad_request", f"to must be on or after from, at most {MAX_RANGE_DAYS} days")
    return tz_name, local_day_start(first, tz), local_day_start(last + timedelta(days=1), tz), first, last


async def _calendar_busy(
    host: str, start: datetime, end: datetime, *, fresh: bool, ignore_uid: str | None = None, zone: Any = None
) -> list[tuple[datetime, datetime]]:
    """The host's busy times; *zone* (the page's) places their floating and all-day events."""
    svc = services()
    try:
        busy = await svc.freebusy.get(svc.calendar, host, start, end, fresh=fresh, zone=_zone_name(zone))
    except HostCalendarError as exc:
        logger.warning("booking: host calendar unavailable (%s)", exc.reason)
        raise BookingError(503, "unavailable", "host_calendar_unavailable") from None
    return busy_pairs(busy, ignore_uid=ignore_uid)


def _zone_name(zone: Any) -> str | None:
    if zone is None:
        return None
    return str(getattr(zone, "key", None) or zone)


async def _offered(
    page: Page,
    mtype: MeetingType,
    *,
    start: datetime,
    end: datetime,
    now: datetime,
    exclude: str = "",
    ignore_uid: str | None = None,
) -> list[datetime]:
    rules = mtype.fields.rules()
    earliest = now + timedelta(minutes=rules.min_notice)
    horizon = local_day_start(
        now.astimezone(page.schedule().zone).date() + timedelta(days=rules.horizon_days), page.schedule().zone
    )
    low, high = max(start, earliest), min(end, horizon)
    if low >= high:
        return []
    reach = timedelta(minutes=rules.buffer_before + 1)
    tail = timedelta(minutes=rules.duration + rules.buffer_after + 1)
    calendar = await _calendar_busy(
        page.owner, low - reach, high + tail, fresh=False, ignore_uid=ignore_uid, zone=page.schedule().zone
    )
    schedule = page.schedule()
    with db.session() as conn:
        held = _held(conn, page.owner, low - HELD_MARGIN, high + tail + HELD_MARGIN, now, exclude=exclude)
        taken = _taken(
            conn,
            mtype.id,
            low.astimezone(schedule.zone).date(),
            high.astimezone(schedule.zone).date(),
            now,
            exclude=exclude,
        )
    return availability.offered(
        schedule, rules, Busy.build(calendar, held), now=now, start=low, end=high, taken_per_day=taken
    )


def _slots_reply(tz_name: str, first: date, last: date, duration: int, slots: list[datetime]) -> dict[str, Any]:
    tz = zone(tz_name)
    assert tz is not None
    grouped = availability.by_day(slots, tz)
    return {
        "timeZone": tz_name,
        "from": first.isoformat(),
        "to": last.isoformat(),
        "durationMinutes": duration,
        "days": [{"date": day.isoformat(), "slots": [to_iso(s) for s in items]} for day, items in grouped],
    }


def _limit(conn: sqlite3.Connection, wanted: list[limits.Limit]) -> None:
    wait = limits.consume(conn, wanted, now=services().now().timestamp())
    if wait is not None:
        raise BookingError(429, "rate_limited", retry_after=round(wait, 1))


async def slots(slug_value: str, type_slug: str, query: Mapping[str, str], *, ip: str) -> dict[str, Any]:
    svc = services()
    now = svc.now()
    with db.session() as conn:
        page, mtype = _public_type(conn, slug_value, type_slug)
        _limit(conn, limits.limits_for("slots_ip", ip))
    tz_name, start, end, first, last = _range(query, now)
    found = await _offered(page, mtype, start=start, end=end, now=now)
    return _slots_reply(tz_name, first, last, mtype.fields.duration, found)


# --- guests: booking ---------------------------------------------------------------


def _conflict(
    conn: sqlite3.Connection,
    host: str,
    start: datetime,
    end: datetime,
    block: tuple[datetime, datetime],
    now: datetime,
    *,
    exclude: str = "",
) -> bool:
    """Whether a hold of this host overlaps: its meeting meets our block, or its block meets our meeting."""
    row = conn.execute(
        f"SELECT 1 FROM booking_bookings WHERE host = ? AND state IN {db.HOLDING_SQL} "
        "AND (state != 'unconfirmed' OR hold_until > ?) AND id != ? "
        "AND ((starts_at < ? AND ends_at > ?) OR (block_start < ? AND block_end > ?)) LIMIT 1",
        (host, to_iso(now), exclude, to_iso(block[1]), to_iso(block[0]), to_iso(end), to_iso(start)),
    ).fetchone()
    return row is not None


def _expire_holds(conn: sqlite3.Connection, now: datetime, host: str | None = None) -> int:
    """Let go of unconfirmed holds that ran out, and requests the host left unanswered until their start."""
    sql = (
        "UPDATE booking_bookings SET state = 'expired', updated_at = ? "
        "WHERE ((state = 'unconfirmed' AND hold_until <= ?) OR (state = 'requested' AND starts_at <= ?))"
    )
    args: list[Any] = [to_iso(now), to_iso(now), to_iso(now)]
    if host is not None:
        sql += " AND host = ?"
        args.append(host)
    return conn.execute(sql, args).rowcount or 0


def _event_title_for_host(row: sqlite3.Row) -> str:
    return model.one_line(f"{row['type_title']} with {row['guest_name']}", 200)


def _event_spec(row: sqlite3.Row, host_name: str, host_email: str, join_url: str) -> EventSpec:
    location = json.loads(row["location"])
    lines = [f"Booked through Aird by {row['guest_name']} <{row['guest_email']}>."]
    if row["guest_phone"]:
        lines.append(f"Phone: {row['guest_phone']}")
    for answer in json.loads(row["answers"]):
        lines.append(f"{answer['label']}: {answer['value']}")
    if join_url:
        lines.append(f"Join: {join_url}")
    where = ""
    if location["kind"] == "meet":
        where = f"Aird Meet: {join_url}" if join_url else "Aird Meet"
    elif location["kind"] == "phone":
        where = f"Phone: {location.get('detail') or row['guest_phone']}"
    else:
        where = location.get("detail", "")
    start = parse_iso(row["starts_at"])
    assert start is not None
    return EventSpec(
        uid=row["uid"],
        sequence=int(row["sequence"]),
        title=_event_title_for_host(row),
        description="\n".join(lines),
        start=start,
        duration_minutes=int(row["duration"]),
        host_time_zone=row["host_time_zone"],
        host_name=host_name,
        host_email=host_email,
        guest_name=row["guest_name"],
        guest_email=row["guest_email"],
        location=where,
        join_url=join_url,
        calendar_id=row["calendar_id"],
    )


def _details(row: sqlite3.Row, *, manage_url: str = "") -> emails.Details:
    svc = services()
    base = svc.base_url()
    location = json.loads(row["location"])
    start, end = parse_iso(row["starts_at"]), parse_iso(row["ends_at"])
    assert start is not None and end is not None
    return emails.Details(
        title=row["type_title"],
        host_name=svc.host_name(row["host"]),
        host_email=svc.host_email(row["host"]),
        guest_name=row["guest_name"],
        guest_email=row["guest_email"],
        start=start,
        end=end,
        guest_zone=row["guest_time_zone"],
        host_zone=row["host_time_zone"],
        location_kind=location["kind"],
        location_text=location.get("detail", ""),
        join_url=_join_url(row, base),
        manage_url=f"{base}{manage_url}" if manage_url else "",
        answers=json.loads(row["answers"]),
        guest_phone=row["guest_phone"],
        page_url=f"{base}/book/{row['page_slug']}",
    )


def _invite(row: sqlite3.Row, details: emails.Details, *, cancelled: bool = False) -> ics.Invite:
    where = emails.where(details)
    lines = [f"{details.title} with {details.host_name}."]
    if details.join_url:
        lines.append(f"Join: {details.join_url}")
    if details.manage_url:
        lines.append(f"Reschedule or cancel: {details.manage_url}")
    return ics.Invite(
        uid=row["uid"],
        sequence=int(row["sequence"]),
        start=details.start,
        end=details.end,
        title=f"{details.title} with {details.host_name}",
        description="\n".join(lines),
        location=where,
        url=details.join_url,
        organizer_name=details.host_name,
        organizer_email=details.host_email or "noreply@invalid",
        guest_name=details.guest_name,
        guest_email=details.guest_email,
        cancelled=cancelled,
    )


def _host_manage_path(row: sqlite3.Row) -> str:
    return f"/booking?booking={row['id']}"


async def _send(mail: emails.Outgoing) -> bool:
    if not mail.to:  # a host without a mailbox address
        logger.info("booking email %s not sent: no address", mail.kind)
        return False
    try:
        return await services().mailer.send(mail)
    except Exception:
        logger.warning("booking email %s failed", mail.kind, exc_info=True)
        return False


def _set_state(booking_id: str, state: str, **extra: Any) -> None:
    now = to_iso(services().now())
    columns = ", ".join(f"{key} = ?" for key in extra)
    sql = f"UPDATE booking_bookings SET state = ?, updated_at = ?{', ' + columns if columns else ''} WHERE id = ?"
    with db.session() as conn, db.write(conn):
        conn.execute(sql, (state, now, *extra.values(), booking_id))


async def book(slug_value: str, type_slug: str, data: Mapping[str, Any], *, ip: str) -> tuple[int, dict[str, Any]]:
    svc = services()
    now = svc.now()
    with db.session() as conn:
        page, mtype = _public_type(conn, slug_value, type_slug)
        try:
            form = model.guest_form(data, mtype.fields.questions, needs_phone=_needs_phone(mtype))
        except model.Invalid as exc:
            raise _invalid(exc) from None
        _limit(
            conn,
            limits.limits_for("book_ip", ip)
            + limits.limits_for("book_page", page.id, hashed=False)
            + limits.limits_for("book_email", form.email),
        )
    rules = mtype.fields.rules()
    schedule = page.schedule()
    start = form.start
    end = start + timedelta(minutes=rules.duration)
    block = rules.block(start)
    if not availability.is_offered(schedule, rules, Busy.build([], []), now=now, slot=start):
        raise BookingError(409, "conflict", "not_offered")
    calendar = await _calendar_busy(page.owner, *pad(*block), fresh=True, zone=schedule.zone)
    if Intervals(calendar).overlaps(*block):
        raise BookingError(409, "conflict", "slot_taken")

    booking_id = tokens.new_id("bk")
    manage_nonce = tokens.new_nonce()
    confirm = page.fields.require_confirmation
    approval = mtype.fields.require_approval
    confirm_nonce = tokens.new_nonce() if confirm else None
    state = "unconfirmed" if confirm else "requested" if approval else "holding"
    hold_until = to_iso(now + CONFIRM_HOLD) if confirm else None
    local_date = start.astimezone(schedule.zone).date()
    stamp = to_iso(now)
    domain = (svc.host_email(page.owner) or "aird.invalid").rsplit("@", 1)[-1]
    uid = f"{booking_id}@{domain}"
    with db.session() as conn:
        try:
            with db.write(conn):
                _expire_holds(conn, now, page.owner)
                if _conflict(conn, page.owner, start, end, block, now):
                    raise BookingError(409, "conflict", "slot_taken")
                if rules.daily_cap and _taken(conn, mtype.id, local_date, local_date, now).get(local_date, 0) >= rules.daily_cap:
                    raise BookingError(409, "conflict", "day_full")
                if (
                    conn.execute(
                        "SELECT COUNT(*) FROM booking_bookings WHERE guest_email = ? AND host = ? "
                        f"AND state IN {db.HOLDING_SQL} AND ends_at > ?",
                        (form.email, page.owner, to_iso(now)),
                    ).fetchone()[0]
                    >= limits.MAX_OPEN_PER_GUEST_PER_HOST
                    or _open_bookings(conn, "guest_email", form.email, now) >= limits.MAX_OPEN_PER_GUEST
                ):
                    raise BookingError(429, "rate_limited", "open_booking_limit")
                conn.execute(
                    "INSERT INTO booking_bookings (id, page_id, type_id, host, state, starts_at, ends_at, block_start, "
                    "block_end, local_date, hold_until, guest_name, guest_email, guest_time_zone, guest_phone, answers, "
                    "page_slug, page_title, type_slug, type_title, duration, location, host_time_zone, calendar_id, uid, "
                    "sequence, needs_approval, manage_nonce, confirm_nonce, created_at, updated_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?)",
                    (
                        booking_id, page.id, mtype.id, page.owner, state, to_iso(start), to_iso(end),
                        to_iso(block[0]), to_iso(block[1]), local_date.isoformat(), hold_until, form.name,
                        form.email, form.time_zone, form.phone, json.dumps(form.answers), page.fields.slug,
                        page.fields.title, mtype.fields.slug, mtype.fields.title, mtype.fields.duration,
                        json.dumps(mtype.fields.location), page.fields.time_zone, page.fields.calendar_id, uid,
                        int(approval), manage_nonce, confirm_nonce, stamp, stamp,
                    ),
                )
        except sqlite3.IntegrityError:
            raise BookingError(409, "conflict", "slot_taken") from None
        row = _booking(conn, booking_id)
    assert row is not None
    svc.freebusy.forget(page.owner)
    if confirm:
        assert confirm_nonce is not None
        link = f"{svc.base_url()}/book/confirm/{tokens.sign(tokens.CONFIRM, booking_id, confirm_nonce)}"
        sent = await _send(emails.guest_confirm_request(_details(row), link, int(CONFIRM_HOLD.total_seconds() // 60)))
        if not sent:
            _set_state(booking_id, "failed")
            raise BookingError(503, "unavailable", "confirmation_email_not_sent")
        return 202, guest_view(row, now=now)
    if approval:
        return 202, await _requested(row)
    return 201, await _finalize(booking_id)


async def _requested(row: sqlite3.Row) -> dict[str, Any]:
    """A booking now waiting for the host: tell the guest and the host. Nothing goes in a calendar yet."""
    svc = services()
    host = row["host"]
    token = tokens.sign(tokens.MANAGE, row["id"], row["manage_nonce"])
    details = _details(row, manage_url=f"/book/manage/{token}")
    await _send(emails.guest_requested(details))
    await _send(emails.host_requested(details, f"{svc.base_url()}{_host_manage_path(row)}"))
    start, end = parse_iso(row["starts_at"]), parse_iso(row["ends_at"])
    assert start is not None and end is not None
    svc.notify(
        host,
        kind="booking.requested",
        title=model.one_line(f"Approve or decline: {row['guest_name']}", 200),
        body=emails.when(start, end, row["host_time_zone"]),
        url=_host_manage_path(row),
        entity={"kind": "booking.booking", "id": row["id"], "title": _event_title_for_host(row)},
    )
    return guest_view(row, now=svc.now(), token=token)


async def _finalize(booking_id: str, *, approved: bool = False) -> dict[str, Any]:
    """Create the room and the host's event for a booking in "holding", then confirm it.

    *approved*: the host just approved a request. It goes back to "requested" if
    the event can't be made (the host can try again), the guest hears it was
    approved, and the host gets no email or notification about their own click.
    """
    svc = services()
    with db.session() as conn:
        row = _booking(conn, booking_id)
    if row is None or row["state"] != "holding":
        raise BookingError(409, "conflict", "not_holding")
    host = row["host"]
    start, end = parse_iso(row["starts_at"]), parse_iso(row["ends_at"])
    assert start is not None and end is not None
    room: Room | None = None
    if json.loads(row["location"])["kind"] == "meet":
        try:
            room = svc.rooms.create(host, _event_title_for_host(row), start, end)
        except Exception:
            logger.warning("booking: Meet room was not created", exc_info=True)
    join_url = f"{svc.base_url()}{room.join_path()}" if room else ""
    spec = _event_spec(row, svc.host_name(host), svc.host_email(host), join_url)
    try:
        ref = await svc.calendar.create_event(host, spec)
    except HostCalendarError as exc:
        logger.warning("booking: host event was not created (%s)", exc.reason)
        _set_state(booking_id, "requested" if approved else "failed")
        if room:
            _end_room(host, room.id)
        raise BookingError(503, "unavailable", "host_calendar_unavailable") from None
    now = svc.now()
    with db.session() as conn:
        with db.write(conn):
            cursor = conn.execute(
                "UPDATE booking_bookings SET state = 'confirmed', event_id = ?, event_account = ?, meet_id = ?, "
                "meet_slug = ?, confirmed_at = ?, updated_at = ? WHERE id = ? AND state = 'holding'",
                (
                    ref.event_id, ref.account_id, room.id if room else None, room.slug if room else None,
                    to_iso(now), to_iso(now), booking_id,
                ),
            )
        row = _booking(conn, booking_id)
    assert row is not None
    if cursor.rowcount != 1:
        # Cancelled while it was being made: undo what was created, and keep a
        # handle on the event so the upkeep job retries if removal fails now.
        if not await _remove_event(row, ref):
            with db.session() as conn, db.write(conn):
                conn.execute(
                    "UPDATE booking_bookings SET event_id = ?, event_account = ? WHERE id = ? AND event_id IS NULL",
                    (ref.event_id, ref.account_id, booking_id),
                )
        if room:
            _end_room(host, room.id)
        raise BookingError(409, "conflict", "cancelled")
    svc.freebusy.forget(host)
    _tag_booking(host, booking_id, ref.event_id, _event_title_for_host(row))
    token = tokens.sign(tokens.MANAGE, booking_id, row["manage_nonce"])
    details = _details(row, manage_url=f"/book/manage/{token}")
    invite = ics.render(_invite(row, details), "REQUEST")
    reminders.schedule_for(svc.timers, booking_id, host, start, int(row["sequence"]), now)
    if approved:
        await _send(emails.guest_approved(details, invite))
        return guest_view(row, now=now, token=token)
    await _send(emails.guest_booked(details, invite))
    await _send(emails.host_booked(details, f"{svc.base_url()}{_host_manage_path(row)}"))
    svc.notify(
        host,
        kind="booking.new",
        title=model.one_line(f"New booking: {row['guest_name']}", 200),
        body=emails.when(start, end, row["host_time_zone"]),
        url=_host_manage_path(row),
        entity={"kind": "booking.booking", "id": booking_id, "title": _event_title_for_host(row)},
    )
    return guest_view(row, now=now, token=token)


def _tag_booking(host: str, booking_id: str, event_id: str, title: str) -> None:
    """The host's new event gets the automatic tag ``booking``, from this booking ("From the booking …"). Never raises."""
    try:
        from aird.next.tags import auto

        origin = {"kind": "booking.booking", "id": booking_id, "title": title, "url": f"/booking?booking={booking_id}"}
        with db.session() as conn:
            auto.apply(conn, host, "booking", "event", event_id, origin=origin)
    except Exception:
        logger.debug("booking: automatic tag not applied", exc_info=True)


def _end_room(host: str, room_id: str) -> None:
    try:
        services().rooms.end(host, room_id)
    except Exception:
        logger.warning("booking: Meet room was not ended", exc_info=True)


async def _remove_event(row: sqlite3.Row, ref: EventRef | None = None) -> bool:
    ref = ref or (EventRef(row["event_id"], row["event_account"]) if row["event_id"] else None)
    if ref is None:
        return True
    try:
        await services().calendar.cancel_event(row["host"], ref)
    except HostCalendarError as exc:
        logger.warning("booking: host event was not removed (%s); will retry", exc.reason)
        return False
    with db.session() as conn, db.write(conn):
        conn.execute("UPDATE booking_bookings SET event_removed = 1 WHERE id = ?", (row["id"],))
    return True


# --- guests: links from emails -------------------------------------------------------


def _by_token(conn: sqlite3.Connection, purpose: str, token: str) -> sqlite3.Row:
    booking_id = tokens.booking_id_of(token)
    if not booking_id:
        raise _not_found()
    row = _booking(conn, booking_id)
    nonce = None if row is None else row["manage_nonce" if purpose == tokens.MANAGE else "confirm_nonce"]
    try:
        valid = row is not None and tokens.verify(purpose, token, nonce)
    except tokens.NoSigningKey:
        raise BookingError(503, "unavailable", "signing_key") from None
    if not valid:
        raise _not_found()
    assert row is not None
    return row


def _manage_limits(conn: sqlite3.Connection, row: sqlite3.Row, ip: str) -> None:
    _limit(conn, limits.limits_for("manage_ip", ip) + limits.limits_for("manage_booking", row["id"], hashed=False))


def confirm_view(token: str) -> dict[str, Any]:
    with db.session() as conn:
        row = _by_token(conn, tokens.CONFIRM, token)
    return guest_view(row, now=services().now())


async def confirm(token: str, *, ip: str) -> dict[str, Any]:
    svc = services()
    now = svc.now()
    with db.session() as conn:
        row = _by_token(conn, tokens.CONFIRM, token)
        _manage_limits(conn, row, ip)
    if row["state"] in ("confirmed", "requested"):
        return guest_view(row, now=now, token=tokens.sign(tokens.MANAGE, row["id"], row["manage_nonce"]))
    if row["state"] != "unconfirmed" or (parse_iso(row["hold_until"]) or now) <= now:
        raise BookingError(409, "conflict", "hold_expired")
    block = (parse_iso(row["block_start"]), parse_iso(row["block_end"]))
    assert block[0] is not None and block[1] is not None
    calendar = await _calendar_busy(row["host"], *pad(block[0], block[1]), fresh=True, zone=row["host_time_zone"])
    if Intervals(calendar).overlaps(block[0], block[1]):
        _set_state(row["id"], "failed")
        raise BookingError(409, "conflict", "slot_taken")
    next_state = "requested" if row["needs_approval"] else "holding"
    with db.session() as conn:
        with db.write(conn):
            cursor = conn.execute(
                "UPDATE booking_bookings SET state = ?, hold_until = NULL, updated_at = ? "
                "WHERE id = ? AND state = 'unconfirmed' AND hold_until > ?",
                (next_state, to_iso(now), row["id"], to_iso(now)),
            )
        current = _booking(conn, row["id"])
    if cursor.rowcount != 1:
        raise BookingError(409, "conflict", "hold_expired")
    if row["needs_approval"]:
        assert current is not None
        return await _requested(current)
    return await _finalize(row["id"])


def manage_view(token: str) -> dict[str, Any]:
    with db.session() as conn:
        row = _by_token(conn, tokens.MANAGE, token)
    return guest_view(row, now=services().now(), token=token)


def manage_ics(token: str) -> str:
    with db.session() as conn:
        row = _by_token(conn, tokens.MANAGE, token)
    if row["state"] == "requested":
        raise BookingError(409, "conflict", "not_active")  # nothing to put in a calendar until the host approves
    details = _details(row, manage_url=f"/book/manage/{token}")
    cancelled = row["state"] in ("cancelled", "declined", "failed", "expired")
    return ics.render(_invite(row, details, cancelled=cancelled), "CANCEL" if cancelled else "PUBLISH")


def _page_and_type(conn: sqlite3.Connection, row: sqlite3.Row) -> tuple[Page, MeetingType]:
    page_row = conn.execute("SELECT * FROM booking_pages WHERE id = ?", (row["page_id"],)).fetchone()
    type_row = conn.execute("SELECT * FROM booking_types WHERE id = ?", (row["type_id"],)).fetchone()
    if page_row is None or type_row is None or not page_row["active"] or not type_row["active"]:
        raise BookingError(409, "conflict", "type_unavailable")
    return _page(page_row), _type(type_row)


async def manage_slots(token: str, query: Mapping[str, str], *, ip: str) -> dict[str, Any]:
    svc = services()
    now = svc.now()
    with db.session() as conn:
        row = _by_token(conn, tokens.MANAGE, token)
        _limit(conn, limits.limits_for("slots_ip", ip))
        page, mtype = _page_and_type(conn, row)
    tz_name, start, end, first, last = _range(query, now)
    found = await _offered(page, mtype, start=start, end=end, now=now, exclude=row["id"], ignore_uid=row["uid"])
    return _slots_reply(tz_name, first, last, mtype.fields.duration, found)


async def reschedule(token: str, data: Mapping[str, Any], *, ip: str) -> dict[str, Any]:
    svc = services()
    now = svc.now()
    with db.session() as conn:
        row = _by_token(conn, tokens.MANAGE, token)
        _manage_limits(conn, row, ip)
        if row["state"] != "confirmed":
            raise BookingError(409, "conflict", "not_active")
        if int(row["reschedule_count"]) >= limits.MAX_RESCHEDULES:
            raise BookingError(429, "rate_limited", "reschedule_limit")
        old_start = parse_iso(row["starts_at"])
        assert old_start is not None
        if old_start <= now:
            raise BookingError(409, "conflict", "already_started")
        page, mtype = _page_and_type(conn, row)
    start = parse_iso(data.get("start"))
    if start is None:
        raise BookingError(400, "bad_request", "start: must be a time such as 2026-12-15T04:30:00Z")
    guest_zone = row["guest_time_zone"]
    if data.get("timeZone") is not None:
        try:
            guest_zone = model.time_zone(data.get("timeZone"))
        except model.Invalid as exc:
            raise _invalid(exc) from None
    if start == old_start:
        return guest_view(row, now=now, token=token)
    rules = mtype.fields.rules()
    schedule = page.schedule()
    end = start + timedelta(minutes=rules.duration)
    block = rules.block(start)
    if not availability.is_offered(schedule, rules, Busy.build([], []), now=now, slot=start):
        raise BookingError(409, "conflict", "not_offered")
    calendar = await _calendar_busy(row["host"], *pad(*block), fresh=True, ignore_uid=row["uid"], zone=schedule.zone)
    if Intervals(calendar).overlaps(*block):
        raise BookingError(409, "conflict", "slot_taken")
    local_date = start.astimezone(schedule.zone).date()
    # While the host's event moves, a placeholder holds the new time and the
    # booking keeps its old one: a failed move leaves only the placeholder to drop,
    # and nobody can take either time meanwhile.
    placeholder = tokens.new_id("bk")
    with db.session() as conn:
        try:
            with db.write(conn):
                _expire_holds(conn, now, row["host"])
                if _conflict(conn, row["host"], start, end, block, now, exclude=row["id"]):
                    raise BookingError(409, "conflict", "slot_taken")
                if rules.daily_cap and _taken(conn, mtype.id, local_date, local_date, now, exclude=row["id"]).get(local_date, 0) >= rules.daily_cap:
                    raise BookingError(409, "conflict", "day_full")
                current = _booking(conn, row["id"])
                if current is None or current["state"] != "confirmed" or current["sequence"] != row["sequence"]:
                    raise BookingError(409, "conflict", "changed")
                conn.execute(
                    "INSERT INTO booking_bookings (id, page_id, type_id, host, state, starts_at, ends_at, block_start, "
                    "block_end, local_date, guest_name, guest_email, guest_time_zone, page_slug, page_title, type_slug, "
                    "type_title, duration, location, host_time_zone, uid, sequence, manage_nonce, created_at, updated_at) "
                    "SELECT ?, page_id, type_id, host, 'holding', ?, ?, ?, ?, ?, guest_name, guest_email, guest_time_zone, "
                    "page_slug, page_title, type_slug, type_title, ?, location, host_time_zone, ?, sequence, ?, ?, ? "
                    "FROM booking_bookings WHERE id = ?",
                    (
                        placeholder, to_iso(start), to_iso(end), to_iso(block[0]), to_iso(block[1]), local_date.isoformat(),
                        rules.duration, f"{placeholder}@move", tokens.new_nonce(), to_iso(now), to_iso(now), row["id"],
                    ),
                )
        except sqlite3.IntegrityError:
            raise BookingError(409, "conflict", "slot_taken") from None

    def drop_placeholder() -> None:
        with db.session() as conn, db.write(conn):
            conn.execute("DELETE FROM booking_bookings WHERE id = ?", (placeholder,))

    host = row["host"]
    planned = {
        **dict(row),
        "starts_at": to_iso(start),
        "ends_at": to_iso(end),
        "duration": rules.duration,
        "sequence": int(row["sequence"]) + 1,
        "guest_time_zone": guest_zone,
    }
    if row["event_id"]:
        try:
            await svc.calendar.update_event(
                host,
                EventRef(row["event_id"], row["event_account"]),
                _event_spec(planned, svc.host_name(host), svc.host_email(host), _join_url(row, svc.base_url())),
            )
        except HostCalendarError as exc:
            logger.warning("booking: host event was not moved (%s); booking keeps its time", exc.reason)
            drop_placeholder()
            raise BookingError(503, "unavailable", "host_calendar_unavailable") from None
        except BaseException:
            drop_placeholder()
            raise
    with db.session() as conn:
        with db.write(conn):
            conn.execute("DELETE FROM booking_bookings WHERE id = ?", (placeholder,))
            cursor = conn.execute(
                "UPDATE booking_bookings SET starts_at = ?, ends_at = ?, block_start = ?, block_end = ?, "
                "local_date = ?, guest_time_zone = ?, duration = ?, sequence = sequence + 1, "
                "reschedule_count = reschedule_count + 1, updated_at = ? "
                "WHERE id = ? AND state = 'confirmed' AND sequence = ?",
                (
                    to_iso(start), to_iso(end), to_iso(block[0]), to_iso(block[1]), local_date.isoformat(),
                    guest_zone, rules.duration, to_iso(now), row["id"], row["sequence"],
                ),
            )
        moved = _booking(conn, row["id"])
    assert moved is not None
    if cursor.rowcount != 1:
        # Cancelled while the event moved; cancelling removes the event.
        raise BookingError(409, "conflict", "changed")
    if moved["meet_id"]:
        try:
            svc.rooms.move(host, moved["meet_id"], start, end)
        except Exception:
            logger.warning("booking: Meet room was not moved", exc_info=True)
    svc.freebusy.forget(host)
    details = _details(moved, manage_url=f"/book/manage/{token}")
    await _send(emails.guest_rescheduled(details, ics.render(_invite(moved, details), "REQUEST")))
    await _send(emails.host_rescheduled(details, f"{svc.base_url()}{_host_manage_path(moved)}"))
    reminders.schedule_for(svc.timers, moved["id"], host, start, int(moved["sequence"]), now)
    svc.notify(
        host,
        kind="booking.rescheduled",
        title=model.one_line(f"Rescheduled: {moved['guest_name']}", 200),
        body=emails.when(start, end, moved["host_time_zone"]),
        url=_host_manage_path(moved),
        entity={"kind": "booking.booking", "id": moved["id"], "title": _event_title_for_host(moved)},
    )
    return guest_view(moved, now=now, token=token)


async def _cancel(row: sqlite3.Row, *, by: str, reason: str) -> sqlite3.Row:
    svc = services()
    now = svc.now()
    if row["state"] not in db.HOLDING:
        return row
    with db.session() as conn:
        with db.write(conn):
            cursor = conn.execute(
                "UPDATE booking_bookings SET state = 'cancelled', cancelled_at = ?, cancelled_by = ?, "
                f"cancel_reason = ?, updated_at = ? WHERE id = ? AND state IN {db.HOLDING_SQL}",
                (to_iso(now), by, reason or None, to_iso(now), row["id"]),
            )
        done = _booking(conn, row["id"])
    assert done is not None
    if cursor.rowcount != 1:
        return done
    host = row["host"]
    svc.freebusy.forget(host)
    await _remove_event(done)
    if done["meet_id"]:
        _end_room(host, done["meet_id"])
    if row["state"] == "requested" and by != "host":
        details = _details(done)
        await _send(emails.host_cancelled(details, f"{svc.base_url()}{_host_manage_path(done)}", False, reason))
        start, end = parse_iso(done["starts_at"]), parse_iso(done["ends_at"])
        assert start is not None and end is not None
        svc.notify(
            host,
            kind="booking.cancelled",
            title=model.one_line(f"Request withdrawn: {done['guest_name']}", 200),
            body=emails.when(start, end, done["host_time_zone"]),
            url=_host_manage_path(done),
            entity={"kind": "booking.booking", "id": done["id"], "title": _event_title_for_host(done)},
        )
    if row["state"] == "confirmed":
        details = _details(done)
        await _send(emails.guest_cancelled(details, ics.render(_invite(done, details, cancelled=True), "CANCEL"), by == "host"))
        await _send(emails.host_cancelled(details, f"{svc.base_url()}{_host_manage_path(done)}", by == "host", reason))
        if by != "host":
            start, end = parse_iso(done["starts_at"]), parse_iso(done["ends_at"])
            assert start is not None and end is not None
            svc.notify(
                host,
                kind="booking.cancelled",
                title=model.one_line(f"Cancelled: {done['guest_name']}", 200),
                body=emails.when(start, end, done["host_time_zone"]),
                url=_host_manage_path(done),
                entity={"kind": "booking.booking", "id": done["id"], "title": _event_title_for_host(done)},
            )
    return done


def _reason(data: Mapping[str, Any]) -> str:
    raw = data.get("reason")
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise BookingError(400, "bad_request", "reason: must be text")
    return model.multi_line(raw, 500)


async def cancel_by_guest(token: str, data: Mapping[str, Any], *, ip: str) -> dict[str, Any]:
    svc = services()
    with db.session() as conn:
        row = _by_token(conn, tokens.MANAGE, token)
        _manage_limits(conn, row, ip)
    start = parse_iso(row["starts_at"])
    if row["state"] in db.HOLDING and start is not None and start <= svc.now():
        raise BookingError(409, "conflict", "already_started")
    done = await _cancel(row, by="guest", reason=_reason(data))
    return guest_view(done, now=svc.now(), token=token)


async def cancel_by_host(owner: str, booking_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
    with db.session() as conn:
        row = _booking(conn, booking_id)
    if row is None or row["host"] != owner:
        raise _not_found()
    if row["state"] == "requested":
        return await decline(owner, booking_id, data)  # turning down a request is declining it
    done = await _cancel(row, by="host", reason=_reason(data))
    return host_view(done, now=services().now())


def _own_request(owner: str, booking_id: str) -> sqlite3.Row:
    with db.session() as conn:
        row = _booking(conn, booking_id)
    if row is None or row["host"] != owner:
        raise _not_found()
    return row


def _check_open_request(row: sqlite3.Row, now: datetime) -> None:
    if row["state"] != "requested":
        raise BookingError(409, "conflict", "not_requested")
    if _started(row, now):
        raise BookingError(409, "conflict", "already_started")


async def approve(owner: str, booking_id: str) -> dict[str, Any]:
    """Approve first: the host approves a request. It is booked like any other (event, room, emails)."""
    svc = services()
    now = svc.now()
    row = _own_request(owner, booking_id)
    if row["state"] == "confirmed" and row["needs_approval"]:
        return host_view(row, now=now)  # approved already (a second click)
    _check_open_request(row, now)
    with db.session() as conn:
        with db.write(conn):
            cursor = conn.execute(
                "UPDATE booking_bookings SET state = 'holding', updated_at = ? "
                "WHERE id = ? AND state = 'requested' AND starts_at > ?",
                (to_iso(now), booking_id, to_iso(now)),
            )
    if cursor.rowcount != 1:
        raise BookingError(409, "conflict", "changed")
    await _finalize(booking_id, approved=True)
    with db.session() as conn:
        done = _booking(conn, booking_id)
    assert done is not None
    return host_view(done, now=svc.now())


async def decline(owner: str, booking_id: str, data: Mapping[str, Any]) -> dict[str, Any]:
    """Approve first: the host declines a request. The time is free again and the guest is told."""
    svc = services()
    now = svc.now()
    reason = _reason(data)
    row = _own_request(owner, booking_id)
    if row["state"] == "declined":
        return host_view(row, now=now)  # declined already (a second click)
    _check_open_request(row, now)
    with db.session() as conn:
        with db.write(conn):
            cursor = conn.execute(
                "UPDATE booking_bookings SET state = 'declined', cancelled_at = ?, cancelled_by = 'host', "
                "cancel_reason = ?, updated_at = ? WHERE id = ? AND state = 'requested'",
                (to_iso(now), reason or None, to_iso(now), booking_id),
            )
        done = _booking(conn, booking_id)
    assert done is not None
    if cursor.rowcount != 1:
        raise BookingError(409, "conflict", "changed")
    svc.freebusy.forget(owner)
    await _send(emails.guest_declined(_details(done), reason))
    return host_view(done, now=now)


# --- timers and upkeep ----------------------------------------------------------------


async def handle_reminder(timer: Mapping[str, Any]) -> None:
    """``booking.reminder``: email the guest, unless the booking moved, ended or was cancelled.

    The queue may run a timer late (retries, a pause) or twice (a restart), so the
    email says how far off the meeting really is, a reminder so late that the next
    one is better is skipped, and each goes out once per booking time.
    """
    svc = services()
    payload = timer.get("payload") or {}
    booking_id = payload.get("bookingId")
    sequence = payload.get("sequence")
    minutes = payload.get("minutesBefore")
    if not isinstance(booking_id, str) or not isinstance(sequence, int) or not isinstance(minutes, int):
        return
    with db.session() as conn:
        row = _booking(conn, booking_id)
    if row is None or row["state"] != "confirmed" or int(row["sequence"]) != sequence:
        return
    if timer.get("owner") not in (None, row["host"]):
        return
    if row["reminded_sequence"] == sequence and row["reminded_minutes"] is not None and row["reminded_minutes"] <= minutes:
        return  # this reminder, or a closer one, already went out
    start = parse_iso(row["starts_at"])
    now = svc.now()
    if start is None or start <= now + timedelta(minutes=2):
        return
    left = int((start - now).total_seconds() // 60)
    if reminders.followed(minutes) and left < minutes // 2:
        return  # so late that the next reminder is the useful one
    token = tokens.sign(tokens.MANAGE, row["id"], row["manage_nonce"])
    details = _details(row, manage_url=f"/book/manage/{token}")
    if not await _send(emails.guest_reminder(details, left)):
        raise RuntimeError("booking reminder email was not sent")
    try:
        with db.session() as conn, db.write(conn):
            conn.execute(
                "UPDATE booking_bookings SET reminded_sequence = ?, reminded_minutes = CASE "
                "WHEN reminded_sequence = ? AND reminded_minutes < ? THEN reminded_minutes ELSE ? END "
                "WHERE id = ? AND sequence = ?",
                (sequence, sequence, minutes, minutes, booking_id, sequence),
            )
    except sqlite3.Error:  # the email went out; do not let a retry send it again
        logger.warning("booking: reminder for %s was sent but not recorded", booking_id, exc_info=True)


def sweep() -> dict[str, int]:
    """Release stale holds and forget abandoned bookings. Database only."""
    now = services().now()
    stale_rooms: list[tuple[str, str]] = []
    with db.session() as conn:
        with db.write(conn):
            expired = _expire_holds(conn, now)
            stuck = conn.execute(
                "SELECT id, host, meet_id FROM booking_bookings WHERE state = 'holding' AND updated_at < ?",
                (to_iso(now - STALE_HOLDING),),
            ).fetchall()
            for item in stuck:
                conn.execute(
                    "UPDATE booking_bookings SET state = 'failed', updated_at = ? WHERE id = ?", (to_iso(now), item["id"])
                )
                if item["meet_id"]:
                    stale_rooms.append((item["host"], item["meet_id"]))
            forgotten = conn.execute(
                "DELETE FROM booking_bookings WHERE state IN ('expired','failed') AND updated_at < ? "
                "AND (event_id IS NULL OR event_removed = 1)",
                (to_iso(now - KEEP_ABANDONED),),
            ).rowcount
        pruned = limits.prune(conn, now=now.timestamp())
    for host, room in stale_rooms:
        _end_room(host, room)
    return {"expired": expired, "failed": len(stuck), "deleted": forgotten or 0, "pruned": pruned}


async def retry_event_removal() -> int:
    """Remove host events of cancelled or failed bookings that could not be removed at the time."""
    since = to_iso(services().now() - timedelta(days=30))
    with db.session() as conn:
        rows = conn.execute(
            "SELECT * FROM booking_bookings WHERE state IN ('cancelled','failed') AND event_id IS NOT NULL "
            "AND event_removed = 0 AND updated_at > ? LIMIT 20",
            (since,),
        ).fetchall()
    removed = 0
    for row in rows:
        if await _remove_event(row):
            removed += 1
    return removed
