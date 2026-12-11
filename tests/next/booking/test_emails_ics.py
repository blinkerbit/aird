"""Booking emails and invitations: wording, privacy, structure, and no header or property injection."""

from __future__ import annotations

import email
from datetime import datetime, timedelta
from email.policy import default as default_policy

import pytest

from aird.next.booking import emails, ics, limits
from aird.next.booking.timeutil import UTC

START = datetime(2026, 12, 10, 3, 30, tzinfo=UTC)  # Thu 09:00 in Kolkata, 03:30 in London


def details(**changes) -> emails.Details:
    base = dict(
        title="Intro call",
        host_name="Ana Rao",
        host_email="ana@aird.example",
        guest_name="Bo Guest",
        guest_email="bo@guest.example",
        start=START,
        end=START + timedelta(minutes=30),
        guest_zone="Europe/London",
        host_zone="Asia/Kolkata",
        location_kind="meet",
        location_text="",
        join_url="https://aird.example/meet/booked-0001",
        manage_url="https://aird.example/book/manage/bk_x.sig",
        answers=[{"id": "topic", "label": "Topic", "value": "Our secret merger"}],
        guest_phone="",
        page_url="https://aird.example/book/ana",
    )
    base.update(changes)
    return emails.Details(**base)


def invite(**changes) -> ics.Invite:
    base = dict(
        uid="bk_abc@aird.example",
        sequence=0,
        start=START,
        end=START + timedelta(minutes=30),
        title="Intro call with Ana Rao",
        description="Intro call with Ana Rao.\nJoin: https://aird.example/meet/booked-0001",
        location="Aird Meet: https://aird.example/meet/booked-0001",
        url="https://aird.example/meet/booked-0001",
        organizer_name="Ana Rao",
        organizer_email="ana@aird.example",
        guest_name="Bo Guest",
        guest_email="bo@guest.example",
    )
    base.update(changes)
    return ics.Invite(**base)


def parsed(mail: emails.Outgoing) -> email.message.EmailMessage:
    raw = emails.build_message(mail, "noreply@aird.example").as_bytes()
    return email.message_from_bytes(raw, policy=default_policy)


def test_when_is_in_the_readers_zone():
    assert emails.when(START, START + timedelta(minutes=30), "Asia/Kolkata") == "Thu 10 Dec 2026, 09:00–09:30 (Asia/Kolkata)"
    assert emails.when(START, START + timedelta(minutes=30), "Europe/London") == "Thu 10 Dec 2026, 03:30–04:00 (Europe/London)"
    late = datetime(2026, 12, 3, 18, 0, tzinfo=UTC)
    assert emails.when(late, late + timedelta(hours=1), "Asia/Kolkata") == "Thu 3 Dec 2026, 23:30–Fri 00:30 (Asia/Kolkata)"


def test_guest_email_shows_the_meeting_but_not_the_answers():
    mail = emails.guest_booked(details(), ics.render(invite(), "REQUEST"))
    assert mail.to == "bo@guest.example" and mail.reply_to == "ana@aird.example"
    assert mail.from_name == "Ana Rao via Aird"
    for body in (mail.text, mail.html):
        assert "Our secret merger" not in body
        assert "https://aird.example/book/manage/bk_x.sig" in body
        assert "https://aird.example/meet/booked-0001" in body
    assert "03:30–04:00 (Europe/London)" in mail.text and mail.subject.startswith("Confirmed: Intro call with Ana Rao")


def test_host_email_has_the_guests_answers_and_replies_go_to_the_guest():
    mail = emails.host_booked(details(guest_phone="+44 20 7946 0000"), "https://aird.example/booking?booking=bk_abc")
    assert mail.to == "ana@aird.example" and mail.reply_to == "bo@guest.example"
    assert "Topic: Our secret merger" in mail.text and "Guest's phone: +44 20 7946 0000" in mail.text
    assert "09:00–09:30 (Asia/Kolkata)" in mail.text
    assert "https://aird.example/booking?booking=bk_abc" in mail.text


@pytest.mark.parametrize(
    ("left", "words"),
    [
        (1440, "in 24 hours"), (1452, "in 24 hours"), (180, "in 3 hours"), (118, "in 2 hours"), (90, "in 90 minutes"),
        (68, "in 70 minutes"), (63, "in 1 hour"), (60, "in 1 hour"), (40, "in 40 minutes"), (3, "in 5 minutes"),
        (2880, "in 2 days"),
    ],
)
def test_a_reminder_says_how_soon_the_meeting_is(left, words):
    assert emails.how_soon(left) == words
    assert emails.guest_reminder(details(), left).subject.endswith(words)


