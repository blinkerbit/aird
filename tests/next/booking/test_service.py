"""Booking's core flows against fake calendar, mail, timers and rooms."""

from __future__ import annotations

from datetime import timedelta

import pytest

from aird.next.booking import limits, service, tokens
from aird.next.booking.service import BookingError
from aird.next.booking.timeutil import parse_iso, to_iso
from tests.next.booking import fakes
from tests.next.booking.support import check_wire, guest, make_page, make_type

THU_0900 = "2026-12-10T03:30:00Z"  # Thursday 09:00 in Kolkata
THU_0930 = "2026-12-10T04:00:00Z"
THU_1000 = "2026-12-10T04:30:00Z"
THU_1100 = "2026-12-10T05:30:00Z"
FRI_0900 = "2026-12-11T03:30:00Z"
IP = "198.51.100.7"


@pytest.fixture
def page(world, conn):
    created = make_page(conn)
    return created, make_type(conn, created["id"])


async def book(slot: str = THU_0900, *, ip: str = IP, page_slug: str = "ana", type_slug: str = "intro", **fields):
    status, view = await service.book(page_slug, type_slug, guest(slot, **fields), ip=ip)
    check_wire("BookingGuestView", view)
    return status, view


async def refused(awaitable, status: int, code: str, detail: str | None = None) -> BookingError:
    with pytest.raises(BookingError) as info:
        await awaitable
    assert (info.value.status, info.value.code) == (status, code), info.value
    if detail is not None:
        assert info.value.detail == detail
    return info.value


def token_of(view) -> str:
    return view["manageUrl"].rsplit("/", 1)[-1]


def row(conn, booking_id):
    return conn.execute("SELECT * FROM booking_bookings WHERE id = ?", (booking_id,)).fetchone()


# --- owners --------------------------------------------------------------------------


def test_pages_and_types(world, conn):
    created = check_wire("BookingPage", make_page(conn, slug=None))
    assert created["slug"] == "ana" and created["timeZone"] == "Asia/Kolkata" and created["version"] == 1
    with pytest.raises(BookingError) as info:
        make_page(conn, title="Again")
    assert (info.value.status, info.value.detail) == (409, "slug_taken")

    first = check_wire("BookingType", make_type(conn, created["id"], slug=None))
    second = make_type(conn, created["id"], slug=None)
    assert (first["slug"], second["slug"]) == ("intro-call", "intro-call-2")
    with pytest.raises(BookingError) as info:
        make_type(conn, created["id"], slug="intro-call")
    assert info.value.detail == "slug_taken"
    secret = make_type(conn, created["id"], title="Board", slug=None, secret=True)
    assert secret["secret"] and len(secret["slug"]) == 10

    listed = check_wire("BookingPageList", service.list_pages(conn, fakes.HOST))
    assert [t["slug"] for t in listed["pages"][0]["types"]] == ["intro-call", "intro-call-2", secret["slug"]]
    with pytest.raises(BookingError) as info:
        service.get_page(conn, "someone-else", created["id"])
    assert info.value.status == 404


async def test_a_new_page_is_bookable_straight_away(world, conn):
    """Like Calendly: a page starts with a 30-minute meeting over its (default Mon-Fri 9-5) hours."""
    created = check_wire("BookingPage", make_page(conn, default_type=True))
    [mtype] = created["types"]
    assert (mtype["slug"], mtype["title"], mtype["durationMinutes"]) == ("30min", "30-minute meeting", 30)
    assert mtype["active"] and not mtype["secret"] and not mtype["requireApproval"]
    assert mtype["location"]["kind"] == "meet" and mtype["url"] == "/book/ana/30min"
    public = check_wire("BookingPublicPage", service.public_page(conn, "ana"))
    assert [t["slug"] for t in public["types"]] == ["30min"]

    # Now is Wednesday 08:30 in Kolkata: four hours' notice leaves 12:30-16:30 today, all of Thursday.
    reply = check_wire(
        "BookingSlots",
        await service.slots("ana", "30min", {"from": "2026-12-09", "to": "2026-12-11", "tz": "Asia/Kolkata"}, ip=IP),
    )
    wed, thu, fri = reply["days"]
    assert wed["slots"][0] == "2026-12-09T07:00:00Z" and len(wed["slots"]) == 9
    assert thu["slots"][0] == THU_0900 and len(thu["slots"]) == 16 and len(fri["slots"]) == 16
    # The default horizon (60 days) still offers times weeks ahead.
    later = await service.slots("ana", "30min", {"from": "2027-01-25", "to": "2027-01-29", "tz": "Asia/Kolkata"}, ip=IP)
    assert all(len(day["slots"]) == 16 for day in later["days"])

    status, view = await book(THU_0900, type_slug="30min")
    assert status == 201 and view["state"] == "confirmed"


