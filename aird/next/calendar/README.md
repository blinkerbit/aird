# Calendar server

The server side of Aird's calendars, on each person's Stalwart account, always
acting as that person (JMAP with their hidden "Aird" app password from
`mailboxes`, never the admin token, behind `aird.next.core.staging.stalwart_allowed()`).
Standard library only.

## Repeating events — `recurrence.py`

`instances(event, start, end, zone=)` gives the instances of a JSCalendar event
that overlap `[start, end)`. It covers `recurrenceRule` (Stalwart 1.2 stores
JSCalendar 2.0, one rule), RFC 8984 `recurrenceRules` / `excludedRecurrenceRules`,
every `by*` part, `count`, `until` and `firstDayOfWeek`, and `recurrenceOverrides`
(excluded, added and moved instances). It also handles time zones across
daylight saving, durations, and floating or all-day events (placed in *zone*).
The rules it follows are listed in the module docstring.

`tests/next/calendar/recurrence_cases.json` holds the shared cases: an event, a
zone and a range, and the instances expected. It is meant for the web app's
expander too, so both sides expand alike. It includes all 33 RFC 5545 examples,
checked against the RFC's published lists. Regenerate a case only after checking it by hand.

## Busy times — `busy.py`

`busy_times(person, start, end, zone=None, fresh=False)` (and `busy_times_async`)
returns `BusyTime(start, end, uid, tentative)`, read as *person*:

* Each worker keeps a trimmed copy of a person's events (no titles), loaded
  once and then kept current with `CalendarEvent/changes`. A copy is reused for
  15 seconds unless `fresh=True`, or `BusyReader.changed(person)` says Aird just
  wrote to that calendar. Events are read with `properties: null`, because
  Stalwart drops `recurrenceRule` when it is named.
* Not busy: status cancelled, `freeBusyStatus: "free"`, or declined/delegated
  by the person (any of their `ParticipantIdentity` addresses). Tentative: status
  tentative, or not answered yet.
* Calendars count as `includeInAvailability` says: `all`; `none` never;
  `attending` only the person's own events (no participants) and instances
  they accepted or answered tentatively, decided instance by instance. A
  calendar not looked up yet counts as `all`.
* Floating and all-day events take their calendar's `timeZone` (as Stalwart
  does), else *zone*, else the default calendar's, else UTC.

Booking's host free/busy and the free/busy endpoint below use it, through the
worker's one shared `busy.reader()`, so they always agree. Compared with Stalwart's own
`Principal/getAvailability` on staging, both agree on repeats (including series
from 2000 on), exclusions, moved instances, free, tentative, `none` calendars
and calendars with a time zone. Stalwart, though:

* places floating and all-day events in UTC on a calendar without a time zone
  (the default for a new account), where Aird uses the zone it is given;
* ignores RFC 8984's plural `recurrenceRules` (it keeps them but treats the event
  as a single one), where Aird expands them. Write `recurrenceRule`;
* lists declined meetings as `unavailable`.

See `tests/next/calendar/test_staging.py`.

## Free/busy for scheduling — `freebusy.py`

`GET /api/calendar/freebusy?people=<usernames or mailbox addresses, comma-separated, 1–20>&from=<UtcInstant>&to=<UtcInstant>`
(at most 42 days) → `FreeBusy`, flag `calendar_freebusy`, plugin `calendar`.
The user decided (2026-12-10) that Aird people may see each other's busy
times: blocks only, never titles, places, attendees or ids, in the reply or the
logs.

* Each entry is resolved to an Aird person: a username (exact, else the one
  matching case-insensitively), or the address of their own mailbox. They are
  read as themselves with `busy_times`, so the rules above apply.
* Someone who is not an active Aird person with the calendar plugin and a
  mailbox, and someone whose calendar cannot be read just now, both get
  `{"status": "unavailable", "busy": []}`, so the reply never says which.
* Blocks are clipped to the range, rounded outwards to whole seconds, merged
  when they overlap or touch, and sorted. At most 5000 per person; past that,
  the last block runs to the end of the last one, so busy time never shows as
  free.
* A person's blocks for a range are kept a minute (15 seconds when their
  calendar could not be read). Each worker reads 4 people at a time. Each asker
  may ask 30 times a minute (429 `rate_limited`, with `retryAfter`).
* 400 `bad_request` details: `bad_people`, `too_many_people`, `bad_from`,
  `bad_to`, `bad_range` (`from` not before `to`), `range_too_long`.

## Who to share with — `principals.py`

`GET /api/calendar/principals?q=<text>` or `?ids=<principal ids, comma-separated>`
→ `{"principals": [{id, username, name, address}]}` (`CalendarPrincipalList`),
flag `calendar`, plugin `calendar`. The share dialog needs JMAP principal ids
for `Calendar.shareWith`. Stalwart only lets its admin search the directory: a
person's `Principal/query` is refused ("The administrator has disabled
directory queries"), and their `Principal/get` of anyone else answers
`notFound`. So Aird answers from its own data, without the admin token.

* Only active people with a mailbox on the mail server are listed. Shared
  mailboxes are not.
* `q` follows the directory search (`/api/users/search`): 2–128 characters,
  matched case-insensitively anywhere in the username or display name, and
  also in the mailbox address, which that search already shows. At most 20,
  by username; other lengths give an empty list.
* `ids` names principal ids, at most 20 (400 `bad_ids`, `too_many_ids`).
  Unknown ids and people who have left are left out.
* `id` is `mailboxes.stalwart_id`. On staging (Stalwart 1.2.2), the management
  API's account id, the JMAP account id and `currentUserPrincipalId` are the
  same string, and every row Aird writes comes from the management API.
