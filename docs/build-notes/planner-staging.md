# Planner on staging: what was tried, what broke, what was fixed

Tried on 2026-12-22 against this checkout's staging kit (slot 3):

- edge `http://127.0.0.1:28630`, mail domain `s3.staging.test`;
- flags `planner` and `e2ee` on (`AIRD_STAGING_FLAGS='planner=1,e2ee=1'`);
- people ana, ben and cleo, with adam as admin, plus the seeded lists and three polls.

Full Chromium was driven by Playwright in the `desktop` and `phone` projects. The tests are in [`e2e/planner/planner.spec.ts`](../../e2e/planner/planner.spec.ts):

```
AIRD_STAGING_FLAGS='planner=1,e2ee=1' nice -n 10 ionice -c3 \
  npx playwright test -c e2e/playwright.config.ts planner/planner.spec.ts
```

The encrypted test runs last. Encryption can't be turned off again, so its `afterAll` wipes and seeds the kit (`seed.sh --reset`). It sets `AIRD_STAGING_FLAGS='planner=1,e2ee=1'` when the variable is unset: any seed, with or without `--reset`, writes the flags again, and without the variable it would turn `planner` and `e2ee` off.

Every fix was made in this worktree, with a unit test that fails without it. The web app was rebuilt with `npm run web:build`. Nothing was committed or deployed.

## Results

The last full run had **26 of 26 passing**: 13 tests on desktop and 13 on phone, in 10.1 minutes. The bugs below were found by earlier runs and fixed before it.

| # | Scenario | Desktop | Phone | Evidence (what the test checks) |
|---|---|---|---|---|
| 1 | Type "call vendor fri 5pm @ben !high" in a line, read the chips, press Enter, then Undo | Pass | Pass | The chips appear under "Read from the words", with the toast "Set: Fri, …, ben, High priority". On the server the line says "call vendor", is due Fri 25 Dec 17:00 UTC, is assigned to ben and has priority high. Undo puts the words back and clears the fields. |
| 2 | My tasks, ben's alert, both calendars | Pass | Pass | The row shows under "Friday, Dec 25" in ana's All I can see and ben's Assigned to me. ben gets `list.assigned` "Ana Alvarez assigned you a task". ben's Aird calendar has the to-do row. ben's Stalwart calendar (JMAP through the mail gateway) has `☐ call vendor`, free, PT15M, at 17:00. B's `AIRD_CALENDAR_STAGING=1 … tests/next/calendar/test_staging_tasks.py`: 1 passed. |
| 3 | Move it to Monday, then tick it | Pass | Pass | On desktop it is dragged in the month view; on phone it uses the to-do's menu, "Due next Monday". `dueAt`, `remindAt` (fix 1), the My tasks day and the Stalwart start all follow. Ticking removes the Stalwart entry. |
| 4 | Encrypted run | Pass | Pass | ana and ben turn on encryption (passphrase, 24 words, one word typed back). ana's device moves the shared list: lines and title are sealed on the server, and `e2e` is true. The older task keeps `☐ Book the hall` (fix 6). A line typed afterwards is sealed, with its due time and ben in plain, and ben's entry is `☐ pay deposit`. ben's My tasks shows "pay deposit" in the list's real name (fix 5), and so does his calendar row. With Hide task titles in calendars, the entry becomes `☐ Aird task`, while ben's Aird calendar still reads "pay deposit" (fix 7). cleo (encryption off) is added: the server takes it, and she sees "This is end-to-end. Turn on end-to-end encryption to open it." (fix 8), with no `e2e1.` text anywhere. |
| 5a | Ranked poll with a quorum | Pass | Pass | ben makes it in the form: Rank them, Votes needed 3, ana and cleo invited. The poll shows "2 more votes close it", then "1 more vote closes it". The third vote decides it: "Decided: Lisbon", "How it was counted (2 rounds)", "Madrid out". ana gets `poll.decided`, and the poll shows in Decisions. Make a task adds exactly one line, "…: Lisbon", with "Added to …". |
| 5b | Find-a-time poll | Pass | Pass | Each slot shows free/busy: ben is busy at the first time and free at the second. Remind says "Reminded 2 people.", then shows "Reminded · again at …", disabled, also after a reload; the server answers 429 to a second Remind. ana gets `poll.remind` "Cleo Chen asked for your vote". After the votes it shows "Picked by ana, ben". Close voting now, then Create event: cleo's Stalwart calendar has the event at the winning slot, with ana, ben and cleo as participants. |
| 6 | Daily digest | Pass (in app) | Pass (in app) | Set in Profile → Notifications a minute ahead, with "Also email me" on. Within about a minute, `planner.digest` "Your day: N due, M overdue" names the task and opens `/planner`. It shows in the bell's list (on phone, under Notifications). The email couldn't be tested (see below). |
| – | My tasks' add box | Pass | Pass | Exactly one task (fix 2), read from the words (due tomorrow, low priority), added by a real click on Add (fix 3). |
| – | Board | Pass | Pass | "Draft the plan" moves from To do to Doing: dragged on desktop, ArrowRight on phone. The server says `doing`, and the Board view is remembered. |
| – | Comments | Pass | Pass | ana adds, edits ("· edited") and deletes (with confirmation). ben's open Details follows each change live. ben, who has the task, gets the toast and `list.comment`, and can't edit ana's comment. |
| – | Take it, Drop it | Pass | Pass | ben takes the task: "Assigned to ben", and it shows in his Assigned to me. ana gets `list.taken`. Drop it empties the assignees. |
| – | Roles | Pass | Pass | cleo set to "Can view": her checkbox is disabled, and there is no Add line or Take. The server refuses her tick (`notUpdated`). |
| – | Templates | Pass | Pass | Trip shows as picked (fix 4), then "List made from the template." with its lines. |
| – | Planner flag off | Pass | Pass | adam turns `planner` off (`PUT /api/admin/flags/planner`). `/lists` stays `/lists`, with "Lists" as the page heading. The nav has Lists and Polls and no Planner (desktop). There is no Board tab, no Take, and the poll form has no kinds. `/api/next/planner/tasks` answers 404. The flag goes back on afterwards. |
| – | Re-sync | Pass | – | See below. |

