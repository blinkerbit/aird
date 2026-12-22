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
