# Planner: brief for the Android app

The server and web app now have the Planner: Lists and Polls as one planning space, with task fields, My tasks, calendar to-dos, comments, new poll kinds and a daily digest (`docs/planner-release.md`). The exact API is in `docs/planner-api.md`, which wins where this brief is shorter. Where the code and that contract differ, this brief follows the code, and "Code and contract" below lists each difference.

This brief says what the app has to change, in the order to build it, and how to check each part against a test server.

## Is the Planner on?

- Everything is behind the server flag `planner`. While it is rolled out, server config `planner_preview` = `{"people": [...]}` limits it to those people. A missing or empty list means everyone.
- **Read `GET /api/me` `flags.planner`.** It is false for anyone not on the list. Show Planner screens, fields and actions only when it is true. Read it again when the app comes to the front.
- Records may carry the new fields even when `flags.planner` is false for this person, because the server accepts and sends them whenever the flag is on. Parse them anyway, and treat missing fields as their defaults.
- With the flag off, `/api/next/planner/*`, comments, poll remind/event and feed reset answer `404 {"error": "disabled"}`. For someone not on the rollout list, the `/api/next/planner/*` routes also answer `404 disabled`.

## What changed under you

These reach the current app before it is updated, whenever the flag is on. "Rollout organizer" means the list's or poll's organizer is in the rollout.

1. **Calendar copies of list lines.** For rollout organizers, the old 15-minute busy copy for the organizer and the editor is replaced. Now each of the task's people gets a **free** entry: its assignees, else its line people, else the organizer.
   - With a `dueDate`, the entry is all-day on that day. Otherwise it is 15 minutes at `dueAt`. `remindAt` no longer moves it.
   - The title is `☐ <the line's text>` (spaces folded, 200 characters at most). The description is the list title, a blank line, then `<site>/lists?note=<itemId>`.
   - The entry goes when the task is done, loses its due date, stops being a checkbox, is deleted, or sits on a template list.
   - Its UID is `aird-list-<itemId>-<username>@<domain>`. If the app's calendar shows Planner to-dos itself (section 6), hide events with that UID shape so nothing shows twice.
   - Old copies change only when their line next changes, or after the admin runs the re-sync.
2. **Reminders go to the task's people.** On rollout organizers' lists, `list.reminder` goes to the task's people, not everyone on the list. It fires even while the `reminders` flag is off.
3. **The `remindAt` rule.** The new engine (`/api/next/lists/set`) drops `remindAt` without an error unless the `reminders` flag is on or the organizer is a rollout organizer. It used to store it. Read the saved record rather than assuming. The old `remind_at` on `/api/lists/...` still needs the `reminders` flag, as before.
4. **No cap on lists.** `/api/next/lists` now returns every list the person can open, not only those among the server's 200 newest. The old `GET /api/lists` is unchanged and still looks at 200 only.
5. **New notification kinds** arrive in `GET /api/next/notifications` and as pushes (section 7).
   - Pushes still come with `kind: "collab"` and tag `aird-n-<group>`. Their groups have more parts now, for example `list:<listId>:task:<itemId>`, so `collab_id` can be `<listId>:task:<itemId>`. Open the push's `url`. Don't read `collab_id` as a list id.
   - URLs are `/lists?id=<listId>&note=<itemId>`, `/polls?id=<pollId>` and `/planner`. Show unknown kinds with a plain bell.
6. **Encrypted lists need `calendarTitle`.** The text is sealed, so a calendar entry shows the plain `calendarTitle` the device sent. Today's app sends none, so tasks it dates on an encrypted list show `☐ Aird task`. If it changes a task's text, the entry keeps the last title the web sent.
7. **Old item routes.** `PATCH /api/lists/<id>/items/<itemId>` can't set the new fields. `GET /api/lists/<id>` now also carries them on each item, in snake_case: `status`, `priority`, `start_at`, `due_date`, `repeat`, `assignees: [{user, done_at}]`, `all_must_finish`, `blocked_by`, `comment_count` and `subtasks`.
   - Ticking a repeating task moves it to its next date, and it comes back unticked.
   - Ticking an everyone-must-finish task finishes it for everyone.
   - People the owner made commenters or viewers get `can_edit: false`, and `403` on edits. A commenter may still tick a task assigned to them.
