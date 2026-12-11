"""Aird-branded booking emails, and how they are sent.

Sending works like Aird's other system mail (``aird.mail.send.send_system``):
SMTP submission to Stalwart with the system sender from ``smtp_settings()``.
Booking builds its own message because invites need ``METHOD:CANCEL`` as well as
``REQUEST``, and a ``text/calendar`` part that calendar apps act on.

Header safety: the subject and the sender's display name are built from fixed
wording plus values passed through :func:`aird.next.booking.model.one_line`
(no line breaks or control characters), recipients are addresses checked by
``model.email_address`` with no display name, and the message uses
``email.policy.default``, which refuses a header containing a line break. Text a
guest typed is never put in an email sent to the guest's address, so a booking
form cannot be used to send someone else a message.

Mail to addresses outside Aird's own domain counts against Aird's daily email
budget (``aird.email.budget``) and booking's own per-address limit.
"""

from __future__ import annotations

import asyncio
import html
import logging
import smtplib
import sqlite3
from collections.abc import Callable
from concurrent.futures import Executor
from dataclasses import dataclass, field
from datetime import datetime
from email.headerregistry import Address
from email.message import EmailMessage
from email.policy import default as default_policy
from typing import Any, Protocol
from zoneinfo import ZoneInfo

from aird.next.booking import db, limits
from aird.next.booking.model import one_line

logger = logging.getLogger(__name__)

BRAND = "Aird"


@dataclass(frozen=True)
class Outgoing:
    kind: str
    to: str
    subject: str
    text: str
    html: str
    ics: str | None = None
    ics_method: str | None = None
    reply_to: str | None = None
    from_name: str = BRAND
    #: Reminders are not counted against booking's per-address limit.
    counted: bool = True


class Mailer(Protocol):
    async def send(self, mail: Outgoing) -> bool: ...


# --- wording ----------------------------------------------------------------------


@dataclass(frozen=True)
class Details:
    """What every booking email talks about."""

    title: str
    host_name: str
    host_email: str
    guest_name: str
    guest_email: str
    start: datetime
    end: datetime
    guest_zone: str
    host_zone: str
    location_kind: str
    location_text: str
    join_url: str = ""
    manage_url: str = ""
    answers: list[dict[str, str]] = field(default_factory=list)
    guest_phone: str = ""
    page_url: str = ""


def when(start: datetime, end: datetime, zone_name: str) -> str:
    """``Tue 15 Dec 2026, 10:00–10:30 (Asia/Kolkata)``."""
    tz = ZoneInfo(zone_name)
    local_start, local_end = start.astimezone(tz), end.astimezone(tz)
    day = local_start.strftime("%a %d %b %Y").replace(" 0", " ")
    span = f"{local_start:%H:%M}–{local_end:%H:%M}"
    if local_end.date() != local_start.date():
        span = f"{local_start:%H:%M}–{local_end:%a %H:%M}"
    return f"{day}, {span} ({zone_name})"


def where(details: Details) -> str:
    """Where the meeting happens, in words."""
    if details.location_kind == "meet":
        return f"Aird Meet: {details.join_url}" if details.join_url else "Aird Meet (the host will share the link)"
    if details.location_kind == "phone":
        if details.location_text:
            return f"Phone: call {details.location_text}"
        return "Phone: the host will call you"
    if details.location_kind == "in_person":
        return f"In person: {details.location_text}"
    return details.location_text


def _subject(*parts: str) -> str:
    return one_line(" ".join(part for part in parts if part), 180)


def _html(heading: str, lines: list[tuple[str, str]], buttons: list[tuple[str, str]], foot: str) -> str:
    esc = html.escape
    rows = "".join(
        f'<tr><td style="padding:4px 12px 4px 0;color:#555;vertical-align:top">{esc(label)}</td>'
        f'<td style="padding:4px 0;white-space:pre-wrap">{esc(value)}</td></tr>'
        for label, value in lines
        if value
    )
    links = "".join(
        f'<a href="{esc(url, quote=True)}" style="display:inline-block;margin:0 8px 8px 0;padding:10px 16px;'
        f'background:#4f46e5;color:#fff;border-radius:6px;text-decoration:none">{esc(label)}</a>'
        for label, url in buttons
        if url
    )
    return (
        '<!doctype html><html><body style="margin:0;padding:24px;background:#f5f5f7;'
        'font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111">'
        '<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;padding:24px">'
        f'<div style="font-weight:700;font-size:18px;color:#4f46e5;margin-bottom:16px">{BRAND}</div>'
        f'<h1 style="font-size:20px;margin:0 0 16px">{esc(heading)}</h1>'
        f'<table style="border-collapse:collapse;margin-bottom:16px">{rows}</table>'
        f"<div>{links}</div>"
        f'<p style="color:#777;font-size:12px;margin-top:24px">{esc(foot)}</p>'
        "</div></body></html>"
    )