## Bugs found and fixed

1. **A task's reminder stayed on the old day when the task moved.** It happened when the task was dragged in the calendar or moved in My tasks, and the reminder was at the due time (the default). The reminder now moves with the task. A reminder set to its own time stays where it is.
   - Fix: `aird/plugins/collab/lists_db.py` (`patch_item`).
   - Test: `tests/next/lists/test_planner_fields.py::test_a_reminder_at_the_due_time_moves_with_the_task`.
2. **The add box added every task twice.** This affected My tasks' add box and "Make a task" from a poll result. On staging, "post letters" was added twice. The cause: Add is a submit button with its own press (for its busy and done states), so one press also submitted the form.
   - Fix: `web/src/apps/lists/ui/QuickAdd.tsx`.
   - Test: `web/src/apps/lists/planner.test.tsx` ("adds one task when Add is pressed…").
3. **The chat bubble covered My tasks' Add button.** On a desktop, Add couldn't be clicked: Playwright reported that `chat-dock-fab` intercepted the click.
   - Fix: `web/src/apps/planner/planner.css` (`.planner-add` leaves room on the right).
   - Test: the e2e add-box test clicks Add for real.
4. **New from template never showed which template was picked.** The rows are made again on every render, and they were compared as objects, so `aria-pressed` stayed false and the tick icon never showed. There was no visible feedback for the choice.
   - Fix: `web/src/apps/planner/ui/NewFromTemplate.tsx` (compares by template or list id).
   - Test: `web/src/apps/planner/planner.test.tsx`.
5. **My tasks showed tasks from encrypted lists as "Empty line" in "Untitled list", for good.** Lists opens sealed words a moment after they are asked for. My tasks worked the words out in a `useMemo` that never ran again once they opened.
   - Fix: `web/src/apps/planner/data/tasks.ts`, plus `openedValues()` in `web/src/apps/lists/e2ee/sealed.ts` (exported through `lists-bridge.ts`).
   - Test: `web/src/apps/planner/planner.test.tsx`. Its stand-in now opens words later, the way Lists does.
6. **Turning on encryption turned every existing task's calendar entry into "☐ Aird task".** This happened even with "Hide task titles in calendars" off. The move to end-to-end sends only sealed words, and entries on encrypted lists need the device's plain `calendarTitle`. The owner's device now sends the calendar titles of open tasks with a due date once their lines have moved.
   - Fix: `web/src/apps/lists/e2ee/migrate.ts`.
   - Test: `web/src/apps/lists/planner-e2ee.test.tsx`.
   - On staging, ben's entry for the older task kept "☐ Book the hall".
   - The first version sent the titles before the list's own title moved. The phone run caught the problem: a change to a line changes the list's `updatedAt`, which the title move is matched on, so the title stayed plain (`conflicts`). The titles now go after the title has moved, and the test checks the order.
