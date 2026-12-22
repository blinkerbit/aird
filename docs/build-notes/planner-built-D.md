# Planner builder D: calendar to-dos, Polls upgrades, chat cards, notifications (web)

Built 2026-12-22, against [docs/planner-api.md](../planner-api.md) §5, §6, §8 and §9, `web/src/lib/planner/{types,api}.ts`, and the lead's notes on what the server builders shipped. Everything new shows only when `useMe()?.flags['planner']` is true. With the flag off, the screens are as before. The existing tests prove that, and each new test file checks it again.

## What was built

### Calendar to-dos (§5, §6)
- **Feed.** `fetchTasks({scope: 'calendar', from, to, zone, includeDone: true})` for the days on screen, paged (500 a page, 4 pages at most). Overdue open tasks come whatever the range and show on today. Not fetched for the year view or with the switch off.
- **Where they show.** A "To-dos" row under the all-day lane in day and week views (`TodoLane`, inside the sticky `.cal-tg-allday`; 3 per day, then "+N more"). Lines at the top of month cells and in the day popover. The tasks agenda view now lists the to-dos (with list names) instead of the Stalwart copies.
- **Looks.** A tick box (hollow when open, filled when done), the time, the title and the assignee's avatar ("+N" for more). Overdue ones get a red edge. A to-do is never a block of time. Hover, press, focus, busy (pulsing box), failed (red ring, 1.6 s) and drop-target states all show.
- **Tick in place.** The change shows at once, then `changeTask(id, {done})`. A toast with Undo follows (no Undo for repeating tasks). If the server refuses, the tick goes back and a toast says why (offline, not allowed, failed).
- **Drag to another day** (mouse, day/week row and month). A date-only task sends `{dueDate, dueAt: 09:00 that day}` together, as the lead asked. A timed task sends `{dueAt}` and keeps its wall time. On touch and keyboard, the menu offers "Due today / tomorrow / next Monday" instead.
- **Menu** (click or right-click on a to-do):
  - Open task: `planner.open-task`, falling back to `/lists?note=<id>`.
  - Block time: the calendar's own create flow, waiting for calendars to load like New event does. It opens the full editor with the task's title and `<origin>/lists?note=<id>` in the description, and ends at the due time (09:00 for a date-only task; the next half hour if that has passed).
  - Mark done / not done, and the moves. Viewers get Open and Block only.
- **No doubles.** With the flag on, Stalwart copies (`airdCopy(event).kind === 'list'`) are left out of the event sets.
- **Encrypted tasks.** The title comes from the hidden copy's title (`☐ <calendarTitle>`, so "Aird task" counts as none), else "Task". The list name is left out. Nothing from Lists' internals is imported.
- **Live.** A topic-only source `apps/calendar/source.ts` (topics `planner:<username>`) plus a `chatSocket` listener. Any frame on the topic refetches after 400 ms, and so do reconnects and tab focus.
- **"To-dos" switch** under Other calendars (setting `calendar.todos`, account scope, on by default; shown with the flag only).

### Feed link reset (§5)
Profile → Mail and calendar, flag on: "Reset link" asks first, then calls `resetFeed()` and shows the new `url` and `webcalUrl` (`webcal://` is worked out from `url` if missing). The confirm and the group's hint say that task titles now appear in the feed.

### Polls (§9)
- **Form.** The kind (Pick one, Pick any, Rank them, Find a time) replaces the multi switch. Also new: "Close when enough people have voted" (quorum 1–10000) and "Show who voted". Kind, quorum and "Show who voted" lock after the first vote; single and multi can still swap, as before.
- **Time slots.** Each slot is a date, From, Until and an optional note, in the browser's zone. A new slot is a day after the last one. An end before the start runs past midnight.
- **Ranked ballot** (`ui/Ranked.tsx`):
  - Drag by the handle (pointer capture, drop line shown), the up/down buttons, or ArrowUp/ArrowDown on the focused handle. Moves are announced in a live region.
  - "Vote" / "Update my vote" sends `{ranking}`. "Take back" sends `myVotes: []`.
  - Rows count first choices.
- **Time polls** (`ui/Slots.tsx`, `data/busy.ts`):
  - Slots read "Tue 5 Jan, 10:00–11:00 · note", ticked like multiple choice.
  - Under each slot, the people show as free, busy or not known, from `GET /api/calendar/freebusy` (busy blocks only).
  - Who is asked: a private poll's people, else the organizer and named voters, plus me; at most 20 people and 42 days.
- **Decided** (`ui/Outcome.tsx`):
  - A "Decided" chip and "Decided: <answer>" with when.
  - Ranked polls add a "How it was counted" disclosure, round by round, saying which option went out.
  - "Create event" (organizer, time poll, winning slot) asks for the title, then calls `pollEvent`. On encrypted polls the prompt says the server can read the title.
  - "Make a task" sends "<question>: <answer>" to `planner.add-task`.
- **Quorum and named votes.** Chips "Closes at N votes" and "Shows who voted", "N more votes close it", "Picked by …" under options.
- **Remind** (organizer, open poll). `remindPoll`, then the button stays off for the hour: from `nextAt`, or from the 429's `retryAfter`. The time is kept on the device (`aird.next.polls.reminded`), so a reload keeps it off.
- **Encrypted polls.** `sealPoll` now keeps the other option fields, so slot times stay plain and only labels are sealed.
- **Hidden `polls.vote` action.** Selection `[{kind: 'polls.poll', id}]` opens a vote dialog (`ui/VoteDialog.tsx`, watching the record with `useRecord`).

