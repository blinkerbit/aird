"""Booking end to end on the throwaway staging Stalwart. Skipped unless AIRD_BOOKING_STAGING=1.

Once, to create host@, guest@ and noreply@booking.test and the host's "Aird"
app password (secrets go to ~/.config/aird-next/staging/booking.env, mode 600)::

    /home/vis/aird/.venv/bin/python -m tests.next.booking.staging_kit

Then::

    AIRD_BOOKING_STAGING=1 scripts/pytest-next.sh tests/next/booking/test_staging_e2e.py

Real here: the host's calendar on Stalwart (free/busy, create, update, remove,
as the host through the Aird app password stored in the mailboxes table), the
Meet room in the database, and email delivered to the staging inboxes. The
staging container publishes no submission port yet (28465 comes with
stalwart-up.sh --recreate), so mail goes in through its MX port, built by the
same code as production mail. Only 127.0.0.1:28xxx is used (AIRD_STAGING=1).
"""

from __future__ import annotations

import os
import secrets
import smtplib
import sqlite3
import time
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from aird.next.booking import emails, service
from aird.next.booking.hostcal import CachedFreeBusy, StalwartHostCalendar
from aird.next.booking.rooms import MeetRooms
from aird.next.booking.timeutil import parse_iso, to_iso
from tests.next.booking import fakes, staging_kit

pytestmark = pytest.mark.skipif(
    os.environ.get("AIRD_BOOKING_STAGING") != "1", reason="needs the staging Stalwart (AIRD_BOOKING_STAGING=1)"
)

STALWART = "http://127.0.0.1:28080"
MX = ("127.0.0.1", 28025)
HOST = "host"
USING_MAIL = ["urn:ietf:params:jmap:mail"]
USING_CALENDARS = ["urn:ietf:params:jmap:calendars"]


class StagingMxMailer(emails.SmtpMailer):
    """The production mailer with the last hop swapped: the staging MX port instead of submission."""

    def _submit(self, mail: emails.Outgoing) -> bool:
        message = emails.build_message(mail, "noreply@booking.test")
        with smtplib.SMTP(*MX, timeout=30) as smtp:
            smtp.ehlo("aird.booking.test")
            smtp.send_message(message)
        return True


class Person:
    """JMAP as one staging person, to look at what booking did."""

    def __init__(self, address: str, password: str) -> None:
        from aird.mail.stalwart import Stalwart

        self.address, self._password = address, password
        self._client = Stalwart(STALWART, "")
        self.api, info = self._client.jmap_session(address, password)
        self.accounts = info.get("primaryAccounts") or {}

    def call(self, using: list[str], calls: list) -> dict[str, dict]:
        replies = self._client.jmap_user(self.address, self._password, using, calls, api=self.api)
        return {name: result for name, result, _ in replies}

    def account(self, capability: str) -> str:
        return str(self.accounts[capability])

    def event(self, event_id: str) -> dict | None:
        got = self.call(USING_CALENDARS, [("CalendarEvent/get", {"accountId": self.account("urn:ietf:params:jmap:calendars"), "ids": [event_id]}, "e")])
        found = got["CalendarEvent/get"].get("list") or []
        return found[0] if found else None

    def wait_for_email(self, run: str, prefix: str, timeout: float = 30.0) -> dict:
        """The email whose subject has *run* in it and starts with *prefix*."""
        account = self.account("urn:ietf:params:jmap:mail")
        deadline = time.monotonic() + timeout
        while True:
            got = self.call(
                USING_MAIL,
                [
                    ("Email/query", {"accountId": account, "filter": {"subject": run}, "limit": 25}, "q"),
                    (
                        "Email/get",
                        {
                            "accountId": account,
                            "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                            "properties": ["subject", "from", "to", "replyTo", "bodyStructure"],
                        },
                        "g",
                    ),
                ],
            )
            found = [m for m in got.get("Email/get", {}).get("list") or [] if str(m.get("subject", "")).startswith(prefix)]
            if found:
                return found[0]
            if time.monotonic() > deadline:
                raise AssertionError(f"no email starting {prefix!r} for {self.address}")
            time.sleep(1)


