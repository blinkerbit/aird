"""Scheduled meetings and their calendar events (docs/meetings-plan.md).

The organiser's own calendar holds a scheduled meeting's link. Aird reaches it
as the organiser with their hidden "Aird" app password
(:class:`aird.next.calendar.jmap.PersonJmap`, as booking does), so:

- **Schedule** in Meet, or in the app, makes the event (:func:`create_event`);
  guests are invited through the calendar when asked.
- The calendar editor's **Add Aird Meet** makes the room first, then
  ``POST /api/meet/sync`` ties it to the saved event by its UID.
- :func:`reconcile` follows the event: its next time, its last occurrence, or
  its deletion (which deletes the meeting). It runs every 10 minutes, so
  changes made in Outlook or on a phone are caught too.
- Deleting the meeting deletes the event (:func:`delete_event`), telling the
  guests or not.

Everything here blocks on the network; callers run it off the IO loop.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

logger = logging.getLogger(__name__)

RECONCILE_EVERY_S = 600
_UTC = timezone.utc
_jmap = None


class CalendarLinkError(RuntimeError):
    """The organiser's calendar could not be used."""


def _person_jmap():
    global _jmap
    if _jmap is None:
        from aird.next.calendar.jmap import PersonJmap

        _jmap = PersonJmap()
    return _jmap


def _run(organizer: str, work):
    from aird.next.calendar.jmap import JmapError

    try:
        return _person_jmap().run(organizer, work)
    except JmapError as exc:
        raise CalendarLinkError(exc.reason) from exc


