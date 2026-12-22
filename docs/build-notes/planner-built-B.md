# Planner builder B: calendar entries, feed reset, polls (server)

Built 2026-12-22, against [docs/planner-api.md](../planner-api.md) §5, §8 (poll notifications) and §9.
Everything runs only while the `planner` flag is on, and only for organizers `aird.next.planner.allows`
lets in (`planner_preview`). With the flag off nothing changes: no new record fields, the new routes
answer 404, old Android routes behave as before. New columns and tables are made on first use.

## What was built

### Calendar entries for tasks (§5)
- `bridge.on_task(conn, item_id, *, actor, e2e)` (`aird/mail/bridge.py`). For allowed organizers it
  calls `sync_task`; otherwise it keeps today's copy (organizer + actor; `e2ee.sync_calendar` for
  encrypted lists).
- People: assignees (in the order they were added; with `allMustFinish`, those who finished drop out),
  else line people (`list_item_members`), else the organizer. Only people with a mailbox address.
- Entry: whole day on `due_date`, else 15 minutes at `due_at`; always free. Title `☐ <text>`;
  encrypted lists use `☐ <calendarTitle>`, or `☐ Aird task` without one. Description: the list title
  (or `Aird list`), a blank line, `<public base>/lists?note=<itemId>`.
- Entries go when the line is done (`done` or status `done`), undated, not a checkbox, deleted, or on
  a template list. People no longer included lose theirs. Unchanged entries are not written again: at
  most one PUT per person whose entry changed. An old busy copy in the same row is rewritten in place
  (same UID), so calendars update it rather than show two.
- `bridge.on_list_tasks(conn, list_id)`: re-syncs every dated line of a list (for title and
  `hideCalendarTitles` changes).
- `save_event(..., all_day=False, free=False)` (`aird/mail/calendar.py`), stored on `calendar_events`
  (`all_day`, `free` columns). VEVENT: `DTSTART;VALUE=DATE` / `DTEND;VALUE=DATE` (the next day),
  `TRANSP:TRANSPARENT` + `X-MICROSOFT-CDO-BUSYSTATUS:FREE`; whole-day entries carry no VALARM. The
  ICS feed writes the same lines. New `remove_event` for one person's copy.
- busy.py reads only Stalwart's JMAP events and already skips `freeBusyStatus: "free"`; Aird's own
  `calendar_events` rows never count as busy.

### Re-sync command
`python -m aird.next.planner.resync [--apply] [--db PATH]` (`aird/next/planner/resync.py`). Without
`--apply` it counts what would be added, changed and removed; with it, it writes. A second run changes
nothing. Only lists of allowed organizers; flag off: "nothing to do". Needs the server's environment
(`AIRD_PUBLIC_BASE_URL`, mail settings) to reach Stalwart and connected calendars.

### Feed reset
`POST /api/next/calendar/feed/reset` → `{url, webcalUrl}` (`aird/next/calendar/handlers.py`). A new
token (`store.rotate_feed_token`); the old link answers 404. 404 `disabled` when the planner is off
for the caller, 404 `mail_off` without Aird mail. The settings page's `feedUrl` shows the new token
(no change to `account/api.py` was needed).

### Polls (§9)
- Kinds `single | multi | ranked | time`, `quorum`, `showVoters` on create; changed only before the
  first vote (`invalidProperties`, description `voted`), except single ↔ multi. Becoming `time` needs
  slots (description `slots`).
- Ranked: `ranking` on update (unique option ids, non-empty); `myVotes` on a ranked poll is read as a
  ranking in its order; `myRanking` on the record. Instant runoff: drop the fewest first choices; a
  tie for last drops the option listed last; most votes tie → the option listed first.
- Time: options `{label, startsAt, endsAt}`, end after start, no two the same; labels may be empty
  (sealed or empty on encrypted polls). Old app routes see "Tue 23 Dec 15:00–16:00 UTC" for empty
  labels and can't change a ranked or time poll's options or kind.
- Record fields: `kind`, `quorum`, `showVoters`, `myRanking`, `result {winner, rounds, decidedAt}`
  (only once closed), `decided`, options' `startsAt`/`endsAt`, `voters` when `showVoters`.
- Quorum: the vote that reaches it closes the poll and decides it; old-route votes count too. A past
  deadline decides; reopening undecides. `poll.decided` goes to voters and the organizer, minus the
  actor.
- `POST /api/next/polls/<id>/remind` (organizer; once an hour, 429 `too_soon` with `retryAt`; 409
  `closed`) → `{sent, nextAt}`; tells everyone who can see it and hasn't voted (`poll.remind`).