def test_a_slug_clash_makes_no_default_type(world, conn):
    make_page(conn, default_type=True)
    with pytest.raises(BookingError):
        make_page(conn, title="Again", default_type=True)
    assert conn.execute("SELECT COUNT(*) FROM booking_types").fetchone()[0] == 1


def test_updates_check_versions(world, conn):
    created = make_page(conn)
    changed = service.update_page(conn, fakes.HOST, created["id"], {"title": "New title", "version": 1})
    assert changed["title"] == "New title" and changed["version"] == 2
    with pytest.raises(BookingError) as info:
        service.update_page(conn, fakes.HOST, created["id"], {"title": "Stale", "version": 1})
    assert (info.value.status, info.value.detail) == (409, "version")
    with pytest.raises(BookingError) as info:
        service.update_page(conn, fakes.HOST, created["id"], {"slug": "admin"})
    assert info.value.status == 400 and info.value.detail == "slug: reserved"

    mtype = make_type(conn, created["id"])
    moved = check_wire("BookingType", service.update_type(conn, fakes.HOST, mtype["id"], {"durationMinutes": 45, "version": 1}))
    assert moved["durationMinutes"] == 45 and moved["title"] == "Intro call" and moved["version"] == 2
    with pytest.raises(BookingError):
        service.update_type(conn, fakes.HOST, mtype["id"], {"durationMinutes": 60, "version": 1})


def test_availability_is_replaced_whole(world, conn):
    created = make_page(conn)
    with pytest.raises(BookingError) as info:
        service.put_availability(conn, fakes.HOST, created["id"], {"timeZone": "Europe/London"})
    assert info.value.status == 400
    hours = {
        "timeZone": "Europe/London",
        "weekly": {day: [{"start": "10:00", "end": "12:00"}] for day in ("mon", "tue", "wed", "thu", "fri", "sat", "sun")},
        "exceptions": [{"date": "2026-12-25", "intervals": []}],
    }
    saved = check_wire("BookingAvailability", service.put_availability(conn, fakes.HOST, created["id"], hours))
    assert saved == {**hours, "version": 2}
    assert check_wire("BookingAvailability", service.get_availability(conn, fakes.HOST, created["id"])) == saved
    # A save made on the copy before is refused; the reply's version is the one to send next.
    with pytest.raises(BookingError) as info:
        service.put_availability(conn, fakes.HOST, created["id"], {**hours, "version": 1})
    assert (info.value.status, info.value.detail) == (409, "version")
    assert service.put_availability(conn, fakes.HOST, created["id"], {**hours, "version": 2})["version"] == 3


# --- guests: pages and slots ------------------------------------------------------------


def test_public_page_and_type(world, conn, page):
    created, _ = page
    make_type(conn, created["id"], title="Hidden", slug="hidden", secret=True)
    make_type(conn, created["id"], title="Paused", slug="paused", active=False)
    make_type(
        conn,
        created["id"],
        title="Call me",
        slug="call",
        location={"kind": "phone"},
        questions=[{"id": "topic", "label": "Topic", "kind": "text", "required": True}],
    )
    public = check_wire("BookingPublicPage", service.public_page(conn, "ana"))
    assert [t["slug"] for t in public["types"]] == ["intro", "call"]
    assert public["host"] == {"name": fakes.HOST_NAME} and "Ana Rao will see" in public["privacy"]["text"]
    call = check_wire("BookingPublicType", service.public_type(conn, "ana", "call"))
    assert call["asksPhone"] and call["questions"][0]["id"] == "topic"
    assert check_wire("BookingPublicType", service.public_type(conn, "ana", "hidden"))["slug"] == "hidden"
    for slug_value, type_slug in (("ana", "paused"), ("ana", "nope"), ("nobody", "intro")):
        with pytest.raises(BookingError) as info:
            service.public_type(conn, slug_value, type_slug)
        assert info.value.status == 404


def test_pages_disappear_when_off_or_not_allowed(world, conn, page):
    world.blocked.add(fakes.HOST)
    with pytest.raises(BookingError) as info:
        service.public_page(conn, "ana")
    assert info.value.status == 404
    world.blocked.clear()
    service.update_page(conn, fakes.HOST, page[0]["id"], {"active": False})
    with pytest.raises(BookingError):
        service.public_page(conn, "ana")


