# E2EE builder G: notifications, push, references, tags, Blinks, meetings

## Sealed notifications are in (2026-12-20)
D, E and everyone who adds to the feed can rely on this now:

- `aird.next.notifications.store.put(conn, username, *, ..., sealed: dict | None = None)` and
  `store.put_new(username, *, sealed: dict | None = None, **fields)`.
- `sealed` is a sealed push `{v:1, space, e, iv, ct}` (`docs/e2ee-format.md` §8), the ciphertext of
  `canon({title, body, url?})` under `sub(K_e, "push")` with AAD `L("push|" + space + "|" + e)`.
- It is checked with `keys.sealed_push`. An invalid one (wrong shape, over 3 KB) is **dropped** with a log line,
  and the item is stored plain from `title`/`body`: the call doesn't fail.
- It is stored in the new column `notifications.sealed_json` (added by `ALTER TABLE` on start, safe on many workers).
  A newer update merged into the same unread item replaces the sealed text, or clears it when that update is plain.
- Pass the **general fallback** in `title`/`body` (for example `title="Aird", body="A list reminder is due"`).
  The feed API, the toast frame and the Web Push payload carry it as before.
- The feed item (`GET /api/next/notifications`), the socket toast frame (`chat_notify`) and the Web Push payload all
  carry `"e2e": {...}` beside the fallback. The Notifications screen and the service worker open it on the device.

Everything below works only while the `e2ee` flag is on. With it off, every answer, route and screen is as before
(each part has a flag-off test). Nothing was committed, built or restarted.

## Notifications and push

### Server
- Above: `store.put(..., sealed=)` / `put_new(..., sealed=)`, column `notifications.sealed_json`, `"e2e"` in the feed
  item, the socket frame and the Web Push payload.
- New kinds shown by the screen: `keys.device` (icon `shield`) and `keys.reset` (icon `shield-alert`), group
  `security`. These have no "Mute this kind" entry (`format.ts` `isSecurityKind`).
- Shared helper for every G area: `aird/next/refs/e2ee.py`. It holds `on()`, `is_sealed()` (not gated),
  `space_e2e()`, `old_android(ua)`, `handler_old_android()`, `mark_for_app(item, ua, sealed=)`,
  `checked_push(raw)` (gated, `keys.sealed_push`), and `usernames()` / `tokens()` for explicit lists.

### Notifications screen (`web/src/apps/notifications/`)
- `data/api.ts` reads `e2e` into `NotificationItem.e2e` (`{v:1, space, e, iv, ct}`, shape-checked).
- `data/sealed.ts` handles opening:
  - Opened text is kept per tab in a signal map keyed `space|e|iv`.
  - `shownText(item)` gives `{title, body, url, sealed: 'opening'|'opened'|'locked'|null}`. Until a sealed entry
    opens, its fallback words show.
  - `openSealed(items)` loads lib/e2ee only when some item is sealed. It waits up to 8 s for `e2ee.state === 'on'`.
    If the keys aren't on by then, it marks the entries `locked` and opens them later, once the state turns `on`.
  - It uses `space(id).openPush` when the handle has one. B's handle has none today, so it falls back to
    `getSpaceKey(space, e).push` from `@lib/e2ee/store` and `openPushText` from `@lib/e2ee/spaces/sealed`, calling
    `fileKey(e)` first to load that epoch's keys. See Requests.
  - A url in the opened text is used only if it is a site path (`/…`, not `//…`).
- `ui/NotificationList.tsx`:
  - Rows show the opened or fallback text, with `data-sealed` and a lock mark: "End-to-end", or locked with
    "End-to-end: open Aird on a device with your keys to read this".
  - Clicking a row goes to the opened url.

### Service worker protocol (`aird/static/js/sw-e2ee-push.js`, two lines in `sw.js`)
- `sw.js` loads it with `importScripts('/static/js/sw-e2ee-push.js')` inside try/catch. In `handlePush`, after
  parsing and before the v2 branch, it runs `if (data && data.e2e && globalThis.airdE2EEPush) data = await
  globalThis.airdE2EEPush.open(data);`.
  - `/static/js/*` without `?v=` is served no-store, and `aird/assets.py` skips `js/sw.js`, so the import always
    gets the current file.
- `globalThis.airdE2EEPush = {open(data, ms = 4000), openText(sealed), check(sealed)}`:
  - **`check`** accepts only `{v:1, space, e, iv, ct}` with a space id matching `kind:id`, an integer `e` from 1 to
    999 999 999, b64u `iv` of 12 bytes, and b64u `ct` of 16 bytes or more and at most 4096 characters.
  - **IndexedDB is read only.** It opens `aird-e2ee`, checking `indexedDB.databases()` first when the browser has
    it, and it aborts in `onupgradeneeded`, so the worker never creates or upgrades the database. It reads
    `spaceKeys['<space>|<e>'].push`, a decrypt-only CryptoKey B stores. It decrypts with AES-GCM and AAD
    `"aird-e2ee/v1/push|" + space + "|" + e`. The opened JSON must have string `title` and `body`; title is cut at
    256 characters and body at 2048. `url` is kept only if it is a site path.
  - **`open`** returns a copy of the payload with `title`, `body`, `url`, `sender`/`preview` (only where the
    payload already had those keys) and `e2eOpened: true`. On anything wrong (no database, no key for that epoch,
    a tampered or foreign payload, the 4 s timeout) it returns the payload unchanged, so the fallback shows.
- Proven against B's vector: `web/src/lib/e2ee/vectors.json`, `epoch.push.sealed`.

## References
(Built by a fork of G, in refs files only.)