8. **Losing access.** When someone loses access to a list, they come off its open tasks.
9. **Old poll routes.** A time slot with no label reads like `Tue 23 Dec 15:00–16:00 UTC`. `PATCH /api/polls/<id>` that changes a ranked or time poll's options or `allow_multi` answers `400 {"error": "Could not update poll"}`. Votes cast through the old routes count towards a quorum. An old single pick on a ranked poll counts as that voter's only choice.

## 1. Task fields

Lines are `ListItem` records (`/api/next/lists/get|set`, account = the list id). With the flag on, every line also has the fields below. Lines that aren't checkboxes carry the defaults.

| Field | Type | Default |
|---|---|---|
| `status` | `todo`, `doing`, `blocked` or `done` | `todo` (`done` when ticked) |
| `priority` | `none`, `low`, `normal`, `high` or `urgent` | `none` |
| `startAt` | ISO time or null | null |
| `dueDate` | `YYYY-MM-DD` or null (null when there is no `dueAt`) | null |
| `repeat` | RRULE body, e.g. `FREQ=WEEKLY;BYDAY=MO` (null when there is no `dueAt`) | null |
| `assignees` | `[{user, doneAt}]`, sorted by name | `[]` |
| `allMustFinish` | bool | false |
| `blockedBy` | line ids in the same list | `[]` |
| `commentCount` | number | 0 |
| `subtasks` | `{done, total}` of the checkbox lines indented under it, or null | null |

Read an unknown `status` as `todo` and an unknown `priority` as `none`.

**Sending.** Send `{type: "ListItem", account: <listId>, update: {<itemId>: {...}}}`, or the same fields in `create`. The fields are `status`, `priority`, `startAt`, `dueDate`, `repeat`, `assignees` (the whole list of usernames), `allMustFinish` and `blockedBy` (the whole list), plus the actions in section 2.
- For each field, the newest edit wins, by `editedAt` as today. `assignees` merge person by person.
- At most 50 assignees and 50 blockers.
- RRULE keys: `FREQ` (`DAILY`, `WEEKLY`, `MONTHLY` or `YEARLY`), `INTERVAL`, `BYDAY`, `BYMONTHDAY`, `BYMONTH`, `COUNT`, `UNTIL` and `WKST`, 200 characters at most. A leading `RRULE:` is dropped.

**Refusals** come in `notCreated`/`notUpdated` as SetErrors. The code is in `description`:
- `{"type": "invalidProperties", "description": "bad_status", "properties": ["status"]}`, and likewise `bad_priority`, `bad_repeat` and `bad_date` (for `startAt` or `dueDate`). Several bad fields are joined with ", ".
- `invalidProperties` with `repeat_needs_due` or `bad_dependency` (not in the list, the line itself, or a loop).
- `{"type": "forbidden", "description": "not_allowed"}` (section 3).

**Dates.**
- `dueAt` stays the instant used for sorting, overdue and reminders.
- **A day with no time:** send `dueDate` and also `dueAt` = 09:00 that day in the phone's zone, as the web does. With `dueDate` alone, the server uses 09:00 in the zone from the person's Planner settings (UTC if none was saved).
- `dueAt` alone clears `dueDate`. `dueAt: null` also clears `dueDate`, `repeat` and the calendar title.
- Setting `dueAt` with no reminder also sets `remindAt` to it, as before.
- Turning a line into a non-checkbox clears status, dates, repeat and calendar title.

**Done and status are one thing.** `done: true` sets `status: done`, and `status: done` sets `done: true`. `done: false` sets `todo`, unless the same patch sets another status. Any other status sets `done: false`.

**Repeat.** Ticking a repeating task (`done: true` or `status: done`) doesn't leave it done.
- It moves `dueAt` (with `dueDate`, `startAt` and `remindAt` by the same step) to the rule's next date after the current due day. Past dates are skipped, the wall-clock time is kept, and `COUNT` counts down.
- It comes back `done: false`, `status: todo`, with every assignee's `doneAt` cleared. The activity log gets `repeat-done`.
- When the series is over (`COUNT` used up, past `UNTIL`), the tick stays.
- So after a tick, read the record: show "Next: Mon 28 Dec" and no Undo.

**Sub-tasks** are the outline: checkbox lines indented under a checkbox. Show `subtasks` as "2 of 5". Show `blockedBy` as "Waits on", and let a tap go to the first line it waits on.

## 2. Assignees, Take it, everyone must finish