7. **The Aird calendar showed "Task" for encrypted to-dos when no calendar copy named them**, for example when titles are hidden from calendars. `lib/planner/sealed.ts` (`openTaskText`) was built for this, but nothing used it. The calendar now opens these titles with the device's keys.
   - Fix: `web/src/apps/calendar/todos.ts`.
   - Test: `web/src/apps/calendar/todos.test.tsx`.
8. **Someone with encryption off, added to an encrypted list, was asked to "Approve this device".** They now see "This is end-to-end. Turn on end-to-end encryption to open it." with a Turn on button, as the release asks.
   - Fix: `web/src/apps/lists/e2ee/ui.tsx` (`ListLocked`).
   - Test: `web/src/apps/lists/e2ee.test.tsx`.

## Re-sync (`python -m aird.next.planner.resync`)

Run against the staging database with Aird's environment, through the kit, on freshly seeded data:

| Run | Output |
|---|---|
| Dry run | `4 line(s) in 4 list(s): 0 entries would be added, 4 would be changed, 0 would be removed, for 2 people` |
| `--apply` | `4 line(s) in 4 list(s): 0 entries added, 4 changed, 0 removed, for 2 people` |
| Dry run again | `0 would be added, 0 would be changed, 0 would be removed, for 0 people` |

The 4 changes were the links in the seeded entries' descriptions, which went from `http://localhost:8000/lists?note=…` to the edge's address. The seed writes entries without loading Aird's configuration, so it doesn't know `AIRD_PUBLIC_BASE_URL`. Aird itself writes the right link. A second run changed nothing.

## Not tested, and why