### Files
- **Server:** new `aird/next/refs/sealed.py`. Changed `registry.py`, `resolve.py`, `uses.py`, `mentions.py`,
  `shares.py`, `access.py`, `handlers.py` and `hub.py`.
- **Web:** new `web/src/kit/ref/sealed.ts`. It exports `useOpenedRef`, `openedEntry`, `withOpenedTitle`,
  `openedText`, `openSharedCopy`, `openSharedFile`, `isSealedText`, `sealedWhere`, `OPENING` ('…') and `LOCKED`
  ('🔒'). Changed `chip.tsx`, `peek.tsx`, `viewer.tsx`, `body.tsx`, `index.ts` and `apps/refs/RefScreen.tsx`.

### Titles
- **Sealed titles are stored as given**, up to 4096 characters and never cut. Plain titles are still cut to 300
  (lines to 200). This covers registry titles (`POST /api/refs/names`), `ref_uses.place_title`, list, line, poll and
  meeting titles, and tag names.
- **Resolve.** An `ok` answer with a sealed title adds `space` and `field`:

  | kind | space | field |
  |---|---|---|
  | list | `list:<id>` | `title` |
  | line | `list:<listId>` | `item:<itemId>:text` (the device shows the first line) |
  | poll | `poll:<id>` | `question` |
  | meet | `meet:<id>` | `title` |
  | tag | `tags.e2ee.space_of` (`tag:<id>` or `self:<owner>`) | `tag:<id>:name` |
  | personal registry title | `self:<owner>` | `ref:<kind>:title` |

  - Hidden and gone answers get `title: ""` with no space or field. So does a sealed title in someone else's
    `self:` space (`sealed.settle` runs last on every answer).
  - Old Android gets `"e2e":"required-app-update"` on such items. This covers resolve, linked and share GET.
- **`GET /api/refs/linked`** adds `space`/`field` for a sealed place title. Chat places use `chat:<cid>`/`title`.
- **Hub (`/api/refs/hub/<user>`)** reads no sealed content. A sealed title moves to `sealedTitle` with
  `space`/`field`, and `title` is `""`.
- **`mint()`.** A sealed title gets a random name matching `^[a-z][a-z0-9]{5}-[0-9a-f]{4}$`, never slugified. Tags
  with sealed names get one the same way, and resolve matches them by that registry name.
- **`plain_text()`** gives fallback words ("a list", "a poll", "a meeting", "a tag", "someone"), never ciphertext.

### Explicit lists
- `uses.set_uses(..., tokens=[…])`: the browser's tokens are used instead of parsing the text.
  `POST /api/refs/uses {tokens}` also takes written-out tokens such as `"$$abc"`.
- `mentions.on_text(..., mentions=[…], before_mentions=[…], push={v,space,e,iv,ct})`. The mentions are usernames,
  with or without `@`, or `@@<group>`. The push is checked and stored with `store.put(sealed=…)`.
- Sealed text with no list is never parsed, and nothing changes: no uses added or removed, nobody told.

### Read-only copies (`POST /api/refs/shares`)
- For a place whose space is e2e, the snapshot must be sealed, in that place's space with field
  `share:<kind>:<name>`: `{"e2e": "<sealed canon(snapshot)>", "files"?: [{size}], "start"?, "movedFrom"?}`.
  - A plain one gets 422 `plain_rejected`.
  - A sealed copy can't be reused for another place: 409 `snapshot_needed`.
  - A sealed snapshot for a person (no space) gets 400 `snapshot`.
- Copied files take the browser's ciphertext. They are served as `application/octet-stream`, named
  `attachment-<n>.e2e`.
- The device opens them with `openSharedCopy(share)` / `openSharedFile(share, blob)`.

### Access requests and web
- **Access requests.** Notifications use fallback words. `GET /api/refs/access/<id>` adds `space`/`field`.
- **Web.** Chips, peeks, the viewer, Linked from and `/r/` show '…' while a title opens, then the title, or '🔒'.
  lib/e2ee loads only when something is sealed.
- **Search.** Opened titles go to `search.put({id:'refs:<kind>:<name>', space, kind:'refs', title, text, at,
  url:'/r/<word>/<name>'})`.

## Tags
(Built by a fork of G, in tags files only.)

### The rule (decided)
- **Personal tag:** the name is sealed in `self:<owner>`. Only the owner reads it, and nobody else has to be on.
- **Shared tag** (people or groups): space `tag:<id>`, registered with `keys.register_space_kind('tag', …)`. Its
  members are the owner, the people, and chat/org/nested-tag groups, minus exceptions.
  - The name is sealed in `tag:<id>` only once that space is e2e. Until then it stays readable, so members who
    haven't turned encryption on can still read it.
  - `members_changed` runs on every member, group or exception change, and on create. `keys.forget_space` runs
    on delete.
- **Automatic tags (✦)** are never sealed. Their names are fixed keys, so they use metadata only. Sealed origin
  titles are dropped.
- **Field:** `tag:<id>:name`. While a tag is being created it has no id yet, so its name goes sealed as `tag:name`
  in `self:<owner>`, and the web reseals it as `tag:<id>:name` straight after. Readers try `tag:<id>:name`, then
  `tag:name`.
- Every tag JSON with a sealed name carries `nameSpace`. Blinks' audience tags carry `nameSpace` and `nameField`
  too.

### Files
- **Server:** new `aird/next/tags/e2ee.py`, with table `next_tag_names(tag_id PK, space, updated_at)`. Changed
  `store.py`, `groups.py`, `auto.py`, `handlers.py` and `__init__.py`.
