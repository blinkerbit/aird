# Planner builder A: tasks, roles, comments, My tasks, notifications, digest (server)

Built 2026-12-22, against [docs/planner-api.md](../planner-api.md) §2, §3, §4, §6, §7 (server fields)
and §8. Everything new runs only while the `planner` flag is on. Alerts, reminders to a task's people,
overdue alerts and digests also need `aird.next.planner.allows` for the list's organizer (or the person,
for digests): `planner_preview`. With the flag off the new fields are refused and left out of records,
the new routes answer 404, and Lists behaves as before.

## What was built

### Line fields (§2)
- `aird/next/lists/tasks.py`: the task rules in one place (validation, zones, `dueDate` → 09:00 in the
  setter's saved zone, status, assignees, dependencies, repeat roll-forward, alerts). Its table
  `next_list_item_creators` records who made each line (the `created` scope, `list.taken`); older lines
  fall back to the list's activity log, then the organizer.
- Records: `records.item_record` gains the fields; `records.items` and `records.task_records` load
  assignees, blockers and comment counts in one query per 400 lists, and sub-task counts from the
  outline, so there is no query per line.
- `store`: `ITEM_PLANNER` and the actions `take`, `drop`, `finish` join `ITEM_FIELDS`; `calendarTitle`
  joins `ITEM_E2EE_ONLY`. The Planner fields join `NEWEST_WINS`, done and status count as one field.
  Assignees merge per person (edit times under `assignee:<name>`). `lists_db.patch_item` holds the
  done⇄status rule, the repeat roll-forward (with `recurrence.expand_between`, past dates skipped, `COUNT`
  counted down, activity `repeat-done`), and finishing for everyone.
- Rules chosen where the contract was open:
  - `dueAt` alone clears `dueDate`.
  - Without `allMustFinish`, `finish: true` completes the task.
  - A commenter's tick on an `allMustFinish` task is their own `finish`.
  - `finish: false` from someone who isn't an assignee is ignored.
  - Turning a line into a non-checkbox clears status, dates, repeat and `calendarTitle`.
- `calendarTitle` is kept only on end-to-end lists that don't hide titles. Plain lists take it and drop
  it, like the other end-to-end-only fields.
- SetErrors carry the contract code as `description`: `bad_status`, `bad_priority`, `bad_repeat`,
  `bad_date`, `bad_dependency`, `repeat_needs_due`, and `not_allowed` with type `forbidden`.
- Copies (`copyOf`) keep status, priority, `allMustFinish`, assignees who may open the copy (with no
  `doneAt`) and dependencies (pointed at the copies). Dates and repeat aren't copied, as before.
- `list_activity` records status, priority, start, repeat and assignee changes (actions `status`,
  `priority`, `start`, `repeat`, `assign`, `blocked`, `repeat-done`).
- Calendar: `lists_db._sync_list_calendar` → `bridge.on_task` runs after every change to due, done or
  status, kind, assignees (assign, take, drop, finish), members, text and `calendarTitle`, and after
  pruning. A change of the list's title or `hideCalendarTitles` calls `bridge.on_list_tasks`.

### Roles and list fields (§3, §7)
- `lists_db.list_role`, `participant_roles`, `may_act`, `set_roles`, `set_planner_list`.
- An explicit commenter or viewer can't edit the list; a viewer can't edit even their own lines.
  `readOnly` still makes everyone but the owner a viewer.
- Line people who aren't participants report `commenter`.
- `view` may be set by the owner and editors; `roles`, `hideCalendarTitles` and `isTemplate` by the
  owner only. Someone named in `roles` who isn't on the list is added as a participant.
- Losing access (participants, visibility, leaving, line people) takes people off the list's open tasks.
- `records.visible_list_rows` is now per person, with no 200 cap.

### Comments (§4)
- `aird/next/lists/comments.py` with its routes in `handlers.py`.
- On end-to-end lists the body must be sealed, and the id must be one the writer claimed with
  `POST /api/next/lists/e2ee/claim {kind: "comment"}`.
- Live: `{comments: <itemId>}` on topic `lists`, with `accountId` the list. The line's state changes too
  (`commentCount`).
- `list.comment` goes to the task's people, its creator, and people mentioned who may open the list.

### My tasks (§6)
- `aird/next/planner/{tasks,handlers,store,live}.py`: `GET /api/next/planner/tasks`,
  `POST /api/next/planner/tasks/<itemId>` (through `store.set_`), `GET|PUT filters` and `settings`.
  The settings tables are made on first use.
- The routes need the `planner` flag, the `lists` plugin and `preview_allows`.
- `cursor` is `o<offset>`. `scope=all` means tasks that have a due date or are assigned to the reader.
- Live: topic `planner:<username>` (only one's own). Frames look like
  `live_state {accountId: <listId>, changed: {tasks: "id,id"}}`. An empty value means "fetch again"
  (a change made through the old routes).

### Notifications and jobs (§8)
- All nine kinds are in `GROUP_OF` (so they mute with Lists or Polls), and the feed's Lists filter takes `planner.` too.
- Sent from here: `list.assigned`, `list.taken`, `list.status`, `list.comment` and `list.overdue`.
  `list.status` goes only for tasks with assignees or line people; plain checklists keep their change
  alert. On end-to-end lists the body says "Open the list to see it", and the device's sealed push is
  attached when it is valid for the list's space.
- Reminders (`collab/reminders.py`) fire while `reminders` is on, or, while it's off, for lists whose
  organizer the Planner applies to. For those lists they go to the task's people.
- The next API takes `remindAt` only when one of the two applies. It used to take it with reminders off.
- `jobs()` (worker 0):
  - `planner.digest`, every minute: due at `digestTime` in the person's zone, up to 3 h late, once a
    day, skipped when there is nothing. The email goes to the person's own mailbox, else their verified
    recovery address. Tasks of end-to-end lists are counted, never named.
  - `planner.overdue`, every 5 minutes: once per task, person and due day, for tasks due in the last
    2 days.
  - `planner.prune`, daily.

### Small fixes
- Tag line links use `&note=`.
- `assigned-to-me` counts assignees, and line people only for lines with no assignees.

## Tests
`tests/next/planner/` (support, API, digest, reminders, tags) and `tests/next/lists/test_planner_fields.py`
and `test_comments.py`, with the clock pinned to 2026-12-22 10:00 UTC. A run of those plus
`tests/next/lists`, `tests/next/tags`, `tests/next/notifications`, `tests/test_collab_*` (live links,
plugins, reminders), `tests/test_chat_list_access.py` and the next wiring and register tests passed.

## Not done / open
- The old Android routes needed no change: `lists_db.list_detail` carries the new fields in snake_case
  (`status`, `priority`, `start_at`, `due_date`, `repeat`, `assignees: [{user, done_at}]`,
  `all_must_finish`, `blocked_by`, `comment_count`, `subtasks`). The old PATCH can't set them.
- `planner.digest` in-app entries name up to three plain titles. Mail uses `send_system` with a text body
  only.
- The `assigned-to-me` tag treats all line people of a task with no assignees as assigned, as before.
