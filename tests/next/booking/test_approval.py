"""Approve first: requests that hold a time until the host approves or declines; also old zone names in stored rows."""

from __future__ import annotations

import sqlite3

import pytest

from aird.next.booking import db, service
from aird.next.booking.timeutil import parse_iso, to_iso
from tests.next.booking import fakes
from tests.next.booking.support import check_wire, make_page, make_type
from tests.next.booking.test_service import FRI_0900, IP, THU_0900, THU_1100, book, refused, row, token_of


@pytest.fixture
def approving(world, conn):
    created = make_page(conn)
    return created, check_wire("BookingType", make_type(conn, created["id"], requireApproval=True))


def host_view(booking_id: str) -> dict:
    with db.session() as conn:
        return check_wire("BookingHostView", service.get_booking(conn, fakes.HOST, booking_id))


# --- the setting -------------------------------------------------------------------------


def test_the_setting_is_saved_and_shown_to_guests(world, conn, approving):
    _, mtype = approving
    assert mtype["requireApproval"] is True
    public = check_wire("BookingPublicType", service.public_type(conn, "ana", "intro"))
    assert public["requireApproval"] is True
    changed = check_wire("BookingType", service.update_type(conn, fakes.HOST, mtype["id"], {"requireApproval": False, "version": 1}))
    assert changed["requireApproval"] is False
    other = check_wire("BookingType", make_type(conn, mtype["pageId"], slug="other"))
    assert other["requireApproval"] is False


# --- requesting ---------------------------------------------------------------------------


async def test_a_booking_is_a_request_that_holds_the_time(world, conn, approving):
    status, view = await book()
    assert status == 202 and view["state"] == "requested"
    assert view["canCancel"] and not view["canReschedule"]
    assert view["manageUrl"].startswith("/book/manage/") and "icsUrl" not in view
    stored = row(conn, view["id"])
    assert stored["needs_approval"] == 1 and stored["event_id"] is None and stored["meet_id"] is None
    # Nothing in the host's calendar, no room, no reminders until the host approves.
    assert world.calendar.events == {} and world.rooms.rooms == {} and world.timers.timers == {}

    assert world.mailer.kinds() == ["guest.requested", "host.requested"]
    to_guest = world.mailer.last("guest.requested")
    assert to_guest.to == "bo@guest.example" and to_guest.ics is None and token_of(view) in to_guest.text
    assert to_guest.subject.startswith("Requested: Intro call with Ana Rao")
    to_host = world.mailer.last("host.requested")
    assert to_host.to == "ana@aird.example" and f"/booking?booking={view['id']}" in to_host.text
    assert to_host.subject.startswith("Approval needed: Bo Guest")
    [(host, note)] = world.notes
    assert host == fakes.HOST and note["kind"] == "booking.requested" and note["url"] == f"/booking?booking={view['id']}"

    # The time is held: nobody else gets it, and it is not offered.
    await refused(book(email="cy@guest.example"), 409, "conflict", "slot_taken")
    slots = await service.slots("ana", "intro", {"from": "2026-12-10", "to": "2026-12-10", "tz": "UTC"}, ip=IP)
    assert THU_0900 not in slots["days"][0]["slots"]

    assert check_wire("BookingGuestView", service.manage_view(token_of(view)))["state"] == "requested"
    await refused(service.reschedule(token_of(view), {"start": THU_1100}, ip=IP), 409, "conflict", "not_active")
    with pytest.raises(service.BookingError) as info:
        service.manage_ics(token_of(view))
    assert info.value.code == "conflict"
    assert host_view(view["id"])["state"] == "requested" and host_view(view["id"])["needsApproval"] is True


async def test_with_email_confirmation_the_request_waits_for_the_guest_first(world, conn):
    created = make_page(conn, requireEmailConfirmation=True)
    make_type(conn, created["id"], requireApproval=True)
    status, view = await book()
    assert status == 202 and view["state"] == "unconfirmed" and world.mailer.kinds() == ["guest.confirm"]
    text = world.mailer.last("guest.confirm").text
    token = next(line.split(": ", 1)[1] for line in text.splitlines() if line.startswith("Confirm booking: ")).rsplit("/", 1)[-1]

    requested = check_wire("BookingGuestView", await service.confirm(token, ip=IP))
    assert requested["state"] == "requested" and requested["manageUrl"] and "icsUrl" not in requested
    assert world.mailer.kinds() == ["guest.confirm", "guest.requested", "host.requested"]
    assert world.calendar.events == {} and row(conn, view["id"])["hold_until"] is None
    # Following the link again shows the request; it sends nothing more.
    again = await service.confirm(token, ip=IP)
    assert again["state"] == "requested" and len(world.mailer.sent) == 3
    # Approving it books it like any other.
    approved = await service.approve(fakes.HOST, view["id"])
    assert approved["state"] == "confirmed" and len(world.calendar.events) == 1


# --- the host approves or declines -------------------------------------------------------------