async def test_slots_leave_out_busy_times(world, page):
    world.calendar.add_busy(fakes.HOST, parse_iso(THU_1000), parse_iso(THU_1100))
    reply = check_wire(
        "BookingSlots", await service.slots("ana", "intro", {"from": "2026-12-10", "to": "2026-12-10", "tz": "Asia/Kolkata"}, ip=IP)
    )
    assert reply["timeZone"] == "Asia/Kolkata" and reply["durationMinutes"] == 30
    [day] = reply["days"]
    assert day["date"] == "2026-12-10" and len(day["slots"]) == 14
    assert THU_0900 in day["slots"] and THU_1000 not in day["slots"] and "2026-12-10T05:00:00Z" not in day["slots"]


async def test_slots_are_grouped_in_the_guests_zone(world, page):
    reply = await service.slots("ana", "intro", {"from": "2026-12-09", "to": "2026-12-09", "tz": "America/Los_Angeles"}, ip=IP)
    [day] = reply["days"]
    # Wednesday evening in Los Angeles is Thursday morning in Kolkata.
    assert day["date"] == "2026-12-09" and THU_0900 in day["slots"]


@pytest.mark.parametrize(
    "query",
    [
        {"from": "2026-12-10", "to": "2026-12-09"},
        {"from": "2026-12-10", "to": "2027-02-01"},
        {"from": "10/12/2026"},
        {"tz": "Mars/Base"},
    ],
)
async def test_bad_slot_ranges(world, page, query):
    await refused(service.slots("ana", "intro", query, ip=IP), 400, "bad_request")


async def test_slots_when_the_calendar_is_down(world, page):
    world.calendar.fail.add("free_busy")
    await refused(service.slots("ana", "intro", {}, ip=IP), 503, "unavailable", "host_calendar_unavailable")


# --- booking ---------------------------------------------------------------------------


async def test_booking_makes_the_event_room_emails_reminders_and_notification(world, conn, page):
    status, view = await book(answers={})
    assert status == 201 and view["state"] == "confirmed"
    assert (view["start"], view["end"], view["timeZone"]) == (THU_0900, THU_0930, "Europe/London")
    assert view["location"] == {"kind": "meet", "url": "https://aird.example/meet/booked-0001"}
    assert view["canCancel"] and view["canReschedule"]
    assert view["manageUrl"].startswith("/book/manage/") and view["icsUrl"].endswith("/event.ics")

    stored = row(conn, view["id"])
    event = world.calendar.event_for(stored["uid"])
    spec = event["spec"]
    assert (spec.guest_email, spec.host_email, spec.title) == ("bo@guest.example", "ana@aird.example", "Intro call with Bo Guest")
    assert spec.join_url == "https://aird.example/meet/booked-0001" and spec.host_time_zone == "Asia/Kolkata"
    assert stored["event_id"] == event["id"] and stored["uid"].endswith("@aird.example")
    room = world.rooms.rooms[stored["meet_id"]]
    assert (room["start"], room["end"]) == (parse_iso(THU_0900), parse_iso(THU_0930))

    assert world.mailer.kinds() == ["guest.booked", "host.booked"]
    invite = world.mailer.last("guest.booked")
    assert invite.ics_method == "REQUEST" and f"UID:{stored['uid']}" in invite.ics
    assert token_of(view) in invite.text  # the manage link
    assert sorted(world.timers.timers) == [f"booking:{view['id']}:0:1440", f"booking:{view['id']}:0:60"]
    [(host, note)] = world.notes
    assert host == fakes.HOST and note["kind"] == "booking.new" and note["url"] == f"/booking?booking={view['id']}"
    assert note["entity"]["kind"] == "booking.booking"

    slots = await service.slots("ana", "intro", {"from": "2026-12-10", "to": "2026-12-10", "tz": "UTC"}, ip=IP)
    assert THU_0900 not in slots["days"][0]["slots"]


async def test_the_same_or_an_overlapping_time_is_refused(world, conn):
    created = make_page(conn)
    make_type(conn, created["id"], slotStepMinutes=15)
    await book()
    await refused(book(email="cy@guest.example"), 409, "conflict", "slot_taken")
    # Even when the host's calendar does not show the event yet, Aird's own holds refuse it.
    world.calendar.events.clear()
    await refused(book(email="dee@guest.example"), 409, "conflict", "slot_taken")
    await refused(book("2026-12-10T03:45:00Z", email="eve@guest.example"), 409, "conflict", "slot_taken")
    status, _ = await book(THU_0930, email="fay@guest.example")
    assert status == 201


async def test_held_buffers_are_kept_at_booking_time(world, conn):
    created = make_page(conn)
    make_type(conn, created["id"], bufferAfterMinutes=15)
    await book()
    # 09:30 meets the first booking's 15 minutes after, which the calendar does not show.
    await refused(book(THU_0930, email="cy@guest.example"), 409, "conflict", "slot_taken")
    status, _ = await book(THU_1000, email="cy@guest.example")
    assert status == 201


