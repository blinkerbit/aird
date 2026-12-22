# Planner: Lists + Polls as one planning space

Status: approved by the maintainer on 2026-12-22. Built, tried on staging (`docs/build-notes/planner-staging.md`), and switched on in production for one test account on 2026-12-22. The contract is `docs/planner-api.md`.


## Context
The user wants Lists and Polls to become "world class". The three named pieces are:
- a consolidated view of tasks across lists;
- natural-language due dates typed into a line;
- a calendar entry for each due date.

They chose to build the whole release, not just those three (2026-12-22).

**Today**
- **Lists** has a rich outline editor, groups, tags, people on a line, meetings on a list or line, offline sync, "who changed what", and chat cards and references.
- **Polls** has single and multiple choice, a deadline, chat cards and live counts.
- **Missing:**
  - assignees, status, priority, repeating tasks, dependencies and comments;
  - any view across lists;
  - date parsing in a line;
  - a proper calendar presence. Today a due line becomes a 15-minute busy event for the list owner and the editor only;
  - reminders that actually send: the `reminders` flag is off;
  - poll kinds beyond single and multiple choice.

**The user's decisions (2026-12-22)**
1. **One Planner space.** A single Planner screen holds My tasks, Lists and Polls. Old `/lists` and `/polls` links redirect.
2. **Outside calendars get automatic entries.** Every assignee gets a free (non-blocking) "☐ Task" entry in their own calendar. It's updated and removed as the task changes. Aird's own calendar shows tasks in a to-do row instead.
3. **Encryption stays on** for people who have it, as long as nothing breaks. Updates (ticks, status, who) show without the text. Calendar entries must show the title.

This plan supersedes an earlier, unpublished draft.

## Encrypted planners: what works and the edge cases
Encryption stays as it is today: lists and polls are sealed once everyone on them has turned encryption on. The server keeps seeing structure: who, done, status, due and start dates, order, votes. So nearly everything works:

| Works the same when encrypted | How |
|---|---|
| Sharing, assigning, "Take it", status, ticks, sub-tasks, dependencies, repeat | Plain structure fields |
| Comments | Sealed like line notes (`comment:<id>`) |
| My tasks, Board, Timeline, Workload | The server sends the rows and the device opens the titles (the existing `lists/e2ee/sealed.ts` queue) |
| Push and in-app alerts with real words | The sealed push the device sends (`push`/`remindPush` pattern) |
| Search | The on-device index, which already exists |
| Polls: voting, ranked, quorum, reminders to people who haven't voted, find-a-time | Votes, option ids and slot times are plain; question and labels stay sealed |
| Natural-language dates, quick capture, templates, poll result → task | Done on the device, which seals what it writes |

**Edge cases (built and shown in the app):**
1. **Calendar entries need the title.** For a task with a due date on an encrypted list, the device also sends a plain `calendarTitle`. It goes only into the calendars of that task's people. Line notes, comments and other lines stay sealed.
   - The list switch "Hide task titles in calendars" makes the entries say "Aird task".
   - The list's encryption badge says this.
2. **Email digests and reminder emails can't name encrypted tasks.** They say "3 tasks due today in 2 lists" with a link. Push and in-app alerts still show the words.
3. **Someone without encryption is added to an encrypted list.** They see the tasks' structure but not the text until they turn encryption on: "Turn on encryption to read this list". While anyone on a list is off, a new list stays unencrypted. That's the existing rule, and the share dialog says who is holding it up.
4. **Public lists and guest links are never encrypted** (the existing rule).
5. **The current Android app can't open encrypted planners** until its update (the existing limit). The Android brief covers the new fields.
6. **Repeating tasks** roll the same task forward to its next date when ticked, instead of the server making a copy. The server can't copy sealed text to a new line, and this is how Todoist and Things do it anyway. Past ticks stay in the line's history.

## What gets built