async def test_approving_books_it(world, conn, approving):
    _, view = await book()
    world.mailer.sent.clear()
    world.notes.clear()
    approved = check_wire("BookingHostView", await service.approve(fakes.HOST, view["id"]))
    assert approved["state"] == "confirmed" and approved["eventId"] and approved["meet"]["url"]
    stored = row(conn, view["id"])
    event = world.calendar.event_for(stored["uid"])
    assert event is not None and event["spec"].guest_email == "bo@guest.example"
    assert world.mailer.kinds() == ["guest.approved"]  # the host clicked; they need no email about it
    invite = world.mailer.last("guest.approved")
    assert invite.ics_method == "REQUEST" and invite.subject.startswith("Approved: Intro call with Ana Rao")
    assert world.notes == []
    assert sorted(world.timers.timers) == [f"booking:{view['id']}:0:1440", f"booking:{view['id']}:0:60"]

    guest_side = check_wire("BookingGuestView", service.manage_view(token_of(view)))
    assert guest_side["state"] == "confirmed" and guest_side["icsUrl"] and guest_side["canReschedule"]
    # A second click changes nothing.
    assert (await service.approve(fakes.HOST, view["id"]))["state"] == "confirmed"
    assert len(world.calendar.events) == 1 and world.mailer.kinds() == ["guest.approved"]
    await refused(service.decline(fakes.HOST, view["id"], {}), 409, "conflict", "not_requested")


async def test_declining_frees_the_time_and_tells_the_guest(world, conn, approving):
    _, view = await book()
    world.mailer.sent.clear()
    declined = check_wire("BookingHostView", await service.decline(fakes.HOST, view["id"], {"reason": "Away that week"}))
    assert declined["state"] == "declined" and declined["cancelledBy"] == "host" and declined["cancelReason"] == "Away that week"
    assert declined["cancelledAt"] == to_iso(fakes.NOW)
    assert world.mailer.kinds() == ["guest.declined"]
    mail = world.mailer.last("guest.declined")
    assert mail.ics is None and "Away that week" in mail.text and "https://aird.example/book/ana" in mail.text
    assert world.calendar.events == {} and world.calendar.calls == [("free_busy", fakes.HOST)]

    guest_side = check_wire("BookingGuestView", service.manage_view(token_of(view)))
    assert guest_side["state"] == "declined" and not guest_side["canCancel"] and not guest_side["canReschedule"]
    assert "icsUrl" not in guest_side and guest_side["cancelledBy"] == "host"
    assert (await book(email="cy@guest.example"))[1]["state"] == "requested"  # the time is free again
    # Declining twice is fine; approving a declined request is not.
    assert (await service.decline(fakes.HOST, view["id"], {}))["state"] == "declined"
    await refused(service.approve(fakes.HOST, view["id"]), 409, "conflict", "not_requested")


async def test_cancelling_a_request_from_the_host_side_declines_it(world, approving):
    _, view = await book()
    done = await service.cancel_by_host(fakes.HOST, view["id"], {})
    assert done["state"] == "declined" and world.mailer.kinds()[-1] == "guest.declined"


async def test_only_the_owner_can_answer(world, approving):
    _, view = await book()
    await refused(service.approve("bob", view["id"]), 404, "not_found")
    await refused(service.decline("bob", view["id"], {}), 404, "not_found")
    await refused(service.approve(fakes.HOST, "bk_nothing"), 404, "not_found")


async def test_a_booking_that_was_not_requested_cannot_be_approved(world, conn, page_plain):
    _, view = await book()
    assert view["state"] == "confirmed"
    await refused(service.approve(fakes.HOST, view["id"]), 409, "conflict", "not_requested")
    await refused(service.decline(fakes.HOST, view["id"], {}), 409, "conflict", "not_requested")


@pytest.fixture
def page_plain(world, conn):
    created = make_page(conn)
    return created, make_type(conn, created["id"])


async def test_a_calendar_failure_keeps_the_request(world, conn, approving):
    _, view = await book()
    world.calendar.fail.add("create_event")
    await refused(service.approve(fakes.HOST, view["id"]), 503, "unavailable", "host_calendar_unavailable")
    assert row(conn, view["id"])["state"] == "requested"
    world.calendar.fail.clear()
    assert (await service.approve(fakes.HOST, view["id"]))["state"] == "confirmed"


async def test_the_guest_withdraws_a_request(world, conn, approving):
    _, view = await book()
    world.mailer.sent.clear()
    world.notes.clear()
    done = check_wire("BookingGuestView", await service.cancel_by_guest(token_of(view), {"reason": "Found another time"}, ip=IP))
    assert done["state"] == "cancelled" and done["cancelledBy"] == "guest"
    assert world.mailer.kinds() == ["host.cancelled"]  # nothing was in the guest's calendar to cancel
    assert world.notes[0][1]["kind"] == "booking.cancelled"
    await refused(service.approve(fakes.HOST, view["id"]), 409, "conflict", "not_requested")