- **Actions** (in an item update, or in the quick change of section 5):
  - `take: true` adds the caller as an assignee;
  - `drop: true` removes them;
  - `finish: true|false` sets the caller's own part.
- **Finishing:**
  - `finish: true` from someone who isn't an assignee takes the task and finishes it. `finish: false` from someone who isn't an assignee is ignored.
  - Without `allMustFinish`, `finish: true` completes the task.
  - With `allMustFinish`, the task is done once every assignee has a `doneAt`. Show "2 of 3".
  - `done: true` from an editor or owner finishes it for everyone. Unticking clears everyone's part.
  - A commenter's tick on an `allMustFinish` task counts as their own `finish`.
- **Assigning someone who can't open the list** makes them a line person of that task. Only an owner or editor who may pass the list on (`mayShare`) can do this; anyone else gets `forbidden` / `not_allowed`.
- **On screen:** avatars for assignees, or an empty circle with **Take it** when there are none. The details screen has **Take it**, **Drop it**, **Finish my part** and an "Everyone must finish" switch. For editors, a people picker. On an `allMustFinish` task, the checkbox ticks my own part.

## 3. Roles and list settings

- **Fields on `List` records:**
  - `role` is the reader's own role: `owner`, `editor`, `commenter` or `viewer`;
  - `roles` is `{username: role}` for the participants, sent to the owner only;
  - `view`, `hideCalendarTitles` and `isTemplate`.
- **How today's access maps:** the organizer is the owner; on a `readOnly` list everyone else is a viewer; then a role the owner gave wins; people who can edit are editors; line people who aren't participants are commenters; anyone else who can open it is a viewer.
- **The owner sets roles** with a `List` update `roles: {"ben": "commenter", "cleo": null}`. `null` means back to editor. Anyone named who isn't on the list is added.

| Action | Owner, editor | Line person | Commenter | Viewer |
|---|---|---|---|---|
| Edit lines, set fields, assign others, dependencies | yes | own line only | no | no |
| `take` / `drop` / `finish` | yes | yes | yes | no |
| Tick or set the status of a task assigned to them | yes | yes | yes | no |
| Comment | yes | yes | yes | no |
| Read | yes | yes | yes | yes |

- **Refusals:** `take`, `drop` or `finish` from a viewer gets `forbidden` / `not_allowed`. An edit the role doesn't allow gets `forbidden` / "This list is read-only for you.". Hide what the role can't do, but still handle the refusal.
- **List settings:**
  - `view` is the list's default view: `outline`, `board` (columns by status), `timeline` or `workload`. The owner and editors set it. Each person may switch on their own device. Read unknown values as `outline`.
  - `isTemplate` (owner) marks a template. Leave template lists out of the main list.
  - `hideCalendarTitles` (owner) is covered in section 6.
  - A non-owner changing an owner-only field gets `forbidden` / "Only the list's owner can change that.".

## 4. Comments

- **Routes:**
  - `GET /api/next/lists/<listId>/items/<itemId>/comments` → `{comments: [{id, author, body, createdAt, editedAt}]}`. Oldest first, the newest 1000 at most.
  - `POST …/items/<itemId>/comments` `{body, mentions?, push?}` → the comment. Owners, editors, commenters and the line's people may comment; anyone else gets `403 not_allowed`.
  - `PATCH /api/next/lists/<listId>/comments/<id>` `{body}` → the comment. The author only.
  - `DELETE /api/next/lists/<listId>/comments/<id>` → `{deleted: <id>}`. The author or the list's owner.
  - Missing list, line or comment: `404 not_found`.
- **Plain lists:** the body is trimmed, at most 8000 characters. Empty gives `422 empty`; too long gives `413 too_large`. `mentions` are usernames.
- **Encrypted lists:**
  1. Claim an id: `POST /api/next/lists/e2ee/claim {"kind": "comment"}` → `{id}`. You get `409 not_on` if this person's encryption isn't on. A claim lasts 24 hours.
  2. Seal the text as field `comment:<id>` in space `list:<listId>`.
  3. Send `POST {id, body: <sealed>, mentions, push}`. `push` is a sealed push with the first line.
  - Refusals: a plain body gives `422 plain_rejected`; an id you didn't claim gives `422 claim`; an id already used gives `409 conflict`.
  - An edit seals again under the same field.