async def test_times_not_offered_are_refused(world, page):
    starts = ("2026-12-10T03:40:00Z", "2026-12-10T12:00:00Z", "2026-12-09T02:00:00Z", "2026-12-12T04:30:00Z", "2027-06-01T03:30:00Z")
    for number, start in enumerate(starts):
        await refused(book(start, email=f"g{number}@guest.example"), 409, "conflict", "not_offered")


async def test_the_calendar_is_asked_again_before_booking(world, page):
    await service.slots("ana", "intro", {"from": "2026-12-10", "to": "2026-12-10", "tz": "UTC"}, ip=IP)  # cached: free
    world.calendar.add_busy(fakes.HOST, parse_iso(THU_0900), parse_iso(THU_0930))
    await refused(book(), 409, "conflict", "slot_taken")
    # Listings may use a copy a few seconds old; the check before holding a time asks now. Both place
    # the host's floating and all-day events in the page's zone (the guest's zone plays no part).
    assert world.calendar.asked == [(fakes.HOST, "Asia/Kolkata", False), (fakes.HOST, "Asia/Kolkata", True)]


async def test_daily_cap(world, conn):
    created = make_page(conn)
    make_type(conn, created["id"], dailyCap=1)
    await book()
    await refused(book(THU_1100, email="cy@guest.example"), 409, "conflict", "day_full")
    assert (await book(FRI_0900, email="cy@guest.example"))[0] == 201


async def test_open_bookings_per_guest_are_capped(world, page):
    for slot in (THU_0900, THU_1000, THU_1100):
        await book(slot)
    await refused(book(FRI_0900), 429, "rate_limited")  # three attempts an hour per address
    world.clock.advance(hours=1, minutes=1)
    await refused(book(FRI_0900), 429, "rate_limited", "open_booking_limit")
    assert (await book(FRI_0900, email="cy@guest.example"))[0] == 201


async def test_rate_limits_per_ip_and_page(world, page, monkeypatch):
    monkeypatch.setitem(limits.LIMITS, "book_ip", ((2, 3600),))
    await book(THU_0900, email="a@guest.example")
    await book(THU_1000, email="b@guest.example")
    error = await refused(book(THU_1100, email="c@guest.example"), 429, "rate_limited")
    assert 0 < error.retry_after <= 3600
    assert (await book(THU_1100, email="c@guest.example", ip="203.0.113.9"))[0] == 201
    monkeypatch.setitem(limits.LIMITS, "book_page", ((3, 3600),))
    await refused(book(FRI_0900, email="d@guest.example", ip="203.0.113.10"), 429, "rate_limited")


async def test_slot_listing_is_rate_limited(world, page, monkeypatch):
    monkeypatch.setitem(limits.LIMITS, "slots_ip", ((2, 600),))
    for _ in range(2):
        await service.slots("ana", "intro", {}, ip=IP)
    await refused(service.slots("ana", "intro", {}, ip=IP), 429, "rate_limited")
    await service.slots("ana", "intro", {}, ip="203.0.113.9")


async def test_bots_filling_the_hidden_field_are_refused(world, page):
    await refused(book(website="http://spam.example"), 400, "bad_request", "form: rejected")


async def test_a_calendar_failure_fails_the_booking_and_frees_the_time(world, conn, page):
    world.calendar.fail.add("create_event")
    await refused(book(), 503, "unavailable", "host_calendar_unavailable")
    assert conn.execute("SELECT state FROM booking_bookings").fetchone()[0] == "failed"
    assert world.rooms.rooms["meet1"]["ended"]  # the room made for it is closed again
    assert world.mailer.sent == []
    world.calendar.fail.clear()
    assert (await book())[0] == 201


async def test_booking_without_meet(world, conn, page):
    world.rooms.available = False
    status, view = await book()
    assert status == 201 and view["location"] == {"kind": "meet"}
    assert world.calendar.event_for(row(conn, view["id"])["uid"])["spec"].join_url == ""
    assert "Aird Meet (the host will share the link)" in world.mailer.last("guest.booked").text


async def test_other_locations_are_shown_after_booking(world, conn):
    created = make_page(conn)
    make_type(conn, created["id"], location={"kind": "custom", "detail": "https://zoom.example/j/123"})
    public = service.public_type(conn, "ana", "intro")
    assert public["location"] == {"kind": "custom"}  # not shown before booking
    status, view = await book()
    assert view["location"] == {"kind": "custom", "detail": "https://zoom.example/j/123"}
    assert world.rooms.rooms == {}