def _text(heading: str, lines: list[tuple[str, str]], buttons: list[tuple[str, str]], foot: str) -> str:
    body = [heading, ""]
    body.extend(f"{label}: {value}" for label, value in lines if value)
    body.append("")
    body.extend(f"{label}: {url}" for label, url in buttons if url)
    body.extend(["", foot, ""])
    return "\n".join(body)


GUEST_FOOT = (
    "You are getting this email because this address was used to book a meeting through Aird. "
    "If that was not you, use the cancel link above."
)
HOST_FOOT = "Sent by Aird because someone booked time on your booking page."


def _guest_lines(details: Details) -> list[tuple[str, str]]:
    return [
        ("What", details.title),
        ("When", when(details.start, details.end, details.guest_zone)),
        ("With", details.host_name),
        ("Where", where(details)),
    ]


def _host_lines(details: Details) -> list[tuple[str, str]]:
    lines = [
        ("What", details.title),
        ("When", when(details.start, details.end, details.host_zone)),
        ("Guest", f"{details.guest_name} <{details.guest_email}>"),
        ("Guest's time zone", details.guest_zone),
        ("Where", where(details)),
    ]
    if details.guest_phone:
        lines.append(("Guest's phone", details.guest_phone))
    lines.extend((answer["label"], answer["value"]) for answer in details.answers)
    return lines


def _guest_buttons(details: Details) -> list[tuple[str, str]]:
    return [
        ("Join with Aird Meet", details.join_url),
        ("Reschedule or cancel", details.manage_url),
    ]


def _guest_mail(
    kind: str,
    details: Details,
    subject: str,
    heading: str,
    ics: str | None,
    method: str | None,
    *,
    lines: list[tuple[str, str]] | None = None,
    buttons: list[tuple[str, str]] | None = None,
) -> Outgoing:
    lines = lines if lines is not None else _guest_lines(details)
    if buttons is None:
        buttons = _guest_buttons(details) if kind != "guest.cancelled" else [("Book another time", details.page_url)]
    return Outgoing(
        kind=kind,
        to=details.guest_email,
        subject=subject,
        text=_text(heading, lines, buttons, GUEST_FOOT),
        html=_html(heading, lines, buttons, GUEST_FOOT),
        ics=ics,
        ics_method=method,
        reply_to=details.host_email or None,
        from_name=f"{details.host_name} via {BRAND}",
    )


def _host_mail(kind: str, details: Details, subject: str, heading: str, manage_url: str) -> Outgoing:
    lines = _host_lines(details)
    buttons = [("Open in Aird", manage_url), ("Join with Aird Meet", details.join_url)]
    return Outgoing(
        kind=kind,
        to=details.host_email,
        subject=subject,
        text=_text(heading, lines, buttons, HOST_FOOT),
        html=_html(heading, lines, buttons, HOST_FOOT),
        reply_to=details.guest_email,
        from_name=BRAND,
    )


def guest_booked(details: Details, ics: str) -> Outgoing:
    subject = _subject("Confirmed:", details.title, "with", details.host_name, "on", when(details.start, details.end, details.guest_zone))
    return _guest_mail("guest.booked", details, subject, "Your meeting is booked", ics, "REQUEST")


def guest_rescheduled(details: Details, ics: str) -> Outgoing:
    subject = _subject("Updated:", details.title, "with", details.host_name, "is now", when(details.start, details.end, details.guest_zone))
    return _guest_mail("guest.rescheduled", details, subject, "Your meeting has a new time", ics, "REQUEST")


def guest_cancelled(details: Details, ics: str, by_host: bool) -> Outgoing:
    subject = _subject("Cancelled:", details.title, "with", details.host_name, "on", when(details.start, details.end, details.guest_zone))
    heading = f"{details.host_name} cancelled this meeting" if by_host else "Your meeting is cancelled"
    return _guest_mail("guest.cancelled", details, subject, heading, ics, "CANCEL")