### A. Tasks (server: `aird/plugins/collab/lists_db.py`, `aird/next/lists/*`)
- **New fields on a line**, added through the path the engine already uses: migration in `ensure_collab_schema`; `records.item_record`; `store.ITEM_FIELDS` plus `ITEM_CONTENT`/`ITEM_STRUCTURE`, `_check_item_patch`, `_apply_item_details` and `NEWEST_WINS`; `lists_db.patch_item`; `list_activity.FIELDS`; old routes `_item_row`.
  - `status`: todo, doing, blocked or done. `done` stays and means status done.
  - `priority`: none, low, normal, high or urgent.
  - `startAt` (`dueAt` and `remindAt` already exist).
  - `repeat`: an RRULE built with `aird/plugins/collab/recurrence.py` `build_rrule`.
- **New tables:**
  - `list_item_assignees`: none, one or several people.
  - `list_item_deps`: blocked by.
  - `list_item_comments`: text sealed when encrypted; edits and deletes are the author's.
- **Sub-tasks are the outline.** Lines indented under a checkbox are its sub-tasks, with a "2 of 5" roll-up worked out from depth. No new parent field.
- **Assignees are separate from people on a line.**
  - Assigning someone also gives them the line if they can't already see it.
  - "Take it" is open to anyone who may edit the line, a new rule beside `ITEM_STRUCTURE`.
  - "Everyone must finish" is a per-task switch showing "2 of 3".
  - Removing someone from a list removes them from its open tasks.
  - The `assigned-to-me` auto tag (`aird/next/tags/auto.py`) switches to assignees. Lines with no assignees keep counting line people, so old lines keep their meaning.
- **Roles per person:** owner, editor, commenter, viewer. They map from today's rules:
  - the organizer is the owner;
  - people who can edit today are editors;
  - `read_only` and tag READ make viewers.
  - Commenter is new: they can comment and take tasks.
- **Fixes found while mapping:**
  - `records.visible_list_rows` reads only the 200 newest lists on the whole server, so older lists drop out of the rail. It becomes a per-person query.
  - Tags-page links use `&item=`, but Lists reads `note`, so they don't open the line.
  - The next API accepts `remindAt` while reminders are off.

### B. My tasks: the consolidated view
- **Server:** `GET /api/next/planner/tasks`, with paging, plus a live topic. It covers every task a person is assigned to, created, or can see with a date, across all their lists (not capped at 200). Rows carry list id, title (sealed if encrypted), status, dates, people and priority.
- **Web:** groups Overdue, Today, Upcoming (by day) and No date. Filters: Assigned to me, Created by me, Everything I can see, by list, label or priority.
  - Tick, drag between days, and an "add task" box with natural-language entry.
  - Saved filters per person.
  - This is the Planner's home screen.

### C. Natural-language entry (`web/src/lib/planner/capture.ts`, new)
- **Builds on** `web/src/lib/time` `parseDate`/`parseTime`, which already handle today, tomorrow, "in 3 days", "next fri", "9 dec" and 3pm. New: "fri 5pm", "end of week", "every monday", "every 2 weeks", "daily", plus `@person`, `!high`, `#label` and "from mon" (start).
- **While typing a line:** the recognised words get a chip showing the reading ("Fri 26 Dec, 17:00").
  - On Enter they move into the fields and leave the text; Undo puts them back.
  - ✕ on the chip keeps the words as plain text.
  - Nothing is ever removed without being shown.
