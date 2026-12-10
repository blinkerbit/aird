"""Feature flags for the new web app.

All of them default to off in ``aird.constants.FEATURE_FLAGS`` and can be
changed at run time like any other flag (database overrides apply within a few
seconds), so code must check them on every request or job run, never once at
start-up.
"""

from __future__ import annotations

NEXT_SHELL = "next_shell"
MAIL_CLIENT = "mail_client"
CALENDAR = "calendar"
CONTACTS = "contacts"
BOOKING = "booking"
MAIL_GATEWAY = "mail_gateway"
MAIL_LIVE = "mail_live"
NEXT_TIMERS = "next_timers"
IMAGE_PROXY = "image_proxy"
CALENDAR_FREEBUSY = "calendar_freebusy"
CALENDAR_FEEDS = "calendar_feeds"

DESCRIPTIONS: dict[str, str] = {
    NEXT_SHELL: "Serve the new web app to people whose per-section switch (ui_next) is on.",
    MAIL_CLIENT: "The Mail section (plugin 'mail').",
    CALENDAR: "The Calendar section (plugin 'calendar').",
    CONTACTS: "The Contacts section (plugin 'contacts').",
    BOOKING: "Booking pages and the public booking API (plugin 'booking').",
    MAIL_GATEWAY: "The JMAP gateway /api/mail/jmap and its upload and download routes.",
    MAIL_LIVE: "Worker-0 bridge from Stalwart's event stream to live updates and new-mail alerts.",
    NEXT_TIMERS: "The timer queue: snooze, send later, follow-ups, booking reminders, feed refresh.",
    IMAGE_PROXY: "The proxy for remote images in mail (/api/mail/img).",
    CALENDAR_FREEBUSY: "When Aird people are busy, for scheduling (/api/calendar/freebusy): busy blocks only, no event details.",
    CALENDAR_FEEDS: "Calendar subscriptions to outside ICS feeds, refreshed by the timer queue (/api/calendar/feeds).",
}

#: Short names for the admin page (admin.html, "New web app").
LABELS: dict[str, str] = {
    NEXT_SHELL: "New web app pages",
    MAIL_CLIENT: "Mail",
    CALENDAR: "Calendar",
    CONTACTS: "Contacts",
    BOOKING: "Booking pages",
    MAIL_GATEWAY: "Mail gateway (JMAP)",
    MAIL_LIVE: "Live mail updates",
    NEXT_TIMERS: "Timer queue",
    IMAGE_PROXY: "Mail image proxy",
    CALENDAR_FREEBUSY: "Busy times of people in Aird",
    CALENDAR_FEEDS: "Calendar feed subscriptions",
}

ALL: tuple[str, ...] = tuple(DESCRIPTIONS)


def enabled(name: str) -> bool:
    """Whether flag *name* is on right now. Unknown flags are off."""
    from aird.utils.util import is_feature_enabled

    return bool(is_feature_enabled(name, False))
