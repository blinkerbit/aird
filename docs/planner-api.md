# Planner: contract

This is what the four Planner builders build against. The plan is in `docs/planner-release.md`. Everything here is behind the `planner` flag (§1). With the flag off, Lists and Polls behave exactly as before, and the old Android routes answer as before.

Words used here:
- **Line:** a list item, any kind.
- **Task:** a checkbox line.
- **Encrypted list:** an end-to-end list (`ListRecord.e2e`, `aird/next/lists/e2ee.py`).
- **People of a task:** its assignees if it has any; otherwise its line people (`members`); otherwise the list's organizer.

## 1. Flag and rollout
- **Flag:** `planner` (`aird/next/flags.py` `PLANNER`), default off.
- **Rollout list:** server config `planner_preview` = `{"people": [...]}`. `/api/me` reports `flags.planner` as false for anyone not on the list (`aird/next/core/me.py`). An empty or missing list means everyone.
- **Server code asks `aird.next.planner.allows(conn, username)`** before doing anything the Planner changes for a person:
  - for list-owned behaviour (calendar entries, reminders, digests of a list), ask about the list's **organizer**;
  - for a person's own things (My tasks, settings, digest), ask about that person.
- **New fields are accepted and stored whenever the flag is on**, whoever sends them. Old clients ignore them.
- **Web:** a section shows Planner parts only when `useMe()?.flags['planner']` is true.

## 2. Lines: new fields
`ListItem` records (`aird/next/lists/records.py` `item_record`, web `ItemRecord` in `web/src/apps/lists/data/model.ts`) gain these fields. Lines of other kinds carry the defaults.

| Field | Type | Default | Column on `list_items` / table |
|---|---|---|---|
| `status` | `'todo' \| 'doing' \| 'blocked' \| 'done'` | `'todo'` (`'done'` when done) | `status TEXT` |
| `priority` | `'none' \| 'low' \| 'normal' \| 'high' \| 'urgent'` | `'none'` | `priority TEXT` |
| `startAt` | ISO instant or null | null | `start_at TEXT` |
| `dueDate` | `'YYYY-MM-DD'` or null | null | `due_date TEXT` |
| `repeat` | RRULE text (`FREQ=WEEKLY;BYDAY=MO`) or null | null | `repeat_rule TEXT` |
| `assignees` | `[{user, doneAt: ISO \| null}]` | `[]` | table `list_item_assignees` |
| `allMustFinish` | boolean | false | `all_must_finish INTEGER` |
| `blockedBy` | line ids in the same list | `[]` | table `list_item_deps` |
| `commentCount` | number | 0 | from `list_item_comments` |
| `subtasks` | `{done, total}` of checkbox lines nested under it, or null | null | worked out from depth and order |

**Due dates**
- `dueAt` stays the instant used for sorting, overdue and reminders.
- `dueDate` is set when the task has a day but no time. `dueAt` is then 09:00 of that day in the setter's time zone, as the web does today. Clearing `dueAt` clears `dueDate`.

**Done and status are one thing:**
- `done: true` sets `status: 'done'`, and `status: 'done'` sets `done: true`.
- `done: false` sets `status: 'todo'`, unless the same patch sets another status.
- Any status other than done sets `done: false`.

**Repeat:** setting `done: true` on a task with `repeat` doesn't leave it done.
- The server moves `dueAt` (and `dueDate`, `startAt` and `remindAt` by the same step) to the rule's next date after the current due date. Dates before today are skipped. Expand with `aird/plugins/collab/recurrence.py`.
- It then sets `done: false` and `status: 'todo'`, and clears every assignee's `doneAt`.
- It writes an activity entry `repeat-done`, with the date that was done.
- The answer is the moved line. A task with `repeat` and no `dueAt` is refused: 422 `repeat_needs_due`.

**Everyone must finish (`allMustFinish`):**
- `finish: true` sets the caller's `doneAt`; `finish: false` clears it.
- The task becomes done when every assignee has a `doneAt`.
- `done: true` from an editor finishes it for everyone.

**Sending (`/api/next/lists/set` items create or update, `ItemPatch`):**
- **Fields:** `status`, `priority`, `startAt`, `dueDate`, `repeat`, `assignees` (the whole list of usernames), `allMustFinish`, `blockedBy` (the whole list).
- **Actions:**
  - `take: true` adds the caller as an assignee, and `drop: true` removes them;
  - `finish: true|false` sets the caller's own part.