### Chat cards (`MessageBubble.tsx`, flag on)
- List cards show a progress ring (inline SVG, utility classes).
- Poll cards get a "Vote" button that runs `polls.vote`, falling back to the poll's page.
- Cards of kind `line` (card id = item id, `snapshot.done`) get a tick button. It calls `changeTask` at once and goes back if refused, with toasts, plus "Open task".
- The message menu gets "Add as task": `planner.add-task` with `[{kind: 'chat.message', id, title: <message text, up to 2000 chars>, url}]`.
- `Composer.tsx` and `collab.ts` were not touched.

### Notifications (§8)
- Icons for the nine new kinds: `list.assigned` user-plus, `list.taken` user, `list.status` circle-check, `list.comment` message, `list.overdue` circle-alert, `planner.digest` sun, `poll.closing` clock, `poll.remind` bell, `poll.decided` flag.
- Each has a short name (`kindLabel`), shown as the kind icon's tooltip.
- Muting: `planner.digest` → "Turn off updates like this". The others keep the list/poll wording.
- **Daily digest** (Profile → Notifications, flag on): a switch (08:00 by default), the time and "Also email me", through `getSettings`/`putSettings`. Every save sends this browser's zone. A refusal puts the old value back and shows the reason; a failed load shows Try again.

## Files
- **Calendar.** New: `model/todos.ts`, `model/todos.test.ts`, `todos.ts`, `Todo.tsx`, `source.ts`, `todos.test.tsx`. Changed: `CalendarScreen.tsx`, `TimeGrid.tsx`, `MonthView.tsx`, `AgendaView.tsx`, `Aside.tsx`, `context.ts`, `settings.ts`, `fixtures.tsx` (`meFlags`), `calendar.css`, `i18n/en.json`. The generated source registry was refreshed with `node scripts/gen-web.mjs`.
- **Polls.** New: `data/busy.ts`, `data/remind.ts`, `ui/Ranked.tsx`, `ui/Slots.tsx`, `ui/SlotsField.tsx`, `ui/Outcome.tsx`, `ui/VoteDialog.tsx`, `planner.test.tsx`. Changed: `data/model.ts`, `data/store.ts`, `e2ee/write.ts`, `ui/PollView.tsx`, `ui/PollDialog.tsx`, `actions.ts`, `polls.css`, `i18n/en.json`, `fixtures.tsx` (`meFlags`; ranked votes stored and answered as the server does), `data/model.test.ts`, `e2ee.test.tsx`.
- **Chat.** `ui/MessageBubble.tsx`, `i18n/en.json`. New: `ui/MessageBubble.planner.test.tsx`.
- **Notifications.** `data/format.ts`, `data/format.test.ts`, `ui/NotificationList.tsx`, `i18n/en.json`.
- **Profile.** `pages/mail.tsx`, `pages/notifications.tsx`, `i18n/en.json`. New: `planner.test.tsx`.
- **Features.** `web/features/calendar.yml` (2 items), `web/features/polls.yml` (4 items).

## Tests run
All with `--maxWorkers=2`, niced:
- **Calendar:** 14 files, 224 tests, all passing. New: `todos.test.tsx` (10), `model/todos.test.ts` (6).
- **Polls:** 7 files, 52 tests. New: `planner.test.tsx` (11), plus 2 model tests and 1 e2ee test.
- **Notifications:** 4 files, 34 tests (1 new).
- **Profile:** 9 files, 66 tests. New: `planner.test.tsx` (5).
- **Chat:** 55 files, 423 tests. New: `MessageBubble.planner.test.tsx` (5).
- `npx tsc -p web --noEmit`: clean in my files. The only errors were in others' files: `lib/planner/capture.ts`, `lists/data/comments.ts` and `lists/ui/TaskFields.tsx` at the time.
- `npx eslint` on all my files: clean.
- The private-name grep over my files found nothing.

## Not done
- No server path posts a `line` chat card yet. The web handles one when it comes.
- "Create event" only for the winning slot. A time poll that closed with no votes has no button.
- Dragging to-dos is mouse only, so touch scrolling isn't blocked. Touch and keyboard use the menu moves.
- Open ranked polls show first-choice counts only. The full runoff shows once decided, from the server's `result`.
- Not run in a real browser. Playwright and the build were left alone, as the rules say.

## Needs from others
- **Builder C (Planner/Lists): `planner.add-task`** (hidden).
  - The text is the `title` of the first selection ref whose kind isn't `lists.list`.
  - Chat sends `{kind: 'chat.message', id, title, url}`; Polls sends `{kind: 'lists.item', id: '', title}`. An optional `{kind: 'lists.list', id}` names the list.
  - Without the action, Polls and chat say "Tasks aren't available here."
- **Builder C: `planner.open-task`** (hidden): selection `[{kind: 'lists.item', id: <itemId>, title}]`. The calendar falls back to `/lists?note=<id>`.
- **`@lib/planner` owner:** a public helper to open a sealed task's text would let the calendar show real titles for encrypted lists. Today it uses the copy titles, which follow `hideCalendarTitles`.
- **`@lib/planner/api.ts` owner:** `resetFeed()`'s type says `{url}` but the server sends `{url, webcalUrl}`; I read both. `remindPoll` sends no `push`, so an encrypted poll's reminder uses the server's general words.
- **Chat owner:** the list ring uses utility classes because `chat.css` isn't mine. Move them there if you like.

## Risks
- Any frame on `planner:<username>` refetches the whole range: up to 4 pages of 500. Per-id fetches would be lighter.
- Free/busy needs the `calendar_freebusy` flag. Without it, slots simply show no marks.
- The poll fixtures now return the record for ranked updates, like the real server. Other updates still answer `null`, as before.