* `name` is the display name, else the username. Nothing else is shown: the
  same fields the directory search shows.

## Public holidays — `holidays.py`, `holiday_data/`

`GET /api/calendar/holidays?country=IN&region=<code, or empty>&year=<yyyy>`
→ `CalendarHolidayList`, flag `calendar`, plugin `calendar`. The lists ship
with Aird, one file per country, year and region (`holiday_data/IN/2027/KA.json`,
or `national.json` for the country's own list). Nothing is fetched at run time.

* Every list names its official source in `sources`: title, issuer,
  reference, and a URL on a gov.in or nic.in site. Its `notes` say what was
  left out and why. A list that can't be found from an official source stays
  out, and dates are never guessed.
* No `region`: the national list. India's is the central government's, from
  DoPT's memorandum for the year. Gazetted holidays (Annexure I, for its
  offices in Delhi/New Delhi) are `national`; restricted ones (Annexure II)
  are `optional`. Later official changes are applied and cited; in 2026,
  Id-ul-Zuha moved to 28 May.
* A `region`: that state's or union territory's own list (`state`,
  `optional`), without the national one, because workplaces in a state follow
  its list. The exception is a national day (26 January, 15 August, 2 October):
  it is added when the region's list has nothing on that date.
* No list for the country, region or year gives an empty list, and the
  calendar then shows its own fixed national days. `regions` names the regions
  that have a list for any year, by name.
* Names are as printed, with the spacing tidied: one space, and " / " between
  alternatives. The spelling is the source's own; DoPT prints
  "Janmashtami (Vaishnva)" and "Dusshera (Saptami)".
* 400 `bad_request` details: `bad_country`, `bad_region`, `bad_year`.
* Adding a list:
  1. Download the official document.
  2. Copy every row and check each date against its printed weekday.
  3. Write the file with its sources and notes.
  4. Run `tests/next/calendar/test_holidays.py`, which checks every file.

## ICS feeds — `feeds.py`, `handlers.py`

Flag `calendar_feeds` (off by default) and plugin `calendar`.
Refreshes run on the timer queue, so `next_timers` must be on too.

| Method and path | Body | Reply |
| --- | --- | --- |
| `GET /api/calendar/subscriptions` | | `CalendarSubscriptionList` |
| `POST /api/calendar/subscriptions` | `CalendarSubscriptionCreate` | 201 `CalendarSubscription` |
| `GET /api/calendar/subscriptions/<id>` | | `CalendarSubscription` |
| `PATCH /api/calendar/subscriptions/<id>` | `CalendarSubscriptionUpdate` | `CalendarSubscription` |
| `DELETE /api/calendar/subscriptions/<id>?keepEvents=0\|1` | | 204 |
| `POST /api/calendar/subscriptions/<id>/refresh` | | 202 `CalendarSubscription` (once a minute) |
| `POST /api/calendar/import-url` | `CalendarImportUrlRequest` | `CalendarImportUrlResult` |

Wire definitions proposed for `wire.schema.json` are in
`tests/next/calendar/wire_calendar.json`. Errors are `ApiError` bodies, and
`detail` says which check failed:

* 400 `bad_request`: `bad_url`, `noncanonical_ip`, `bad_scheme`, `bad_port`,
  `userinfo`, `blocked_address`, `too_many_redirects`, `not_icalendar`,
  `http_4xx`, `name_required`, `name_too_long`, `bad_color`,
  `bad_refresh_minutes`, `bad_calendar`, `unknown_calendar`, `bad_account`,
  `unknown_account`, `bad_keep_events`
* 403 `forbidden`: `calendar_read_only`
* 404 `not_found`: no such subscription (or not the person's)
* 409 `conflict`: `already_subscribed`, `too_many_subscriptions`, `no_mailbox`
* 413 `too_large`: `feed_too_large`
* 429 `rate_limited`, with `retryAfter` (seconds) and `Retry-After`
* 502 `unavailable`, the feed could not be fetched: `dns`, `network`,
  `timeout`, `http_5xx`
* 503 `unavailable`: `calendar_unavailable`

How a feed works:

* A subscription makes its own calendar (`includeInAvailability: "none"`, so
  feed events never block booking slots), or fills one the person names
  (`calendarId`). Deleting with `keepEvents=0` removes the feed's events, and the
  calendar if Aird made it. Aird never touches events it did not write.
* A refresh fetches through `aird/net/safe_fetch.py` (public addresses only,
  8 MB, 20 s; ETag and Last-Modified honoured). It uploads the bytes as the
  person and lets Stalwart parse them, which also maps Windows zone names. Then
  it destroys dropped and changed events and creates new ones
  (`sendSchedulingMessages: false`, no alerts). Changes are found by UID and a
  digest that ignores DTSTAMP, so a feed that restamps every download writes
  nothing.
* Stalwart keeps one event per UID in an account. Instances without their
  event are merged into one. A UID the person already has elsewhere is skipped
  (`skippedCount`), and a leftover from an interrupted run in the feed's own
  calendar is replaced.
* After a failure the feed retries in 15, 30, 60… minutes, never later than its
  own interval, and keeps its events. A run stops writing after 75 s and
  continues 5 s later. Limits: 25 feeds per person, 5000 events per feed, 20 new
  feeds and 30 imports an hour.
* Import from URL only fetches and uploads; the web app parses the blob
  (`CalendarEvent/parse`) and imports what the person picks.

## Tests

`scripts/pytest-next.sh tests/next/calendar` (fakes for Stalwart and the
fetcher; replies checked against the wire schema). On the staging Stalwart, with
the booking staging kit:

    AIRD_CALENDAR_STAGING=1 AIRD_TEST_WORKERS=1 scripts/pytest-next.sh tests/next/calendar/test_staging.py
