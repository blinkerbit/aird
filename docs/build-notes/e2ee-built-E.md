# E2EE builder E: Lists, Polls and on-device search

Built 2026-12-20. Everything here runs only while the `e2ee` flag is on, and only for lists and polls
whose space (`list:<id>`, `poll:<id>`) is end-to-end. With the flag off nothing changes: no new
record fields, no new tables (the `next_e2e_*` tables are made on first use), the new routes answer 404.

## Field names (format §6.1)

Lists, space `list:<listId>`:

| What | Field | Notes |
|---|---|---|
| list title | `title` | |
| list description | `notes` | |
| line text | `item:<itemId>:text` | line ids are made by the page |
| line notes | `item:<itemId>:notes` | |
| line labels | `item:<itemId>:labels` | `canon(JSON)` of the labels; sent as a **one-element list** `[sealed]` |
| a meeting on the list | `event:title` | the server makes the event id, so no id in the name |

Polls, space `poll:<pollId>`:

| What | Field | Notes |
|---|---|---|
| question | `question` | registered with references (`refs.sealed.register_title("poll", …)`), so chips open it there and not as `title` |
| an option's label | `option:<optionId>` | option ids are made by the page (`{id, label}`) |

Votes, counts, people, due/remind times, order, depth, done, closing time stay readable.

## Server

### Space kinds
- `list` (`aird/next/lists/e2ee.py`): members = organizer, participants, line members, chats it is in,
  list-group participants, members of groups/tags on its people or lines, each checked with
  `lists_db._user_may_view`; `public` = visibility not private. A **claimed** id that has no list yet
  resolves to just its claimer (so epoch 1 can be made before the list exists).
- `poll` (`aird/next/polls/e2ee.py`): organizer + `collab.live.audience_names("poll", id)`; public = not private.
- Registered at import and again in `lists.ensure_schema` / `polls.ensure_schema`.
- `keys.members_changed` is called after every membership change: list create, participants /
  visibility / groups / except / addPeople / groupId, line members and line groups, people mentioned
  into a line, list-group participants and group delete (every list filed in it), leave, old-route
  share/update/item members; poll create, people / visibility / groups / except / tagIds, old-route
  update. Deletes call `keys.forget_space` (and drop pushes, mention sets and claims).