def parts(structure: dict) -> list[str]:
    out = [str(structure.get("type") or "")]
    for sub in structure.get("subParts") or []:
        out.extend(parts(sub))
    return out


@pytest.fixture
def staging(booking_db, monkeypatch):
    import aird.mail.settings as mail_settings
    from aird.mail.store import save_mailbox

    assert mail_settings._MAIL_ENV_LOADED, "tests must never read the server's own mail settings"
    try:
        values = staging_kit.load()
    except staging_kit.StagingUnavailable as exc:
        pytest.fail(str(exc))
    for key, value in {
        "AIRD_STAGING": "1",
        "AIRD_STALWART_URL": STALWART,
        "AIRD_STALWART_TOKEN": "",
        "AIRD_MAIL_DOMAIN": "booking.test",
        "AIRD_MAIL_SECRET": secrets.token_urlsafe(32),
        "AIRD_MAIL_SMTP_HOST": "",
        "AIRD_MAIL_SMTP_USER": "",
        "AIRD_MAIL_SMTP_PASSWORD": "",
    }.items():
        monkeypatch.setenv(key, value)
    conn = sqlite3.connect(booking_db)
    save_mailbox(conn, HOST, "host@booking.test", values["HOST_ID"], values["HOST_AIRD_SECRET"])
    conn.close()
    monkeypatch.setattr("aird.plugins.meet.is_meet_enabled", lambda: True)
    timers = fakes.FakeTimers()
    service.use(
        service.Services(
            calendar=StalwartHostCalendar(),
            mailer=StagingMxMailer(),
            timers=timers,
            rooms=MeetRooms(),
            base_url=lambda: "https://aird.booking.test",
            freebusy=CachedFreeBusy(),
        )
    )
    yield {
        "host": Person("host@booking.test", values["HOST_PASSWORD"]),
        "guest": Person("guest@booking.test", values["GUEST_PASSWORD"]),
        "timers": timers,
    }
    service.use(None)