- **Encrypted lists only** (joins `ITEM_E2EE_ONLY`): `calendarTitle`, the line's text in plain, sent only for tasks with a due date (§5).
  - The server stores it in `list_items.calendar_title` and never sends it back.
  - It is cleared when the task loses its due date or the list hides titles.
- **Newest edit wins** (`NEWEST_WINS`) for status, priority, startAt, dueDate, repeat, allMustFinish and blockedBy. `assignees` merges by person: take, drop and finish never lose another person's change.

**Errors:**
- 422 `bad_status`, `bad_priority`, `bad_repeat`, `bad_date`;
- 422 `bad_dependency` (not in the list, itself, or a loop);
- 403 `not_allowed` (§3).

## 3. Who may do what
**Roles**
- Each person on a list has a role: `owner`, `editor`, `commenter` or `viewer`. They are stored as `list_participants.role` (NULL means editor).
- **Today's rules map to roles:**
  - the organizer is the owner;
  - people who can edit today are editors;
  - on a `readOnly` list everyone else is a viewer;
  - tag READ access makes a viewer;
  - line people are editors of their lines only, as today.
- **`ListRecord` gains:**
  - `role`, the reader's own role;
  - `roles`, `{username: role}` for participants, sent to the owner only;
  - `view` (§7);
  - `hideCalendarTitles` (§5);
  - `isTemplate` (§7).
- **The owner sets roles:** the new list field `roles: {username: 'editor'|'commenter'|'viewer'}` (joins `LIST_FIELDS`). A person in `roles` who isn't a participant is added as one.

| Action | Owner, editor | Line person | Commenter | Viewer |
|---|---|---|---|---|
| Edit any line, set fields, assign others, set dependencies | yes | their line only | no | no |
| `take` / `drop` / `finish` on a task | yes | yes | yes | no |
| Tick or change the status of a task assigned to them | yes | yes | yes | no |
| Comment | yes | yes | yes | no |
| Read | yes | the list | yes | yes |

**Assigning**
- Assigning someone who can't open the list adds them as a line person of that task, as `members` does today. Only an owner or editor may do this, and only if they may pass the list on (`mayShare`); otherwise 403 `not_allowed`.
- When someone loses access to a list, they are removed from its open tasks' assignees.
- The `assigned-to-me` auto tag (`aird/next/tags/auto.py`) counts assignees. A task with no assignees counts its line people, as now.

## 4. Comments
**Routes:**
- `GET /api/next/lists/<listId>/items/<itemId>/comments` → `{comments: [{id, author, body, createdAt, editedAt}]}`, oldest first.
- `POST …/comments` `{body, mentions?, push?}` → the comment.
- `PATCH /api/next/lists/<listId>/comments/<id>` `{body}`: the author only.
- `DELETE …/comments/<id>`: the author, or the list's owner.

**Rules:**
- Bodies are at most 8000 characters. On an encrypted list `body` must be a sealed value for field `comment:<id>`. The id is the server's: the client gets it from `POST /api/next/lists/e2ee/claim`, as with list ids. A plain body is refused: 422 `plain_rejected`.
- `mentions` (usernames) and `push` (a sealed push) follow the line rules in `aird/next/lists/e2ee.py`.
- Readers get live updates on the list's topic, as `{kind: 'comments', itemId}`.

## 5. Calendar entries
**The hook:** `aird.mail.bridge.on_task(conn, item_id, *, actor, e2e)` is the only hook. It is called after any change to a line. With `allows(conn, organizer)`:
- **Who:** each of the task's people who has a mailbox gets an entry. Each has `source='list'`, `source_id=<itemId>` and a UID per person (as today). Entries of people who are no longer among them are removed.
- **When:** with `dueDate`, an all-day entry on that day. Otherwise a 15-minute entry at `dueAt`. The reminder time no longer moves the entry.
- **Free:** every entry is free (`TRANSP:TRANSPARENT`, JMAP `freeBusyStatus: 'free'`), so free/busy and booking never count it (`aird/next/calendar/busy.py`).
- **Title:** `☐ <text>`.
  - On an encrypted list: `☐ <calendarTitle>`, or `☐ Aird task` when the list has `hideCalendarTitles` or no `calendarTitle` was sent.
  - The description is the list title ("Aird list" when encrypted), a blank line, then `<public base>/lists?note=<itemId>`.