def guest_requested(details: Details) -> Outgoing:
    """Approve first: the request is in, and the time is held until the host answers."""
    subject = _subject("Requested:", details.title, "with", details.host_name, "on", when(details.start, details.end, details.guest_zone))
    lines = _guest_lines(details) + [("Status", f"Waiting for {details.host_name} to approve")]
    buttons = [("Cancel your request", details.manage_url)]
    return _guest_mail(
        "guest.requested", details, subject, f"{details.host_name} will approve or decline your request", None, None,
        lines=lines, buttons=buttons,
    )


def guest_approved(details: Details, ics: str) -> Outgoing:
    subject = _subject("Approved:", details.title, "with", details.host_name, "on", when(details.start, details.end, details.guest_zone))
    return _guest_mail("guest.approved", details, subject, f"{details.host_name} approved your meeting", ics, "REQUEST")


def guest_declined(details: Details, reason: str = "") -> Outgoing:
    """The host declined the request; *reason* is the host's own note (never text the guest typed)."""
    subject = _subject("Declined:", details.title, "with", details.host_name, "on", when(details.start, details.end, details.guest_zone))
    lines = _guest_lines(details)
    if reason:
        lines.append((f"Note from {details.host_name}", reason))
    buttons = [("Book another time", details.page_url)]
    return _guest_mail(
        "guest.declined", details, subject, f"{details.host_name} declined your request", None, None,
        lines=lines, buttons=buttons,
    )


def how_soon(minutes_left: int) -> str:
    """How far off a meeting *minutes_left* minutes away is, in words."""
    rounded = max(5, 5 * round(minutes_left / 5))
    if 55 <= rounded <= 65:
        return "in 1 hour"
    if rounded < 120:
        return f"in {rounded} minutes"
    if minutes_left < 48 * 60:
        return f"in {round(minutes_left / 60)} hours"
    return f"in {round(minutes_left / 1440)} days"


def guest_reminder(details: Details, minutes_left: int) -> Outgoing:
    """A reminder sent *minutes_left* minutes before the meeting (the queue may run it late)."""
    soon = how_soon(minutes_left)
    subject = _subject("Reminder:", details.title, "with", details.host_name, soon)
    mail = _guest_mail("guest.reminder", details, subject, f"Your meeting is {soon}", None, None)
    return Outgoing(**{**mail.__dict__, "counted": False})


def guest_confirm_request(details: Details, confirm_url: str, minutes: int) -> Outgoing:
    heading = "Confirm your booking"
    lines = _guest_lines(details)
    lines.append(("Held for", f"{minutes} minutes"))
    buttons = [("Confirm booking", confirm_url)]
    foot = (
        "Someone asked to book this meeting with this email address. Nothing is booked until you confirm; "
        "if it was not you, ignore this email."
    )
    return Outgoing(
        kind="guest.confirm",
        to=details.guest_email,
        subject=_subject("Confirm your meeting with", details.host_name),
        text=_text(heading, lines, buttons, foot),
        html=_html(heading, lines, buttons, foot),
        from_name=f"{details.host_name} via {BRAND}",
    )


def host_booked(details: Details, manage_url: str) -> Outgoing:
    subject = _subject("New booking:", details.guest_name, "–", details.title, "on", when(details.start, details.end, details.host_zone))
    return _host_mail("host.booked", details, subject, f"{details.guest_name} booked time with you", manage_url)


def host_requested(details: Details, manage_url: str) -> Outgoing:
    """Approve first: a guest asked for a time; it is held until the host approves or declines."""
    subject = _subject("Approval needed:", details.guest_name, "–", details.title, "on", when(details.start, details.end, details.host_zone))
    heading = f"{details.guest_name} asked to book time with you"
    lines = _host_lines(details) + [("Status", "Held for you until you approve or decline")]
    buttons = [("Approve or decline in Aird", manage_url)]
    return Outgoing(
        kind="host.requested",
        to=details.host_email,
        subject=subject,
        text=_text(heading, lines, buttons, HOST_FOOT),
        html=_html(heading, lines, buttons, HOST_FOOT),
        reply_to=details.guest_email,
        from_name=BRAND,
    )


def host_rescheduled(details: Details, manage_url: str, by_host: bool = False) -> Outgoing:
    subject = _subject("Rescheduled:", details.guest_name, "–", details.title, "now", when(details.start, details.end, details.host_zone))
    heading = "You moved this meeting" if by_host else f"{details.guest_name} moved their meeting"
    return _host_mail("host.rescheduled", details, subject, heading, manage_url)