# --- email confirmation -------------------------------------------------------------------


@pytest.fixture
def confirming(world, conn):
    created = make_page(conn, requireEmailConfirmation=True)
    return created, make_type(conn, created["id"])


def confirm_token() -> str:
    return confirm_link().rsplit("/", 1)[-1]


def confirm_link() -> str:
    text = service.services().mailer.last("guest.confirm").text
    return next(line.split(": ", 1)[1] for line in text.splitlines() if line.startswith("Confirm booking: "))


async def test_confirmation_holds_the_slot_until_the_guest_confirms(world, conn, confirming):
    status, view = await book()
    assert status == 202 and view["state"] == "unconfirmed" and "manageUrl" not in view
    assert view["holdExpiresAt"] == to_iso(fakes.NOW + service.CONFIRM_HOLD)
    assert world.mailer.kinds() == ["guest.confirm"] and world.calendar.events == {}
    assert confirm_link().startswith("https://aird.example/book/confirm/")
    await refused(book(email="cy@guest.example"), 409, "conflict", "slot_taken")

    token = confirm_token()
    assert check_wire("BookingGuestView", service.confirm_view(token))["state"] == "unconfirmed"
    confirmed = check_wire("BookingGuestView", await service.confirm(token, ip=IP))
    assert confirmed["state"] == "confirmed" and confirmed["manageUrl"]
    assert len(world.calendar.events) == 1 and world.mailer.kinds() == ["guest.confirm", "guest.booked", "host.booked"]
    again = await service.confirm(token, ip=IP)
    assert again["state"] == "confirmed" and len(world.mailer.sent) == 3


async def test_an_unconfirmed_hold_expires(world, conn, confirming):
    await book()
    token = confirm_token()
    world.clock.advance(minutes=31)
    await refused(service.confirm(token, ip=IP), 409, "conflict", "hold_expired")
    assert service.confirm_view(token)["state"] == "expired"
    assert (await book(email="cy@guest.example"))[0] == 202


async def test_a_confirmation_that_cannot_be_emailed_fails(world, conn, confirming):
    world.mailer.ok = False
    await refused(book(), 503, "unavailable", "confirmation_email_not_sent")
    assert conn.execute("SELECT state FROM booking_bookings").fetchone()[0] == "failed"


async def test_confirm_and_manage_tokens_are_not_interchangeable(world, conn, confirming):
    await book()
    token = confirm_token()
    with pytest.raises(BookingError) as info:
        service.manage_view(token)
    assert info.value.status == 404
    booking_id = tokens.booking_id_of(token)
    forged = tokens.sign(tokens.CONFIRM, booking_id, "not-the-nonce")
    await refused(service.confirm(forged, ip=IP), 404, "not_found")


# --- the guest's links ---------------------------------------------------------------------


async def test_manage_view_and_ics(world, page):
    _, view = await book()
    token = token_of(view)
    assert check_wire("BookingGuestView", service.manage_view(token)) == view
    published = service.manage_ics(token)
    assert "METHOD:PUBLISH" in published and "STATUS:CONFIRMED" in published
    with pytest.raises(BookingError):
        service.manage_view(token[:-2] + "xx")


async def test_reschedule(world, conn, page):
    _, view = await book()
    token = token_of(view)
    stored = row(conn, view["id"])
    world.notes.clear()
    world.mailer.sent.clear()

    slots = await service.manage_slots(token, {"from": "2026-12-10", "to": "2026-12-10", "tz": "Asia/Kolkata"}, ip=IP)
    assert THU_0900 in slots["days"][0]["slots"]  # its own time stays on offer
    moved = check_wire("BookingGuestView", await service.reschedule(token, {"start": THU_1100}, ip=IP))
    assert (moved["start"], moved["end"], moved["state"]) == (THU_1100, "2026-12-10T06:00:00Z", "confirmed")
    after = row(conn, view["id"])
    assert (after["sequence"], after["reschedule_count"]) == (1, 1)
    spec = world.calendar.events[stored["event_id"]]["spec"]
    assert spec.start == parse_iso(THU_1100) and spec.sequence == 1
    assert world.rooms.rooms[stored["meet_id"]]["start"] == parse_iso(THU_1100)
    assert world.mailer.kinds() == ["guest.rescheduled", "host.rescheduled"]
    assert "SEQUENCE:1" in world.mailer.last("guest.rescheduled").ics
    assert f"booking:{view['id']}:1:60" in world.timers.timers
    assert world.notes[0][1]["kind"] == "booking.rescheduled"

    unchanged = await service.reschedule(token, {"start": THU_1100}, ip=IP)
    assert unchanged == moved and len(world.mailer.sent) == 2


