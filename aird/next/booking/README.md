# Booking (server side)

Calendly-style booking pages on top of each host's Stalwart calendar. Flag
`booking` (off by default), plugin `booking`. Owner: `booking-server`. The
guest and owner web apps belong to the Calendar session
(`web/src/public/booking/`, `web/src/apps/booking/`).

## API

Wire types are in `tests/next/booking/wire_booking.json` until they move into
`aird/next/contracts/wire.schema.json`. Errors are `ApiError`
(`{"error", "detail"?, "retryAfter"?}`). Every route answers
`404 {"error": "disabled"}` while the flag is off. Times are UTC
`YYYY-MM-DDTHH:MM:SSZ`, dates `YYYY-MM-DD`, zones IANA names.

### Owner (signed in, plugin `booking`; writes send `X-XSRFToken`)

| Method and path | Body | Reply |
| --- | --- | --- |
| `GET /api/book/my/pages` | | `BookingPageList` |
| `POST /api/book/my/pages` | `title`, `timeZone`, optional `slug` (default: from the username), `description`, `weekly` (default Mon–Fri 09:00–17:00), `exceptions`, `requireEmailConfirmation`, `active`, `calendarId` | 201 `BookingPage`, with one meeting type already in it: "30-minute meeting" (`30min`, Aird Meet, the type defaults) so the page is bookable at once; 409 `slug_taken` |
| `GET PATCH DELETE /api/book/my/pages/<id>` | PATCH: any page fields, optional `version` | `BookingPage`; 409 `version`; DELETE: `BookingDeleted`, 409 `open_bookings` |
| `GET PUT /api/book/my/pages/<id>/availability` | `timeZone`, `weekly`, `exceptions` (all three), optional `version` | `BookingAvailability` (with the page's `version`, which the next PUT sends); 409 `version` |
| `POST /api/book/my/pages/<id>/types` | `title`, optional `slug`, `description`, `durationMinutes` (30), `bufferBeforeMinutes`, `bufferAfterMinutes`, `minNoticeMinutes` (240), `horizonDays` (60), `slotStepMinutes`, `dailyCap`, `location` `{kind: meet\|phone\|in_person\|custom, detail}`, `questions`, `secret`, `requireApproval`, `active`, `position` | 201 `BookingType` |
| `PATCH DELETE /api/book/my/types/<id>` | PATCH: any type fields, optional `version` | `BookingType`; DELETE: `BookingDeleted`, 409 `open_bookings` |
| `GET /api/book/my/bookings?from=&to=&state=` | | `BookingList` (default: from a day ago, a year ahead; unconfirmed, requested, confirmed, cancelled and declined; `state` may list several, `cancelled,declined`) |
| `GET /api/book/my/bookings/<id>` | | `BookingHostView` |
| `POST /api/book/my/bookings/<id>/cancel` | optional `reason` | `BookingHostView` (a request is declined) |
| `POST /api/book/my/bookings/<id>/approve` | | `BookingHostView` (`confirmed`); 409 `not_requested`, `already_started`, `changed`; 503 `host_calendar_unavailable` (still requested) |
| `POST /api/book/my/bookings/<id>/decline` | optional `reason` (in the email to the guest) | `BookingHostView` (`declined`); 409 `not_requested`, `already_started` |

Validation errors are `400 bad_request` with `detail` `"<field>: <problem>"`.

### Guests (no sign-in)

Writes need `X-XSRFToken` equal to the `_xsrf` cookie, which the `/book/*`
page sets, and must come from this site (`Origin`, `Sec-Fetch-Site`).

| Method and path | Body | Reply |
| --- | --- | --- |
| `GET /api/book/pages/<page>` | | `BookingPublicPage` (active, listed types; privacy note) |
| `GET /api/book/pages/<page>/types/<type>` | | `BookingPublicType` (questions; `asksPhone` means the form needs `phone`) |
| `GET /api/book/pages/<page>/types/<type>/slots?from=&to=&tz=` | | `BookingSlots`, grouped by date in `tz`, at most 42 days |
| `POST /api/book/pages/<page>/types/<type>/bookings` | `BookingRequest`: `start`, `name`, `email`, `timeZone`, `answers` `{id: text}`, `phone`, `website` (hidden, keep empty) | 201 `BookingGuestView` (with `manageUrl`, `icsUrl`); 202 when the page wants email confirmation (`unconfirmed`, `holdExpiresAt`, link emailed), or when the type has `requireApproval` (`requested`, with `manageUrl`, no `icsUrl`) |
| `GET POST /api/book/confirm/<token>` | | `BookingGuestView`; POST confirms; 409 `hold_expired`, `slot_taken` |
| `GET /api/book/manage/<token>` | | `BookingGuestView` |
| `GET /api/book/manage/<token>/slots?from=&to=&tz=` | | `BookingSlots` (the booking's own time stays offered) |
| `POST /api/book/manage/<token>/reschedule` | `start`, optional `timeZone` | `BookingGuestView` |
| `POST /api/book/manage/<token>/cancel` | optional `reason` | `BookingGuestView` |
| `GET /api/book/manage/<token>/event.ics` | | `text/calendar` |

Booking and rescheduling answer 409 `not_offered`, `slot_taken`, `day_full`,
`not_active`, `already_started` or `changed`; 429 `rate_limited` with
`retryAfter` (detail `open_booking_limit` or `reschedule_limit` for those caps);
503 `unavailable` with `host_calendar_unavailable` or
`confirmation_email_not_sent`.

### Pages

`/book/<page>`, `/book/<page>/<type>`, `/book/manage/<token>` and
`/book/confirm/<token>` serve a small HTML page:
`<div id="app" data-section="booking" data-view="page|type|manage|confirm|missing" data-page=… data-type=…>`.
The token is only in the address (`location.pathname`), never in the HTML.
The page sends `Referrer-Policy: no-referrer` and `noindex`. Its script and
style tags come from `aird.next.core.assets.public_entry_tags(handler, "booking")`.

Hosts get live notifications `booking.new`, `booking.requested`,
`booking.rescheduled` and `booking.cancelled` (entity `booking.booking`), linking to
`/booking?booking=<id>`; `/booking` is the owner app.

## How it works

* A booking is held under SQLite's write lock (`BEGIN IMMEDIATE`), with a
  partial unique index on `(host, starts_at)` behind it, so forked workers never
  double-book a host. A reschedule holds the new time with a placeholder while
  the host's event moves.
* The host's calendar is read and written as the host (JMAP, the hidden "Aird"
  app password in `mailboxes`), off the IO loop, behind
  `aird.next.core.staging.stalwart_allowed()`. The event has the guest as a
  participant and is created with `sendSchedulingMessages: false`; Aird sends the
  emails itself.
* Free/busy is `aird.next.calendar.busy.busy_times`: the host's own events, read
  as the host and expanded by Aird. Floating and all-day events (a day off) are
  placed in their calendar's time zone, or the page's when the calendar has
  none (Stalwart would use UTC), declined meetings and cancelled or free
  instances leave the time open, and calendars marked `includeInAvailability:
  "none"` (ICS feeds) never block a slot. Slot listings may use a copy up to 15
  seconds old; the check before holding a time asks Stalwart for changes first,
  and so does the first read after Aird writes to the host's calendar.
* Meet rooms made for bookings carry `starts_at`/`ends_at` and stay valid until
  48 hours after the meeting (`aird/plugins/collab/meet_db.py`).
* Emails go out like Aird's system mail (`smtp_settings()`), with an `.ics`
  (REQUEST, CANCEL) and the manage link. Guests never get the answers they
  typed; hosts do. Reminders are timers of kind `booking.reminder` on the
  foundation's queue (flag `next_timers` must be on too), 24 hours and 1 hour
  before. The queue may run one late or twice, so a reminder says how far off
  the meeting really is, a very late one gives way to the next, and each goes
  out once.
* Approve first (`requireApproval` on a meeting type, like Calendly's
  "requires confirmation"): a booking becomes `requested` (after the guest's
  email confirmation, if the page wants one), holds its time and puts nothing
  in the host's calendar. The guest and host are emailed (`guest.requested`,
  `host.requested`) and the host notified. Approving makes the event, room,
  reminders and the `guest.approved` invite; declining frees the time and sends
  `guest.declined` with the host's note. A request still unanswered when its
  start passes expires like an unconfirmed hold. The guest may withdraw it.
* Time zones an old name names (`Asia/Calcutta`) are stored and sent under the
  current name (`timeutil.RENAMED_ZONES`, the web app's table too); rows saved
  before show the current name.
* `/book/...` addresses with nothing to book answer a 404 page with its words
  and style inline and no script.
* Limits per IP, page, guest address and recipient address
  (`limits.py`), at most 3 open bookings per guest with one host (10 overall),
  5 reschedules per booking, optional email confirmation (30-minute hold), a
  hidden form field, strict address checks and one-line headers.

## Tests

`scripts/pytest-next.sh tests/next/booking` (fakes for the calendar, mail,
timers and rooms; replies checked against the wire schema). The staging
end-to-end run is in `tests/next/booking/test_staging_e2e.py`.