def test_html_is_escaped():
    mail = emails.host_booked(details(guest_name='<script>alert(1)</script>', title='A "quoted" <b>title</b>'), "https://aird.example/x")
    assert "<script>" not in mail.html and "&lt;script&gt;" in mail.html
    assert "<b>title</b>" not in mail.html


def test_cancellation_and_reminder_wording():
    by_host = emails.guest_cancelled(details(), ics.render(invite(cancelled=True), "CANCEL"), by_host=True)
    assert by_host.ics_method == "CANCEL" and "Ana Rao cancelled this meeting" in by_host.text
    assert "https://aird.example/book/ana" in by_host.text  # book another time
    assert "manage" not in by_host.text
    reminder = emails.guest_reminder(details(), 60)
    assert reminder.counted is False and reminder.ics is None and "in 1 hour" in reminder.subject
    note = emails.host_cancelled(details(), "https://aird.example/x", by_host=False, reason="Sick")
    assert "Reason: Sick" in note.text and "Bo Guest cancelled their meeting" in note.text


def test_approve_first_wording():
    requested = emails.guest_requested(details())
    assert requested.ics is None and requested.subject.startswith("Requested: Intro call with Ana Rao")
    assert "Ana Rao will approve or decline your request" in requested.text
    assert "Cancel your request: https://aird.example/book/manage/bk_x.sig" in requested.text
    assert "Our secret merger" not in requested.text + requested.html  # never the guest's answers
    approved = emails.guest_approved(details(), ics.render(invite(), "REQUEST"))
    assert approved.ics_method == "REQUEST" and approved.subject.startswith("Approved:") and "Ana Rao approved your meeting" in approved.text
    declined = emails.guest_declined(details(), "Away that week")
    assert declined.ics is None and declined.subject.startswith("Declined:")
    assert "Note from Ana Rao: Away that week" in declined.text and "https://aird.example/book/ana" in declined.text
    assert "manage" not in declined.text
    host = emails.host_requested(details(), "https://aird.example/booking?booking=bk_abc")
    assert host.to == "ana@aird.example" and host.reply_to == "bo@guest.example" and host.subject.startswith("Approval needed: Bo Guest")
    assert "Approve or decline in Aird: https://aird.example/booking?booking=bk_abc" in host.text
    assert "Topic: Our secret merger" in host.text


def test_message_structure():
    message = parsed(emails.guest_booked(details(), ics.render(invite(), "REQUEST")))
    assert message["From"].addresses[0].display_name == "Ana Rao via Aird"
    assert message["From"].addresses[0].addr_spec == "noreply@aird.example"
    assert str(message["To"]) == "bo@guest.example" and str(message["Reply-To"]) == "ana@aird.example"
    assert message["Auto-Submitted"] == "auto-generated"
    types = [part.get_content_type() for part in message.walk()]
    assert {"text/plain", "text/html", "text/calendar", "application/ics"} <= set(types)
    calendar = next(part for part in message.walk() if part.get_content_type() == "text/calendar")
    assert calendar.get_param("method") == "REQUEST"
    attachment = next(part for part in message.walk() if part.get_content_type() == "application/ics")
    assert attachment.get_filename() == "invite.ics"


@pytest.mark.parametrize(
    "field",
    ["host_name", "title", "guest_name"],
)
def test_line_breaks_in_names_never_make_new_headers(field):
    evil = "Intro\r\nBcc: victim@example.com\r\nX-Evil: 1"
    for mail in (
        emails.guest_booked(details(**{field: evil}), ics.render(invite(), "REQUEST")),
        emails.host_booked(details(**{field: evil}), "https://aird.example/x"),
        emails.guest_confirm_request(details(**{field: evil}), "https://aird.example/book/confirm/x", 30),
        emails.guest_requested(details(**{field: evil})),
        emails.guest_approved(details(**{field: evil}), ics.render(invite(), "REQUEST")),
        emails.guest_declined(details(**{field: evil}), "No"),
        emails.host_requested(details(**{field: evil}), "https://aird.example/x"),
    ):
        message = parsed(mail)
        assert message.get_all("Bcc") is None and message.get_all("X-Evil") is None
        assert len(message.get_all("Subject")) == 1 and len(message.get_all("From")) == 1


