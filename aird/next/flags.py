"""Feature flags for the new web app.

All of them default to off in ``aird.constants.FEATURE_FLAGS``, except those in
:data:`DEFAULT_ON`, which this module adds there turned on (unless config or the
database already set them). They can be changed at run time like any other flag
(database overrides apply within a few seconds), so code must check them on
every request or job run, never once at start-up.
"""

from __future__ import annotations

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
REFERENCES = "references"
AUTO_TAGS = "auto_tags"
E2EE = "e2ee"
PLANNER = "planner"

DESCRIPTIONS: dict[str, str] = {
    MAIL_CLIENT: "The Mail section (plugin 'mail').",
    CALENDAR: "The Calendar section (plugin 'calendar').",
    CONTACTS: "The Contacts section (plugin 'contacts').",
    BOOKING: "Booking pages and the public booking API (plugin 'booking').",
    MAIL_GATEWAY: "The JMAP gateway /api/mail/jmap and its upload and download routes.",
    MAIL_LIVE: "Worker-0 bridge from Stalwart's event stream to live updates and new-mail alerts.",
    NEXT_TIMERS: "The timer queue: snooze, send later, follow-ups, booking reminders, feed refresh.",
    IMAGE_PROXY: "The proxy for remote images in mail (/api/mail/img).",
    CALENDAR_FREEBUSY: "When Aird people are busy, for scheduling (/api/calendar/freebusy): busy blocks only, no event details.",
    CALENDAR_FEEDS: "Subscribe to ICS feeds and import calendars from a URL. Needs next_timers.",
    AUTO_TAGS: "Automatic tags: the past-items job that tags older chat and mail attachments and files by type.",
    REFERENCES: "References everywhere (@ @@ # $$ %% // >> !! ~/): chips, peeks, /r/ links, mentions, shared copies, access requests.",
    E2EE: "End-to-end encryption: /api/keys/*, Encrypted storage links (/v/) and every section's sealed fields (docs/e2ee-plan.md).",
    PLANNER: "The Planner space: task fields, My tasks, calendar to-dos, poll kinds, digests (docs/planner-api.md). Shown only to the people in server config planner_preview while that list is set.",
}

ALL: tuple[str, ...] = tuple(DESCRIPTIONS)
#: Flags that start on.
DEFAULT_ON: frozenset[str] = frozenset({REFERENCES, AUTO_TAGS})


def _register_defaults() -> None:
    import aird.constants as constants

    for name in DEFAULT_ON:
        constants.FEATURE_FLAGS.setdefault(name, True)
    # Flags with no entry in aird.constants start off, like every other new flag.
    constants.FEATURE_FLAGS.setdefault(E2EE, False)
    constants.FEATURE_FLAGS.setdefault(PLANNER, False)


_register_defaults()


def enabled(name: str) -> bool:
    """Whether flag *name* is on right now. Unknown flags are off."""
    from aird.utils.util import is_feature_enabled

    return bool(is_feature_enabled(name, name in DEFAULT_ON))