async def test_reschedule_refusals(world, conn, page):
    _, view = await book()
    token = token_of(view)
    await book(THU_1000, email="cy@guest.example")
    await refused(service.reschedule(token, {"start": THU_1000}, ip=IP), 409, "conflict", "slot_taken")
    await refused(service.reschedule(token, {"start": "2026-12-10T03:40:00Z"}, ip=IP), 409, "conflict", "not_offered")
    await refused(service.reschedule(token, {"start": "soon"}, ip=IP), 400, "bad_request")
    await refused(service.reschedule(token, {"start": THU_1100, "timeZone": "Nowhere"}, ip=IP), 400, "bad_request")


async def test_a_calendar_failure_keeps_the_old_time(world, conn, page):
    _, view = await book()
    world.calendar.fail.add("update_event")
    await refused(service.reschedule(token_of(view), {"start": THU_1100}, ip=IP), 503, "unavailable")
    kept = row(conn, view["id"])
    assert (kept["starts_at"], kept["sequence"], kept["reschedule_count"]) == (THU_0900, 0, 0)
    assert conn.execute("SELECT COUNT(*) FROM booking_bookings").fetchone()[0] == 1  # no placeholder left
    assert (await book(THU_1100, email="cy@guest.example"))[0] == 201  # the new time is free again


async def test_both_times_stay_held_while_the_event_moves(world, conn, page):
    _, view = await book()
    outcomes = []

    async def competitor():
        shown = dict(world.calendar.events)
        world.calendar.events.clear()  # only Aird's own holds can refuse now
        for start, email in ((THU_0900, "old@guest.example"), (THU_1100, "new@guest.example")):
            try:
                await book(start, email=email)
                outcomes.append("booked")
            except BookingError as exc:
                outcomes.append(exc.detail)
        world.calendar.events.update(shown)

    world.calendar.hooks["update_event"] = competitor
    moved = await service.reschedule(token_of(view), {"start": THU_1100}, ip=IP)
    assert outcomes == ["slot_taken", "slot_taken"] and moved["start"] == THU_1100
    assert [tuple(r) for r in conn.execute("SELECT starts_at, state FROM booking_bookings")] == [(THU_1100, "confirmed")]


async def test_reschedules_are_limited(world, conn, page):
    _, view = await book()
    token = token_of(view)
    times = ["2026-12-10T06:30:00Z", "2026-12-10T07:30:00Z", "2026-12-10T08:30:00Z", "2026-12-10T09:30:00Z", "2026-12-10T10:30:00Z"]
    for start in times:
        await service.reschedule(token, {"start": start}, ip=IP)
    assert service.manage_view(token)["canReschedule"] is False
    await refused(service.reschedule(token, {"start": THU_1100}, ip=IP), 429, "rate_limited", "reschedule_limit")


async def test_guest_cancels(world, conn, page):
    _, view = await book()
    token = token_of(view)
    stored = row(conn, view["id"])
    world.mailer.sent.clear()
    world.notes.clear()
    done = check_wire("BookingGuestView", await service.cancel_by_guest(token, {"reason": "Clash"}, ip=IP))
    assert done["state"] == "cancelled" and done["cancelledBy"] == "guest" and not done["canCancel"]
    assert world.calendar.events == {} and world.rooms.rooms[stored["meet_id"]]["ended"]
    assert world.mailer.kinds() == ["guest.cancelled", "host.cancelled"]
    assert world.mailer.last("guest.cancelled").ics_method == "CANCEL"
    assert "Reason: Clash" in world.mailer.last("host.cancelled").text
    assert world.notes[0][1]["kind"] == "booking.cancelled"
    assert "METHOD:CANCEL" in service.manage_ics(token)

    again = await service.cancel_by_guest(token, {}, ip=IP)
    assert again["state"] == "cancelled" and len(world.mailer.sent) == 2
    await refused(service.reschedule(token, {"start": THU_1100}, ip=IP), 409, "conflict", "not_active")
    assert (await book(email="cy@guest.example"))[0] == 201  # the time is free again


async def test_no_cancelling_once_it_started(world, page):
    _, view = await book()
    world.clock.now = parse_iso(THU_0900) + timedelta(minutes=1)
    await refused(service.cancel_by_guest(token_of(view), {}, ip=IP), 409, "conflict", "already_started")
    await refused(service.reschedule(token_of(view), {"start": FRI_0900}, ip=IP), 409, "conflict", "already_started")


