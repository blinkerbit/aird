"""A time poll's chosen slot as an event in the organizer's calendar, inviting the voters who picked it.

docs/planner-api.md §9 ``POST /api/next/polls/<id>/event``. The event is made
as the organizer through booking's :class:`~aird.next.booking.hostcal.StalwartHostCalendar`
(their hidden Aird app password, the staging guard), with the voters as
participants (when nobody picked the slot, the people the poll was for: see
:func:`aird.next.polls.planner.event_plan`). Unlike a booking, Stalwart sends the invitations
(``sendSchedulingMessages: true``), as scheduled meetings do
(``aird/plugins/meet/calendar_link.py``): these are Aird people's own
mailboxes, and each can accept it in their calendar.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any

from aird.next.booking.hostcal import EventRef, EventSpec, HostCalendarError, StalwartHostCalendar, event_body

__all__ = ["HostCalendarError", "PollEventCalendar", "PollEventSpec", "calendar"]


@dataclass(frozen=True)
class PollEventSpec(EventSpec):
    #: Aird usernames to invite (each by their mailbox address; people without one are left out).
    guests: tuple[str, ...] = ()


class PollEventCalendar(StalwartHostCalendar):
    """:class:`StalwartHostCalendar` whose ``create_event`` invites several Aird people."""

    def poll_body(self, spec: PollEventSpec, calendar_id: str, zone: str | None) -> dict[str, Any]:
        body = event_body(replace(spec, host_time_zone=spec.host_time_zone or zone or "Etc/UTC"), calendar_id)
        people: dict[str, Any] = {
            "host": {
                "@type": "Participant",
                "name": spec.host_name,
                "email": spec.host_email,
                "sendTo": {"imip": f"mailto:{spec.host_email}"},
                "roles": {"owner": True, "attendee": True, "chair": True},
                "participationStatus": "accepted",
            }
        }
        seen = {spec.host_email.casefold()}
        for n, name in enumerate(spec.guests):
            address = self._jmap.address(name)
            if not address or address.casefold() in seen:
                continue
            seen.add(address.casefold())
            people[f"g{n}"] = {
                "@type": "Participant",
                "name": name,
                "email": address,
                "sendTo": {"imip": f"mailto:{address}"},
                "roles": {"attendee": True},
                "participationStatus": "needs-action",
                "expectReply": True,
            }
        body["participants"] = people
        return body

    def create_event_sync(self, host: str, spec: EventSpec) -> EventRef:
        if not isinstance(spec, PollEventSpec):
            return super().create_event_sync(host, spec)

        def work(session: Any) -> EventRef:
            body = self.poll_body(spec, spec.calendar_id or session.default_calendar, session.calendar_zone)
            got = self._jmap.request(
                session,
                [(
                    "CalendarEvent/set",
                    {
                        "accountId": session.account_id,
                        "sendSchedulingMessages": len(body["participants"]) > 1,
                        "create": {"poll": body},
                    },
                    "s",
                )],
            )
            result = got.get("CalendarEvent/set") or {}
            created = (result.get("created") or {}).get("poll") or {}
            if not created.get("id"):
                problem = (result.get("notCreated") or {}).get("poll") or {}
                raise HostCalendarError("rejected", str(problem.get("description") or problem.get("type") or "event not created"))
            return EventRef(str(created["id"]), session.account_id)

        try:
            return self._jmap.run(host, work)
        finally:
            self._busy.changed(host)


_calendar: PollEventCalendar | None = None


def calendar() -> PollEventCalendar:
    """The process's one calendar client (its own small thread pool)."""
    global _calendar
    if _calendar is None:
        _calendar = PollEventCalendar()
    return _calendar