async def test_a_guest_books_reschedules_and_cancels_on_staging(staging, conn):
    host, guest = staging["host"], staging["guest"]
    run = secrets.token_hex(3)
    title = f"E2E {run}"
    page = service.create_page(
        conn,
        HOST,
        {
            "title": "Host's hours",
            "slug": f"e2e-{run}",
            "timeZone": "Asia/Kolkata",
            "weekly": {day: [{"start": "00:00", "end": "24:00"}] for day in ("mon", "tue", "wed", "thu", "fri", "sat", "sun")},
        },
    )
    service.create_type(conn, HOST, page["id"], {"title": title, "slug": "intro", "durationMinutes": 30, "minNoticeMinutes": 60})
    day = (datetime.now(UTC) + timedelta(days=2)).date()
    query = {"from": day.isoformat(), "to": day.isoformat(), "tz": "Asia/Kolkata"}

    first = (await service.slots(page["slug"], "intro", query, ip="198.51.100.1"))["days"][0]["slots"]
    blocker_start = parse_iso(first[4])
    calendar_account = host.account("urn:ietf:params:jmap:calendars")
    calendars = host.call(USING_CALENDARS, [("Calendar/get", {"accountId": calendar_account}, "c")])["Calendar/get"]["list"]
    default = next(c for c in calendars if c.get("isDefault"))["id"]
    made = host.call(
        USING_CALENDARS,
        [(
            "CalendarEvent/set",
            {
                "accountId": calendar_account,
                "sendSchedulingMessages": False,
                "create": {
                    "b": {
                        "@type": "Event",
                        "calendarIds": {default: True},
                        "title": f"Busy {run}",
                        "start": blocker_start.strftime("%Y-%m-%dT%H:%M:%S"),
                        "timeZone": "Etc/UTC",
                        "duration": "PT1H",
                        "freeBusyStatus": "busy",
                    }
                },
            },
            "s",
        )],
    )
    blocker = made["CalendarEvent/set"]["created"]["b"]["id"]
    booking_id = None
    try:
        service.services().freebusy.forget(HOST)
        slots = (await service.slots(page["slug"], "intro", query, ip="198.51.100.1"))["days"][0]["slots"]
        assert to_iso(blocker_start) not in slots and to_iso(blocker_start + timedelta(minutes=30)) not in slots
        assert first[0] in slots

        start = slots[8]
        status, view = await service.book(
            page["slug"], "intro", {"start": start, "name": "E2E Guest", "email": "guest@booking.test", "timeZone": "Europe/London"}, ip="198.51.100.1"
        )
        booking_id = view["id"]
        assert status == 201 and view["state"] == "confirmed" and view["location"]["url"].startswith("https://aird.booking.test/meet/booked-")
        stored = conn.execute("SELECT * FROM booking_bookings WHERE id = ?", (booking_id,)).fetchone()

        event = host.event(stored["event_id"])
        assert event is not None and event["uid"] == stored["uid"] and event["title"] == f"{title} with E2E Guest"
        emails_in_event = {p.get("email") for p in (event.get("participants") or {}).values()}
        assert {"host@booking.test", "guest@booking.test"} <= emails_in_event
        assert view["location"]["url"] in str(event.get("virtualLocations"))
        busy = await service.services().calendar.free_busy(HOST, parse_iso(start), parse_iso(view["end"]))
        assert any(item.uid == stored["uid"] for item in busy)  # the host is busy then, by this booking

        from aird.plugins.collab import meet_db
        from aird.plugins.collab.schema import collab_conn

        meets = collab_conn()
        room = meet_db.get_meet(meets, stored["meet_id"])
        meets.close()
        assert datetime.fromisoformat(room["starts_at"]) == parse_iso(start)
        assert datetime.fromisoformat(room["expires_at"]) >= parse_iso(view["end"]) + timedelta(hours=48)

        booked_mail = guest.wait_for_email(run, f"Confirmed: {title}")
        assert "text/calendar" in parts(booked_mail["bodyStructure"])
        assert booked_mail["replyTo"][0]["email"] == "host@booking.test"
        assert host.wait_for_email(run, f"New booking: E2E Guest – {title}")

        reminder = next(iter(staging["timers"].timers))
        await service.handle_reminder(staging["timers"].as_wire(reminder))
        assert guest.wait_for_email(run, f"Reminder: {title}")

        token = view["manageUrl"].rsplit("/", 1)[-1]
        new_start = slots[12]
        moved = await service.reschedule(token, {"start": new_start}, ip="198.51.100.1")
        assert moved["start"] == new_start
        event = host.event(stored["event_id"])
        local = parse_iso(new_start).astimezone(ZoneInfo("Asia/Kolkata"))
        assert event["start"] == local.strftime("%Y-%m-%dT%H:%M:%S") and event["sequence"] == 1
        assert guest.wait_for_email(run, f"Updated: {title}")

        done = await service.cancel_by_guest(token, {"reason": "e2e"}, ip="198.51.100.1")
        assert done["state"] == "cancelled"
        assert host.event(stored["event_id"]) is None
        cancelled_mail = guest.wait_for_email(run, f"Cancelled: {title}")
        assert "text/calendar" in parts(cancelled_mail["bodyStructure"])
        assert host.wait_for_email(run, f"Cancelled: E2E Guest – {title}")
        meets = collab_conn()
        assert meet_db.get_meet(meets, stored["meet_id"])["ended_at"]
        meets.close()
        booking_id = None
    finally:
        host.call(USING_CALENDARS, [("CalendarEvent/set", {"accountId": calendar_account, "destroy": [blocker]}, "d")])
        if booking_id:
            row = conn.execute("SELECT * FROM booking_bookings WHERE id = ?", (booking_id,)).fetchone()
            if row is not None:
                await service.cancel_by_host(HOST, booking_id, {})