- **Live:** readers get `{"type": "live_state", "topic": "lists", "accountId": "<listId>", "changed": {"comments": "<itemId>"}, "at": …}`. Fetch that line's comments again. The line's `commentCount` changes with its usual `ListItem` state.
- The task's people, its creator and anyone mentioned get `list.comment`.

## 5. My tasks

**Read:** `GET /api/next/planner/tasks` takes these parameters:

| Parameter | Values |
|---|---|
| `scope` | `assigned` (default: mine, plus tasks with no assignees where I'm a line person), `created`, `all` (tasks I can see that have a due date or are mine) or `calendar` |
| `from`, `to` | `YYYY-MM-DD`, inclusive, compared with the due day in `zone` |
| `zone` | IANA name, default `UTC` |
| `includeDone` | `0`/`1` (or `true`/`false`), default `0` |
| `limit` | 1–500, default 200 |
| `cursor` | from the last page |

- **Reply:** `{items: ListItem[], lists: {<listId>: {id, title, e2e, role, organizer}}, cursor: string | null}`. Items come in due order with undated ones last, then by list and outline order.
- On encrypted lists, line text and list titles are sealed. Open them as Lists does.
- A bad parameter gives `400 bad_request` with `detail` naming it.
- `calendar` is `assigned` plus tasks with no assignees on lists I own, but only tasks that have a due date, within `from`–`to`. Open overdue tasks always come too.
- **Screen:** groups Overdue, Today, the next 6 days, Later and No date. Scope choices "Assigned to me", "Created by me" and "All I can see", plus a "Show finished" switch and filters by list, label and priority. Row actions: tick, Today, Tomorrow, Next week, No date, Take it and Drop it. An add box at the foot (section 9).

**Quick change:** `POST /api/next/planner/tasks/<itemId>` `{done?, status?, dueAt?, dueDate?, take?, drop?, finish?}` → the line record. It runs the same checks as `set`.
- An unknown key gives `400 bad_request`.
- A task you can't see gives `404 not_found`.
- A refusal by role gives `403 not_allowed`.
- A bad value gives `422` with the code (`bad_date`, `repeat_needs_due`…), or `invalid`, and `detail` naming the fields.
- Show the change at once, and put it back with the reason if refused. Moving a day-only task sends `dueDate` and `dueAt` together. A timed task keeps its time.

**Live:** add `planner:<username>` (your own name only) to the topics in `live_subscribe` on `/ws/chat`. The list replaces the old one, so send all topics every time.
- Frames look like `{"type": "live_state", "topic": "planner:ana", "accountId": "<listId>", "changed": {"tasks": "<id>,<id>"}, "at": …}`.
- `tasks` names the lines that changed. An empty value means a change whose lines aren't known. Either way, fetch the tasks again; the web waits 400 ms first, and also fetches after reconnecting.

**Saved filters:** `GET /api/next/planner/filters` → `{filters: [{id, name, query}]}`. `PUT` the same shape to replace them all.
- At most 50. `name` is 1–80 characters. A missing `id` is made for you.
- `query` holds the GET parameters plus `labels`, `priority` and `listIds` (arrays).
- Errors: `422 bad_filter` (detail: the key), `422 too_many`, `413 too_large`.

## 6. Calendar entries

The server makes the outside-calendar entries ("What changed under you" 1). The app does this:

- **Its own calendar screen:**
  - show a to-do row per day from `scope=calendar&from&to&zone&includeDone=1`, with overdue open tasks on today;
  - draw a tick box (hollow or filled), the time, the title and the assignee's avatar, with a red edge when overdue;
  - ticking or moving a day uses the quick change;
  - hide the Stalwart copies (UID `aird-list-…`) so nothing shows twice.
- **`calendarTitle` on encrypted lists only.** Send the line's first line, in plain, 200 characters at most.
  - Send it with every create or update of a checkbox line that has, or gets, a due date, whenever text, `dueAt`, `dueDate` or `kind` change.
  - It needs the `e2ee` flag; without it the field is refused. Plain lists ignore it. The server never sends it back.
  - Don't send it when the list has `hideCalendarTitles`.
  - The list's encryption note should say "Task titles show in calendars".
- **`hideCalendarTitles`** (owner, any list) makes entries say `☐ Aird task` with "Aird list" as the description, and drops stored titles. When the owner turns it off on an encrypted list, the device must send `calendarTitle` again for each open dated checkbox it can open, as one `set`.
- **Feed link:** `POST /api/next/calendar/feed/reset` → `{url, webcalUrl}`. The old `/calendar/feed/<token>.ics` then answers 404. Ask first, and say that task titles now appear in the feed. You get `404 disabled` without the Planner, and `404 not_found` (`mail_off`) without Aird mail.

## 7. Notifications and the digest

| Kind | To | Title | Open |
|---|---|---|---|
| `list.assigned` | someone assigned by another person | "<name> assigned you a task" | the line |
| `list.taken` | the task's creator | "<name> took a task" | the line |
| `list.status` | the task's people and creator, only for tasks with assignees or line people | "<name> marked a task to do / doing / blocked / done" | the line |
| `list.comment` | the task's people, creator, mentions | "<name> commented on a task" | the line |
| `list.overdue` | the task's people, once, the day after it was due | "A task is overdue" | the line |
| `planner.digest` | the person, at their time | "Your day: N due, M overdue" | `/planner` |
| `poll.closing` | people who may vote and haven't, a day and an hour before the close | "A poll closes soon" | the poll |
| `poll.remind` | the same people, when the organizer taps Remind | "<name> asked for your vote" | the poll |
| `poll.decided` | voters and the organizer | "A poll was decided" | the poll |

- On plain lists the body is "<first words> · <list title>". On encrypted ones it is "Open the list to see it", and the push carries the device's sealed `push` from the change that caused it (for `list.overdue`, its `remindPush`).
- These kinds mute with Lists (`list.*`, `planner.*`) or Polls (`poll.*`). The Lists filter covers `planner.` too.
- Alerts are sent only for rollout organizers' lists and polls. Overdue alerts cover tasks due in the last 2 days, so turning the Planner on doesn't flood anyone.

**Digest settings** (Profile → Notifications):
- `GET /api/next/planner/settings` → `{digestTime: "HH:MM" | null, digestEmail, zone}`. Until the person saves, it is `{"digestTime": null, "digestEmail": false, "zone": null}`: no digest, and no zone saved (the server uses UTC).
- **When `zone` is null, save the phone's zone** (`PUT` the GET's answer with `zone` set), as the web does the first time the Planner opens. Otherwise a weekly repeat ticked in Sydney or before 05:30 in India moves to the wrong day. A `PUT` with `zone: null` keeps what is saved.
- `PUT` takes any of those fields. Errors: `400 bad_request` (unknown key, `digestEmail` not a bool), `422 bad_time`, `422 bad_zone`.
- UI: a switch (08:00 when turned on), the time, and "Also email me".
- **Send the phone's zone** with every save, and when the phone's zone changes. The server also uses it for day-only dates and repeat moves.
- The digest goes once a day, at most 3 hours late, and not at all when nothing is due or overdue. The email names plain tasks and counts encrypted ones ("3 tasks in 2 encrypted lists").