- **The digest email.** The kit gives Aird no system mail (no `AIRD_MAIL_SMTP_*`). At the digest time, Aird's log says `aird.mail.send: System mail is not configured`, so nothing can land in ana's staging mailbox. The in-app digest was tested.
- **Phone push, Android, and outside calendars (Google, Outlook).** None of these exist on staging. Stalwart's calendar was checked over JMAP instead.
- **Dragging a card on the Board with the mouse on a phone.** The phone run moves cards with the arrow keys instead (touch drag isn't driven by Playwright here).

## Open decisions

1. **Digest email on staging.** Should the kit get a system SMTP account (Stalwart's submission port, 28587, with a kit service account), so digest and reminder emails can be tested?
2. **Who hears about comments.** A comment tells the task's people, its creator and anyone mentioned. Other list members, like ben on ana's list when the task isn't his, hear nothing. That matches `docs/planner-api.md`. Keep it?
3. **Lists moved before fix 6.** Encryption is still in preview. Any task entry that already says "Aird task" gets its title back the next time the task changes, or when "Hide task titles" is turned on and off again. Is that enough, or should the device send them again on its next visit?
4. **The initial bundle is at 71.8 of 72 KB** (the release planned 71.1). None of these fixes is in it, but the next change to the first load will hit the budget.
5. **A task added in My tasks with nobody named leaves the view.** Under "Assigned to me" (the default), a task added from My tasks' add box without an @person doesn't show. The contract's `assigned` scope counts assignees and line people, not the list's owner. The toast says "Added to …" with Open, but the task seems to vanish. Should the add box assign the task to whoever adds it when nobody is named? Or should `assigned` count the owner's own unassigned tasks, as the `calendar` scope does?
6. **A narrow Planner tile squashes the list pane.** In a narrow workspace tile, the rail keeps its width and a list's title wraps one letter per line. This looks like it predates the Planner (Lists' panes), and it was left alone.

## Feedback on actions

Every action tried showed its state:

- busy and done on the kit buttons;
- toasts: "Set: …" with Undo, "Task moved." with Undo, "Added to …", "Reminded 2 people.", "Event created…", "List made from the template.";
- the Remind button resting as "Reminded · again at …".

The one gap found was the template picker (fix 4).

## Second run: fixes after the first release

Tried on 2026-12-22 (from 21:53 UTC) on the same kit (slot 3), restarted with the new code (`up.sh … --reset`, flags `planner=1,e2ee=1`), after the fixes for line cards in chats, the date reader, poll live counts and slot picks, the repeat's end, the digest email and the narrow Planner (`planner-built-chat-digest-narrow.md`). Full Chromium, `desktop` and `phone` projects. The kit's clock is this machine's, and the pages run in UTC, so the tests work the expected dates out from `Date.now()` in UTC.

Six tests were added to [`e2e/planner/planner.spec.ts`](../../e2e/planner/planner.spec.ts), before the digest test.

### Results

The last full run, after the fixes below, had **37 passed and 1 skipped** in 15.6 minutes: 19 tests on desktop, and 18 on phone with the narrow test skipped. That includes the 26 tests of the first run, both encrypted runs and both digests. The first full run had 36 passed and 1 failed: the flag-off test on phone (fix 12).

```
AIRD_STAGING_FLAGS='planner=1,e2ee=1' nice -n 10 ionice -c3 \
  npx playwright test -c e2e/playwright.config.ts planner/planner.spec.ts
```

| # | Check | Desktop | Phone | Evidence (what the test checks) |
|---|---|---|---|---|
| 1a | Date reader in a list line | Pass | Pass | Each phrase shows its chip under "Read from the words" before Enter, then "Set: …". On the server: "pay deposit day after tomorrow" is "pay deposit", `dueDate` the day after tomorrow, `dueAt` 09:00 that day. "pills every day at 9am until <10 days on>" (typed as "until jan 1") is "pills", `repeat` `FREQ=DAILY;UNTIL=20270101T235959Z`, due tomorrow 09:00 (9:00 had passed). "submit form fri 5pm remind me 30m before" shows the bell chip "Remind 30 minutes before"; the line is due Fri 25 Dec 17:00 with `remindAt` 16:30, and the row shows its 4:30 PM bell chip. "p2 fix login" is "fix login", priority `high`. "call ben this evening" is "call ben", due today 18:00, no `dueDate`. Ticking "pills" rolls it a day (due the day after tomorrow, 09:00), open again. |
| 1b | Date reader in My tasks' add box | Pass | Pass | The same five phrases, each with its chip before Add, "Added to …", the box emptied, exactly one line each with the same fields. "pills" shows under its day; ticked in My tasks, it moves to the next day's group, unticked. |
| 2 | Line cards | Pass (after fixes 9–11) | Pass (after fixes 9–11) | ana: the line's menu, "Send to chat", the picker says the chat doesn't get the list; "Q3 planning" (ana, ben, cleo); "Sent to the chat." with Open chat. ben (may edit) has a tick; cleo (not on the list) sees "View only", a "Not done" mark and no tick. ben ticks it: "Task done.", the server says done, ana's open list shows it ticked, cleo's card turns to "Done" live. The server gives cleo no lines and refuses her tick (`POST /api/next/planner/tasks/<id>` answers an error); her "Open task" says "That task couldn't be found." and shows no list. ana unticks it in the list: ben's tick and cleo's mark both follow live. ana deletes the line: both cards say "This task was removed." and lose Open task. |
| 3a | Ranked poll, open | Pass | Pass | No votes: no "Count so far" and no "If it closed now". After ana's vote: "If it closed now: Tapas · 1 round". After cleo's (Ramen first), ben's page, open all along, follows live: "If it closed now: <the server's live winner> · <its rounds> rounds"; opened, it lists each round and "It changes as people vote." No Result while it is open. |
| 3b | Find-a-time poll closed with no votes | Pass | Pass | Closed with Close voting now: the Result offers "Nobody voted. Pick the time for the event" with both slots. Create event with nothing picked: "Pick a time first." The second slot, then Create event: the dialog says everyone the poll was for is invited; "Event created. Everyone the poll was for is invited." cleo's Stalwart calendar (JMAP) has the event, uid `aird-poll-<poll>-<second slot>`, at that slot, with ana, ben and cleo. Asked again at the first slot: "This poll already has an event: …", and the calendar still has the one event. |
| 4 | Narrow Planner | Pass | Skipped (a phone shows one pane already) | Window 820 px: the button "Tasks, lists and polls" shows, the rail is hidden, the list's title is over 300 px wide and under 2.5 lines high. The button opens the rail over the pane (the title doesn't move), with the focus in the rail; Escape folds it and gives the focus back; picking something in it folds it too. At 1280 px the rail is back beside the pane, with no button. Workspace tiles at 1280 px (Files beside the Planner): a 65 % tile (~770 px) folds the rail the same way; a half tile (under 640 px) shows one pane at a time with "Back to lists" and the title across it. |
| 5 | Digest | Pass (in app) | Pass (in app) | The old test: the in-app digest arrives at the minute set and shows in the bell's list. The email is covered by `tests/next/planner/test_digest_mail.py` (staging has no system mail). |
| – | The 26 tests of the first run | 13 of 13 | 13 of 13 (after fix 12) | All pass as before, including the encrypted run and its reset. |