### Making a new end-to-end list or poll (claims)
The space id must exist before the first value can be sealed, but list and poll ids were made by the
server. So:
1. `POST /api/next/lists/e2ee/claim` (or `/api/next/polls/e2ee/claim`) → `{id}` (random, kept in
   `next_e2e_claims` with its owner; 409 `not_on` if the caller hasn't turned encryption on).
2. The device makes epoch 1 of `list:<id>` (`space().ensure()`), seals the title.
3. Engine `set` create `{id, title: sealed, ...}`. The server checks: the claim is the caller's and
   unused, the space is already e2e, title/notes sealed, not public, no `copyOf`. Refusals:
   `invalidProperties` with description `claim` / `not_e2e` / `plain_rejected` / `e2e`.

### Writes to an end-to-end list or poll
- Sealed values are stored whole (up to 24 000 chars; nothing clips or trims them: store, `list_sync`,
  `lists_db`, `list_activity`, labels, event titles).
- Plain values are refused: engine ListItem `set` answers **422 `plain_rejected`** for the whole call
  (detail = the fields); List/Poll `set` gives a SetError `invalidProperties`, description
  `plain_rejected`; old `/api/lists` routes (`add_item`, `patch_item`, `update_list`, `schedule_event`)
  answer as for no access; `list_sync.apply_op` returns `{"ok": false, "reason": "plain_rejected"}`;
  `polls_db.update_poll` refuses any edit of an e2e poll (only the new app edits them).
- Newest-edit-wins and the op log work unchanged on the opaque values.
- New fields beside them (flag on only), worked out by the device from the plain text:
  - ListItem create/update: `mentions` (usernames named now), `refs` (`[{kind, name}]`),
    `push` (sealed change alert, kept per list), `remindPush` (sealed reminder text; `null` drops it).
  - Poll create/update: `mentions`, `refs`.
- Mentions: the previous set is kept in `next_e2e_mentions`; `refs.mentions.on_text` is called with
  builder G's `mentions=` / `before_mentions=` (and `push=`), with `place_title=""`, `excerpt=""`
  (falls back to synthesized `@a @b` texts if that signature isn't there). Refs go to `uses.set_uses`
  as tokens, `place_title=""`.
- `visibility: "public"` on an e2e list or poll is refused (`e2e`). Server-side copy (`copyOf`) from
  or into an e2e list is refused: the browser copies it.

### What the server says instead of the text
- List reminders (`collab/reminders.py`): `feed.put(kind="list.reminder", title="Aird",
  body="A list reminder is due", sealed=<remindPush>, push=True)` to everyone on the list.
- Change alerts (`list_activity.send_due_alerts`): title `Aird`, body "Asha changed a list" /
  "Asha and Ravi changed a list", `sealed=` the newest `push` a device sent for the list.
- "Shared with you" for an e2e list: title "A list". Polls: "A poll" · "Shared with you" / "1 new vote"
  (straight to the feed; the old chat toast isn't sent for e2e polls).
- Calendar copies (Stalwart/CalDAV/ICS) of lines and list meetings: only the times, titled
  **"Aird list item"**; meeting rooms made for them too.
- Email invites to outsiders from an e2e list: **"You're invited — open Aird"** plus the links (we
  picked this over "title goes out readable"). Group invites leave sealed list titles out.
- Search (`/api/next/lists/search`, `/api/next/polls/search`) skips e2e items.
- Preview: the HTML page `/lists/<id>/preview` redirects an e2e list to `/lists?id=<id>` (the app);
  the JSON `GET /api/next/lists/<id>/preview` answers **409 `e2e`** (detail: where it opens).
  `lists_db.list_preview` gives `{e2e: true, items: []}`.
- Short names of new e2e lists/polls are random (`slugs.random_slug`, used whenever the title is
  sealed); a migrated one gets a new random name.

### Records
- `List`, `Poll`: `e2e: true|false` (only with the flag on; one batched query).
- Old Android (`User-Agent` has `AirdAndroid` and not `e2ee/1`): e2e records (and every line of an
  e2e list) get `"e2e": "required-app-update"` on the engine routes; the old `/api/lists` routes (list rows and list detail) and the old
  poll detail always add it for e2e items. Added at the response, so state digests don't change.

### Routes (all in my packages)
| Route | What |
|---|---|
| `POST /api/next/lists/e2ee/claim` | `{id}` for a new e2e list |
| `GET /api/next/lists/e2ee/events?list=<id>` | `{events: [{id, title}]}` plain meeting titles on one of your lists (for the migration) |
| `PUT /api/next/lists/e2ee/migrate` | device-signed; `{lists, items, events}` ≤ 50 records |
| `POST /api/next/polls/e2ee/claim` | `{id}` for a new e2e poll |
| `PUT /api/next/polls/e2ee/migrate` | device-signed; `{polls: [{id, ifMatch, question, options: [{id, label}]}]}` ≤ 50 |

Migration (`KeysHandler` subclasses: device-signed, `keys.check_migration_rate`, one `BEGIN
IMMEDIATE` transaction): only the organizer's own lists/polls whose space is already e2e. Each record
carries `ifMatch` = its `updatedAt` as read (**per record in the body, not an `If-Match` header**,
because one PUT holds 50 records); a changed one is skipped into `conflicts: {id: updatedAt}`.
Answer `{done, conflicts, refused: {id: code}}` (codes `not_found`, `not_owner`, `not_e2e`,
`plain_rejected`). Lists: each line sent deletes its `list_ops` and `list_activity` rows; the list
itself (sent last) deletes all of the list's op log and activity, and gets a random short name;
calendar copies are redone with "Aird list item". Polls: question and labels sealed in place
(option ids, so votes, kept), random short name.

## Web (moved to the browser)
- `apps/lists/e2ee/` — `sealed.ts` (field names, a per-tab open cache: `shown()` is synchronous and
  re-renders when values open; this device's own seals are remembered), `view.ts` (records opened for
  the page + `search.put` kinds `list` and `line`), `write.ts` (sealing a line/list, `mentions`/`refs`
  from the plain text, sealed `push`/`remindPush`, claims; a per-list chain keeps sealed changes in
  order, and a deferred `ChangeHandle` is returned at once), `ui.tsx` (badge, "Make private and
  encrypt", `LockedNotice`, and moving an owner's private list as soon as its space can be e2e when
  they open it), `migrate.ts`.
- `apps/lists/data/store.ts`: lists and lines go through `openList`/`openLine`; `changeItems`,
  `updateList`, `createList` seal first for e2e lists; with keys on, a new **private** list is e2e
  from the start; copying an e2e list (Duplicate) is done in the browser, line by line. Meetings on an
  e2e list are scheduled with a sealed title and shown opened. The item dialog says calendars get
  only the time and "Aird list item".
- `apps/polls/e2ee/` the same for polls (a new private poll is e2e when this device has keys).
- `apps/search`: `data/device.ts` asks `search.query` (every section's kinds) and merges with the
  server's hits, nothing twice (by ref kind+id and by url, the server's copy wins), each labelled
  "Lists · end-to-end", "Polls · end-to-end", …; the command bar provider returns device hits with the
  file offers (its heading is now "Search"); the Search screen shows "End-to-end, on this device"
  above the file results.
- `lib/e2ee/migrate.ts` `SECTIONS`: `lists` and `polls` lines.

## Deviations
- **Claims** for new e2e lists/polls (not in the api doc): the only way to have the space before the
  first sealed value when the server makes the ids.
- **Per-record `ifMatch`** in the migration body instead of an `If-Match` header.
- **Lists shared with you** are moved by their owner's device (title and description are owner-only
  on the server); a private list whose people weren't all ready at migration time moves later, when its
  owner opens it on a device with keys (tried once per tab).
- Poll question field is `question` (G's references default was `title`; registered the hook instead).
- `list_activity` alerts for e2e lists carry the last sealed `push` a device sent, not a per-reader
  net summary (the server can't word it).
- Old Android marker is added in the response layer, not stored in records.
- The two `SECTIONS` lines need `// eslint-disable-next-line aird-web/boundaries` (lib may not import
  apps); see Requests.

## Tests
- Python: `tests/next/lists/test_e2ee.py` (19), `tests/next/polls/test_e2ee.py` (10): claims, sealed
  storage kept whole, plain refusals (engine, old routes), newest-edit-wins on opaque values,
  explicit mentions, members reaching `e2e_space_members`, forget on delete, old Android marker,
  preview 409, calendar copy + invite text, reminders and alerts with sealed push and fallback,
  push for another space dropped, migration (conflicts, refusals, resume, op log/activity deleted,
  random slug), random short names, flag-off unchanged. Run with the existing lists/polls/collab/refs/keys
  suites: **616 passed** (`tests/next/lists tests/next/polls tests/test_collab_reminders.py
  tests/test_collab_plugins.py tests/test_chat_list_access.py tests/test_collab_live_links.py
  tests/test_list_share_to_dm.py tests/test_meet_by_slug.py tests/next/refs tests/next/keys`).
- Vitest: `apps/lists/e2ee.test.tsx` (6), `apps/polls/e2ee.test.tsx` (4), `apps/search/device.test.tsx`
  (5); all of `src/apps/lists src/apps/polls src/apps/search`: **110 passed**.

## Requests
- **B / lead** (`lib/e2ee/migrate.ts`, `scripts/eslint-plugin-aird-web.mjs`): the prescribed
  `SECTIONS` lines break `aird-web/boundaries` (lib importing apps). I added
  `eslint-disable-next-line` on my two lines; better: an exception for `lib/e2ee/migrate.ts` →
  `apps/*/e2ee/migrate`, or let sections register their migration.
- **G** (`collab/live.py notify_event`, chat cards): list/poll titles in chat cards and
  `collab_update` toasts are the stored (sealed) title for e2e items; the chat UI should open them
  (`refs.sealed.title_where`) or show "A list"/"A poll".
- **G** (`notifications`, `ref_uses`): rows written before a migration still hold plain titles
  (`notifications.title/body`, `ref_uses.place_title`); a migration hook to blank them for a place
  would finish the job.
- **Mail bridge owner** (`aird/mail/bridge.py`): `on_list_item` copies line text; I route e2e lists
  around it from `lists_db._sync_list_calendar` (`lists.e2ee.sync_calendar`), so any other caller of
  `on_list_item` should check `lists.e2ee.is_e2e` first.
- **Android**: send `e2ee/1` in the User-Agent once it can open these; until then e2e records carry
  `"e2e": "required-app-update"`.

## Wave 3: with the other sections (2026-12-20)

What changed, item by item from `docs/build-notes/e2ee-integration.md`:

1. **Search merges chat hits.** `kind: 'chat'` (and `'message'`) device documents show like list
   lines: the message text is the hit, and "Chat · <conversation> · end-to-end" goes under it. They use
   ref `chat.message` with the message id, so a server hit for the same message shows once. A
   conversation name that is still sealed is left out, never shown (`apps/search/data/device.ts`).
2. **Chat names are never passed on sealed.**
   - `chat_access.conversation_of` gives `title: "a group"` and `sealedTitle` for an e2e group, and
     `chats()` passes `sealedTitle` on. Records with plain names are unchanged.
   - On the web, `chatName()` (`apps/{lists,polls}/e2ee/chat.ts`) opens `chat:<id>` / `title`, or
     shows "A group" ("A group chat" in the chips). It is used by the list header, the list settings'
     chat rows, the poll chips, and both "Add to a chat" pickers.
   - No pickers outside `apps/chat` show chat names besides these. I didn't look inside `apps/chat`.
3. **Refs.**
   - `lists.e2ee.refs_saved` now calls `uses.set_uses(..., tokens=…)`; the fallback for the old
     signature is gone.
   - A sealed line's place title is the list's sealed title, kept whole (it opens as `list:<id>` /
     `title`).
   - A sealed poll's refs and mentions now go under `polls.poll`, the plain poll's place kind. Before
     this they were filed under `poll`, which was a bug. The place title is the sealed question, kept
     whole.
   - Mentions pass `push=`:
     - lines use the line's own `push`;
     - polls take a new `push` set property, which the web seals when the question names people.
     - A push for another space is dropped; the mention still goes out.
   - `polls/refs.py` no longer cuts `place_title` (refs clips plain titles itself), and it never
     parses a sealed question.
   - Field names stay as registered: `title` (`list:<id>`), `item:<id>:text`, and `question`
     (`poll:<id>`, registered through `refs.sealed.register_title`).
4. **Meetings from list events.**
   - On an e2e list, `lists_db.schedule_event(meet=True)` makes the room with
     `meet_db.create_meet(e2e=True)`, an e2e draft with no title. It then runs `meet.e2ee.changed`,
     and the reply adds `meet_draft: true` and `meet_e2e_ready`.
   - The web (`Meetings.tsx` → `write.finishMeeting`) runs `space('meet:<id>').ensure()`, seals the
     title and a push, and PATCHes `/api/meet/<id>` through G's API.
   - If the meeting's space can't be e2e, the PATCH sends "Aird list item" instead, so the list's text
     never goes out plain.
   - Calendars still get "Aird list item". Changing an event's people no longer puts the stored
     (sealed) event title on calendar copies; it uses `_out_title`.
5. **Sealed cards in e2e chats.**
   - When the chosen chat has `e2ee: "e2e"`, "Add to a chat" (lists and polls) first posts
     `POST /api/chat/conversations/<cid>/cards` with
     `{kind, id, e2e: {v:2,e,iv,ct,dev,sig}, push}`. The payload is
     `{text:'', mentions:[], card:{kind, id, title}}`, sealed as `msg` in `chat:<cid>` and signed with
     `signMessage`.
   - Then the usual `/refs` POST runs. The card already linked the item, so the server posts no
     second, title-less card, and access is granted exactly as before.
   - With no keys on this device, only `/refs` runs (the server's title-less card).
6. `SECTIONS` lint disables left as they are.

Also done:
- Key spaces follow chat shares. `POST /api/next/lists/nudge`, which the web sends after a chat share
  or removal, runs `keys.members_changed` for e2e lists the caller may open. The new
  `POST /api/next/polls/e2ee/sync {ids}` does the same for polls. `chat_access.change` (the follow
  switch) re-syncs after its commit.
- Mail bridge item: the only caller of `bridge.on_list_item` is `lists_db._sync_list_calendar`, which
  checks `is_e2e` first.

New routes: `POST /api/next/polls/e2ee/sync` (flag-gated). New set property: Poll `push`.

Tests:
- Python: `tests/next/lists/test_e2ee_wave3.py` (7) and `tests/next/polls/test_e2ee_wave3.py` (4).
  The polls test base is now `_E2EEBase`, so its tests no longer run twice. With
  `tests/next/lists tests/next/polls`, the collab, chat-list-access, live-links, share-to-DM,
  meet-by-slug, `test_meetings_e2ee` and `tests/next/refs` suites: **502 passed**.
- Vitest: `apps/lists/e2ee.test.tsx` (now 9), `apps/polls/e2ee.test.tsx` (now 6) and
  `apps/search/device.test.tsx` (now 6). All of lists, polls and search: **116 passed**. `tsc` is clean
  on my files (the remaining errors are in `apps/chat/e2ee/*.test.ts*`). ESLint is clean on lists,
  polls and search.

Risks and requests (wave 3):
- Sealing a list meeting's title finishes G's draft. That sends `meet.invite` ("Aird meeting", with
  the sealed push) to the list's people, which plain list meetings don't do.
- If the tab closes between scheduling and the PATCH, the meeting stays an untitled draft.
- Shares made in chat (`collab/refs.py` `link_ref` → `chat_access.on_link`/`on_unlink`, not
  committed) don't run `members_changed`; `keys.sweep` catches up. **Owner of
  `aird/plugins/collab/refs.py`:** after `link_ref`'s commit, and after unlinking, call
  `chat_access.space_changed(conn, kind, id)`.
- The card route links with all of the chat's members (`collab/live.py` `pin_for_chat` uses
  `chat_db.members_of`), so people still deciding on a group invite get access; `/refs` would give it
  to accepted members only. The card route already did this for cards posted from chat. **Owner of
  `collab/live.py`:** use `chat_access.conversation_of(...)["members"]` there.

## Wave 4 (after staging) (Builder L, 2026-12-20)

Three fixes from the staging run, plus four smaller ones found on the way. Nothing in Python changed.

### 1. Polls that are still plain once their space is end-to-end (staging fix 13, for polls)

The gap: a poll made plain, for example a chat quick poll made through `/api/polls`, gets its space's
first key from any member's device once everyone is on. The organizer's "seal when opened" step then
never runs, and the poll said "End-to-end" while its question and options were readable on the server.
On staging, ben's device made `poll:plh0MOqxkRpRBWHs`'s key (epoch 1, wraps for ana and ben). The
question and options stayed plain, and ben's badge said "End-to-end".

- `e2ee/view.ts`: `stillPlain(raw)` is true for `e2e` records with a plain question or label.
  `openPoll` adds `plainLeft: true` to those, on both its paths.
- `data/model.ts`: `PollRecord` gains `e2e`, `sealed` and `plainLeft`.
- `e2ee/ui.tsx`:
  - `PollBadge` says "Turning on end-to-end" (tone `waiting`) when the poll is `plainLeft`. It also
    does when its space's status says end-to-end but the poll isn't sealed: the record can say plain
    late, because the space went end-to-end after it was read.
  - `useSealIfDue(poll, on)` runs once per tab for the organizer's private poll that is not end-to-end
    or still plain. It turns keys on and calls `movePoll`.
  - "Make private and encrypt" now goes through `movePoll` too.
- `e2ee/migrate.ts`:
  - `movePoll(id)` runs once at a time per poll. It reads the poll, then returns false unless the poll
    is the person's own and private. A poll with nothing plain left returns true.
  - Otherwise it seals the poll (`sealedForMove`) and PUTs it to `/api/next/polls/e2ee/migrate`.
  - The migrate route compares `ifMatch` with `polls.updated_at` as stored: microseconds with a
    `+00:00` offset. The record's `updatedAt` is to the second with `Z`. So every move of a poll whose
    stored time had microseconds came back as a conflict. This also affected the full migration
    (`put`), since all times written by `polls/store.py` `_now()` have microseconds.
  - `put` now sends a poll once more with the server's stored time when the conflict is for the same
    second. A real change in a later second is still left alone.
  - **Not changed (server):** `polls/handlers.py` could compare `iso(row.updated_at)` instead.
    Lists don't have this problem: their records pass `updated_at` through as stored
    (`lists/records.py`).
- `ui/PollRefPeek.tsx`:
  - The peek showed option labels as `e2e1.` text: it used `toPoll(record)` without opening. It now
    uses `toPoll(openPoll(record))`.
  - Opening the peek as the organizer seals the poll too (`useSealIfDue`).
- Lists got the same "the record says plain late" badge rule (`lists/e2ee/ui.tsx` `ListBadge`).
- Where a poll badge shows: only `PollView`. That covers polls opened from chats, from the list of
  polls, and from tags. The list of polls and the peek show no badge.

On staging, after the fix:
- Ben saw "Turning on end-to-end" (shot `L-11`).
- Ana opened the poll, and her device sealed it.
- The DB then had the question, both options and the slug (`njucdf-9a94`) sealed or random.
- A vacuumed copy of `aird.sqlite3` and of every `mailbox.sqlite3` has none of `guava8181`,
  `tamarillo5151` or `salak6262`.
- The live `aird.sqlite3-wal` still had the old plain page until the next checkpoint. This is how
  SQLite works, and it applies to every move (format §11).

### 2. `$$list/` line search on the device (`apps/lists/refs.ts`)

The kit/ref picker calls the `line` kind's `search(text)`; nothing outside lists changed.
- With `slug/words`, for an end-to-end list:
  - the list's title is opened;
  - its lines are fetched (`/get ListItem`) and opened on demand, through `linesOf` (cached 20 s);
  - the lines are filtered on the device.
- With words only, the server's hits are merged, deduped by line, with the device's:
  - the on-device index (`lib.search.query`, kind `line`; it has lines opened on this device);
  - the opened lines of the 20 newest end-to-end lists (`SEALED_LISTS`).
- Locked values are left out; ciphertext is never shown.
- Tried on staging in the ana–ben chat composer:
  - `$$6f2jg6-ed80/` listed the sealed list's lines;
  - `$$6f2jg6-ed80/ja` gave "Jam".

### 3. Enter at the end of a new line, and the blank line left behind

`git diff` of `outline/edits.ts`, `keys.ts`, `Outline.tsx` and `LineRow.tsx` shows `split` and the
keys unchanged from HEAD. The editor has always saved the new empty line made by Enter, and left it
when the caret went elsewhere (staging shot 83, "0 of 3 done"). That part was **not** caused by E2EE.
It is fixed anyway:
- `edits.ts`: a line made by Enter or "add after" is a draft until it gets words, details, or is
  removed or joined.
- `Outline.tsx`: when the caret leaves a draft that is still empty, for anywhere but its own row or a
  dialog or menu it opened, the line is taken away again (no toast). Enter in an empty line that
  makes another one keeps the first (an intended gap).

One part **was** caused by E2EE. In an end-to-end list the new line showed only once its create was
sealed, so keys typed right after Enter went into the line above. On staging, "Eggs" became
"EggsB" + "read".
- `data/store.ts` `changeItems` now signals `fresh` on every create, so the line shows and takes
  the caret at once.
- On staging: Enter then "Jam" put "Jam" in the new line. Enter then a click away left no blank line,
  and none came back after a reload.

### Also fixed

- `%%` suggestions (`apps/polls/refs.ts` `searchPolls`) now open sealed questions before matching.
  Before, they showed ciphertext and never matched.
- `openNow` in `lists/e2ee/sealed.ts` and `polls/e2ee/sealed.ts`: `flush()` is now one shared
  promise. Before, a second concurrent `openNow` returned while the first flush ran, and got LOCKED.

### Tests (vitest; all fail without their fix)

- `apps/polls/e2ee.test.tsx`, 13 tests in all. New:
  - seals the organizer's still-plain poll and says "Turning on" meanwhile;
  - someone else's still-plain poll is not moved and is never shown as "on";
  - the record says plain late;
  - organizer seal with a stale record;
  - same-second conflict retried, but a later change isn't;
  - the peek opens the poll and seals it;
  - `%%` with two sealed polls at once.
- `apps/lists/e2ee.test.tsx`, 17 tests in all. New:
  - two sealed lists open at once for `$$`;
  - `l9/cake` and `l9/`;
  - lines anywhere: server, opened and indexed hits merged and deduped;
  - the record says plain late;
  - the caret goes into a new line at once while its sealed create waits.
- `apps/lists/lists.test.tsx`. New:
  - a new line left empty is taken away again, and one with words is kept;
  - Enter, Enter, Enter at the end leaves no blank line.
- Lists, polls and search: **14 files, 132 passed**.
- ESLint is clean on the 16 changed files, and `npx tsc -p web --noEmit` is clean.
- Python tests were not run: no Python changed.

### Left, and requests

- **Chat (`apps/chat/data/collab.ts`):**
  - `quickList` and `quickPoll` still create plain private items through `/api/lists` and
    `/api/polls`, even in end-to-end chats. They then stay plain until their organizer opens them.
  - Better: use the sections' sealed create when the chat is end-to-end (`createPoll`/`createList`
    in `apps/{polls,lists}/data/store.ts` with the flag on), or call `movePoll` after linking.
- **`aird/next/polls/handlers.py` `migrate`:** compare `ifMatch` with `records.iso(updated_at)` (see
  item 1). The web retry covers it meanwhile.
- The old routes and the chat link don't run `members_changed` (wave 3 request). A space row appears
  only when someone asks for its status.