- **Web:** new `apps/tags/e2ee/{sealed,names,open,save,migrate}.ts`, `ui/e2ee.tsx` and `e2ee/e2ee.test.tsx`.
  Changed `data/api.ts`, `TagDialog`, `TagView`, `TagsScreen`, `search.ts`, `refs.ts`, `fixtures`, `tags.css` and
  the `tags.e2e.*` strings.

### Wire
- **`GET /api/next/tags`**
  - Own tags gain `version` (sha256(name)[:16], used as an If-Match), plus `nameSpace` when sealed.
  - `nameReseal: true` marks a shared tag sealed only in `self:`; the owner's device reseals it.
  - A shared tag the reader can't open gets `name: "🔒 Tag"` and `nameLocked: true`.
- **`POST` / `PATCH /api/next/tags[/<id>]` `{name: <sealed>, nameSpace}`**
  - `nameSpace` must be `self:<owner>` or `tag:<id>`, else 400; that space must be e2e, else 409 `not_e2e`.
  - A plain name where the target space is e2e gets 422 `plain_rejected`.
  - The device checks for duplicate names (`taken`).
- **`GET /api/next/tags/<id>/items`:** sealed titles carry `titleSpace`/`titleField` (lines also
  `listSpace`/`listField`).
- **Groups (`/api/next/tags/groups/<id>`, `/api/refs/groups`)**
  - `name` is always fallback words (`🔒 Tag` / `🔒 Group`). `sealedName`, `nameSpace` and `nameField` go only to
    people who can open it.
  - `?sealed=1` keeps sealed entries in a query.
- **`POST /api/next/tags/seal {tags:[{id, name, nameSpace, version}]}`** takes at most 50 and replies `{sealed,
  stale, skipped, refused}`. It uses `keys.check_migration_rate` (429), and answers 404 `disabled` with the flag off.
- **Old Android:** answers that hold sealed or locked names get `"e2e":"required-app-update"`.

### Migration and search
- **Migration (`apps/tags/e2ee/migrate.ts`):** the person's own plain, non-automatic tags, oldest first, 50 a batch.
  - Personal tags are sealed in `self:`.
  - Shared tags are sealed in `tag:<id>` only when `ensure()` is true. Otherwise they are left for the reseal pass.
  - A `stale` reply is re-read once. The run resumes from `saved.after`.
- **Search:** opened names stay in the tags search, and locked names are left out of search and `#`-refs.

## Blinks

### Shape
- **Space and audience.** Each blink is space `blink:<id>`. Its members are the poster plus the audience,
  resolved and **fixed when the id is prepared**. It is registered at import with
  `keys.register_space_kind('blink', members, public=False)`.
  - The members come from the live row's audience, or from the draft's reach before posting.
  - Someone who starts chatting with the poster after the id was prepared doesn't see that blink (tested).
- **Two steps.** The device can't seal before the space exists.
  1. `POST /api/next/blinks/prepare {audience?}` (flag on, else 404 `disabled`). It answers `{id, audience,
     expiresAt, space, state, epoch, ready, waiting}`.
     - `ready` is false while someone in the audience hasn't turned encryption on; `waiting` names them.
     - The draft lives in `next_blink_drafts(id, poster, audience_json, reach_json, created_at)` for an hour, and
       counts toward the live-blink limit.
  2. The device calls `space('blink:'+id).ensure()`, seals, and posts with `id`.
- **Not end to end.** When the space isn't ready, or this device has no keys, the blink is posted **plain** with
  the prepared id and its fixed audience. Without keys (state not `on`) the device skips prepare and posts as before.
- **Blinks in E2E chats.** A "people I chat with" audience is end to end once everyone in it is on: the same
  readiness rule, applied when the id is prepared. Replies and reactions go through Chat's `chat.blink-reply`,
  which sends a normal chat message, so D's chat sealing covers them.

### Fields
- `text` → field `body`, and `caption` → field `caption`, sealed in `blink:<id>`. Both are stored exactly as given
  (the 300 and 200 limits are on the device; sealed values may be up to 4096 and 2048 characters).
- **Files** (`POST /api/next/blinks/media`, multipart): `id`, `e2e=1`, `epoch`, `mediaType`, `width`, `height`
  (plus `duration` for video), `file`, and `poster` for video. Everything is ciphertext in the format of §7.1.
  - **Photos** are cleaned on the device with `cleanPhoto(file, 1080)` (upright, no location or metadata, at most
    1080 px), then encrypted with `space.fileKey()`.
  - **Videos** are encrypted as picked. The poster frame is made small with `makeThumb`, then encrypted.
  - **On the server there is no Pillow.** `media.store_sealed` checks the header (magic `AIRDE2E\x01`, a segment
    size from 1 KiB to 16 MiB, and a size that matches) and the limits (photo 15 MB, video 60 MB + 64 KiB, poster
    2 MB). It keeps the bytes as `<id>.e2e` / `<id>-poster.e2e`, counted against quota as before.
  - `mediaType` must be one the viewer can show: `image/webp`/`image/jpeg`, the video types, or the poster types.
  - The files are served as `application/octet-stream`, with ranges supported.
- **Rows** gain the column `next_blinks.e2e_epoch` (0 means plain). Blink JSON adds `e2e: true, space, epoch`;
  `mediaType` is what the files decrypt to.

### Refusals
| Case | Answer |
|---|---|
| sealed text, caption or files into a space that isn't e2e | 409 `not_e2e` |
| plain text or caption into an e2e space | 422 `plain_rejected` (detail: field names) |
| plain files into an e2e space | 422 `plain_rejected`, detail `file` |
| ciphertext with a bad header | 400 `bad_type` |
| an unknown `mediaType` | 400 `bad_request`, detail `mediaType` |
| an epoch the space doesn't have | 400, detail `epoch` |
| someone else's, unknown or expired draft | 404 `not_found` |