- **Language:** English first, with the catalog ready for others (issue #190).
- **Where it's used:** the line editor (`ui/outline/LineRow.tsx`, `data/store.ts` `typeText`), the My tasks box, and "Add as task" on a chat message. The last is a menu item in `web/src/apps/chat/ui/MessageBubble.tsx` with a list picker; `Composer.tsx` is not touched.

### D. Calendar
- **Outside calendars**, decision 2. `aird/mail/bridge.py` `on_list_item` and `aird/next/lists/e2ee.py` `sync_calendar` move into one `bridge.on_task(conn, item, title)`.
  - Every assignee gets an entry; when there's none, the line's people; when there's none, the organizer.
  - Date only gives an all-day entry; a due time gives a short entry at that time. Both are marked free (`TRANSP:TRANSPARENT`, `freeBusyStatus: free`), which `aird/next/calendar/busy.py:129` already skips.
  - Title "☐ <task>" (or "Aird task"), with the list name and a link in the description.
  - Removed when done, updated on every change.
  - `aird/mail/calendar.py` gains all-day and free support.
  - A one-time re-sync replaces today's 15-minute busy copies (source `list`). Staging first, then a production backup.
- **Aird calendar** (`web/src/apps/calendar/`):
  - A to-do row under the all-day lane in `TimeGrid.tsx`, and in `MonthView.tsx`, fed from My tasks. It's a virtual set like `extra:birthdays` in `CalendarScreen.eventSets()`.
  - Stalwart copies with `copy.kind === 'list'` are hidden so nothing shows twice.
  - Looks: a checkbox, hollow or filled, a red edge when overdue, and an avatar.
  - Tick in place; drag to another day changes the due date (a `cal.move` branch).
  - "Block time" makes a real linked event through the existing `lists_db.schedule_event(item_id=…)`.
  - The existing "tasks" agenda view uses the same feed.
  - Overdue to-dos show on today.
- **Feed link:** the existing `/calendar/feed/<token>.ics` gets "Reset link", because task titles now flow through it (`store.ensure_feed_token` can't rotate today).

### E. Views and the Planner space
- **New section `web/src/apps/planner/`** at `/planner`.
  - The rail has My tasks, Lists (with groups), Polls and Decisions.
  - It hosts the existing `ListView` and `PollView` lazily; their code stays in `apps/lists` and `apps/polls`.
  - `/lists` and `/polls` (and their `?id=`/`?note=` links) become `legacyUrls` redirects, so chat cards, references and mail links keep working.
  - Nav shows one "Planner" entry.
- **Views per list** (a `view` setting):
  - Outline: today's editor.
  - Board: columns by status, drag to move.
  - Timeline: start-to-due bars with dependency lines.
  - Workload: open tasks per person per week.
- **Extras:**
  - a progress ring per list in the rail and on chat cards;
  - a "blocked by" highlight;
  - an empty-avatar "nobody has this" with a Take it button;
  - the existing "since you last looked" line and Activity panel stay.
- **Templates:** five built-in (weekly plan, release checklist, trip, onboarding, event) plus "Save as template". Copying uses the existing device-side copy.
- **Chat cards:** a tick button on a line card and Vote on a poll card (`MessageBubble.tsx` `CardView`, with `lists/ui/refs/peek.tsx` `toggle` reused).

### F. Notifications and digest
- **New kinds:** `list.assigned`, `list.taken`, `list.status`, `list.comment`, `list.overdue`, `poll.closing`, `poll.remind` and `planner.digest`.
  - Each goes in `aird/next/notifications/store.py` `GROUP_OF`, with an icon in `web/src/apps/notifications/data/format.ts` `KIND_ICONS`.
  - Pushes for encrypted lists use the sealed-push path.
- **Reminders:**
  - The `reminders` flag goes on.
  - The reminder goes to the task's assignees (or line people), not the whole list (`reminders.fire_due_reminders`).
- **Daily digest:** at a time each person picks in Profile → Notifications. It's in-app, plus email through `aird/mail/send.py` `send_system`, and it uses an `aird.next.jobs.Job`.

### G. Polls (`aird/plugins/collab/polls_db.py`, `aird/next/polls/*`, `web/src/apps/polls/*`)
- **New kinds:**
  - ranked: a `rank` on `poll_votes`, counted by instant runoff;
  - find a time: options with plain `starts_at`/`ends_at`. Each slot shows the voters' free/busy from `aird/next/calendar/freebusy.py` `answer`, reusing `booking/availability.py` and the web `pickers/FreeBusy.tsx`.
  - Quorum: "decide when N have voted".
  - "Show who voted" (named) or anonymous, which is today's behaviour.
- **Reminders** to people who haven't voted, a day and an hour before close, using `aird/next/core/timers.py` `schedule()` (the `next_timers` flag).
- **Result:** one step to make a task (into a chosen list) or an event (for find-a-time, inviting the voters).
  - A closed poll lands in Decisions with its result, and can spawn tasks.

## Rollout
- Everything is behind a new flag `planner`, switched per person with `aird/next/admin/features.py` `overlay`. With it off, today's Lists and Polls are unchanged.
- Production: on for `test` first, then everyone on the user's word.
- Reminders, the calendar re-sync and the digest switch on with it.
- Docs:
  - `docs/planner-release.md` (plan);
  - `docs/planner-api.md` (fields, routes, sealed fields, calendar entry format, notification kinds);
  - `docs/planner-android.md` (brief for the app, the `docs/meetings-android.md` pattern).
- Contract docs first. Then four builders working in parallel, each with its own files:
  1. **Server tasks:** A, B, the F kinds and digest. Files: `aird/next/lists`, `lists_db`, `list_activity`, `tags/auto.py`, notifications store.
  2. **Server calendar and polls:** D server side and G server side. Files: `aird/mail/{bridge,calendar}.py`, the calendar feed, `aird/next/polls`, `polls_db`.
  3. **Web planner and lists:** B, C and E web side, with `lists/e2ee/write.ts` (comments, `calendarTitle`). Files: `web/src/apps/{planner,lists}`, `web/src/lib/planner`.
  4. **Web calendar, polls and chat:** D and G web side, chat card buttons, "Add as task", notification icons and the digest setting. Files: `web/src/apps/{calendar,polls}`, `chat/ui/MessageBubble.tsx`, `notifications`, `profile/pages/notifications.tsx`.

## Verification
- **Python** (`tests/next/lists`, `tests/next/polls`, `tests/next/calendar`):
  - fields round-trip, roles and permissions, Take it, assignees vs line people, repeat roll-forward, deps, comments (sealed refused in plain);
  - My tasks reaching more than 200 lists;
  - calendar entries per assignee, all-day and free, skipped by free/busy, removed on done, "Aird task" when hidden, the re-sync;
  - feed reset;
  - ranked counting, quorum, non-voter reminders, find-a-time to event.
  - The clock is pinned (AGENTS.md rule).
- **Web (vitest):**
  - parser vectors with a pinned "now": 60+ phrases including edge ones such as "fri" on a Friday, "12/1" by locale, "noon", "every last fri";
  - chips and undo, My tasks grouping;
  - board and calendar drag;
  - encrypted rendering with a sealed title.
- **Staging**, a slot-1 copy seeded with ana, ben, cleo and polls (`scripts/staging/seed.py` gains polls), in desktop and phone Playwright:
  1. Type "call vendor fri 5pm @ben !high", check the chips, Enter.
  2. My tasks shows it; ben's notification arrives; ben's Stalwart calendar has a free entry; the Aird calendar to-do row shows it.
  3. Drag it to Monday: everything follows. Tick it: the calendar entry goes.
  4. Encrypted run with ana and ben on: titles open on the device, the calendar shows the title, and "Hide titles" gives "Aird task". Cleo, with encryption off, added: sees "Turn on encryption to read this list".
  5. Find-a-time poll, ranked poll, the quorum closes it, the result becomes an event, a Decisions entry exists.
  6. Digest email lands in a staging mailbox.
- **Full checks:** `npm run web:check`, pytest, budgets. The initial bundle is at 71.1 of 72 KB, so nothing new goes there: the parser and the planner load lazily.
- **Production:**
  - backups;
  - restart;
  - message the Grafana session, then `web:build` and `verify-build.mjs`;
  - flag on for `test`;
  - the calendar re-sync after its own backup;
  - journal watch.
- Nothing is committed or pushed without the maintainer asking.