## 8. Polls

`Poll` records (`/api/next/polls`) gain:
- `kind` (`single`, `multi`, `ranked` or `time`), with `multi` true only for `multi`. Read an unknown kind as `single`.
- `quorum` (number or null) and `showVoters`.
- Options gain `startsAt`/`endsAt` (time polls, else null) and `voters` (only with `showVoters`). On ranked polls, `others` and `voters` count first choices.
- `myRanking` (ranked polls).
- `result` = `{winner, rounds: [{counts: {optionId: n}, out}], decidedAt}`, only once closed, else null.
- `liveResult` = `{winner, rounds}` while a ranked poll is open ("If it closed now"), else null.
- `decided` (closed).

**Creating:** `create` takes `kind`, `quorum` (1–10000) and `showVoters`, as well as today's fields.
- A time poll's `options` are 2–50 slots, `{id?, label?, startsAt, endsAt}`: the end after the start, no two slots alike, the label optional.
- On an encrypted poll, slot times stay plain and labels are sealed or empty. The device chooses the option ids, as today.
- After the first vote, `kind`, `quorum` and `showVoters` are refused with `invalidProperties` / `voted`. Single and multi may still swap.
- Changing a poll to `time` without slots gives `invalidProperties` / `slots`.

**Voting:**
- Single, multiple and time polls take `myVotes`, as today; a time poll ticks every slot that suits.
- Ranked polls take `{ranking: [optionId, …]}`: at least one, no repeats. `myVotes` there is read as a ranking in its order, and `myVotes: []` takes a vote back.
- A vote on a closed poll gives `forbidden` / `closed`.
- **Ranked ballot:** drag handles plus up/down buttons. Open polls show first-choice counts.
- **Counting:** instant runoff. The fewest first choices go out each round; a tie for last drops the option listed last, and a tie for most votes goes to the option listed first.
- **Once decided:** show "Decided: <answer>", and for ranked polls a "How it was counted" view built from `rounds`.