### Bugs found and fixed

9. **"Send to chat" never showed in a task's menu.** The menu asked for the plugin `chat`, but Chat's plugin id is `direct_messages`, so no one ever saw the entry.
   - Fix: `web/src/apps/lists/ui/Outline.tsx` (`useSendToChat`).
   - Test: `web/src/apps/lists/planner.test.tsx` ("offers Send to chat in a task's menu when the person has Chat"); `fixtures.tsx` gained `testPlugins`. `chat-line.test.tsx`'s stand-in now names the real plugin.
10. **A card ticked in the chat stuck as done after the task was unticked elsewhere.** The card kept the person's own tick and showed it whenever the line's state equalled the state before the tick. Ben ticked it, ana unticked it, and ben's card showed his old tick again (cleo's followed).
    - Fix: `web/src/apps/chat/ui/MessageBubble.tsx` (`LineCard`): the tick shows only until the chat's refs load again; after that, the line's state now is shown.
    - Test: `web/src/apps/chat/ui/MessageBubble.planner.test.tsx` ("after my tick, follows a change made elsewhere back to how it was before").
11. **A deleted task stayed on the card for people who can't open the list.** Chats were found through the line's row, which the delete removes, so cleo never heard of it (ben, who can open the list, did).
    - Fix: `aird/plugins/collab/line_cards.py` (`record` keeps the line's list, `chats_of_list` also finds chats by it) and `aird/plugins/collab/schema.py` (`collab_line_cards.list_id`, added to tables made before, with an index).
    - Tests: `tests/test_chat_line_cards.py` (`test_a_deleted_line_still_tells_the_chats_people_who_cannot_open_the_list`, `test_a_card_table_from_before_gains_its_list_column`).

12. **The flag-off test failed now and then on phone (test only).** The kit runs 4 Aird workers, and each keeps the flags for 5 s (`_FEATURE_FLAGS_TTL`). One `/api/me` answering "off" didn't mean the page load after it saw "off": the load went to a worker still holding "on", and `/lists` became `/planner?view=lists`. This failed 1 of 3 runs before the fix and 0 of 4 after.
    - Fix: `e2e/planner/planner.spec.ts`: `setPlanner` waits until `/api/me` has given the new value for 6 s.

Unit checks after the fixes: vitest on the four touched test files 30 passed; `tsc -p web` clean; eslint clean on the changed files; Python (`tests/test_chat_line_cards.py`, `test_collab_live_links.py`, `test_collab_plugins.py`, `tests/next/planner`, `tests/next/lists`) 225 passed. The web app was rebuilt with `npm run web:build` after each web fix. Nothing was committed or deployed.

### Found, not fixed (needs a decision)

**A repeating task with a time rolls on UTC's calendar.** When ticked, the server moves a repeat to its next date in the zone saved in the person's Planner settings (`tasks.zone_of`), and that is UTC unless they saved one in Profile → Notifications. Daily repeats and day-only tasks are right. Weekly, weekday and monthly repeats go wrong when the task's UTC day isn't its local day:
- Sydney mornings;
- US evenings (after about 19:00 in New York);
- India before 05:30.

On staging, a browser in Australia/Sydney typed "review every monday 9am" (due Mon 28 Dec 09:00 Sydney). Ticked, it moved to **Tue 29 Dec** 09:00 instead of Mon 4 Jan. With the zone `Asia/Kolkata`, `roll_forward` gives the right Monday.

Possible fixes, each a contract change:
- (a) the web sends its zone with a tick;
- (b) the Planner saves the device's zone in Planner settings when none was ever saved (the settings GET would need to say so);
- (c) a line keeps the zone its due was set in.

### Settled after the run (2026-12-22)

- **The repeat's zone (open decision 1): fix (b).** The settings GET answers `zone: null` until the person saves, and the web Planner saves the device's zone when it opens, and before a tick on a chat card (`rememberZone` in `web/src/shell/parts/planner.ts`). That is how Todoist keeps an account's zone. Tests: `tests/next/planner/test_settings_zone.py` (Sydney's "every monday 9am" ticked moves to Mon 4 Jan), `web/src/shell/parts/planner.test.ts`.
- **Feedback on ticking a repeating task (open decision 2).** My tasks, a list and a chat card now say "Done. It repeats: next Mon 4 Jan, 9:00" (`web/src/lib/planner/next.ts`, `lists/ui/outline/repeatTick.ts`). Before, My tasks said "Done." and a chat card "Task open again.". Tests: `next.test.ts`, `repeatTick.test.tsx`, `planner/planner.test.tsx`, `MessageBubble.planner.test.tsx`.
- **Open on a card for someone who can't open the list (open decision 3).** The refs' `lines` carry `canOpen`, and the card hides Open when it is false. Tests: `tests/test_chat_line_cards.py`, `MessageBubble.planner.test.tsx`.
- Decisions 4–6 are left as they are.
- **Checked on staging after these** (slot 3, reset): a new test, "in Sydney: the Planner saves the zone, and a weekly repeat ticked moves to the next Monday there, and says so" (adam, `timezoneId` Australia/Sydney), passes on desktop and phone. "review every monday 9am" is due Sunday 22:00 UTC, and the tick moves it exactly 7 days on, to Monday 4 January in Sydney, with "Done. It repeats: next Mon …". The chat card test now checks that cleo's card has no Open and ben's has one. It passes on both.
- **Chrome in India reports `Asia/Calcutta`, and this server's zone data lacks that old name** (Ubuntu 24.04 moved such names to `tzdata-legacy`; no `tzdata` package in the venv). Until a fix for that is live, the zone save is refused there (422 `bad_zone`) and the zone stays UTC, as before. The web asks once per page load, so a tick never waits on it twice. A fix that maps old names (`aird/next/core/zones.py`) waits in another worktree for the maintainer's yes.
- **Phone, a task's address opened directly by someone who can't open the list:** the trace shows "That task couldn't be found." drawn, but the check after the page load didn't catch it. On desktop it shows. Not looked into further.

