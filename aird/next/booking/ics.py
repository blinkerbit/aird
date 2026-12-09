"""iCalendar (RFC 5545) for booking emails and the guest's "add to calendar" file.

Text values are escaped, parameter values are quoted with quotes removed, and
every line is folded at 75 octets, so nothing a guest or host types can start a
new property or component.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from aird.next.booking.model import multi_line, one_line
from aird.next.booking.timeutil import UTC, now_utc

PRODID = "-//Aird//Booking//EN"


@dataclass(frozen=True)
class Invite:
    uid: str
    sequence: int
    start: datetime
    end: datetime
    title: str
    description: str
    location: str
    url: str
    organizer_name: str
    organizer_email: str
    guest_name: str
    guest_email: str
    cancelled: bool = False


def escape_text(value: str) -> str:
    text = value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
    return text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")


def param(value: str) -> str:
    """A quoted parameter value (CN=...): no quotes, no control characters."""
    return '"' + one_line(value, 200).replace('"', "") + '"'


def fold(line: str) -> str:
    """Fold one content line at 75 octets without splitting a UTF-8 character."""
    out: list[str] = []
    current = b""
    limit = 75
    for ch in line:
        encoded = ch.encode("utf-8")
        if len(current) + len(encoded) > limit:
            out.append(current.decode("utf-8"))
            current = b" "
            limit = 75
        current += encoded
    out.append(current.decode("utf-8"))
    return "\r\n".join(out)


def _stamp(value: datetime) -> str:
    return value.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def _mailto(address: str) -> str:
    # Addresses are checked by model.email_address; this only keeps the line whole.
    return "mailto:" + one_line(address, 254).replace('"', "").replace(";", "").replace(",", "")


def render(invite: Invite, method: str) -> str:
    """A VCALENDAR with one VEVENT; *method* is REQUEST or CANCEL."""
    if method not in ("REQUEST", "CANCEL", "PUBLISH"):
        raise ValueError(method)
    lines = [
        "BEGIN:VCALENDAR",
        f"PRODID:{PRODID}",
        "VERSION:2.0",
        "CALSCALE:GREGORIAN",
        f"METHOD:{method}",
        "BEGIN:VEVENT",
        f"UID:{escape_text(one_line(invite.uid, 200))}",
        f"SEQUENCE:{int(invite.sequence)}",
        f"DTSTAMP:{_stamp(now_utc())}",
        f"DTSTART:{_stamp(invite.start)}",
        f"DTEND:{_stamp(invite.end)}",
        f"SUMMARY:{escape_text(one_line(invite.title, 200))}",
    ]
    if invite.description:
        lines.append(f"DESCRIPTION:{escape_text(multi_line(invite.description, 4000))}")
    if invite.location:
        lines.append(f"LOCATION:{escape_text(one_line(invite.location, 500))}")
    if invite.url:
        lines.append(f"URL:{one_line(invite.url, 2000)}")
    lines.append(
        f"ORGANIZER;CN={param(invite.organizer_name)}:{_mailto(invite.organizer_email)}"
    )
    if method != "PUBLISH":  # RFC 5546: a published event lists no attendees
        lines.append(
            "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE;"
            f"CN={param(invite.guest_name)}:{_mailto(invite.guest_email)}"
        )
    if method == "CANCEL" or invite.cancelled:
        lines.append("STATUS:CANCELLED")
    else:
        lines.extend(["STATUS:CONFIRMED", "TRANSP:OPAQUE"])
    lines.extend(["END:VEVENT", "END:VCALENDAR"])
    return "\r\n".join(fold(line) for line in lines) + "\r\n"