def _duration(start: datetime, end: datetime) -> str:
    minutes = max(1, int((end - start).total_seconds() // 60))
    hours, rest = divmod(minutes, 60)
    text = "PT"
    if hours:
        text += f"{hours}H"
    if rest or not hours:
        text += f"{rest}M"
    return text


def _zone(name: str):
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    try:
        return ZoneInfo(name) if name else None
    except (ZoneInfoNotFoundError, ValueError):
        return None


def guest_addresses(guests: list[str]) -> list[str]:
    """Email addresses for *guests*: addresses as they are, Aird usernames as their mailbox."""
    from aird.mail.address import mailbox_address

    out: list[str] = []
    for guest in guests or []:
        text = str(guest or "").strip()
        if not text:
            continue
        address = text if "@" in text else (mailbox_address(text) or "")
        if address and address.lower() not in {a.lower() for a in out}:
            out.append(address)
    return out


def event_body(
    *,
    uid: str,
    calendar_id: str,
    title: str,
    start: datetime,
    end: datetime,
    time_zone: str,
    organizer_address: str,
    guests: list[str],
    join_url: str,
) -> dict[str, Any]:
    zone = _zone(time_zone)
    local = start.astimezone(zone) if zone else start.astimezone(_UTC)
    body: dict[str, Any] = {
        "@type": "Event",
        "calendarIds": {calendar_id: True},
        "uid": uid,
        "title": title,
        "description": f"Join with Aird Meet: {join_url}",
        "start": local.strftime("%Y-%m-%dT%H:%M:%S"),
        "timeZone": time_zone if zone else "Etc/UTC",
        "duration": _duration(start, end),
        "status": "confirmed",
        "freeBusyStatus": "busy",
        "useDefaultAlerts": True,
        "virtualLocations": {"meet": {"@type": "VirtualLocation", "name": "Aird Meet", "uri": join_url}},
    }
    if guests and organizer_address:
        body["replyTo"] = {"imip": f"mailto:{organizer_address}"}
        people: dict[str, Any] = {
            "organizer": {
                "@type": "Participant",
                "email": organizer_address,
                "sendTo": {"imip": f"mailto:{organizer_address}"},
                "roles": {"owner": True, "attendee": True, "chair": True},
                "participationStatus": "accepted",
            }
        }
        for n, address in enumerate(guests):
            people[f"g{n}"] = {
                "@type": "Participant",
                "email": address,
                "sendTo": {"imip": f"mailto:{address}"},
                "roles": {"attendee": True},
                "participationStatus": "needs-action",
                "expectReply": True,
            }
        body["participants"] = people
    return body


def new_uid() -> str:
    return f"{uuid.uuid4()}@aird"


def create_event(
    organizer: str,
    *,
    title: str,
    start: datetime,
    end: datetime,
    time_zone: str,
    guests: list[str],
    join_url: str,
    notify: bool,
) -> str:
    """Make the event in the organiser's default calendar. Returns its UID."""
    uid = new_uid()
    jmap = _person_jmap()

    def work(session) -> str:
        body = event_body(
            uid=uid,
            calendar_id=session.default_calendar,
            title=title,
            start=start,
            end=end,
            time_zone=time_zone or (session.calendar_zone or "Etc/UTC"),
            organizer_address=session.address or jmap.address(organizer),
            guests=guest_addresses(guests),
            join_url=join_url,
        )
        got = jmap.request(
            session,
            [(
                "CalendarEvent/set",
                {
                    "accountId": session.account_id,
                    "sendSchedulingMessages": bool(notify and body.get("participants")),
                    "create": {"meet": body},
                },
                "s",
            )],
        )
        result = got.get("CalendarEvent/set") or {}
        if not ((result.get("created") or {}).get("meet") or {}).get("id"):
            problem = (result.get("notCreated") or {}).get("meet") or {}
            raise CalendarLinkError(str(problem.get("description") or problem.get("type") or "event not created"))
        return uid

    return _run(organizer, work)


# Errors that mean "this account has no such calendar for you", not "couldn't look".
_NOT_THERE = {"accountNotSupportedByMethod", "accountNotFound", "forbidden"}


def _find(session, jmap, uid: str) -> dict | None:
    """The event with *uid* in any account the person can reach (their own first).

    Raises :class:`CalendarLinkError` when an account couldn't be read, so a
    failed look is never taken for a deleted event.
    """
    accounts = [session.account_id, *[a for a in session.accounts if a != session.account_id]]
    per_request = max(1, int(session.max_calls or 16) // 2)
    for begin in range(0, len(accounts), per_request):
        calls = []
        for n, account in enumerate(accounts[begin:begin + per_request]):
            calls.append(("CalendarEvent/query", {"accountId": account, "filter": {"uid": uid}}, f"q{n}"))
            calls.append((
                "CalendarEvent/get",
                {"accountId": account, "#ids": {"resultOf": f"q{n}", "name": "CalendarEvent/query", "path": "/ids"}},
                f"g{n}",
            ))
        replies = jmap.replies(session, calls)
        failed = False
        found: list[tuple[str, dict]] = []
        for name, result, cid in replies:
            if name == "error":
                if str((result or {}).get("type")) not in _NOT_THERE and cid.startswith("q"):
                    failed = True
                continue
            if name == "CalendarEvent/get" and cid.startswith("g"):
                for event in (result or {}).get("list") or []:
                    if isinstance(event, dict) and event.get("uid") == uid:
                        found.append((str(result.get("accountId") or ""), event))
        if found:
            # A series and its moved instances share the UID; the series has the rules.
            found.sort(key=lambda pair: 0 if (pair[1].get("recurrenceRule") or pair[1].get("recurrenceRules")) else 1)
            account, event = found[0]
            return {**event, "_account": account}
        if failed:
            raise CalendarLinkError("an account could not be read")
    return None


def find_event(organizer: str, uid: str) -> dict | None:
    """The organiser's event with this UID, or None when it is gone. Raises when the calendar can't be read."""
    jmap = _person_jmap()
    return _run(organizer, lambda session: _find(session, jmap, uid))


def delete_event(organizer: str, uid: str, *, notify: bool) -> str:
    """``deleted`` or ``not_found``. Raises when the calendar can't be used."""
    jmap = _person_jmap()

    def work(session) -> str:
        event = _find(session, jmap, uid)
        if not event or not event.get("id"):
            return "not_found"
        account = str(event.get("_account") or session.account_id)
        got = jmap.request(
            session,
            [(
                "CalendarEvent/set",
                {"accountId": account, "sendSchedulingMessages": bool(notify), "destroy": [event["id"]]},
                "d",
            )],
        )
        result = got.get("CalendarEvent/set") or {}
        problem = (result.get("notDestroyed") or {}).get(event["id"])
        if problem and problem.get("type") != "notFound":
            raise CalendarLinkError(str(problem.get("description") or problem.get("type")))
        return "deleted"

    return _run(organizer, work)


def retitle_event(organizer: str, uid: str, title: str) -> str:
    """Give the event a new title without telling its guests: ``renamed``, ``same`` or ``not_found``.

    An end-to-end meeting's event says only "Aird meeting" (the real title is
    sealed on the devices). Raises when the calendar can't be used.
    """
    jmap = _person_jmap()

    def work(session) -> str:
        event = _find(session, jmap, uid)
        if not event or not event.get("id"):
            return "not_found"
        if str(event.get("title") or "") == title:
            return "same"
        account = str(event.get("_account") or session.account_id)
        got = jmap.request(
            session,
            [(
                "CalendarEvent/set",
                {"accountId": account, "sendSchedulingMessages": False, "update": {event["id"]: {"title": title}}},
                "r",
            )],
        )
        result = got.get("CalendarEvent/set") or {}
        problem = (result.get("notUpdated") or {}).get(event["id"])
        if problem:
            raise CalendarLinkError(str(problem.get("description") or problem.get("type")))
        return "renamed"

    return _run(organizer, work)


def window(event: dict, now: datetime | None = None) -> tuple[datetime, datetime, datetime | None, bool] | None:
    """(next start, its end, the series' last end or None, no end) for an event; None when unreadable."""
    from aird.next.calendar import recurrence

    current = now or datetime.now(_UTC)
    if not recurrence.recurs(event):
        found = recurrence.instances(event, datetime(1970, 1, 1, tzinfo=_UTC), datetime(9999, 1, 1, tzinfo=_UTC))
        return (found[0].start, found[0].end, None, False) if found else None
    rules = recurrence._rules(event, "recurrenceRule", "recurrenceRules")
    open_ended = any(rule.count is None and rule.until is None for rule in rules)
    upcoming = recurrence.instances(event, current, current + timedelta(days=400), limit=50)
    first = upcoming[0] if upcoming else None
    last_end = None
    if not open_ended:
        span = recurrence.instances(event, datetime(1970, 1, 1, tzinfo=_UTC), current + timedelta(days=3660))
        if span:
            last_end = span[-1].end
            first = first or span[-1]
    if first is None:
        return None
    return first.start, first.end, last_end, open_ended


_pool = None


def pool():
    """The threads blocking calendar and LiveKit calls run on."""
    global _pool
    if _pool is None:
        from concurrent.futures import ThreadPoolExecutor

        _pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="aird-meet")
    return _pool


async def _blocking(fn, *args, **kwargs):
    import functools

    import tornado.ioloop

    return await tornado.ioloop.IOLoop.current().run_in_executor(pool(), functools.partial(fn, *args, **kwargs))


async def delete_meeting_now(meet_id: str, organizer: str, *, reason: str, ip: str | None = None, **more: object) -> bool:
    """On the IO loop: tell lists, close the call, delete the room and its chat, tell the people in the call.

    *ip* and *more* go in the admin audit log, with the meeting's link and title.
    """
    import aird.constants as constants
    from aird.plugins.calls.config import livekit_configured
    from aird.plugins.calls.limits import close_room, send_frames
    from aird.plugins.chat import db as chat_db
    from aird.plugins.collab import meet_db
    from aird.plugins.collab.live import notify_changed
    from aird.plugins.collab.schema import collab_conn
    from aird.plugins.meet import audit

    conn = collab_conn()
    if conn is None:
        return False
    try:
        row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
        if not row or row["organizer"] != organizer:
            return False
        room = str(row["livekit_room"])
        try:
            notify_changed(conn, "meet", meet_id)  # before the delete, while the audience is known
        except Exception:
            logger.debug("meet change notice failed", exc_info=True)
        people = await _blocking(close_room, room, reason) if livekit_configured() else []
        if not meet_db.delete_meet(conn, meet_id, organizer):
            return False
    finally:
        conn.close()
    try:
        chat_db.delete_meet_conversation(getattr(constants, "DB_CONN", None), organizer, meet_id)
    except Exception:
        logger.debug("meet chat delete failed", exc_info=True)
    audit.record("meeting_delete", organizer, row, ip=ip, **more)
    send_frames([(people, {"type": "call_closed", "room": room, "reason": reason})])
    return True


async def reconcile(meet: dict) -> str:
    """On the IO loop: line one meeting up with its event. ``moved``, ``same``, ``deleted`` or ``unknown``."""
    from aird.plugins.collab import meet_db
    from aird.plugins.collab.live import notify_changed
    from aird.plugins.collab.schema import collab_conn

    uid = str(meet.get("calendar_uid") or "")
    organizer = str(meet.get("organizer") or "")
    if not uid or not organizer:
        return "unknown"
    try:
        event = await _blocking(find_event, organizer, uid)
    except CalendarLinkError:
        logger.info("Meet calendar check: %s's calendar unavailable", organizer)
        return "unknown"
    conn = collab_conn()
    if conn is None:
        return "unknown"
    try:
        current_uid, seen = meet_db.calendar_state(conn, str(meet["id"]))
    finally:
        conn.close()
    if current_uid != uid:
        return "unknown"  # tied to another event meanwhile
    if event is None:
        if not seen:
            # Never found: an event in a calendar Aird can't read, or one never saved. It expires by itself.
            return "unknown"
        logger.info("Meet calendar check: the event for meeting %s is gone, so the meeting is deleted", meet.get("id"))
        await delete_meeting_now(str(meet["id"]), organizer, reason="deleted", by="its calendar event was deleted")
        return "deleted"
    span = window(event)
    if span is None:
        return "unknown"
    start, end, last_end, open_ended = span
    conn = collab_conn()
    if conn is None:
        return "unknown"
    try:
        before = (meet.get("starts_at"), meet.get("ends_at"), meet.get("expires_at"))
        after = meet_db.set_window(
            conn, str(meet["id"]), starts_at=start, ends_at=end, last_end=last_end, no_expiry=open_ended, seen=True
        )
        if after and (after.get("starts_at"), after.get("ends_at"), after.get("expires_at")) != before:
            notify_changed(conn, "meet", str(meet["id"]))
            return "moved"
        return "same"
    finally:
        conn.close()


async def reconcile_all() -> int:
    """Check every live scheduled meeting tied to an event. Returns how many changed."""
    from aird.plugins.collab import meet_db
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return 0
    try:
        meets = meet_db.calendar_linked(conn)
    finally:
        conn.close()
    changed = 0
    for meet in meets:
        try:
            if await reconcile(meet) in ("moved", "deleted"):
                changed += 1
        except Exception:
            logger.warning("Meet calendar check failed for %s", meet.get("id"), exc_info=True)
    return changed


def remove_meet_now_copies() -> int:
    """Older releases put every Meet now room on its people's calendars for an hour: take those copies away.

    Copies a list event made for its room stay. Safe to repeat; after the first run it finds nothing.
    """
    from aird.mail.calendar import remove_source
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return 0
    try:
        try:
            rows = conn.execute(
                "SELECT DISTINCT e.source_id FROM calendar_events e WHERE e.source = 'meet' "
                "AND e.source_id NOT IN (SELECT meet_id FROM list_events WHERE meet_id IS NOT NULL)"
            ).fetchall()
        except Exception:
            return 0
        removed = 0
        for row in rows:
            try:
                remove_source(conn, "meet", str(row[0]))
                removed += 1
            except Exception:
                logger.warning("Removing an old Meet now calendar copy failed", exc_info=True)
        if removed:
            logger.info("Removed the calendar copies of %d Meet now rooms", removed)
        return removed
    finally:
        conn.close()


def start_calendar_check(io_loop=None) -> None:
    """Run :func:`reconcile_all` every 10 minutes on this worker (worker 0)."""
    from aird.plugins.meet import is_meet_enabled

    if io_loop is None:
        import tornado.ioloop

        io_loop = tornado.ioloop.IOLoop.current()

    first = [True]

    async def tick() -> None:
        try:
            if first[0]:
                first[0] = False
                await _blocking(remove_meet_now_copies)
            if is_meet_enabled():
                changed = await reconcile_all()
                if changed:
                    logger.info("Meet calendar check: %d meetings changed", changed)
        except Exception:
            logger.exception("Meet calendar check failed")
        finally:
            io_loop.call_later(RECONCILE_EVERY_S, lambda: io_loop.add_callback(tick))

    io_loop.call_later(90, lambda: io_loop.add_callback(tick))