def test_raw_line_breaks_in_addresses_are_refused_by_the_message_itself():
    mail = emails.guest_reminder(details(), 60)
    for bad in ("bo@guest.example\r\nBcc: victim@example.com", "bo@guest.example\nBcc: victim@example.com"):
        with pytest.raises(ValueError):
            emails.build_message(emails.Outgoing(**{**mail.__dict__, "to": bad}), "noreply@aird.example")


def test_ics_escaping_and_folding():
    assert ics.escape_text("a,b;c\\d\ne\r\nf\rg") == "a\\,b\\;c\\\\d\\ne\\nf\\ng"
    line = "DESCRIPTION:" + "é" * 100
    folded = ics.fold(line)
    parts = folded.split("\r\n")
    assert all(len(part.encode("utf-8")) <= 75 for part in parts)
    assert all(part.startswith(" ") for part in parts[1:])
    assert "".join([parts[0]] + [part[1:] for part in parts[1:]]) == line


def test_ics_request_publish_and_cancel():
    request = ics.render(invite(), "REQUEST")
    assert request.endswith("\r\n") and "\n" not in request.replace("\r\n", "")
    assert "METHOD:REQUEST" in request and "STATUS:CONFIRMED" in request
    unfolded = request.replace("\r\n ", "")
    assert 'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE;CN="Bo Guest":mailto:bo@guest.example' in unfolded
    assert "DTSTART:20261210T033000Z" in request and "DTEND:20261210T040000Z" in request
    published = ics.render(invite(), "PUBLISH")
    assert "ATTENDEE" not in published and "ORGANIZER" in published
    cancel = ics.render(invite(sequence=2), "CANCEL")
    assert "STATUS:CANCELLED" in cancel and "SEQUENCE:2" in cancel
    with pytest.raises(ValueError):
        ics.render(invite(), "ADD")


def test_ics_cannot_be_given_extra_properties():
    text = ics.render(
        invite(
            title="Intro\r\nATTENDEE:mailto:evil@example.com",
            guest_name='Bo"; ROLE=CHAIR:mailto:evil@example.com',
            description="line\r\nORGANIZER:mailto:evil@example.com",
            location="x\nRRULE:FREQ=DAILY",
        ),
        "REQUEST",
    )
    unfolded = text.replace("\r\n ", "")
    lines = unfolded.split("\r\n")
    assert not any(line.startswith(("ATTENDEE:", "RRULE", "ORGANIZER:")) for line in lines)
    assert sum(line.startswith("ATTENDEE") for line in lines) == 1
    assert sum(line.startswith("ORGANIZER") for line in lines) == 1
    attendee = next(line for line in lines if line.startswith("ATTENDEE"))
    assert attendee.endswith(":mailto:bo@guest.example") and attendee.count('"') == 2


class RecordingMailer(emails.SmtpMailer):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.submitted: list[emails.Outgoing] = []

    def _submit(self, mail):
        self.submitted.append(mail)
        return True


async def test_mailer_limits_mail_per_address_and_spends_the_budget(booking_db, monkeypatch):
    monkeypatch.setitem(limits.LIMITS, "mail_to", ((2, 3600),))
    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "aird.example")
    charged: list[str] = []

    def charge(conn, address):
        charged.append(address)
        return address != "broke@guest.example"

    mailer = RecordingMailer(charge=charge)
    booked = emails.guest_booked(details(), ics.render(invite(), "REQUEST"))
    assert await mailer.send(booked) and await mailer.send(booked)
    assert not await mailer.send(booked)  # third to the same address within the hour
    assert await mailer.send(emails.guest_reminder(details(), 60))  # reminders are not counted
    assert await mailer.send(emails.host_booked(details(), "https://aird.example/x"))  # own domain: no budget
    assert charged == ["bo@guest.example"] * 3
    assert not await mailer.send(emails.guest_booked(details(guest_email="broke@guest.example"), "x"))
    assert len(mailer.submitted) == 4


async def test_mailer_without_smtp_settings_sends_nothing(booking_db, monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "aird.example")
    mailer = emails.SmtpMailer(settings=lambda: None, charge=lambda conn, address: True)
    assert not await mailer.send(emails.host_booked(details(), "https://aird.example/x"))