def host_cancelled(details: Details, manage_url: str, by_host: bool, reason: str = "") -> Outgoing:
    subject = _subject("Cancelled:", details.guest_name, "–", details.title, "on", when(details.start, details.end, details.host_zone))
    heading = "You cancelled this meeting" if by_host else f"{details.guest_name} cancelled their meeting"
    mail = _host_mail("host.cancelled", details, subject, heading, manage_url)
    if reason:
        lines = _host_lines(details) + [("Reason", reason)]
        buttons = [("Open in Aird", manage_url)]
        mail = Outgoing(
            **{**mail.__dict__, "text": _text(heading, lines, buttons, HOST_FOOT), "html": _html(heading, lines, buttons, HOST_FOOT)}
        )
    return mail


# --- sending ------------------------------------------------------------------------


def build_message(mail: Outgoing, sender: str) -> EmailMessage:
    message = EmailMessage(policy=default_policy)
    message["From"] = Address(display_name=one_line(mail.from_name, 80), addr_spec=sender)
    message["To"] = mail.to
    message["Subject"] = one_line(mail.subject, 200)
    if mail.reply_to:
        message["Reply-To"] = mail.reply_to
    message["Auto-Submitted"] = "auto-generated"
    message.set_content(mail.text)
    message.add_alternative(mail.html, subtype="html")
    if mail.ics and mail.ics_method:
        # Calendar apps act on the text/calendar alternative; the attachment is for everyone else.
        message.add_alternative(mail.ics, subtype="calendar", params={"method": mail.ics_method})
        message.make_mixed()
        message.add_attachment(
            mail.ics.encode("utf-8"),
            maintype="application",
            subtype="ics",
            filename="invite.ics",
        )
    return message


def _internal(address: str) -> bool:
    from aird.mail.settings import mail_domain

    return address.rsplit("@", 1)[-1].lower() == mail_domain()


class SmtpMailer:
    """Sends through Stalwart submission like ``send_system``, off the IO loop."""

    def __init__(
        self,
        executor: Executor | None = None,
        *,
        settings: Callable[[], dict[str, Any] | None] | None = None,
        charge: Callable[[sqlite3.Connection, str], bool] | None = None,
    ) -> None:
        self._executor = executor
        self._settings = settings
        self._charge = charge

    def _smtp_settings(self) -> dict[str, Any] | None:
        if self._settings is not None:
            return self._settings()
        from aird.mail.settings import smtp_settings

        return smtp_settings()

    def _charge_budget(self, conn: sqlite3.Connection, address: str) -> bool:
        if self._charge is not None:
            return self._charge(conn, address)
        from aird.email.budget import BudgetError, charge

        try:
            return charge(conn, address)
        except BudgetError:
            return False

    def _allowed(self, mail: Outgoing) -> bool:
        with db.session() as conn:
            if mail.counted and limits.consume(conn, limits.limits_for("mail_to", mail.to)) is not None:
                logger.info("booking email %s not sent: per-address limit", mail.kind)
                return False
            if not _internal(mail.to) and not self._charge_budget(conn, mail.to):
                logger.warning("booking email %s not sent: daily email budget is used up", mail.kind)
                return False
        return True

    def _submit(self, mail: Outgoing) -> bool:
        cfg = self._smtp_settings()
        if not cfg:
            logger.warning("booking email %s not sent: system mail is not configured", mail.kind)
            return False
        message = build_message(mail, cfg["sender"])
        try:
            if cfg["ssl"]:
                client: smtplib.SMTP = smtplib.SMTP_SSL(cfg["host"], cfg["port"], timeout=30)
            else:
                client = smtplib.SMTP(cfg["host"], cfg["port"], timeout=30)
            with client as smtp:
                smtp.ehlo("aird")
                if not cfg["ssl"]:
                    smtp.starttls()
                    smtp.ehlo("aird")
                smtp.login(cfg["user"], cfg["password"])
                smtp.send_message(message)
        except (OSError, smtplib.SMTPException):
            logger.warning("booking email %s was not accepted", mail.kind, exc_info=True)
            return False
        return True

    async def send(self, mail: Outgoing) -> bool:
        if not self._allowed(mail):
            return False
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._executor, self._submit, mail)