async def test_an_unanswered_request_expires_when_its_start_passes(world, conn, approving):
    _, view = await book()
    _, later = await book(FRI_0900, email="cy@guest.example")
    world.clock.now = parse_iso(THU_0900)
    assert host_view(view["id"])["state"] == "expired"
    assert service.manage_view(token_of(view))["state"] == "expired"
    await refused(service.approve(fakes.HOST, view["id"]), 409, "conflict", "already_started")
    await refused(service.decline(fakes.HOST, view["id"], {}), 409, "conflict", "already_started")
    assert service.sweep()["expired"] == 1
    assert row(conn, view["id"])["state"] == "expired" and row(conn, later["id"])["state"] == "requested"
    # Like other expired bookings, it is forgotten a week later.
    world.clock.advance(days=8)
    service.sweep()
    assert row(conn, view["id"]) is None


async def test_requests_are_listed_for_the_host(world, conn, approving):
    _, view = await book()
    _, other = await book(THU_1100, email="cy@guest.example")
    await service.decline(fakes.HOST, other["id"], {})
    listed = check_wire("BookingList", service.list_bookings(conn, fakes.HOST, {}))
    assert {item["id"]: item["state"] for item in listed["bookings"]} == {view["id"]: "requested", other["id"]: "declined"}
    only = service.list_bookings(conn, fakes.HOST, {"state": "requested"})
    assert [item["id"] for item in only["bookings"]] == [view["id"]]
    ended = service.list_bookings(conn, fakes.HOST, {"state": "cancelled,declined"})
    assert [item["id"] for item in ended["bookings"]] == [other["id"]]
    with pytest.raises(service.BookingError):
        service.list_bookings(conn, fakes.HOST, {"state": "cancelled,nope"})


# --- stored data ---------------------------------------------------------------------------------


def test_older_tables_get_the_approval_columns_and_the_wider_one_per_start_index(tmp_path):
    """Production's booking tables before approve first: columns added, rows kept, the unique index rebuilt."""
    conn = sqlite3.connect(tmp_path / "old.db")
    old = db.SCHEMA.replace("    require_approval INTEGER NOT NULL DEFAULT 0,\n", "").replace(
        "    needs_approval INTEGER NOT NULL DEFAULT 0,\n", ""
    )
    assert old.count("approval") == 0
    conn.executescript(old)
    conn.execute(
        "CREATE UNIQUE INDEX booking_one_per_start ON booking_bookings(host, starts_at) "
        "WHERE state IN ('holding', 'unconfirmed', 'confirmed')"
    )
    insert = (
        "INSERT INTO booking_bookings (id, page_id, type_id, host, state, starts_at, ends_at, block_start, block_end, "
        "local_date, guest_name, guest_email, guest_time_zone, answers, page_slug, page_title, type_slug, type_title, "
        "duration, location, host_time_zone, uid, sequence, manage_nonce, created_at, updated_at) "
        "VALUES (?, 'pg', 'ty', 'ana', ?, ?, '2026-12-10T04:00:00Z', ?, '2026-12-10T04:00:00Z', '2026-12-10', 'Bo', "
        "'bo@x.example', 'Asia/Calcutta', '[]', 'ana', 'Ana', 'intro', 'Intro', 30, '{\"kind\":\"meet\"}', 'Asia/Kolkata', "
        "?, 0, 'n', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')"
    )
    conn.execute(insert, ("bk_old", "confirmed", THU_0900, THU_0900, "u1"))
    conn.commit()

    db.ensure_schema(conn)
    db.ensure_schema(conn)
    assert "require_approval" in {r[1] for r in conn.execute("PRAGMA table_info(booking_types)")}
    assert "needs_approval" in {r[1] for r in conn.execute("PRAGMA table_info(booking_bookings)")}
    assert conn.execute("SELECT state, needs_approval FROM booking_bookings").fetchall() == [("confirmed", 0)]
    sql = conn.execute("SELECT sql FROM sqlite_master WHERE name = 'booking_one_per_start'").fetchone()[0]
    assert "'requested'" in sql
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(insert, ("bk_new", "requested", THU_0900, THU_0900, "u2"))
    conn.execute(insert, ("bk_no", "declined", THU_0900, THU_0900, "u3"))  # a declined request keeps no time


async def test_rows_stored_with_an_old_zone_name_show_the_current_one(world, conn, page_plain):
    _, view = await book(timeZone="Asia/Calcutta")
    assert view["timeZone"] == "Asia/Kolkata" and row(conn, view["id"])["guest_time_zone"] == "Asia/Kolkata"
    conn.execute("UPDATE booking_bookings SET guest_time_zone = 'Asia/Calcutta' WHERE id = ?", (view["id"],))
    conn.execute("UPDATE booking_pages SET time_zone = 'Asia/Calcutta'")
    conn.commit()
    assert service.manage_view(token_of(view))["timeZone"] == "Asia/Kolkata"
    assert host_view(view["id"])["guest"]["timeZone"] == "Asia/Kolkata"
    assert service.list_pages(conn, fakes.HOST)["pages"][0]["timeZone"] == "Asia/Kolkata"
    slots = await service.slots("ana", "intro", {"from": "2026-12-10", "to": "2026-12-10", "tz": "Asia/Calcutta"}, ip=IP)
    assert slots["timeZone"] == "Asia/Kolkata"
    created = make_page(conn, owner="bob", slug="bob", timeZone="Asia/Calcutta")
    assert created["timeZone"] == "Asia/Kolkata"