async def test_host_cancels(world, conn, page):
    _, view = await book()
    world.notes.clear()
    with pytest.raises(BookingError) as info:
        await service.cancel_by_host("someone-else", view["id"], {})
    assert info.value.status == 404
    done = check_wire("BookingHostView", await service.cancel_by_host(fakes.HOST, view["id"], {"reason": "Sick"}))
    assert (done["state"], done["cancelledBy"], done["cancelReason"]) == ("cancelled", "host", "Sick")
    assert "Ana Rao cancelled this meeting" in world.mailer.last("guest.cancelled").text
    assert world.notes == []


async def test_event_removal_is_retried(world, conn, page):
    _, view = await book()
    world.calendar.fail.add("cancel_event")
    await service.cancel_by_guest(token_of(view), {}, ip=IP)
    assert row(conn, view["id"])["event_removed"] == 0 and len(world.calendar.events) == 1
    assert await service.retry_event_removal() == 0
    world.calendar.fail.clear()
    assert await service.retry_event_removal() == 1
    assert world.calendar.events == {} and row(conn, view["id"])["event_removed"] == 1


async def test_manage_links_are_rate_limited(world, page, monkeypatch):
    _, view = await book()
    monkeypatch.setitem(limits.LIMITS, "manage_booking", ((2, 3600),))
    token = token_of(view)
    await service.manage_slots(token, {}, ip=IP)  # slots count against the IP only
    await service.cancel_by_guest(token, {}, ip=IP)
    await service.cancel_by_guest(token, {}, ip=IP)
    await refused(service.cancel_by_guest(token, {}, ip=IP), 429, "rate_limited")


# --- the host's view and upkeep ----------------------------------------------------------------


async def test_host_lists_bookings(world, conn, page):
    _, first = await book(answers={})
    _, second = await book(THU_1100, email="cy@guest.example")
    await service.cancel_by_guest(token_of(second), {}, ip=IP)
    listed = check_wire("BookingList", service.list_bookings(conn, fakes.HOST, {}))
    assert [b["id"] for b in listed["bookings"]] == [first["id"], second["id"]]
    assert listed["bookings"][0]["meet"]["url"] == "https://aird.example/meet/booked-0001"
    cancelled = service.list_bookings(conn, fakes.HOST, {"state": "cancelled"})
    assert [b["id"] for b in cancelled["bookings"]] == [second["id"]]
    assert service.list_bookings(conn, "someone-else", {}) == {"bookings": []}
    for query in ({"from": "yesterday"}, {"state": "lost"}, {"from": THU_1100, "to": THU_0900}):
        with pytest.raises(BookingError):
            service.list_bookings(conn, fakes.HOST, query)
    one = check_wire("BookingHostView", service.get_booking(conn, fakes.HOST, first["id"]))
    assert one["guest"] == {"name": "Bo Guest", "email": "bo@guest.example", "timeZone": "Europe/London"}
    with pytest.raises(BookingError):
        service.get_booking(conn, "someone-else", first["id"])


async def test_pages_and_types_with_open_bookings_stay(world, conn, page):
    created, mtype = page
    _, view = await book()
    for remove in (lambda: service.delete_type(conn, fakes.HOST, mtype["id"]), lambda: service.delete_page(conn, fakes.HOST, created["id"])):
        with pytest.raises(BookingError) as info:
            remove()
        assert info.value.detail == "open_bookings"
    await service.cancel_by_guest(token_of(view), {}, ip=IP)
    assert check_wire("BookingDeleted", service.delete_page(conn, fakes.HOST, created["id"])) == {"deleted": created["id"]}


async def test_sweep_releases_stale_holds_and_forgets_abandoned_bookings(world, conn, confirming):
    await book()
    _, held = await book(THU_1100, email="cy@guest.example")
    # A worker that died while making a booking leaves it "holding".
    conn.execute(
        "UPDATE booking_bookings SET state = 'holding', hold_until = NULL, meet_id = 'meet9', updated_at = ? WHERE id = ?",
        (to_iso(fakes.NOW), held["id"]),
    )
    world.rooms.rooms["meet9"] = {"ended": False}
    world.clock.advance(minutes=31)
    assert service.sweep() == {"expired": 1, "failed": 1, "deleted": 0, "pruned": 0}
    assert world.rooms.rooms["meet9"]["ended"]
    states = sorted(r[0] for r in conn.execute("SELECT state FROM booking_bookings"))
    assert states == ["expired", "failed"]
    world.clock.advance(days=8)
    assert service.sweep()["deleted"] == 2
    assert conn.execute("SELECT COUNT(*) FROM booking_bookings").fetchone()[0] == 0