### Other
- **Old Android.** Answers from the blinks API to an `AirdAndroid` UA without `e2ee/1` turn `e2e: true` into
  `"e2e": "required-app-update"` (`e2ee.for_app`), on `blink` and `blinks`.
- **Delete, expiry and the sweep.** These call `keys.forget_space` (flag-gated). The sweep also drops drafts
  older than an hour and forgets their spaces.
- **Audience tags.** `GET /api/next/blinks/audience` tags carry `nameSpace`/`nameField` when their names are
  sealed. The composer opens them on the device (`openTagNames`).

### Web (`web/src/apps/blinks/`)
- **`data/e2ee.ts`** (new): `prepare`, `sealerFor(audience)`, `sealText`, `sealedMediaForm`, `encryptBlob`
  (gathers ciphertext 4 MB at a time), `openTagNames`, `openBlink` and `revokeOpened`.
  - lib/e2ee loads only through `loadE2EE()`, and only when the flag is on (posting) or a blink is e2e (viewing).
- **`ui/Composer.tsx`.** With `flags.e2ee` and this device's keys on, it prepares, then seals the text or posts the
  sealed form (`blinksApi.postForm`). When the space isn't ready it posts plain with the prepared id. With the flag
  off nothing new runs (tested).
- **`ui/opened.tsx`** (new): `useOpened(blink)` and `E2EEMark`.
  - The viewer (`Face`) and "Your blinks" (`MineCard`, which decrypts only a video's poster frame) show '…' while a
    blink opens.
  - Then they show the opened text, caption and files (decrypted with `decryptBlob(blob, fileKey(epoch),
    mediaType)` into object URLs, revoked on leaving), or '🔒' with "Can't open this here".
  - The ciphertext URLs are never put in `<img>` or `<video>`.
- **Changed:** `source/wire.ts` (`e2e`, `space`, `epoch` and the tag `nameSpace`/`nameField`), `data/api.ts`
  (`id` on text and media, `postForm`), `Viewer.tsx`, `BlinksScreen.tsx`, `blinks.css` (`.blinks-e2e`) and
  `i18n/en.json` (`e2e.on`, `e2e.locked`). The Grafana session's uncommitted Viewer, css and i18n changes are kept.
- `web/src/apps/chat/ui/blinks.*` needed no change: it shows rings only, never blink content.
- **Search:** none. Blinks last 24 hours, and the device index has no expiry. An opened blink in the index would
  outlive the blink.
- **Migration:** none (new blinks are sealed; old ones expire within a day).

## Meetings
(Built by a fork of G, in meet files only.)

### Space and storage
- Space `meet:<id>`. Members are the organizer plus everyone invited by name or through a tag; email addresses
  are not members.
- Booked meetings, and meetings anyone signed in can open, count as public and stay plain.
- `members_changed` runs on create and on PATCH of people, tags or visibility. `forget_space` runs on delete;
  both are flag-gated.
- The field is `title`, stored as sent. New column: `meets.e2e_draft INTEGER NOT NULL DEFAULT 0`.

### Files
- **Server:** new `aird/plugins/meet/e2ee.py`, `e2ee_handlers.py` and `tests/test_meetings_e2ee.py`.
- **Server, edited:**
  - `aird/plugins/collab/meet_db.py`;
  - `aird/plugins/meet/handlers.py`;
  - `aird/plugins/meet/__init__.py` (2 routes, placed before the by-slug and `{mid}` routes);
  - `aird/plugins/meet/calendar_link.py` (`retitle_event`);
  - `aird/plugins/meet/audit.py` (a sealed title is logged as "(end-to-end)").
- **Web, new:** `data/sealed.ts`, `data/save.ts`, `ui/e2ee.tsx`, `e2ee/migrate.ts` and their tests.
- **Web, edited:** `data/api.ts`, `data/join.ts` (one line), `ui/useJoin.ts` (type only), `MeetDialog`,
  `MeetDetail`, `JoinScreen`, `MeetRefPeek`, `errors.ts`, the `meet.e2e.*` strings and `format.test.ts`.

### Routes
- **POST `/api/meet {e2e: true}`** (flag on, `visibility: private`) makes a **draft**:
  - The title is empty, and the short name is a random 10 characters unless one was typed.
  - The calendar event is "Aird meeting", and invites wait.
  - The answer adds `title_pending: true` and `e2e_ready`.
- **PATCH `/api/meet/<id>`** takes a sealed `title` and an optional `push` (`space.sealPush`; a push for any other
  space is dropped).
  - A plain title in an e2e space gets 422 `plain_rejected`.
  - Making an e2e meeting public gets 409 `e2e_public`.
  - Finishing the draft sends `meet.invite`, titled "Aird meeting", with `sealed=push`.
  - Sealing the title renames the calendar event "Aird meeting".
- **POST `/api/meet/<id>/token`** takes an optional `push`. A sealed meeting's "started" notification is
  `meet.started`, titled "Aird meeting", with `sealed=push`.
- **Reads:**
  - Rows carry `e2e: true`; old Android gets `"required-app-update"`.
  - Drafts carry `title_pending`.
  - The chat card snapshot carries `space`, and the meeting's chat is named "Meeting".
- **Migration:**
  - `GET /api/meet/e2ee/plain?after=` returns up to 50 of your own private, non-booked meetings with plain titles.
  - `POST /api/meet/e2ee/seal {items:[{id,title,base}]}` takes at most 50, with `base` as the If-Match. It answers
    `{sealed, stale, skipped}`, uses `check_migration_rate`, and answers 404 with the flag off.

### Stalwart and email guests
- For an e2e meeting the calendar event, and the email invite Stalwart sends to guests, is **"Aird meeting"** with
  only the time and the link.
- The dialog says so under the title and next to the guests, and the detail page has a calendar note.
- Events made before sealing are renamed without update emails, so guests' copies keep the old title.

### Web and search
- Titles open with `openSafe(space('meet:'+id),'title',v)`, or show "🔒 Encrypted meeting".
- Opened titles go to `search.put({id:'meet:<id>', space, kind:'meet', title, text, at, url:'/meet?id=<id>'})`.
- **Creating** tries e2e when the flag is on, the keys are on, the meeting is invite-only and every invited person
  is on (`/api/keys/people`). The sequence is POST `e2e` → `ensure()` → seal (+ `sealPush`) → PATCH. If the space
  isn't ready, the PATCH carries the plain title.
- **Editing** seals a changed title. When the organizer opens a meeting whose space has become e2e, their device
  seals the old plain title.
- E2E meetings get no short-name suggestion and can't be made "Anyone signed in". `E2EEBadge` shows on the detail
  and join screens.

## Search
- **Refs** (`kind: 'refs'`) and **meetings** (`kind: 'meet'`) feed `search.put` with opened titles.
- **Tags** keep opened names in their own search and leave locked ones out.
- **Blinks:** none, by choice (see Blinks).

## Migrations
`web/src/lib/e2ee/migrate.ts` `SECTIONS` now includes
`tags: () => import('../../apps/tags/e2ee/migrate'),` and `meet: () => import('../../apps/meet/e2ee/migrate'),`
(with the same eslint line the others use). Blinks need no migration.

## Deviations
- **Blinks** take two steps (prepare, then post). They post plain when the audience isn't all on, rather than
  refusing. There is no search entry.
- **Notifications** open with `getSpaceKey(...).push` + `openPushText`, because `SpaceHandle` has no `openPush`.
- **Refs:** the poll field is `question` (one constant, `refs.sealed.POLL_FIELD`; E can change it with
  `register_title`).
- **Tags:** created names use field `tag:name` first, then are resealed with the id. Group answers keep fallback
  words in `name` and the sealed value in `sealedName`. The If-Match is a `version` digest with a seal route, not
  HTTP headers. A shared tag stays plain until its space is e2e.
- **Meetings:** creating takes two steps (a draft, then the sealed PATCH). Typed short names are kept, the
  migration keeps existing short names, and an e2e meeting can't be made public.

## Tests
- **Python** (`-m 'not slow'`): `tests/next/notifications tests/next/refs tests/next/tags tests/next/blinks
  tests/test_meet_by_slug.py tests/test_meetings_audit.py tests/test_meetings_e2ee.py tests/test_meetings_rules.py
  tests/next/test_next_push.py` → **462 passed, 1 failed**.
  - New tests in that run:
    - `tests/next/notifications/test_sealed.py` (6);
    - `tests/next/blinks/test_e2ee.py` (15): prepare and its flag-off 404, sealed text with the audience fixed,
      422 and 409, epoch, drafts, old Android, ciphertext photo and video kept without Pillow and served as octet-stream
      with ranges, refusals, delete and sweep forgetting the space, flag off unchanged;
    - `tests/next/refs/test_e2ee.py` (21);
    - `tests/next/tags/test_e2ee.py` (11);
    - `tests/test_meetings_e2ee.py` (17).
  - **The one failure is not G's:** `tests/next/blinks/test_api.py::DeleteAndExpiryTest::test_quota_is_checked`
    expects nothing to be counted with `storage_quotas` off (`used == 900`, got 2568). `aird/db/quota.py` was changed
    on 2026-12-19 17:40 (uncommitted, before this build) so that `reserve_user_bytes(..., enforce=False)` still counts
    bytes. The test and that change disagree; G didn't touch either.
- **Web** (`npx vitest run --config web/vitest.config.mjs` on `apps/notifications`, `apps/blinks`, `kit/ref`,
  `apps/refs`, `apps/tags`, `apps/meet` and `lib/e2ee/migrate`) → **32 files, 293 passed**. That includes
  `apps/notifications/sealed.test.tsx` (6), `apps/blinks/data/e2ee.test.tsx` (8), `kit/ref/sealed.test.tsx` (6),
  `apps/tags/e2ee/e2ee.test.tsx` (6) and the 17 new meet tests. After the last lint fixes, blinks and notifications
  were run again: 11 files, 77 passed.
- **Service worker** (root vitest): `tests/js/sw-e2ee-push.test.js` (6, against B's push vector) and
  `tests/js/sw-next.test.js` → 19 passed.
- **`npx tsc -p web --noEmit`:** no errors in G's files. An earlier run had one error in someone else's work in
  progress (`web/src/apps/files/vault/VaultRoute.tsx`, `./VaultScreen` missing); the later `tsc -p web` passed.
- **`npx eslint`** on every G web file, `sw-e2ee-push.js` and its test: clean. `sw.js` has only warnings that were
  there before.
- **`npm run web:check`.** It was not finished, because the lead asked builders to stop running it on the loaded
  machine. The lead runs it once at integration. Before that, its steps were run one by one:
  - `gen-web`, `tsc -p web`, `tsc -p e2e` and `check-ownership` all passed.
  - The full vitest gave **318 files: 3 failed, 313 passed, 1 skipped; 2829 tests: 3 failed, 2821 passed**. None of
    the three is in G's files:
    - `apps/files/files.test.tsx` "declares the old URLs" (a route list, Files' work);
    - `apps/mail/compose/Composer.test.tsx` and `lib/e2ee/spaces/spaces.test.ts` both timed out at about 615 s,
      while a worker ran out of memory (4 GB) on the loaded machine. `spaces.test.ts` passes alone and with all of
      `lib/e2ee` (107 passed).
  - The full-tree eslint step was stopped before it finished. eslint on G's own files is clean (above).

## Requests
- **B (lib):**
  - Add `SpaceHandle.openPush(sealed)` so sections don't reach into `@lib/e2ee/store` and `spaces/sealed`.
    `notifications/data/sealed.ts` uses it as soon as it exists.
  - Keep a decrypt-only `push` CryptoKey in `spaceKeys['<space>|<epoch>']` for every epoch this device opens. The
    service worker reads only that entry.
- **D (chat):**
  - The in-page toast (`web/src/apps/chat/always/runtime.ts` `onNotify`) shows the fallback for a frame with
    `e2e`. Please open `frame.e2e` there, using the same steps as `apps/notifications/data/sealed.ts`.
  - Pass `sealed=` (made with `space.sealPush`) when chat notifications in E2E chats are put.
  - **Refs:**
    - chat titles under `title` in `chat:<cid>`;
    - send `tokens` to `/api/refs/uses` and `mentions=` / `push=` to `on_text`;
    - seal share snapshots for E2E chats as `{e2e, files?}` (field `share:<kind>:<name>`) and upload copied
      attachments encrypted.
  - Meeting chat cards now carry `space` with a sealed `title`. Open them with
    `space(snapshot.space).open('title', title)`, or show "Meeting".
  - Blink replies and reactions go through `chat.blink-reply` → `sendText`. Please make sure that seals in an E2E
    direct chat.
- **E (lists, polls):**
  - Confirm the field names `title` (`list:<id>`), `item:<id>:text` and `question` (`poll:<id>`), or call
    `refs.sealed.register_title`.
  - Pass `tokens=` / `mentions=` / `push=` for sealed text.
  - Stop cutting `place_title` at `aird/next/polls/refs.py:85`.
  - Meetings made from list events get plain titles.
- **Lead / foundation / shell:**
  - Add the optional `space`/`field` to `ResolvedRef`, `LinkedPlace` and the share types (`web/src/contracts/refs.ts`,
    `lib/refs/api.ts`).
  - Switch the other `useResolvedRef` users (`apps/mail/compose/refs.tsx`, `apps/files/refs/peek.tsx`,
    `apps/calendar/refs/*`, `shell/command-bar.tsx`, `shell/person-search.ts`) to `useOpenedRef` /
    `withOpenedTitle`.
  - `shell/person-peek.tsx`: show the hub's `sealedTitle` with `openedText`.
  - `apps/mail/refs-views.tsx` and `apps/calendar/model/refs.ts`: use `openSharedCopy`.
  - Mail compose must not put opened titles into outgoing mail without a warning.
  - `shell/parts/tags.tsx` and the old `/api/user-tags` `ensureTag(name)` match by name. They must open sealed names
    and not create plain duplicates.
- **`aird/db/user_tag_collab.py` / `aird/db/user_tags.py`:**
  - Return `id` and `nameSpace`, and stop matching by sealed name.
  - `UNIQUE(owner_username, name)` no longer catches duplicates of sealed names; the device checks them instead.
- **Profile (`apps/profile/pages/notifications.tsx`):** add a `security` group listing `keys.device` and
  `keys.reset`, if wanted. They can't be muted.
- **H (calls):**
  - Keep the one-line `joinMeet` change in `apps/meet/data/join.ts`: it takes `e2e`/`joinPath` and sends `push` to
    `/token`.
  - The call key can come from `space('meet:<id>')`.
  - The calls plugin's own notifications must never use a meeting's title.
- **Android:** handle `e2e: "required-app-update"` on blinks, meetings, tags and refs, and send `e2ee/1` in the
  User-Agent once it can open them.
- **Whoever owns `aird/db/quota.py`:** see Tests.

## Risks
- **Old builds.** Old web builds show raw `e2e1.…` text for sealed titles, names and blinks until they reload.
  Old Android gets the `required-app-update` marker, but still sees the sealed text.
- **Blinks memory.** A whole e2e video is fetched and decrypted in memory before it plays (no streaming), so a
  60 MB video holds about 60 MB, twice for a short moment.
- **Blinks drafts.** If the tab dies between prepare and post, the draft lasts an hour and counts toward the
  live-blink limit until the sweep removes it. The same happens to a meeting draft between POST and PATCH: it
  stays "Untitled meeting" and the Aird invites aren't sent. Stalwart's email invite has already gone.
- **Push in the worker.** The service worker can open a push only when this device has that space's epoch in
  IndexedDB (it was opened at least once). Otherwise the fallback shows. The worker never creates the database.
- **Sealed shares.** A sealed share snapshot can't be reused for another place, so every new place needs a fresh
  snapshot.
- **Shared tags.**
  - A shared tag sealed in `self:` before its tag space is e2e shows as locked to members until the owner's device
    reseals it.
  - Membership changes made through groups reach the tag's and meetings' key spaces through `keys.sweep`, not
    straight away.
- **Short names.** Meeting short names made from old titles keep those words after the migration. Typed short
  names aren't end to end.
- **Device search.** Opened refs and meeting titles stay in the device search index (encrypted by lib/e2ee) until
  the index is cleared.

## Wave 3: integration (2026-12-20)

What builder G did from `docs/build-notes/e2ee-integration.md`. F's vault folder (`web/src/apps/files/vault/**`) wasn't touched.
Item 0 (vault files in refs shares) was already done by F.

### 1. Refs contract and opened titles

- Types. `ResolvedRef` (`web/src/contracts/refs.ts`) and `LinkedPlace` (`web/src/lib/refs/api.ts`) now have optional
  `space` and `field`. A new `RefShare` type in `lib/refs/api.ts` is `{id, kind?, name?, owner?, place?, createdAt?,
  snapshot, space?, field?}`.
- New helpers in `kit/ref/sealed.ts`, both exported from the kit index:
  - `openTitle(item, doc?)` gives the opened text, or 🔒 after about 10 s. A plain title comes back at once and
    loads nothing.
  - `withOpenedTitleNow(item)`.
- Switched to opened titles:
  - `shell/person-peek.tsx`: the hub shows `sealedTitle` (lists, polls, meetings). A sealed meeting is listed once,
    not again as its "Aird meeting" calendar copy.
  - `apps/calendar/refs/description.tsx` and `editor.tsx`. When the editor writes a description back, a sealed ref
    goes in as `$$name <link>` only, never with its opened title.
  - `apps/calendar/refs/peek.tsx`, `apps/mail/refs-views.tsx` and `apps/files/refs/peek.tsx`: shared copies go
    through `openSharedCopy`. A sealed copied file is decrypted with `openSharedFile` and shown from an object URL.
    A copy that can't be opened shows as failed (new string `mail.ref.fileFailed`).
- Left as they are on purpose:
  - `shell/command-bar.tsx` resolves a ref only to build a link and never shows its title.
  - `shell/person-search.ts` is about people, which are never sealed.
  - `apps/calendar/model/refs.ts` doesn't fetch shares (`refs/peek.tsx` reads them).

### 2. Mail compose warning

`apps/mail/compose/refs.tsx`: `resolveTokens` opens sealed titles with `openTitle`. If any title was sealed,
`prepare()` asks first with the dialog "Send it readable?". The dialog has one line per title, "This goes out
readable: '<title>' is end-to-end in Aird.", and the buttons "Send anyway" and "Don't send".

- "Don't send" throws `SendCancelled`. `Composer.tsx` `deliver()` then returns quietly; only those lines changed.
- A sealed title this device can't open goes out as `$$name <link>`.
- New strings `mail.refs.readableTitle`, `readableBody`, `readableYes` and `readableNo`.
- Gaps:
  - An offline send can't resolve refs, so it shows no warning.
  - Chip titles in drafts saved to the server are builder I's drafts issue.
  - The warning also shows for Aird-to-Aird mail that gets encrypted later.

### 3. Tags: open sealed names, no readable duplicates

Server:

- `aird/db/user_tags.py` has a new `sealed_name_fields(conn, tag_id, owner, name, viewer)` for a sealed name.
  - A viewer who may open it gets `{name, nameSpace, nameField}`.
  - Anyone else gets `{name: "🔒 Tag", nameLocked}`.
  - Both also get `display_name: "🔒 Tag"`, so the old pages never show ciphertext.
  - The tag rows (`list_tags_for_owner`, `get_tag`, …) and `user_tag_collab.tags_for_resource_display` (chips) use
    it. A plain name is unchanged.
- `user_tag_collab.get_user_tag_by_name` returns None for a sealed name, so a sealed name never matches by name.
- `POST /api/user-tags` (`aird/handlers/user_tag_handlers.py`, `_plain_refused`) answers 422 `plain_rejected` for a
  readable new name when the flag is on and `self:<user>` is end to end. It uses `tags.e2ee.check_plain`.

Web, `shell/parts/tags.tsx` plus the new `shell/parts/tags-e2ee.ts`, which is loaded only with the flag on:

- `myTags()` opens sealed names, trying `tag:<id>:name` first and then `tag:name`. A name that won't open is
  `{name: '🔒 Tag', locked}`. Locked tags are never matched or offered by name.
- `ensureTag(name)` first matches the opened names, case-insensitively.
- If no name matches, it creates the tag sealed: POST `/api/next/tags {name: seal('tag:name'), nameSpace:
  'self:<me>'}`, then PATCH it with `seal('tag:<id>:name')`. The PATCH is best effort, and the Tags page's reseal
  pass catches up later.
- If some of the person's names can't be opened on this device, it makes nothing and throws `TagError`, because the
  new tag could be a duplicate.
- If the keys aren't open, it makes the tag the old way. If the server refuses that with 422, the result is
  `TagError`.
- With the flag off nothing changes, and lib/e2ee isn't used.

### 4. Old plain titles blanked (decision: from keys, at epoch 1)

- New `aird/next/refs/blank.py` with `space_turned_e2e(conn, space)`. For a list, poll, meeting or chat that has
  just turned end to end, it:
  - sets the plain `notifications.title` and `body` to the fallback words ("A list" / "A poll" / "Aird meeting" /
    "A chat", and "Open Aird to read this"). This covers the place's own groups, its mentions (and its list items'
    mentions), and calls for a chat. Sealed rows are left alone.
  - empties `ref_uses.place_title` where it isn't sealed, for the place, a chat's messages and a list's items.
- It skips kinds it doesn't know and tables that don't exist.
- It's called from `aird/next/keys/spaces.py` `new_epoch` when the epoch is 1, right after the outbox send. The call
  goes through `_turned_e2e`, which logs and swallows errors because the key is saved either way.
- Why keys and not each section's migration: it's one place for every section, and it also catches spaces that go
  end to end later, when the last member turns encryption on.

### 5. Blinks to a mixed audience

- Server: `blinks.store.readiness(conn, poster, body)` returns `{ready, waiting:[{username, name}]}` and drafts
  nothing. It's served at the new `POST /api/next/blinks/ready` (404 `disabled` without the flag).
- Web: `data/e2ee.ts` `readinessFor()` asks only while the keys are on. `ui/opened.tsx` `useReadiness` waits
  250 ms before asking, and `E2EENote` shows the result in the composer under the audience fields:
  - "End-to-end" when everyone is ready;
  - otherwise "Not end-to-end: <names> hasn't/haven't turned on encryption", with at most 3 names and then
    "and N more".
- New strings `blinks.composer.e2e.*` and CSS `.blinks-e2e-note`.

### 6. Profile → Notifications: Security

- Server, `notifications/store.py`: `ALWAYS_ON = {"security"}`. `mode()` always says push for `keys.device` and
  `keys.reset`, and `_put` ignores mutes for them.
- Web, `apps/profile/pages/notifications.tsx`: with the flag on, a Security row ("New devices on your account and
  encryption resets. These can't be turned off.") shows "Always in Aird and push" and has no control. New
  `KindControl` component, and strings `profile.kinds.security`, `securityHint` and `always`.

### 7. Meet: Join notice for organisers

`apps/meet/ui/bits.tsx` `JoinNotice` has a new `organiser` prop. For `e2ee-no-key` and `e2ee-old-link` it adds:
"You organise this meeting: on a device that has your keys, use “Copy link with call key” on the meeting's page
and send that link to people who can't join, in an end-to-end chat." `MeetDetail.tsx` and `JoinScreen.tsx` pass
`organiser={mine}`. New string `meet.join.e2eeOrganiser`.

### Tests (wave 3)

- Python:
  - `tests/next/refs/test_blank.py` (5)
  - `tests/next/blinks/test_e2ee.py` `ReadinessTest` (2)
  - `tests/next/notifications/test_sealed.py::test_security_notices_cannot_be_turned_off_or_muted`
  - `tests/next/tags/test_user_tags_e2ee.py` (8, flag on and off)
- Web:
  - `kit/ref/open-title.test.ts`, `apps/mail/compose/readable.test.tsx`, `apps/mail/refs-sealed.test.tsx`,
    `shell/person-peek-sealed.test.ts` and `apps/calendar/refs/sealed.test.ts`
  - `apps/blinks/data/e2ee.test.tsx` (the note, 4 more)
  - `apps/profile/pages/notifications-security.test.tsx` (2)
  - `shell/parts/tags.test.ts` (6)
  - `apps/meet/ui/join-notice.test.tsx` (3)
- Runs:
  - pytest on refs, notifications, keys/test_spaces, blinks/test_e2ee, tags and test_user_tags: 429 passed.
  - vitest on shell/parts, profile, lists e2ee, polls, share, meet and blinks: 30 files, 294 passed. The items 1–2
    paths: 19 files, 189 passed.
  - `npx tsc -p web --noEmit` is clean, and eslint is clean on the touched files.
  - There's no Python linter in the venv.

### 8. Sealed copies from the kit (the lead's last item)

"Let people here see it?" answered in a list, poll or meeting now sends an end-to-end place's copy sealed. Chat
already sealed its own copies (D).

- New `web/src/kit/ref/share-e2ee.ts`, using the same format as `apps/chat/e2ee/share.ts`:
  - `shareForPlace(place, token, snapshot, files)` is called by `kit/ref/access.ts` instead of `shareRef`.
  - The snapshot is sealed under `share:<kind>:<name>` as `{e2e, files?, start?, movedFrom?}`. Only a mail's
    attachment sizes and an event's start and movedFrom stay plain beside it.
  - Copied attachments are encrypted with `encryptFile` under the place's `fileKey` at the snapshot's epoch, which
    is how `openSharedFile` opens them.
  - A file's share (kind `file`) stays as it is, because it only points at the file.
- Which space: `RefPlace` has a new optional `space` (in `contracts/refs.ts`). A list line sets it to
  `list:<listId>` (one line in `apps/lists/ui/outline/place.ts`). For chats, lists, polls and meetings,
  `placeSpace()` works it out from the kind and id; other places (mail, events) have no space.
- When it seals:
  - It asks `space.refresh()` and seals only if `status.e2e` is true.
  - A plain copy the server refuses with 422 `plain_rejected` is sealed and sent once more.
  - A copy for a place known to be end to end is never sent plain: with locked keys, sealing fails and the kit's
    "couldn't share" toast shows.
- Flag off: lib/e2ee is used only if the page already started loading it, checked with the new `startedE2EE()` in
  `kit/e2ee/lib.ts`. The host loads it only with the flag on, and a lib in state `disabled` counts as not started.
  So with the flag off no crypto is loaded, no space is asked about, and the request body is unchanged.
- Exported from `@kit/ref`: `placeSpace`, `sealShareFor`, `shareField`, `shareForPlace` and `ShareBody`. Chat's
  `e2ee/share.ts` could call `sealShareFor` instead of keeping its own copy. I didn't touch D's file.
- Tests: `kit/ref/share-e2ee.test.ts` (7). Vitest on kit/ref, kit/e2ee, chat/data, lists and polls: 36 files, 304
  passed. tsc is clean, and eslint is clean on the touched files.

### Requests (wave 3)

- D: `apps/chat/e2ee/share.ts` duplicates `sealShareFor` from `@kit/ref` and could call it instead. This is
  optional; both use the same format.
- F: a sealed copied file is decrypted whole, in memory. A streaming opener can come later.
- I: chip titles in mail drafts saved to the server.