**Quorum and deadline:**
- For rollout organizers, the vote that reaches `quorum` voters closes and decides the poll.
- A past deadline also decides it; reopening (a later `closesAt` or none) undecides it.
- Show "Closes at N votes" and "N more votes close it".

**Remind:** `POST /api/next/polls/<id>/remind {push?}` (organizer) → `{sent, nextAt}`.
- `409 closed` when the poll is closed.
- `429 too_soon` with `retryAt` and `retryAfter`, plus a `Retry-After` header. Keep the button off until then, also across restarts.
- `403 forbidden` if you aren't the organizer; `404 disabled` if the organizer isn't in the rollout.

**Event from a time poll:** `POST /api/next/polls/<id>/event {optionId?, title}` → `{eventId, optionId, again}`. Without `optionId` the winner is used; after a tie or no votes the organizer must pick a slot. A poll has one event: asking again returns it with `again: true`. It needs the `calendar` flag too.
- It makes an event in the organizer's calendar, inviting the voters who picked that slot. Asking again for the same slot returns the same event.
- Errors: `409 open`, `422 not_time`, `422 malformed` (`title` 1–200 characters, `optionId`), `409 no_mailbox`, `502 calendar_unavailable`.
- On encrypted polls, warn that the server can read the title.
- Offer it for the winning slot.

**Decisions:** show closed polls the person can see, newest first, from the poll records. There is no route for this. Each closed poll offers "Make a task": add "<question>: <answer>" through the add box of section 9.

## 9. Natural-language entry

The server parses nothing, so the app must read the words on the device, as the web's `web/src/lib/planner/capture.ts` does. Do this in the line editor, the My tasks add box and "Add as task" from a chat message.

- **Chips while typing:** show each recognised part as a chip ("Fri 25 Dec, 17:00").
  - Enter moves the parts into fields and leaves the rest as the text.
  - Undo puts the words back.
  - ✕ on a chip keeps those words as text.
  - Nothing is removed without being shown.