### Not tested, and why

- A line card in an end-to-end chat, and a card of an end-to-end list's line. Turning encryption on can't be undone, and the encrypted test already resets the kit. The server rules are covered by `tests/test_chat_line_cards.py`, the web by `chat-line.test.tsx`.
- The digest email: as before, the kit has no system mail. `tests/next/planner/test_digest_mail.py` covers it.
- The date reader in zones other than UTC in the e2e tests. Only the probe above was run. `capture.test.ts` pins Kolkata.

### Open decisions

1. **The repeat's zone.** See "Found, not fixed" above.
2. **Feedback on ticking a repeating task.**
   - In My tasks the toast says "Done." although the task moved to its next date and is open again.
   - In a list there is no toast: the box unticks and the due chip changes.
   - A toast such as "Next: Mon 4 Jan" would say what happened. That is a new string and behaviour, so it wasn't added.
3. **"Open task" on a card for someone who can't open the list.** It leads to "That task couldn't be found.", which doesn't reveal the list. Should the card hide Open for them? The refs' `lines` would need to say whether the reader may view the list; today they only say `canChange`.
4. **"this evening" after 18:00** still means today 18:00, so the task is overdue as soon as it is made. That is what the brief asked for. Should it be tomorrow evening once the evening is over?
5. **A narrow tile under 640 px** uses the one-pane phone layout ("Back to lists") rather than the folding rail. It reads well; noted so it's a known choice.
6. **The initial bundle is still 71.8 of 72 KB.** None of these fixes changed it, but the next change to the first load will hit the budget (first run's decision 4).

### Feedback on actions

Every action tried showed its state:
- "Sent to the chat." with Open chat;
- "Task done." on the card, and the cards' Done and Not done marks;
- "That task couldn't be found." for cleo;
- "This task was removed.";
- "Pick a time first.";
- "Event created. Everyone the poll was for is invited.";
- "This poll already has an event: …";
- the rail button's pressed look (`aria-expanded`);
- "Added to …" and "Set: …".

The gaps are open decision 2 (a repeating task's tick) and fix 9 (the entry that never showed).
