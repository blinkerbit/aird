# Planner builder C: the Planner section, Lists task features, words read as typed (web)

Built 2026-12-22, against [docs/planner-api.md](../planner-api.md), `web/src/lib/planner/{types,api}.ts` and the lead's notes. Everything new shows only when `useMe()?.flags['planner']` is true. With the flag off, Lists and Polls are as before: the existing Lists tests pass unchanged, and `apps/lists/planner.test.tsx` checks the flag-off case again.

## What was built

### The Planner (`/planner`, `apps/planner/`)
- **One nav entry.** "Planner" stands in for Lists and Polls (`nav.replaces`, see Shell below).
- **Rail** (`ui/PlannerRail.tsx`): My tasks and Decisions, then a Lists | Polls switch holding Lists' own rail (groups, pins, progress rings) or Polls' list. It also has New list, New from template and New poll. The switch is remembered per device (`planner.rail`) and follows what is open.
- **Main pane** (`PlannerScreen.tsx`):
  - `?list=<id>[&note=<line>]` shows Lists' `ListView`.
  - `?note=<line>` alone finds its list through `/api/next/lists/find`.
  - `?poll=<id>` shows `PollView`.
  - `?view=decisions` and `?view=tasks` show those panes. On tablets and desktops, My tasks fills the pane whenever nothing else is open.
  - `?newList=1` and `?newPoll=1` open the forms.
  - On phones the rail shows first. My tasks and Decisions have a back link.
- **Old links.** `/lists…` and `/polls…` (`?id=`, `?note=`, `?new=1`, `#id`) open in the Planner through `legacyUrls` (`plannerUrl` in `manifest.ts`), only while the flag is on. Lists' screen also moves a tile still open on `/lists`.
- **Lazy.** The manifest is all that is in the first load. Screens, actions and the Lists/Polls code load with the route or the action.
- **Bridges.** `lists-bridge.ts` and `polls-bridge.ts` are the only places the Planner imports another section. Each line has `// eslint-disable-next-line aird-web/boundaries -- …`.

### My tasks (`ui/MyTasks.tsx`, `data/group.ts`, `data/tasks.ts`)
- **Groups:** Overdue (open tasks only), today and the next 6 days, later days with tasks, then No date. Empty coming days show while a task is dragged, to drop on.
- **Scope:** Assigned to me, Created by me or All I can see (setting `planner.scope`). A Show finished switch.
- **Filters:** list, tag and priority. Saved filters go through `getFilters`/`putFilters`.
- **Rows:** tick (my part when everyone must finish), drag to a day, a menu (Today, Tomorrow, Next week, No date, Take it, Drop it), and Take it on a task nobody has.
  - Every change shows at once and goes to `changeTask`. Moving a task offers Undo.
  - A refusal puts the task back with the reason (the contract codes are mapped).
  - Moving keeps a time. A day-only task sends `dueAt` and `dueDate` together.
- **Live:** a watch on Lists' account `~planner:<me>` makes the engine follow `planner:<me>`. Any `live_state` on it, or the socket coming back, reads again after 400 ms.
- **Encrypted lists:** words, tags and list titles are opened with Lists' `openLine`/`openList`.
- **Add box** at the foot: Lists' `QuickAdd`, which reads the words as they are typed and has a list picker.

### Decisions (`ui/Decisions.tsx`)
Closed or decided polls, newest first. Each shows "Decided: <answer>" (or No winner), when it closed and the votes.