async def test_reminders(world, conn, page):
    _, view = await book()
    key = f"booking:{view['id']}:0:60"
    timer = check_wire("Timer", world.timers.as_wire(key))
    check_wire("BookingReminderPayload", timer["payload"])
    assert world.timers.timers[key]["due_at"] == parse_iso(THU_0900) - timedelta(hours=1)
    world.mailer.sent.clear()
    await service.handle_reminder(timer)
    reminder = world.mailer.last("guest.reminder")
    assert reminder.to == "bo@guest.example" and token_of(view) in reminder.text

    # Moved: the old timer is stale and sends nothing; the new one does.
    await service.reschedule(token_of(view), {"start": THU_1100}, ip=IP)
    world.mailer.sent.clear()
    await service.handle_reminder(timer)
    assert world.mailer.sent == []

    # Failing to send raises, so the queue retries; the retry sends it.
    moved = world.timers.as_wire(f"booking:{view['id']}:1:60")
    world.mailer.ok = False
    with pytest.raises(RuntimeError):
        await service.handle_reminder(moved)
    world.mailer.ok = True
    await service.handle_reminder(moved)
    assert world.mailer.kinds() == ["guest.reminder"]
    await service.handle_reminder({**moved, "owner": "someone-else"})
    await service.cancel_by_guest(token_of(view), {}, ip=IP)
    world.mailer.sent.clear()
    await service.handle_reminder(world.timers.as_wire(f"booking:{view['id']}:1:60"))
    await service.handle_reminder({"payload": {"bookingId": "bk_missing"}})
    await service.handle_reminder({"payload": None})
    assert world.mailer.sent == []


async def test_a_reminder_goes_out_once_even_if_the_queue_runs_it_again(world, page):
    _, view = await book()
    timer = world.timers.as_wire(f"booking:{view['id']}:0:60")
    world.clock.now = parse_iso(THU_0900) - timedelta(hours=1)
    world.mailer.sent.clear()
    await service.handle_reminder(timer)
    await service.handle_reminder(timer)  # a restart put it back in the queue
    assert world.mailer.kinds() == ["guest.reminder"]
    assert "in 1 hour" in world.mailer.last("guest.reminder").subject


async def test_late_reminders_say_how_soon_the_meeting_really_is(world, page):
    _, view = await book()
    day, hour = (world.timers.as_wire(f"booking:{view['id']}:0:{minutes}") for minutes in (1440, 60))
    world.mailer.sent.clear()
    world.clock.now = parse_iso(THU_0900) - timedelta(hours=24)
    await service.handle_reminder(day)
    assert "in 24 hours" in world.mailer.last("guest.reminder").subject
    world.clock.now = parse_iso(THU_0900) - timedelta(minutes=40)  # retried for a while
    await service.handle_reminder(hour)
    assert "in 40 minutes" in world.mailer.last("guest.reminder").subject
    assert world.mailer.kinds() == ["guest.reminder", "guest.reminder"]


async def test_a_day_before_reminder_run_hours_late_gives_way_to_the_hour_before(world, page):
    _, view = await book()
    day, hour = (world.timers.as_wire(f"booking:{view['id']}:0:{minutes}") for minutes in (1440, 60))
    world.mailer.sent.clear()
    world.clock.now = parse_iso(THU_0900) - timedelta(hours=3)  # the queue was paused
    await service.handle_reminder(day)
    assert world.mailer.sent == []
    world.clock.now = parse_iso(THU_0900) - timedelta(hours=1)
    await service.handle_reminder(hour)
    await service.handle_reminder(day)  # once a closer one went out, this one never does
    assert world.mailer.kinds() == ["guest.reminder"]


def test_older_bookings_tables_get_the_reminder_columns(tmp_path):
    import sqlite3

    from aird.next.booking import db

    conn = sqlite3.connect(tmp_path / "old.db")
    old = db.SCHEMA.replace("    reminded_sequence INTEGER,\n    reminded_minutes INTEGER,\n", "")
    assert old != db.SCHEMA
    conn.executescript(old)
    db.ensure_schema(conn)
    db.ensure_schema(conn)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(booking_bookings)")}
    assert {"reminded_sequence", "reminded_minutes"} <= columns


async def test_no_reminder_too_close_to_the_meeting(world, page):
    world.clock.now = parse_iso(THU_0900) - timedelta(minutes=62)
    _, view = await book()
    assert sorted(world.timers.timers) == []  # 60 minutes before is under five minutes away
    world.clock.now = parse_iso(THU_0900) - timedelta(hours=2)
    _, later = await book(THU_1100, email="cy@guest.example")
    assert sorted(world.timers.timers) == [f"booking:{later['id']}:0:60"]