- **What it reads** (English; in the person's zone and locale):
  - **due:** today, tomorrow, tonight (20:00), eod (17:00), fri, this fri, next fri (next week's), 9 dec, dec 9th, the 15th, 12/1 (in the locale's order), 24.12, 2026-12-30, in 3 days, in 2 weeks, in 2 hours, in a week, end of week or eow (Friday), end of month, end of next week (Friday), this week (Friday), next week and early next week (Monday, in every locale), mid next week (Wednesday), next month (the 1st), next month on the 10th, the 10th of next month, on 25th, day after tomorrow, first monday of january, last friday of march, this weekend (Saturday), in half an hour, in an hour and a half;
  - **due times:** 5pm, 5:30 pm, 17:00, noon, midnight, morning (09:00), afternoon (15:00), evening (18:00), this morning / this afternoon / this evening (today at those hours), tonight 8pm, and "at 5" (1–7 after "at" means pm). "by", "due", "on", "before" and "until" in front belong to the date;
  - **start:** "from mon", "starting 9 dec". "from fri to mon" is a start and a due;
  - **repeat**, as an RRULE: daily → `FREQ=DAILY` (also weekly, monthly, yearly); every 2 weeks or every other week → `FREQ=WEEKLY;INTERVAL=2`; every weekday → `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR`; every mon and thu or on mondays → `BYDAY=MO,TH` / `BYDAY=MO`; every last fri → `FREQ=MONTHLY;BYDAY=-1FR`; every first monday → `BYDAY=1MO`; every 15th → `BYMONTHDAY=15`; every last day (of the month) → `BYMONTHDAY=-1`; quarterly → `FREQ=MONTHLY;INTERVAL=3`; every 14 feb → `FREQ=YEARLY`; weekly on tuesdays → `BYDAY=TU`; a repeat's first day is its start day when one is given;
  - **repeat end:** until, till, through, thru, ending, or "for 2 weeks" after a repeat, even with its time between ("every day at 9am until jan 31") → `UNTIL` = the end of that day in the person's zone, in UTC form. Alone, "until jan 31" is still a due;
  - **remind:** "remind me 30m before", "remind 1 day before" (needs a due), "remind me at 4pm" or "remind me tomorrow at 9" beside a due → `remindAt`. A leading "remind me to …" is dropped from the text, and its when is the due;
  - **people:** `@ben`, a username or first name among the list's people. It becomes an assignee;
  - **priority:** `!urgent`, `!high`, `!normal` (or `!medium`), `!low`, or `!1`–`!4`, or `p1`–`p4` as a whole word;
  - **labels:** `#errands`.
- **What stays text:** a month alone ("Ask May"); an ordinal before a noun ("on 2nd floor"); "sat", "sun" or "wed" alone; "tom", "now", bare numbers ("buy 15 eggs") and fractions ("1/2 cup"); `#123`; an `@name` who isn't on the list; links, `$$` references and email addresses.
- **Choices:** a weekday means the coming one, today included, unless its time has passed. A date already past this year means next year ("9 dec" on 22 Dec 2026 is 2027-12-09). A time alone means today, or tomorrow if it has passed.
- **Into fields:** a due time gives `dueAt` and `dueDate: null`; a day alone gives `dueDate` and `dueAt` = 09:00 that day; a start gives `startAt` = 00:00 that day; a repeat with no due day takes its first date as the due day (09:00, with `dueDate`).
- **Check against these,** with the clock at Tue 22 Dec 2026 10:00 UTC, en-GB, and people ben and ana:
  - "call vendor fri 5pm @ben !high" → text "call vendor", due 2026-12-25 17:00, ben, high;
  - "water plants tomorrow" → due 2026-12-23 (day only);
  - "standup every weekday 9am" → `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR`, due 2026-12-23 09:00;
  - "trip from fri to mon" → start 2026-12-25, due 2026-12-28;
  - "#errands milk !low" → text "milk", label errands, low.

  The web's test file `web/src/lib/planner/capture.test.ts` has 86 more.

## Code and contract

Where these differ from `docs/planner-api.md`, the code wins:
- **Live frames:** My tasks sends `changed: {tasks: "<id>,<id>"}` with `accountId` = the list, not `{kind, listId, itemIds}`; an empty value means fetch everything again. Comments send `changed: {comments: <itemId>}` on topic `lists`.
- **Sealed comments:** the POST must carry `id`, claimed with `{kind: "comment"}`. Extra errors: `422 claim`, `409 conflict`, `409 not_on`; for plain bodies `422 empty` and `413 too_large`.
- **Feed reset** returns `{url, webcalUrl}`, and without Aird mail answers `404 not_found` (`mail_off`).
- **Calendar entries:** `hideCalendarTitles` also works on plain lists, and hides the list title in the description. Template lists get no entries. On everyone-must-finish tasks, people who have finished lose theirs.
- **Dates and reminders:** `dueDate` alone means 09:00 in the zone from the person's Planner settings, not the phone's. `dueAt` alone clears `dueDate`. `remindAt` is dropped silently, not refused.
- **Finishing:** without `allMustFinish`, `finish: true` completes the task. `finish: false` from someone who isn't an assignee is ignored. A commenter's tick on an `allMustFinish` task is their own part.
- **Polls:** quorum closing, `poll.closing`/`poll.decided` and the closing timers happen only for rollout organizers, and the closing reminders also need `next_timers`. Remind answers `{sent, nextAt}`, with `429 too_soon` (`retryAt`, `retryAfter`) and `409 closed`, and never reminds the organizer. Event also needs the `calendar` flag, has the extra errors in section 8, and returns the poll's one event when asked again (`again: true`). `result` is null until a poll closes; open ranked polls carry `liveResult`.
- **Notifications:** `list.status` goes only for tasks with assignees or line people; plain checklists keep their usual change alert.
- **Rollout:** comment routes need only the flag, not the rollout list. Their alerts follow the organizer's rollout.
- **Old routes:** the old `GET /api/lists` still looks at 200 lists. With the flag on, the old list detail carries the Planner fields in snake_case.

## How to test (against a test server)

Use a staging copy (`scripts/staging/README.md`) and its test accounts `ana`, `ben` and `cleo` only. Never assign or invite real people. Seed it with `AIRD_STAGING_FLAGS="planner=1,e2ee=1" scripts/staging/up.sh --seed`; the seed already turns on `next_timers`, `calendar` and `calendar_freebusy`. Have the server admin set `planner_preview` to `{"people": ["ana", "ben"]}`.

1. **Switch.**
   - ana's `/api/me` has `flags.planner: true` and cleo's has false.
   - cleo's `GET /api/next/planner/tasks` answers `404 disabled`, and her app shows no Planner parts.
2. **Fields.** As ana, in a list shared with ben, type "call vendor fri 5pm @ben !high". The chips show; after Enter the record has `dueAt` at 17:00 local, `dueDate: null`, `assignees: [{user: "ben"}]` and `priority: "high"`. ben gets `list.assigned`, and his Stalwart calendar has a free 15-minute `☐ call vendor`.
3. **Day only.** Set a task to "tomorrow": `dueDate` is set and the entry is all-day and free. Move it to Monday with the quick change: the entry moves. Tick it: the entry goes.
4. **Repeat.** Add "water plants every monday" and tick it. It comes back unticked, due the next Monday, and Activity shows `repeat-done`. Ticking it with the current app's old PATCH does the same.
5. **Everyone must finish.** Assign ana and ben and turn on `allMustFinish`. When ben finishes: "1 of 2", and his entry goes. When ana finishes: the task is done and every entry is gone.
6. **Roles.** ana makes ben a commenter: his text edit is refused, his `take` and tick work, and his comment posts. Make him a viewer: `take` gives `not_allowed`.
7. **Comments.** ana comments; ben's open line reloads from the `lists` frame and `commentCount` goes up. ben can't edit ana's comment, and ana (the owner) can delete his.
8. **My tasks.**
   - Page with `limit=1` until `cursor` is null.
   - Follow `planner:ben` on ben's phone: ana's change to a task assigned to ben reaches it.
   - A quick change with `dueDate: "2026-13-01"` gives `422 bad_date`.
9. **Encrypted.** With ana and ben both encrypted (and on `e2ee_preview`), in a new list:
   - titles open on the device;
   - a dated task's entry shows its `calendarTitle`;
   - a comment goes through claim, seal and POST, and a plain body gives `422 plain_rejected`;
   - with "Hide task titles in calendars" on, the entry says `☐ Aird task`; turned off, the app sends the titles again.
10. **Digest and overdue.** Give ana a task due today, then set her `digestTime` two minutes ahead with `digestEmail` on.
    - "Your day: …" arrives in-app, and the email lands in ana's staging mailbox.
    - A task of hers due yesterday gives one `list.overdue` within 5 minutes.
11. **Polls.**
    - ben makes a ranked poll with `quorum: 2`. ana and cleo vote (cleo through the old route); it closes, `poll.decided` arrives, and `rounds` show.
    - ana makes a time poll with three slots. After votes she closes it and taps Create event: ben, if he picked the slot, gets the invitation. Asking again returns the same `eventId`.
    - Remind twice: the second gives `429 too_soon`.
12. **Feed link.** Reset it; the old `.ics` URL answers 404 and the new one works.

The server tests are `tests/next/planner/`, `tests/next/lists/test_planner_fields.py`, `tests/next/lists/test_comments.py` and `tests/next/polls/test_planner.py`. The web's are `web/src/lib/planner/capture.test.ts`, `web/src/apps/planner/planner.test.tsx` and `web/src/apps/polls/planner.test.tsx`.

## Added after staging (2026-12-22)
- **Tasks in chats:** a chat card of kind `line` (`docs/planner-api.md` §12).
  - Its live state is in the chat refs' `lines` (`{id, done, task, canChange, canOpen}`, or `{id, gone}`).
  - Show a tick only with `canChange`, and tick through `POST /api/next/planner/tasks/<id>`. Otherwise show the done state and "View only".
  - Show Open only when `canOpen` isn't false: someone who can't open the list gets nowhere by it.
  - A repeating task ticked comes back open on its next date (`done: false`, a new `dueAt`). Say so: "Done. It repeats: next Mon 4 Jan, 9:00".
  - Posting one: `POST /api/chat/conversations/<cid>/cards {kind: 'line', id}`, sealed in an end-to-end chat.
- **Digest email:** the email now has text and HTML. Nothing changes in the app.