- `POST /api/next/polls/<id>/event` `{optionId, title}` (organizer, closed or decided time poll) →
  `{eventId}`: an event on the organizer's Stalwart calendar inviting that slot's voters with
  mailboxes (`sendSchedulingMessages`). Asked again: the same event. Needs the `calendar` flag and
  plugin.
- Timers `poll.closing`, key `<pollId>:day|hour|close`, a day and an hour before the deadline (only
  those still ahead) plus one at the deadline that decides it. Moved with the deadline, cancelled when
  it is cleared, the poll closes or is deleted. `aird.next.polls.timer_handlers()` hands the kind over.
- Encrypted polls: notifications use general words ("Open it to vote", "Open it to see the result")
  and carry the device's sealed push when one is sent.

### Staging seed
`seed_polls` in `scripts/staging/seed.py`: ana's single-choice lunch poll, ben's ranked offsite poll
(quorum 3), cleo's find-a-time poll with three slots, votes from the others. Idempotent. Kinds show
with `AIRD_STAGING_FLAGS="planner=1"`.

## Files
- Changed: `aird/mail/bridge.py`, `aird/mail/calendar.py`, `aird/mail/store.py`, `aird/mail/schema.py`,
  `aird/next/calendar/handlers.py`, `aird/next/polls/{__init__,handlers,records,store}.py`,
  `aird/plugins/collab/polls_db.py`, `scripts/staging/seed.py`.
- New: `aird/next/planner/resync.py`, `aird/next/polls/planner.py`, `aird/next/polls/event.py`,
  `tests/next/polls/test_planner.py`, `tests/next/planner/{__init__,test_calendar_entries,test_resync}.py`,
  `tests/next/calendar/test_feed_reset.py`, `tests/next/calendar/test_staging_tasks.py`.

## Tests run (2 workers)
- New: `tests/next/polls/test_planner.py` 27, `tests/next/planner/test_calendar_entries.py` 16,
  `tests/next/planner/test_resync.py` 4, `tests/next/calendar/test_feed_reset.py` 2 passed;
  `test_staging_tasks.py` skipped (needs `AIRD_CALENDAR_STAGING=1`).
- `tests/next/polls tests/next/planner tests/next/calendar`: 308 passed, 5 skipped.
- `tests/next/booking`, `tests/test_mail.py`, `test_mail_env_guard.py`, `test_shared_mailboxes.py`,
  `test_invite_mail.py`, `test_collab_plugins.py`, `test_collab_reminders.py`, `test_chat_list_access.py`,
  `test_collab_live_links.py`, `test_meetings_rules.py`: 369 passed, 1 skipped.
- `tests/next/lists`: 119 passed (two `test_planner_fields.py` assignee tests failed once while builder A
  was editing, then passed on rerun). Route/contract tests (`test_next_register`, `_wiring`, `_shell`,
  `_contracts`): 58 passed.
- Seed tried on a scratch database: 3 polls, then 0 on a second run.

## Not done
- Not run against the staging Stalwart: whether it reads `TRANSP:TRANSPARENT` as `freeBusyStatus:
  "free"` and `VALUE=DATE` as a whole day. `tests/next/calendar/test_staging_tasks.py` checks exactly
  that (`AIRD_CALENDAR_STAGING=1`).
- The resync command wasn't run on staging data.

## Needs from others
- Lead: add `poll.closing` to the `TimerKind` enum in `aird/next/contracts/wire.schema.json` and
  regenerate. Until then `timers.schedule` refuses the kind; polls log it and work without reminders.
- Builder A: register `poll.closing`, `poll.remind`, `poll.decided` in `GROUP_OF`
  (`aird/next/notifications/store.py`); until then `feed.put` drops them.
- Builder A: call `bridge.on_task` after every task change, assignees and status included (not only
  `calendar`), and `bridge.on_list_tasks(conn, list_id)` when a list's title or `hideCalendarTitles`
  changes.
- Web (C/D): `result` is present only once a poll is closed; ranked `others` and `voters` count first
  choices; feed reset also returns `webcalUrl`.

## Readings of the contract
- `hideCalendarTitles` hides words on plain lists too (`☐ Aird task`, description `Aird list`).
- Template lists get no entries; line groups don't count as line people (the contract names members).
- An extra `poll.closing` timer at the deadline (`when: "close"`) decides polls that close by time.
- Reminders skip the organizer. The event route needs `calendar` as well as `planner`.

## Risks
- CalDAV writes for task entries run in the request that changed the task (as the old copies did).
  Many assignees on one line mean as many PUTs.
- Turning the planner on for an organizer changes their old busy copies only when each line next
  changes, or when the resync command is run with `--apply`.