- **Removed** when the task is done, deleted, loses its due date, or isn't a checkbox.
- Without `allows(conn, organizer)`, today's behaviour stays: a 15-minute copy for the organizer and the actor.

**Storage:** `aird/mail/calendar.py` `save_event` gains `all_day: bool` and `free: bool`, kept on `calendar_events`. They are written as `DTSTART;VALUE=DATE`/`DTEND;VALUE=DATE` and `TRANSP:TRANSPARENT`, in the Stalwart PUT, connected calendars and the ICS feed.

**List setting:** `hideCalendarTitles` (boolean, owner only, `collab_lists.hide_calendar_titles`). Turning it on re-sends that list's entries.

**Re-sync:** `python -m aird.next.planner.resync [--apply]` recomputes the entries of every open task with a due date, for lists whose organizer `allows`. Without `--apply` it only counts: entries added, changed and removed, and the people affected.

**Feed link:** `POST /api/next/calendar/feed/reset` makes a new token for `/calendar/feed/<token>.ics` and returns `{url}`. The old URL then answers 404. It is shown where the feed URL is shown today (`MailSettingsHandler`).

## 6. My tasks
**Read:** `GET /api/next/planner/tasks` with:
- `scope`: `assigned` (default; mine, plus tasks with no assignees where I'm a line person), `created`, `all` (every task I can see that has a due date or is assigned to me) or `calendar`;
- `from`, `to`: `YYYY-MM-DD`, compared with the due day in `zone`;
- `zone`: an IANA zone, default UTC;
- `includeDone`: 0 or 1;
- `cursor` and `limit` (≤ 500).

It answers `{items: ListItem[], lists: {<listId>: {id, title, e2e, role, organizer}}, cursor: string | null}`.
- `calendar` is `assigned`, plus tasks of lists I own that have no assignees, limited to `from`–`to`. Overdue open tasks are always included.
- Titles on encrypted lists are sealed values, opened by the device as Lists does.
- It covers every list the person can open, with no cap of 200.

**Quick change:** `POST /api/next/planner/tasks/<itemId>` `{done?, status?, dueAt?, dueDate?, take?, drop?, finish?}` returns the line. It goes through the same store path and checks as `/api/next/lists/set`. Calendar, chat cards and My tasks use it.

**Live:** topic `planner:<username>`, `{kind: 'tasks', listId, itemIds}`. It is sent to the people of a task and to the list's participants whenever a task they can see changes.

**Saved filters:** `GET /api/next/planner/filters` → `{filters: [{id, name, query}]}`. `PUT /api/next/planner/filters` `{filters}` replaces them: at most 50, with `query` an object of the GET parameters plus `labels`, `priority` and `listIds`.

**Settings:** `GET /api/next/planner/settings` and `PUT /api/next/planner/settings` take `{digestTime: 'HH:MM' | null, digestEmail: boolean, zone: string}`. The default is no digest.
- The GET answers `zone: null` while the person never saved settings. The server then uses UTC. The web Planner saves the device's zone the first time it opens, and before a tick on a chat card (`rememberZone`), so repeats roll and day-only dates fall on the person's own calendar. Profile → Notifications shows the zone and offers this device's when they differ.
- A PUT with `zone: null` (the GET echoed back) keeps the saved zone.

## 7. Lists: views and templates
- **`view`** (list field, owner and editors): `'outline' | 'board' | 'timeline' | 'workload'`. The default is `outline`. It is stored as `collab_lists.view` and is only the default view; each person may switch.
- **`isTemplate`** (list field, owner): a template list is hidden from the rail and offered under "New from template".
  - Built-in templates live in the web app (`web/src/apps/planner/templates.ts`).
  - "Use template" copies through the existing `copyOf`.

## 8. Notifications
**New kinds** (`aird/next/notifications/store.py` `GROUP_OF`; icons in `web/src/apps/notifications/data/format.ts`):

| Kind | Group | To | Title |
|---|---|---|---|
| `list.assigned` | lists | the person assigned by someone else | "<name> assigned you a task" |
| `list.taken` | lists | the task's creator | "<name> took a task" |
| `list.status` | lists | the task's people and creator, not the actor | "<name> marked a task <status>" |
| `list.comment` | lists | the task's people and creator, plus mentions | "<name> commented on a task" |
| `list.overdue` | lists | the task's people, once, at the start of the day after it was due | "A task is overdue" |
| `planner.digest` | lists | the person, at `digestTime` | "Your day: N due, M overdue" |
| `poll.closing` | polls | people who may vote and haven't, a day and an hour before `closesAt` | "A poll closes soon" |
| `poll.remind` | polls | the same people, when the organizer taps "Remind" | "<name> asked for your vote" |
| `poll.decided` | polls | voters and organizer, when a poll closes by quorum or deadline | "A poll was decided" |

**How they're sent:**
- The body names the task or poll on plain lists and polls. On encrypted ones it is the general words, and `push` is the device's sealed push when there is one.
- Reminders (`list.reminder`) go to the task's people, not the list's whole audience. They fire when the `reminders` flag is on, or when `allows(conn, organizer)`.

**Digest:**
- A daily job (`aird.next.jobs.Job`, worker 0) sends one in-app entry per person at their `digestTime` in their `zone`.
- With `digestEmail` it also sends an email (`aird/mail/send.py` `send_system`): tasks due today and overdue, with titles for plain lists. Encrypted lists count as "N tasks in <count> lists" with a link.
  - The email has a text and an HTML part (everything escaped): Overdue first, then Due today, each task with its time in the person's zone and its list's name, and an absolute link to `/planner` from the public base URL.

## 9. Polls
**`PollRecord` gains:**
- `kind`: `'single' | 'multi' | 'ranked' | 'time'`. `multi` mirrors `kind === 'multi'`.
- `quorum`: a number or null.
- `showVoters`: boolean, default false.
- options gain `startsAt`, `endsAt` (time polls) and `voters` (usernames, only with `showVoters`).
- `myRanking`: option ids in order (ranked polls).
- `result`: `{winner: optionId | null, rounds: [{counts: {optionId: n}, out: optionId | null}], decidedAt}` or null.
- `liveResult`: while a ranked poll is open (organizer in the rollout), the count of the votes so far, `{winner, rounds}` (`{winner: null, rounds: []}` with no votes); null otherwise. It follows the same rule as today's open counts and never carries names.
- `decided`: boolean.

**Columns:**
- `polls`: `kind`, `quorum`, `show_voters`, `decided_at`, `result_json`;
- `poll_options`: `starts_at`, `ends_at`;
- `poll_votes`: `rank`.

**Voting:**
- Single and multiple choice are as today.
- Ranked: `{ranking: [optionId, …]}`, at least one, no repeats. Counted by instant runoff; a tie for last drops the option listed last.
- Time: like multiple choice, one tick per slot that suits.
- When the number of voters reaches `quorum`, the poll closes (`closesAt = now`) and is decided.

**Creating:**
- `kind`, `quorum` and `showVoters` are set when creating, and by the organizer before the first vote.
- Time options need `startsAt` and `endsAt`. They are plain on encrypted polls; labels stay sealed, and a time option's label may be empty.

**Routes:**
- `POST /api/next/polls/<id>/remind`: organizer, at most once an hour.
- `POST /api/next/polls/<id>/event` `{optionId?, title}`: time polls, organizer, once decided or closed. It creates the poll's one event in the organizer's calendar (`aird/next/booking/hostcal.py` `StalwartHostCalendar.create_event`) and returns `{eventId, optionId, again}`. `title` is plain: calendars aren't end-to-end.
  - `optionId` is the organizer's pick and must be one of the poll's slots (else `422 malformed` `optionId`). Without it the winner is used; with no winner (no votes, or a tie) a pick is required.
  - Invited: that slot's voters who can still open the poll; with none, the people the poll was for (the set Remind uses). The organizer is never a guest.
  - Asked again, with any slot: the first event, its slot and `again: true`.

**Decisions:** closed and decided polls the person can see. The web shows them from the poll records; no new route.

**Reminders:** `poll.closing` uses timers (`aird/next/core/timers.py`, kind `poll.closing`, key `<pollId>:<when>`), rescheduled when `closesAt` changes.

## 10. Web shared pieces
- **`web/src/lib/planner/types.ts`:** the shapes in §2, §6 and §9.
- **`web/src/shell/parts/planner.ts`** (imported as `@shell/parts/planner`): `fetchTasks`, `changeTask`, `getFilters`/`putFilters`, `getSettings`/`putSettings`, `resetFeed`, `remindPoll` and `pollEvent`, over `getEngine().http`.
- **`web/src/lib/planner/capture.ts`** (Lists/Planner builder): `capture(text, {now, zone, locale, people}) → {text, parts: [{kind, start, end, label, value}]}`, where kind is `due`, `start`, `repeat`, `remind`, `person`, `priority` or `label`. `remind` becomes the task's `remindAt` ("remind me 30m before", "remind me at 4pm"). A repeat's end ("until jan 31", "for 2 weeks") becomes its `UNTIL`. It is pure, so the calendar and chat can use it too.
- **Section actions** others call (`@shell` actions):
  - `planner.add-task` `{listId?, text}`: picks a list when none is given, parses, seals when encrypted, creates;
  - `planner.open-task` `{itemId}`.

## 11. Where the build differs from the text above
The code wins. These differences are also listed in `docs/planner-android.md`.

**Live frames** are the engine's `live_state` frames:
- My tasks: topic `planner:<username>`, `accountId` = the list, `changed: {tasks: "<id>,<id>"}`. An empty value means fetch again.
- Comments: topic `lists`, `changed: {comments: <itemId>}`.

**Comments**
- A sealed comment's POST carries `id`, claimed with `{kind: "comment"}`.
- More errors: `422 claim`, `409 conflict`, `409 not_on`, `422 empty`, `413 too_large`.
- Comment routes need the flag only, not the rollout list.

**Feed reset** returns `{url, webcalUrl}`, and answers `404 not_found` without Aird mail.

**Calendar entries**
- `hideCalendarTitles` works on plain lists too, and then also hides the list name in the description.
- Template lists get no entries.
- With "everyone must finish", people who have finished their part lose their entry.

**Dates and fields**
- `dueDate` sent without `dueAt` means 09:00 in the zone saved in the person's Planner settings, or UTC if none is saved. `dueAt` sent alone clears `dueDate`.
- `remindAt` sent while reminders are off is dropped, not refused.
- `finish: true` on a task without "everyone must finish" completes it.
- A commenter's tick on an "everyone must finish" task counts as their own part only.
- `list.status` goes only to tasks that have assignees or line people.

**Polls**
- Quorum closing, closing and decided alerts, and closing timers happen only when the organizer is in the rollout. The timers also need `next_timers`.
- `…/remind` answers `{sent, nextAt}`, with `429 too_soon` (`retryAt`, `retryAfter`) and `409 closed`. It never reminds the organizer.
- `…/event` also needs the `calendar` flag. A poll has one event: asking again with any slot returns it (`again: true`).
- `result` stays null until the poll closes; open ranked polls carry `liveResult` instead.

**Old routes:** `GET /api/lists`, used by the current Android app, still looks at only 200 lists. With the flag on, the old list detail carries the Planner fields in snake_case.

## 12. A task in a chat (line cards)
Built after staging; the notes are in `docs/build-notes/planner-built-chat-digest-narrow.md`.

**Posting:** a task's menu has "Send to chat" (Planner on for the sender, Chat on). It posts `{kind: 'line', id: <itemId>}` to `POST /api/chat/conversations/<cid>/cards`.
- The sender must be able to view the list, and only checkbox lines can be sent: otherwise 400 "Only tasks can be sent", or 403 for a missing or unseen line.
- With the Planner or Lists off for the sender, `line` is an unknown kind (400).

**No access:** a line card is never linked to the chat, so nobody gains access to the list through it.

**Words**
- Plain chat, plain list: the card takes the line's first line, at most 200 characters.
- End-to-end chat: the card must arrive sealed (422 otherwise). The server keeps no title, only `{done}`.
- End-to-end list into a plain chat: no words. The card reads "A task", and people who can open the list open the words on their device.

**Ticking:** only people who may change the line can tick it (editors, or with task roles an assignee who may act on the list). The tick goes through `POST /api/next/planner/tasks/<id>`, which checks again. Everyone else sees the done state, "View only" and Open.

**Live state:** `GET /api/chat/conversations/<cid>/refs` gains `lines`.
- Each entry is `{id, done, task, canChange, canOpen}`, or `{id, gone: true}` once the line is deleted. `canOpen` says whether the reader may open the line's list; the card hides Open when it is false.
- People who may open an end-to-end list also get `listId` and the sealed `text`.
- On a list change, chat members who can't see the list get `chat_refs_changed` (with no list id in it). Viewers already get `collab_update`. Either one reloads the chat's refs.