### Templates (`templates.ts`, `ui/NewFromTemplate.tsx`, `lists/data/fromTemplate.ts`)
- Five built-ins: team meeting, project launch (Board), moving house (Timeline), welcome a new person, trip. Their words are in the catalogue, and they are made line by line on this device.
- Your own templates (Save as template in a list's menu: `createList({copyOf, isTemplate: true})`) are copied by the server. They are left out of the rail.

### Lists task features (`apps/lists/`)
- **Model and store:** status, priority, start, dueDate, repeat, assignees, allMustFinish, blockedBy, commentCount, subtasks, roles, view, hideCalendarTitles, isTemplate.
  - Done and status are kept as one thing (`statusFor`).
  - `take`, `drop`, `finish`, `assignees` and `calendarTitle` are sent but not shown as fields.
- **Line chips** (`ui/outline/TaskChips.tsx`):
  - doing or blocked, the priority flag, a start still to come, repeat;
  - Waits on (pointing at it lights up the lines it waits on; a press goes to the first);
  - "2 of 5" sub-tasks done (from the lines under it, else the server's count) and "2 of 3" people finished;
  - comments;
  - avatars, or an empty circle with Take it.
  - The checkbox ticks my own part on an everyone-must-finish task.
- **Details** (`ui/TaskFields.tsx`, `ui/ItemDialog.tsx`):
  - Status, Priority, Start and Repeat (choices from the due day; a repeat with no due sets today's).
  - A date with no time sends `dueDate`.
  - People: a picker for editors, else avatars. Take it, Drop it and Finish my part buttons, and an Everyone must finish switch.
  - Waits on.
  - The calendar note for end-to-end lists.
- **Comments** (`ui/Comments.tsx`, `data/comments.ts`): list, add, edit and delete (with a confirm). They are reloaded on the `lists` topic frame `{comments: <itemId>}`.
  - On end-to-end lists the body is sealed under `comment:<id>`, with the id from `POST /api/next/lists/e2ee/claim {kind: 'comment'}`. The POST then sends `{id, body, mentions, push}`.
- **List settings** (`ui/ListDialog.tsx`):
  - What each person added one by one may do (Can edit, Can comment, Can view).
  - The view the list opens in.
  - On end-to-end lists, Hide task titles in calendars. Turning it back off sends the titles again from this device (`resendCalendarTitles`).
- **Calendar titles:** on end-to-end lists, `e2ee/write.ts` sends `calendarTitle` (the first line, at most 200 characters) for a checkbox line with a due date, unless the list hides titles. The list header says which.
- **Views** (`ui/views/`): each person picks a view (setting `lists.view`); the list's `view` is the default. A `?note=` link shows the outline.
  - Outline.
  - Board: status columns. Drag a card, or use ←/→ on a focused card; Enter opens it.
  - Timeline: bars from start to due, with dependency lines (red when late).
  - Workload: open tasks per person per week. A cell opens its first task.
- **Errors:** `refusal()` maps `bad_status`, `bad_priority`, `bad_repeat`, `bad_date`, `bad_dependency`, `repeat_needs_due`, `not_allowed` and `plain_rejected`, from a SetError description or the error body, to short messages.
- **Activity:** labels for `status`, `priority`, `start`, `repeat`, `assign`, `blocked` and `repeat-done`.

### Words read as typed (`lib/planner/capture.ts`, §10)
- **What it reads:**
  - a due day and time ("fri 5pm", "tomorrow at noon", "in 3 days", "the 15th", "end of month");
  - a start ("from mon", "from fri to mon");
  - a repeat, as an RRULE ("every other week", "every 2nd tue", "weekdays");
  - `@person` (from the list's people), `!high`, `!urgent`, `!low` and `#tag`.
- Locale-aware (12/1 in en-GB versus en-US, the week start) and zone-aware.
- **In the outline:** chips show under the line while it is typed.
  - Enter moves the parts into fields and leaves the rest as text.
  - The toast's Undo puts the words and fields back.
  - ✕ on a chip keeps those words.
  - The same reading happens in the My tasks add box and in `planner.add-task`.
- `lib/planner/sealed.ts`: `openTaskText` and `openListTitle` open an end-to-end task's words for other sections (the lead asked for this for calendar to-do rows). It loads `@lib/e2ee` only when something is sealed.

### Actions
- `planner.add-task`: the text is the `title` of the first ref whose kind isn't `lists.list`, and a `lists.list` ref is the list. It opens the add form.
- `planner.open-task` (hidden): `[{kind: 'lists.item', id}]` goes to `/lists?note=<id>`. The Planner takes that address while its flag is on; Lists shows it when the flag is off.
- `planner.open`.

## Shell and contract changes (minimal)
- `contracts/section.ts`: `NavEntry.replaces?: readonly string[]`, and a doc line saying `legacyUrls` of a flagged section apply only once the flag is on.
- `shell/state.ts`:
  - New export `flagOn(section, who = me.value)`.
  - `movedTo` skips sections whose flag isn't on.
  - New private `settledUrl()` applies `movedTo` (up to 3 steps) in `navigate()` and `openLink()`, so a moved URL opens its section in the right tile.
- `shell/frame.tsx`: `navSections()` shows a section with `nav.replaces` only once `/api/me` says its flag is on, and then hides the sections it replaces.
- `shell/main.tsx`: `RouterBridge` has one more effect. When `me` arrives, a URL that `movedTo` now moves is replaced.

## Tests
- `lib/planner/capture.test.ts`: 99 (86 phrases, clock pinned to Tue 22 Dec 2026 10:00 UTC).
- `lib/planner/sealed.test.ts`: 5.
- `apps/lists/planner.test.tsx`: 9.
- `apps/lists/planner-e2ee.test.tsx`: 3.
- `apps/planner/data/group.test.ts`: 6.
- `apps/planner/planner.test.tsx`: 13.
- All Lists tests pass (13 files), as do Polls (7 files, 52) and the shell's frame, workspace, command-bar and site tests (32).
- `tsc` is clean, and `eslint` is clean for these files except `lib/planner/api.ts` (below). `check-ownership` is clean.

## Left open
- `web/src/lib/planner/api.ts` (the lead's) imports `@engine`, which the boundaries rule forbids for `lib`. Either move the REST calls or allow `@engine` there.
- HTML5 drag doesn't work on touch. On touch, My tasks uses the row menu and the Board uses the Details status. The Timeline has no drag (bars open the task).
- The section catalogues load at start: about 2.3 KB gzip more for `planner` and 1.6 KB more for `lists`. The manifest adds roughly 0.5 KB to the initial JS; the build wasn't run here.
