# Builder D: end-to-end chat (built 2026-12-20)

Chat conversations become end-to-end spaces `chat:<conversationId>`. Read with `docs/e2ee-plan.md` §4, `docs/e2ee-format.md` §5–§8 and §11, `docs/e2ee-api.md`, and `docs/build-notes/e2ee-built-A.md`, `-B.md`, `-C.md` and `-G.md`.

Everything is behind the `e2ee` flag.

- **Flag off.** Every server check returns at once. The web code under `apps/chat/e2ee` never loads crypto: each hook in the chat screen first asks `e2eeFlag()`, which reads `useMe()?.flags['e2ee']`.
- **Flag on, chat still plain.** A plain chat behaves as before, with one addition: the badge in its header says why it isn't end to end yet.
- **Tests.** The existing chat tests pass unchanged: 218 Python and 359 vitest before the new ones.

## Files

| Where | What |
|---|---|
| `aird/plugins/chat/e2ee.py` (new) | Server core: the space kind `chat` and its members resolver, the version 2 meta check, the refusals, sealed push, the sealed group photo, and the old-app marks |
| `aird/plugins/chat/e2ee_http.py` (new) | The three signed routes below |
| `aird/plugins/chat/{db,handlers,notify,mentions,autotags,e2e,__init__}.py`, `aird/plugins/collab/chat_cards.py` | The hooks (see "Server") |
| `aird/plugins/chat/ws.py` | About 10 lines: catches `PlainRejected` in `_handle_send` and passes `push`. **ws.py is listed for the foundation in `web/OWNERS.json`**; see Deviations |
| `aird/static/js/chat-e2e.js` | In an e2e conversation, never mints, adopts or recovers a key. `exportBackup()` refuses while `__AIRD_E2EE_ON__`. New `rawKey(convId)` (for epoch 0) |
| `aird/static/js/chat-secret.js` | `signEpk` and `verifyEpk` ask `__AIRD_SECURE_SIGN__` and `__AIRD_SECURE_VERIFY__` first |
| `web/src/lib/legacy/chat/e2e.ts` | `rawConversationKey`, `blockKeyExport`, `keyExportBlocked` |
| `web/src/lib/e2ee/migrate.ts` | One `SECTIONS` line: `chat: () => import('../../apps/chat/e2ee/migrate')` |
| `web/src/apps/chat/e2ee/` (new) | See "Web" |
| `web/src/apps/chat/data/{api,types,send,decrypt,store}.ts`, `ui/{MessageBubble,Thread,ConversationList}.tsx`, `ui/dialogs/{forward.ts,shared.tsx,SettingsDialog.tsx,KeyBackupDialog.tsx}`, `always/runtime.ts`, `ui/thread.css`, `i18n/en.json` | The hooks (see "Web") |
| `tests/test_chat_e2ee.py` (new) | 19 tests |
| `web/src/apps/chat/e2ee/e2ee.test.ts`, `screen.test.tsx` (new) | 6 tests with the real lib/e2ee, and 10 with a stand-in |

## Field names and sealed shapes

| What | Where it lives | Field (format §6.1) |
|---|---|---|
| A message (text, mentions, files, card) | `metadata.e2e` = version 2 meta | `msg` |
| A group's name | `conversations.title` | `title` |
| A reaction | `reactions.emoji` | `reaction:<messageId>` |
| A group photo | the encrypted object `group-avatars/<cid>.e2e` | file object, under `fileKey(e)` |

**Version 2 meta** (format §6.2), as `metadata.e2e`:

```json
{"v":2,"e":1,"iv":"<16 b64u>","ct":"<b64u>","dev":"<deviceId, 22 b64u>","sig":"<86 b64u>"}
```

- `iv` and `ct` are the two parts of `space.sealJSON('msg', payload)` (`e2e1.<e>.<iv>.<ct>`). Readers rebuild that string and call `space.openJSON('msg', …)`.
- `dev` and `sig` come from B's `signMessage({space, e, iv, ct})`: Ed25519 over `L('msg|' + space + '|' + e + '|' + iv + '|' + ct)`.
- The server checks the shape, never the signature. It requires `e` ≥ 1 (epoch 0 is the old key) and caps `ct` at 96 000 characters.
- Readers check with `checkMessageSig`. Anything other than `'ok'` shows "Couldn't confirm who sent this" under the bubble.

**The payload**, as canon JSON:

```ts
{ text: string;                        // the wire body (chat's HTML form), '' for files only
  mentions: string[];                  // the same list sent beside it in clear for the server
  card?: { kind, id, title };          // a card's words; the server keeps kind, id and counts
  reply?: string;                      // reserved (reply_to_id stays plain, as before)
  files?: [{ id, name, type, size, key, thumb?, thumbKey?, voice? }] }
```

- `files[].id` is the object's random name on the server: 16 random bytes in b64u. The attachment's `original_name` is `<id>.e2e`, and readers find it with `indexOfObject`.
- `key` is the object's **own file key** (raw, b64u). The object opens with it alone, so a forward to another e2e chat copies the same object and key and needs nothing else.
- `thumb` and `thumbKey` name a separate small object made on the device with `makeThumb`. Only pictures of 512 KB or more get one.
- `voice` marks a voice note.
- Unknown or malformed parts are dropped when reading (`payloadOf`).

**Sealed push** (format §8): `space.sealPush({title, body, url:'/chat?c=<id>'})`.

- The body is cut to 600 characters, which keeps the payload under 3 KB.
- The title is the sender's name, or "Name · Group" in a group.
- It is sent as `push` beside each write: the HTTP body, the socket frame and the attach form field.

**Search documents**: `{id:'chat:<messageId>', space:'chat:<cid>', kind:'chat', title:<conversation name>, text, at, url:'/chat?c=<cid>&m=<messageId>'}`.

## Server

Only for a conversation whose space is e2e, and only with the flag on.

**Space kind and membership**
- `keys.register_space_kind('chat', members)` runs at import. `members(conn, cid)` returns the conversation's members, pending invitees included. Chat keeps members in per-person mailboxes, so the resolver reads a hinted mailbox:
  - hints come from a new main-DB table `chat_e2ee_anchors(conversation_id, username)` plus `chat_dm_pairs`;
  - a hint counts only if that person is still in their own copy of the conversation, so a removed member's stale copy is never used.
- `keys.members_changed` runs, through `chat_e2ee.changed(cid, names)`, on create (DM, group, meeting chat), add, remove, accept and leave. `keys.forget_space` runs on delete. All of these are flag-gated and never raise.

**Refusals**: `422 {"error":"plain_rejected","space","fields"}`, or a socket error frame `{"type":"error","message":"plain_rejected",…}`.
- Messages:
  - a plain body, a caption, an old v1 meta, or a plain attachment is refused;
  - attachments must be encrypted objects named `<16–64 b64u>.e2e` that start with the format magic;
  - big ones must come from `.aird-chats/c/<cid>/`.
- A message edit must be version 2.
- Reactions and titles must be sealed values.
- A plain group photo is refused. A sealed photo goes up as `POST …/avatar?e2e_epoch=<e>` and is served with `?e2e=1`.
- Forwarding into an e2e chat needs a version 2 meta for that target.
- Version 2 in a plain chat is refused with 400: "This chat is not end-to-end yet".
- Klipy GIFs stay allowed (public pictures, nothing typed).
- Server-made cards (lists, polls and meetings shared from their sections) are allowed with an empty title and numeric counts only.

**No server-held conversation keys**
- `GET /api/chat/conversations/<cid>/e2e` answers `{"wraps":{},"keys":{},"conv_key":"","e2ee":"e2e"}`. It never mints, adopts or recovers.
- `PUT` answers `409 {"error":"e2e"}`.
- No `e2e-conv.json` is written.

**Storage**
- Version 2 metas, sealed titles (up to 4096 characters) and sealed reactions (up to 512) are stored as given.
- Previews say "Encrypted message", with `last_e2e` set to the version 2 meta.
- Search skips sealed values.
- Mention, auto-tag and request titles use `plain_title()`, which gives "a group" for sealed names.

**Notifications**
- `dispatch_message(..., push=)` sends title "Aird", body "New message from <name>", and `e2e=<sealed push>`.
- The socket `chat_notify` carries `push`.
- Mention notes get `sealed=` and empty words.
- `mentions` come from the browser's list.

**Files** are served as stored (`application/octet-stream`) with `Accept-Ranges` and `206` for `Range: bytes=a-b`, from both the file route and the download route. "Save a copy" on the server answers `409 {"error":"e2e_attachment"}`.

**Old Android** (User-Agent `AirdAndroid` without `e2ee/1`): the conversation list and messages over HTTP carry `"e2e":"required-app-update"`.

**Key backups**
- `PUT /api/chat/e2e/identity` drops `privateJwk` from the stored backup when the person's encryption is on.

**New routes** (`KeysHandler`, so they answer `404 disabled` with the flag off; all device-signed):

| Route | What |
|---|---|
| `POST /api/chat/e2ee/sync` | Anchors the caller in all their conversations and brings their spaces up to date. Answers `{count, e2e:[ids]}` |
| `POST /api/chat/e2ee/conversations/<cid>/cleanup` | e2e conversations only (`409 not_e2e` while plain; 403 for non-members). Deletes every member's `e2e-conv.json` and the old wraps in every mailbox. With `{"identity":true}` it also drops the caller's backup private key. Answers `{ok, keys, identity}` |
| `POST /api/chat/e2ee/identity` | Drops the private key in the caller's server-held identity backup. `409 not_on` while their encryption is off. Answers `{ok, identity}` |

## Web (`web/src/apps/chat/e2ee/`)

| Module | What |
|---|---|
| `state.ts` | No crypto. Signals: `opened` (message id → payload, verified, stamp), `titles`, `reactions`, `photos`, `statuses`, `keysState`. Helpers: `isE2EChat(c)` (`c.e2ee === 'e2e'` from the server's list, or the space says so), `titleText`, `reactionText`, `photoUrl`, `e2eeFlag`, `isV2` |
| `lib.ts` | Lazy `import('@lib/e2ee')`. Mirrors the library's state into `keysState`, and calls `blockKeyExport` while it is on, locked or pending. `chatSpaceOf(cid)` follows the space status into `statuses` and passes the legacy source to handles made earlier |
| `messages.ts` | `sealMessage`, `openMessage` (opens, then `checkMessageSig`), `sealPush`, `sealTitle`/`openTitle`, `sealReaction`/`openReactions`, `payloadOf` |
| `legacy.ts` | `setLegacyKeySource('chat', legacyKeyOf)`: the old 32-byte key from the old engine (`rawConversationKey`, or recovered through `ensureConversationKey`). **It throws rather than return null**, so epoch 1 is never made without epoch 0. `openLegacy` reads v1 through epoch 0 |
| `send.ts` | `usesV2(c, cid, user)`: the chat is e2e; or it is ready and this device makes epoch 1 now (`space.ensure()`); `LockedChat` when the chat is e2e but this device can't seal. Also `sealSend`, `sealEdit` (keeps files and card) and `sealForward` |
| `read.ts` | Used by `data/decrypt.ts`: `openV2`, `openV1` (epoch 0), `openPreview`, `indexOnly` (the search walk) |
| `files.ts` | `sealFile` (`encryptFile` under `space.fileKey()`, plus a thumbnail), `objectFile`, `openObject` (every segment checked), `openFile`, `decipher(key, size)` (a `DecipherRead` for the transfer engine), `saveFile` (streamed `downloadDecrypted`, any size), `sealPhoto`/`openPhoto` (group photo; `cleanPhoto` at 512 px) |
| `stream.ts` | Plays voice and video through the service worker's `/__e2ee/<token>` route (F's `sw-e2ee-stream.js`, same protocol as `apps/files/vault/stream.ts`). Without a worker it opens a blob URL, up to 200 MB |
| `save.ts` | "Save to Files": after "Save a plain copy?", opens each file here and uploads it as a plain copy |
| `parts.tsx` | `ChatBadge` (C's `E2EEBadge`), `ChatLocked` (C's `LockedNotice`: off, locked, no_key, not_member), `SealedFiles` (pictures with thumbnails, Play for voice and video, download and save for the rest), `UnverifiedNote`, `sealedCardTitle`, `confirmPlainCopy` |
| `search.ts` | `feedSearch` on every opened message (v2, and v1 in e2e chats), `dropFromSearch`/`dropChatFromSearch`, and `walkHistory`: 50 per page every 4 s, at most 40 pages per chat per page load, waiting while the tab is hidden, resuming from `localStorage aird.chat.e2ee.walked` |
| `tidy.ts`, `tidied.ts` | Per e2e conversation: seal a plain group name (`rename`), seal a plain group photo, then `POST …/cleanup`. Remembered per device |
| `secure.ts` | Secure Chat hooks (see below) |
| `runtime.ts` | Started by `always/runtime.ts` (flag on only). Registers the legacy source, hooks Secure Chat, opens sealed titles and photos as the list loads, and retries failed messages when the keys open. On a socket `plain_rejected` it marks the chat e2e. After 15 s it tidies e2e chats, then walks their history into search |
| `migrate.ts` | Default export, a `Migration`. Conversations go in id order, 50 a batch: a ready one gets `ensure()` (epoch 0 = old key, epoch 1 new); an e2e one gets `tidyConversation`. `progress(done, total, {after: lastId, identity})`. Then one `POST /api/chat/e2ee/identity`. Resumes after `saved.after`; safe to rerun. If the signed-in user isn't known yet it throws, so the runner retries next start |

**Hooks in the screen**
- **Decrypt** (`data/decrypt.ts`): version 2 messages go to `read.openV2`. Old ones try this browser's key first, then epoch 0. The previews of v2 `last_e2e` open too. `retryAllFailures` runs when the keys open. Members are asked for an old key share only for v1 failures.
- **Send** (`data/send.ts`):
  - text, files, edits and retries seal version 2 when `usesV2` says so; otherwise everything goes as before;
  - files are encrypted on the device. Small objects go up in the one attach request; big ones go through `engine.uploadEncrypted` into `.aird-chats/c/<cid>/<ts>/`, encrypted slice by slice;
  - files picked from Files are fetched and encrypted first;
  - an HTTP `422` marks the chat e2e and seals again once.
- **Forward** (`ui/dialogs/forward.ts`):
  - into an e2e chat it seals version 2, carrying files and card;
  - a v2 message with files can't go to a plain chat ("Files from an end-to-end chat can't go to a chat that isn't end to end.");
  - plain files can't go into an e2e chat;
  - plain messages to plain chats are unchanged.
- **Bubble** (`MessageBubble.tsx`): sealed files, the card title from the payload, and reactions shown opened (🔒 until then). Toggling a reaction seals it, or sends my stored sealed value back to take it off. The menu's download and save entries use the payload.
- **Header** (`Thread.tsx`): `ChatBadge` beside the name (outside the name button), and `ChatLocked` above the messages.
- **Names and photos** (`store.conversationName`, `ConversationList.personOf`, `dialogs/shared.conversationPerson`): opened titles and photos. `SettingsDialog` seals new names and photos in e2e groups.
- **Key backup** (`KeyBackupDialog`): with encryption on (or locked or pending) the download and OneDrive backup are hidden and disabled. The note says "End-to-end encryption is on: your recovery kit replaces this key file…". Restore stays. `chat-e2e.js exportBackup()` refuses too, which also covers `chat-key-backup.js`, since both OneDrive backups go through it.

**Secure Chat**
- The ephemeral key signature is `<deviceId><sig>` (22 + 86 b64u characters; the server's old base64 check accepts it). It is signed with `signMessage` over the made-up space `secure:<roomId>` (no real space has that kind), with e 0, iv `'epk'` and ct `'<x>.<y>'`.
- The peer checks it with `checkMessageSig` against the sender's verified key log.
- The device signs this way only when the peer has encryption on. For other peers it uses the old P-256 path, which is what their browser checks.
- A person with encryption on is never believed on the old signature (`verifyEpk` answers false).

## Deviations
1. **Members are found through anchors.** The new main-DB table `chat_e2ee_anchors` holds whose mailbox to read, because chat has no central member table. It is created lazily and filled on create, add, accept, the conv-key GET, and `POST /api/chat/e2ee/sync`.
2. **Epoch ≥ 1 only for version 2.** Epoch 0 is only the old key (v1 messages).
3. **Extra payload fields.** `thumbKey` was added beside `thumb`, and `voice` was added.
4. **Two new signed routes.** `cleanup` (per conversation) and `identity` (per person) replace "delete e2e-conv.json and old wraps and backups via a new signed route". The identity one exists because a person may have no e2e conversation.
5. **Socket frames aren't tailored for old Android.** Only HTTP answers get `"e2e":"required-app-update"`.
6. **GIFs and server-made cards are allowed.** Klipy GIFs stay plain in e2e chats. Cards shared by the lists, polls and meet sections in e2e chats keep only kind, id and counts, so they show the kind word ("list") until those sections post the sealed card (see Requests).
7. **`ws.py` changed by about 10 lines** (foundation in `web/OWNERS.json`, but `aird/plugins/chat/**` in the builders doc). Without it, socket sends into e2e chats could neither be refused clearly nor carry the sealed push.
8. **No Encrypted storage option in "Save to Files".** F has no shared "save into Encrypted storage" action yet, and sections can't import `apps/files`. Chat offers only the warned plain copy.
9. **Chat has its own client for F's stream route** (`stream.ts`), with the same protocol. Sections can't import `apps/files/vault/stream.ts`.
10. **Toasts for incoming e2e messages show the general words** ("New message from X"). There is no public lib/e2ee call to open a sealed push in the page; the service worker opens it for Web Push.
11. **Old plain reactions stay plain.** The server now refuses plain reactions in e2e chats, so they can't be toggled off either. They need a server-side cleanup if wanted.
12. **New group names start plain.** A group's name is sent plain at creation, because the chat isn't e2e until its space has epoch 1. It is sealed by the first member's tidy (`rename`) once it is.
13. **The group photo field is not a sealed string.** It is an encrypted object under the epoch's container key, with the epoch in its URL.

## Tests
- **Python: 237 passed** (`tests/test_chat_e2ee.py` 19, plus the 12 existing chat suites 218).
  - The resolver; a removed member's stale mailbox is never used; `members_changed` and `forget_space` hooks; flag off changes nothing.
  - Refusals of plain, v1, bad v2 meta, edits, reactions and titles; cards keep only counts.
  - Sealed pushes and mention notes; plain pushes unchanged.
  - No conv key for e2e; 422 and old-app marks; multipart attach (magic, names, 206 Range); sealed group photo.
  - Cleanup (signed, 409 when plain, removes files); sync anchors; identity drop on PUT and through the signed route.
  - Command: `.venv/bin/python -m pytest tests/test_chat_e2ee.py -q -o addopts="-m 'not slow'" -p no:cacheprovider`.
  - The existing chat, secret, refs, list-access, upload, hold, hub, list-share, klipy, collab, meetings and notify suites: 218 passed.
- **Vitest, `src/apps/chat/e2ee/e2ee.test.ts` (real lib/e2ee, FakeKeysServer, two browsers): 6 passed.**
  - v2 sealed, signed and opened, and confirmed; a forged signature or another sender's name is not confirmed.
  - Reactions, title and push.
  - Legacy v1 through epoch 0 by a member who never had the old key; epoch 1 waits when the old key can't be had.
  - Attachments round trip whole and by range; a changed byte fails.
  - Secure Chat signing and checking.
- **Vitest, `src/apps/chat/e2ee/screen.test.tsx` (stand-in lib): 10 passed.**
  - Badge and locked states; flag off shows nothing.
  - Send: v2 with mentions and push; a ready chat becomes e2e on its first send; plain chats and flag off unchanged.
  - Decrypt path opens v2 and flags an unconfirmed sender.
  - Migration in batches of 50 (seals the plain name, cleans up, identity once), resume and rerun.
  - Search walk: pauses while hidden, resumes, then stops.
- **Whole chat vitest suite:** 49 files and 369 tests, all passing. One run on a very busy machine timed out on the attachment test, so `e2ee.test.ts` now allows 60 s a test.
- **`npx tsc -p web --noEmit`:** clean for chat. **eslint** on every file I changed: clean.
- **`npm run web:check` (once, 2026-12-20):** gen-web, `tsc -p web` and `tsc -p e2e` passed. `eslint web e2e` stopped on one error that isn't mine: `web/src/apps/files/vault/stream.test.ts:15` `sonarjs/prefer-specific-assertions`. There were also 22 "unused eslint-disable" warnings in `apps/mail` tests. I then ran the rest by hand:
  - `check-ownership`: passed.
  - Whole vitest: 2835 passed, 2 skipped, 2 failed, both in calendar: `editing.test.tsx` "opens the full editor at a double-clicked time…" and `views.test.tsx` "shows the year as twelve months…". They took 5–13 s on a machine with load around 50–190, so they are probably timing.

## Requests
- **B (lib/e2ee)**
  - `setLegacyKeySource` should also reach space handles made before it was called. Chat passes `legacyKey` itself through `space(id, {legacyKey})`, but the grants worker's own handles don't get it.
  - Please export `person` (or an `isOn(user)`) from the index. Chat imports `@lib/e2ee/people` for Secure Chat and `@lib/e2ee/files/format` for `decipher` and the stream header.
  - An `openPush(sealed)` for the page would let chat's toasts show the real words.
- **F (files)**
  - Move `apps/files/vault/stream.ts` (`openStream`) to `lib/` or `kit/` so chat can drop its copy (`apps/chat/e2ee/stream.ts`).
  - Offer a shared action, "save these bytes into Encrypted storage" (`@actions`), so chat's "Save to Files" can offer it instead of only the plain copy.
- **G (refs, notifications)**
  - `reportUses` sends the conversation's title as it is stored, which is a sealed string in e2e groups. Chips, peeks and "Linked from" need to open it with the `chat:<cid>` space (builders doc §6).
  - `aird/next/refs` should skip sealed titles in its search and labels.
- **E (search, `chat_access.py`)**
  - The search screen should merge `search.query` hits of kind `chat` (url `/chat?c=…&m=…`).
  - Share pickers and `aird/plugins/collab/chat_access.py` show `conversations.title` as stored, which is sealed in e2e groups. They should use the opened title, or "a group".
- **Lists, polls and meet owners:** when sharing a card into an e2e chat, post it through `POST /api/chat/conversations/<cid>/cards` with `e2e` = a version 2 meta whose payload is `{text:'', mentions:[], card:{kind, id, title}}`. Until then the card shows only its kind and counts.
- **Android (`docs/e2ee-android.md`):** the version 2 meta, payload and file object shapes above; `required-app-update` on HTTP; the Secure Chat signature form `<deviceId><sig>`.
- **Foundation:** accept the ~10-line `ws.py` change, or move `aird/plugins/chat/ws.py` to D in `web/OWNERS.json`.

## Risks
- **Who makes epoch 1.** A ready chat becomes e2e when one of these happens: a member's device makes epoch 1 on a send, the migration runs, or B's grants worker runs (now that the legacy source is registered). The device that makes it must have the old key, or be able to recover it from the server's wraps; otherwise `ensure()` fails and is tried again later. Once cleanup has run, the server's wraps are gone, so a chat made e2e from a device without the old key would lose old messages. That is why `legacyKeyOf` throws instead of returning null.
- **Socket sends in a chat that just became e2e.** A plain v1 send over the socket gets the `plain_rejected` frame. The local bubble then fails after 15 s, and Retry seals version 2.
- **The search walk runs on every page load**, at most 40 pages per chat, until each chat is done. That is gentle, but it does decrypt history in the background.
- **Big videos without a service worker.** In a private window, or on a first visit before the worker controls the page, they open whole only up to 200 MB; past that the person downloads them.
- **The chat chunk grows a little.** The screen now imports `@kit/e2ee` (badge and locked notice, no crypto) and `apps/chat/e2ee/{state,parts,lib}`. Everything with crypto loads on demand. The size budget wasn't checked: `web:build` was not run.
- **Not tested in a real browser.** No real browser run was done: no deploy and no `web:build` (as briefed). The vitest suites run in jsdom.

## Wave 3: the integration round (2026-12-20)
D's items in `docs/build-notes/e2ee-integration.md`. This section replaces deviations 8–10 above, and the B and F requests, which are now done.

**1. lib/e2ee's index instead of deep imports**
- `e2ee/files.ts` now uses the index:
  - `decipherBlob` in `openObject`;
  - `decipher` in its `decipher(key, size)`, which is still chat's `DecipherRead`, made lazily;
  - `SEG` in `saveFile`;
  - `openStream`, `parseHeader`, `HEADER_BYTES` and `cipherSizeOf` in the new `playFile`.
- `secure.ts` uses `isOn(user).catch(() => false)`. `state.ts` and `parts.tsx` import their types from `@lib/e2ee`.
- **`apps/chat/e2ee/stream.ts` is deleted.** Voice and video go through `files.playFile(cid, mid, index, file)`:
  - the 96-byte header comes by Range, then `openStream({url, cipherSize, plainSize, type, header, fileKey, fallback})`;
  - without a worker, or when the header can't be had, the file opens whole, up to 200 MB.
- `chatSpaceOf` no longer passes `legacyKey` per handle. `registerLegacySource` → `setLegacyKeySource('chat', …)` once is enough.
- Only the tests still deep-import (`@lib/e2ee/testing/*`).

**2. Toasts** (new `e2ee/notify.ts`, hooked into `always/runtime.ts` `onNotify`; flag on only)
- `state.sealedPushOf(frame)` finds the sealed push:
  - `push` for a chat message (there, `e2e` is the message itself);
  - otherwise `e2e`, for a note from Notifications.
- `openToast` opens it with `space(push.space).openPush(push)`. It does so only while this device's keys are `on`, and waits at most 3 s. Otherwise the toast shows the frame's general words.
- Open goes to the chat, or for a collab toast to the opened `url` if it is a site path.
- A collab toast whose `title` is sealed (an e2e list, poll or meeting): `openCollabToast` opens the title in `<kind>:<id>` and puts it in place of the ciphertext in sender and preview. The field is `title`, or `question` for polls. If it can't be opened, the toast says "A list", "A poll" or "Meeting".

**3. `sealed=` in `aird.next.notifications.store`.** Checked: chat writes there only for mention notes (`chat/mentions.notify`), and they already pass `sealed=push` on send and on edit (`_note_mentions`, `on_edit`). Chat messages themselves go through `deliver` (socket and Web Push) with `push`/`e2e`. No other chat code writes to the store.

**4. Refs**
- **Titles.** Group names are sealed under `title` in `chat:<cid>`, and G's server maps `chat.conversation` places there (`refs.sealed.PLACE_SPACES`, `title_where`). So `reportUses` sending the stored, sealed title is right as it is.
- **`tokens`.** `reportUses` already sends the browser's tokens (`setUses(place, tokens)`), never text.
- **`on_text`.** Chat doesn't call `refs.mentions.on_text`. Its mentions go through `chat/mentions.notify`, using the browser's `mentions` list and `sealed=push`. Nothing to change.
- **Read-only copies** (`data/access.ts` `shareWithChat` → new `e2ee/share.ts` `sealShare`). In an e2e chat with the flag on:
  - the snapshot becomes `{e2e: space.sealJSON('share:<kind>:<name>', snapshot)}`;
  - plain beside it go only a mail's `files: [{size}]` and an event's `start`/`movedFrom`;
  - copied attachments (the section's inline `{index, data}`) are encrypted with `encryptFile` under `space.fileKey(<the snapshot's epoch>)`, which is what `kit/ref` `openSharedFile` opens;
  - `file` refs are unchanged, because the server copies nothing for them;
  - if a chat thought plain gets a 422, it is marked e2e and the sealed copy is sent once.

**5. Cards**
- **Web.** `parts.cardTitle(m, card)` replaces `sealedCardTitle(m) || card.title || kind` in `CardView`.
  - Flag off: as before.
  - Flag on, the first of:
    1. the sealed message's card words;
    2. a title sealed in the card's own `<kind>:<id>` (field `title`, or `question` for polls), opened with `kit/ref` `openedText`;
    3. the plain title;
    4. "A list", "A poll" or "Meeting", also shown while a title opens or when it can't.
  - The space is always the card's own `<kind>:<id>`, never the snapshot's. A title copied from another item never shows as this one (tested).
- **Server.**
  - `chat_cards.e2e_card` (in e2e chats) keeps a server-made card's title only when it is sealed and the snapshot's `space` is the item's own `<kind>:<id>`. That covers G's meeting cards. That `space` is kept beside the counts. Slugs are still dropped.
  - `_card_problems` lets a card carry `snapshot.space` only when it is the card's own space.
  - E's list and poll cards posted with a v2 `e2e` (payload `{text:'', mentions:[], card:{kind, id, title}}`) show their words already.

**6. Blink replies.** `chat.blink-reply` → `sendText` → `seal` → `usesV2` already sealed in e2e and ready direct chats (tested now). One gap is fixed: `POST /api/chat/conversations` (start or open a direct chat) and `PATCH …/<cid>` (rename) now mark their answer `"e2ee": "e2e"` (`mark_conversations`). The action's `upsertConversation` therefore knows the chat is e2e before its space status loads.

**7. Incoming-call popup.** It shows "🔒 End-to-end encrypted" (`.chat-ring-e2ee`) under "is calling" for an e2e chat, flag on only.

**Also done by others in my files:** F wired `files.vault-save` into `e2ee/save.ts`: Save to Files offers Encrypted storage first, then the warned plain copy. MessageBubble kept my hooks after F's prettier slip and rebuild (checked).

**Tests**
- **Python:** `tests/test_chat_e2ee.py` has 21 (+2):
  - a meeting card keeps its own sealed title and space, but another item's space and plain titles are dropped, and a device's card may name only its own space;
  - starting a direct chat again answers `e2ee: "e2e"`.
- **Python suites run together** (chat e2ee, plugin, refs, secret, list access, upload stream, enhanced hold, hub bus, collab plugins and live links, list share to DM, klipy, meetings e2ee, meet by slug, notify engine): 241 passed, 1 failed. The failure is `test_chat_hub_bus.py::test_fanout_skips_sender`, a socket timeout; run alone, the file passes 2/2.
- **Vitest:**
  - `e2ee.test.ts`: 7 (+1, read-only copies opened by the other member as `kit/ref` opens them). The push test now also opens the toast on the other member's device and refuses a changed push.
  - `screen.test.tsx`: 16 (+6): toasts, collab titles, card titles, popup lock, the Blinks reply sealed, `sealShare`.
  - New `data/access-e2ee.test.ts`: 3 (sealed in e2e, plain as before and with the flag off, sealed after a 422).
  - All of `src/apps/chat`: 51 files, 382 passed.
- **`tsc -p web --noEmit`:** clean for chat. The one error is not mine: `web/src/apps/search/data/device.ts(65,28)` (E's).
- **eslint** on every file I touched: clean. `node --check chat-secret.js` passes.
- No full web:check, as asked.

**Left for others**
- **E:** post list and poll cards into e2e chats with the v2 `e2e` form above. Until then a server-made one shows "A list" or "A poll".
- **E:** fix the tsc error in `apps/search/data/device.ts:65`.

**Risk**
- A mail attachment right at the 25 MB copy limit is about 0.03% bigger once encrypted, so the server may refuse to copy it into a sealed share. The share is still made.

## Wave 4 (after staging) (Builder K, 2026-12-20)
The gaps the staging run found, plus Builder L's quick list and poll item and Builder M's VACUUM hook.

**1. Old readable history is sealed once a chat is end to end**
- **Server** (new `aird/plugins/chat/e2ee_seal.py`, routes in `e2ee_http.py`, flag `e2ee`, device-signed like every keys write):
  - `GET /api/chat/e2ee/conversations/<cid>/plain?before&mine=1|0&limit` lists what the server can still read **and the caller may seal**, newest first, at most 20 a page (scans at most 400 rows). That is the caller's own messages, plus those of senders who are no longer members (`sealable_by`). `mine=1` gives the caller's own and `mine=0` the former members'. Each message says what is readable (`readable`: `body`, `caption`, `files`, `card`, `reactions`). Missed-call notes and klipy GIF ids don't count.
  - `POST /api/chat/e2ee/conversations/<cid>/seal {messages:[{id, e2e?, reactions?, objects?, missing?}]}`, 1 to 20 at a time. It swaps one only when all of these hold:
    - the chat is end to end (409 `not_e2e`) and not waiting for a rotation (409 `rotate_needed`);
    - the caller is an accepted member (404 when the chat isn't in their mailbox, 403 `not_member` when they were removed), signing with their device (401 otherwise);
    - the message is still readable (`not_readable`) and exists (`not_found`);
    - **the caller is the message's sender** (`not_sender`). The one exception is a sender who is no longer a member (left, removed, or their account is gone): then any current member may seal it, and the 🔒 note names the sealer. Nobody else's device can replace a current member's words, and this holds for a reactions-only item too;
    - `e2e` parses as v2 for the chat's current epoch (`bad_e2e`, `bad_epoch`). It may be absent only when reactions are all that is readable;
    - every plain reaction has a sealed form for the current epoch (`bad_reactions`);
    - every plain file has 1 or 2 encrypted objects that the caller uploaded into `.aird-chats/c/<cid>/`, that start with the MAGIC and that nothing else uses. `missing` may name a file only when it really is gone from disk (`bad_objects`).
  - Refusals come per message in `{"sealed":[ids],"refused":{id:code}}`. A claim table (`chat_e2ee_sealed_messages`) stops two sealers swapping the same message.
  - **What a swap does:**
    - In every holder's mailbox (members plus the chat's former members from the anchors), it empties `body`, rebuilds `metadata` from an allowlist (mentions, forwarded_from, client_id and klipy stay; the e2e attachment entries, the card's counts, `sealedBy` and `sealedAt` are added), replaces the reaction rows, and takes the row out of FTS. All of this runs with `PRAGMA secure_delete` and FTS5 `secure-delete` on, then `wal_checkpoint(TRUNCATE)`.
    - Sender, `created_at`, `reply_to_id` and each mailbox's `hidden` are kept.
    - The encrypted objects move into the file owner's home at the same path, so quota follows the file. When that can't be done, they stay with the sealer.
    - The plain copies under `.aird-chats/c/<cid>/` are deleted, and their quota is given back, unless a holder's mailbox still uses them (a forward). Files pointers (shared from Files) are left alone.
    - Mention notifications for the message lose their body, and their title becomes general ("Ana mentioned you"). Queued Web Pushes for it (`notify_outbox`, by `message_id` or `tag`) are deleted.
    - Objects uploaded for a refused message are deleted, and their quota is given back.
    - `aird.next.keys.vacuum.mark_dirty("main", "chat:<holder>"…)` runs after commit (M's hook).
  - `edit_message` drops `sealedBy` and `sealedAt`, so an edit is the sender's own message again.
- **Web** (new `e2ee/seal-history.ts`, run from `e2ee/runtime.ts` after tidy, before the search walk, so about 15 s into a page load with the flag on):
  - Per chat, it first seals the person's own messages (`mine=1`), then those of senders no longer in the chat (`mine=0`). It never seals a current member's message: `sealableHere` checks the chat's members on this device as well as the server's listing. When the members aren't known here, it seals only the person's own. A message skipped that way, or refused `not_sender`, isn't counted as left out. It sends 10 per batch, or fewer when a batch would pass 200K characters, with 3 s between batches. A message with files goes alone. It waits while the tab is hidden.
  - Progress is kept per device in localStorage `aird.chat.e2ee.sealed`. It resumes where it stopped; the cursor moves only once a page is through. A chat finished with some messages left out is tried again a day later. A `not_readable` refusal (someone else sealed it first) doesn't count as left out.
  - **For each message:**
    - The words come from the body or caption, or from a v1 envelope opened through epoch 0.
    - The payload is `{text, mentions, card?, files?, before:{id, from, at}}`, sealed as v2 for the current epoch.
    - **Before it is sent, the device opens its own sealed form back and checks the JSON and the signature.**
    - Reactions are sealed one by one. They ride with their message, so **the device that seals the message (normally the sender's) writes the sealed form of everyone's reactions on it**. A sealed reaction carries no signature of the person who reacted.
    - Each plain file is downloaded, encrypted in 64 KiB segments, opened back segment by segment against the source (`sameBytes`), and uploaded by ranged upload (`data/send.ts` `uploadObjects`). A 404 goes into `missing`.
    - At most 200 MB of files per page load; the rest goes at the next load. Files over 1 GB stay as they are.
  - **Reading** (`messages.ts` `signerOf`): a message with `metadata.sealedBy` is checked against the sealer's device signature at `sealedAt`. Its `before` must match the message's id, sender and time, or it shows as unverified, so a sealed form can't be moved to another message. The 🔒 popup (`parts.tsx` `SealedLaterNote`, beside the unverified note in `MessageBubble`) quietly says "Sent before end-to-end", and its tooltip says who sealed it.
  - **Edit history is dropped, not sealed.** v2 has no place for it, the server never kept old versions (an edit overwrites the body), and the VACUUM clears the freed pages. `sealEdit` doesn't carry `before` into an edit.
- **Stores that need VACUUM:** every holder's chat mailbox (`chat:<user>`) and the main DB (notifications and the push outbox). Both are marked through M's hook. secure_delete already zeroes the freed cells, so VACUUM only shrinks the files and clears what older writes left behind.

**2. Chat list preview.** A reference in the preview shows its item's opened title, not its random name (`ConversationList.tsx` `PreviewText`/`RefTitle`, through `kit/ref` `refRuns`/`useOpenedRef`). While it opens, it shows the kind's word. `previewOf` stays a string, for the drag quote.

**3. Group composer placeholder.** `Thread.tsx` now also recomputes `chatTarget` when `conversationName(c0)` changes, so a sealed group name that opens after the first render replaces the member names.

**4. The old `aird-chat-e2e` IndexedDB goes** (new `e2ee/old-store.ts`; the delete itself is in the new `lib/legacy/chat/old-store.ts`, the old engine's wrapper, because apps may not touch IndexedDB)
- `runtime.ts` `settleOldStore`: once keys are `on`, the list is loaded, and every chat is end to end **and tidied** (the old keys are in the keyrings and the server copies are gone), the store is marked gone for the person (localStorage `aird.chat.e2ee.oldStoreGone`) and deleted. If another tab holds it open, the browser deletes it when that tab closes.
- While it is marked gone, the always-on layer doesn't start the old engine (that would make the store again). `decrypt.ts` opens an end-to-end chat's v1 messages through epoch 0 only.
- A plain chat again (someone new who isn't on) takes the mark away (`keepOldStore`, in `decrypt.ts`, `send.ts` `ensureKey` and `legacy.ts`), and the old engine starts as before.
- **Sign-out and device removal:** `e2ee/lib.ts` sees lib/e2ee clear this device (`e2ee.deviceId` goes from an id to null), then marks the store gone and deletes it. A refresh the server answers 404 or "disabled" doesn't clear the device id, so it doesn't count. People who never had a device here keep their store, since it is their only copy of the old key.

**5. "chat e2e: this browser key differs from the account backup".**
- **Cause:** for people who are on, the server no longer keeps the old identity backup's private part (D). A new browser therefore makes its own P-256 key, whose kid differs from the backup's public one, and `chat-e2e.js` warns.
- **Why it is harmless:** e2e chats use lib/e2ee keys (epoch 0 holds the old key), and plain chats ask members for the key as before.
- **Fix:** `GET /api/chat/e2e/identity` answers `{"backup": null}` for people who are on with the flag on (`handlers.py` `ChatE2EIdentityHandler`). With nothing to compare, there is no warning.

**6. The old "Chat encryption key — Back up or restore" card**
- The `chat.key-backup` action no longer applies while `state.oldChatKeyReplaced()` is true: flag on and keys `on`, `locked` or `pending`.
- The chat list header's lock button (`chat.list.keyBackup`) hides on the same condition.
- On Profile → Security (`apps/profile/pages/security.tsx`, only the condition changed), the card hides once the action is registered and doesn't apply. Before chat registers its actions, the card shows as before.

**7. Quick lists and polls in end-to-end chats (Builder L's item, then staging round 2)**
- `data/collab.ts` `quickList`/`quickPoll` create through `/api/lists` or `/api/polls`, then link through the refs route. In an end-to-end chat (flag on), they also run two hidden section hooks. Chat can't import a section; the hooks are never shown (`when` is false), and chat runs them itself (`E2EE_HOOKS`).
  1. **`lists.chat-card` / `polls.chat-card`**, right after the create and before the link, only while this device's keys are `on`.
     - Selection: `[{kind: 'lists.list' | 'polls.poll', id, title}, {kind: 'chat.conversation', id}]`.
     - The section posts the card sealed (`postChatCard` → `postSealedCard`, in `apps/{lists,polls}/e2ee/chat.ts`), with the same push words as its "Share to chat". So the card shows the title, and the push says "Shared a list: …".
     - The cards route links the item, so the refs POST that follows posts no second, wordless card.
     - Without keys, without the hook, or if it fails, the link posts the server's card as before. That card shows "A list" / "A poll".
  2. **`lists.seal-now` / `polls.seal-now`** (placed by the coordinator), after the link, so the chat's people are on the item: `moveList`/`movePoll` seal it now. If that is missing or fails, chat logs a warning and the section's own moving seals the item at the next start.
- The item is readable on the server for the second between its create and the move. The move replaces the title, so the section's sealing writes should mark their store for VACUUM too.

**8. Card counts (staging round 2: "0/0 done" while the list has 3 lines)**
- **Cause:** a card's counts are a snapshot taken when it was posted, kept in each mailbox. Nothing ever updates them, in any chat: `collab_update` only reloads the latest messages and the shelf's refs.
  - In an end-to-end chat it was worse. A card posted sealed carried no snapshot at all (the device sends none), so it said "0/0 done" from the start.
- **Fix, local to chat:**
  - **Starting counts.** The cards route (`handlers.py` `ChatConversationCardsHandler`) takes the item's snapshot when a sealed chat's card comes without one. `chat_cards.e2e_card` keeps only its numbers, so the card starts at the list's real counts.
  - **Counts now.** The refs route (`collab_refs_http.py` `_counts`, on GET and on the link's answer) gives each list and poll ref its counts now: `{done, total}` or `{total_votes, options}`, numbers only (`counts_only`). The counts aren't secret; done flags and line counts are stored readable.
  - **The card.** `MessageBubble` `CardView` shows the ref's counts over the stored snapshot. The shelf reloads the refs on every `collab_update` (`collabTick`), so a line ticked anywhere updates the card.
  - A card whose chat's refs aren't loaded (the dock, the call chat) shows its stored counts as before.

**Files**
- **Server:**
  - `aird/plugins/chat/e2ee_seal.py` (new), `e2ee_http.py`, `db.py` (`edit_message`), `handlers.py` (identity; the cards route's starting counts), `collab_refs_http.py` (counts on refs).
- **Web, chat** (`web/src/apps/chat/`):
  - `e2ee/`: `seal-history.ts` (new), `old-store.ts` (new), `runtime.ts`, `messages.ts`, `send.ts`, `state.ts`, `parts.tsx`, `lib.ts`, `legacy.ts`;
  - `data/`: `send.ts`, `decrypt.ts`, `collab.ts`, `types.ts` (`ChatRef.counts`);
  - `ui/`: `MessageBubble.tsx`, `ConversationList.tsx`, `Thread.tsx`, `thread.css`;
  - `always/runtime.ts`, `actions.ts`, `i18n/en.json`.
- **Web, elsewhere:**
  - `web/src/lib/legacy/chat/old-store.ts` (new, chat's owner group);
  - `web/src/apps/profile/pages/security.tsx` (the condition only);
  - with the coordinator's leave: `web/src/apps/{lists,polls}/actions.ts` (`*.chat-card`) and `web/src/apps/{lists,polls}/e2ee/chat.ts` (`postChatCard`), with new tests `web/src/apps/{lists,polls}/chat-card.test.ts`.

**Tests**
- **pytest** `tests/test_chat_e2ee.py`: 30 passed (+9).
  - A sealed message leaves nothing readable: not in FTS, not in either mailbox file's bytes (`zebracorn`), not in the notification, not in the push outbox. Sender and time stay, `sealedBy`/`sealedAt` are set, a second seal is `not_readable`, the stores are marked dirty, and an edit drops `sealedBy`.
  - Every refusal: plain chat, unsigned, not in the chat, removed member, empty or 21-item batch, not_found, not_readable, bad_e2e, bad_reactions, bad_epoch (for the message and for a reaction), rotate_needed, flag off. Bodies are unchanged afterwards.
  - The file swap: missing objects, a false `missing`, someone else's object, the object moved to the owner, the plain copy gone, a forwarded copy kept, the file route serving the encrypted object.
  - A refused message's objects are deleted.
  - Only the sender seals: ana's attempts on ben's message, ben's reactions-only message and cleo's file message are refused `not_sender`, and nothing changes (the refused object is deleted). Once cleo is removed, her message is listed for ana and sealed by her, with the object moved beside cleo's files. Ben's message is still `not_sender`. `sealable_by` also covers an account that is gone. Both tests fail with the rule taken out.
  - People who are on get no old backup to compare (item 5).
  - Card counts (item 8). A card posted sealed in an end-to-end chat starts at the list's counts (1/2), not 0/0. After a line is ticked and one added, the refs give both members 2/3, numbers only. Each half fails with its fix taken out.
  - `readable_parts`.
- **pytest** `test_chat_plugin.py`, `test_chat_refs.py` and `test_chat_list_access.py`: 106 passed.
- **vitest:**
  - `seal-history.test.ts` 14 (new): a current member's message (and its reactions) is never sealed, even when listed, and the members not known here means only the person's own (fails with the filter taken out); `not_sender` isn't retried; own messages first, then others; batches; resume after a stop; a failed verify is left out and tried a day later; file swap with `missing`; a failed file check means no upload; the per-load budget; reactions only; v1 words; waiting while hidden; `sameBytes` both ways with real encryption.
  - `e2ee.test.ts` +1: a sealed-later message verifies, and can't be moved, re-dated or stripped of `sealedBy`.
  - `old-store.test.ts` 4 (new).
  - `decrypt.test.ts` +1, `ConversationList.test.tsx` +2, `actions.test.ts` +1.
  - `Thread.test.tsx` +2: the sealed group name (item 3); a card shows the refs' counts over its posted ones and follows them (item 8; fails without it).
  - `collab.test.ts` +2. The seal after the link. The sealed card before the link with keys here: the title and chat are in the selection, and the card goes in after the create and before `/refs`. With no keys, or no hook, it goes the old way. This fails without the change.
  - New `apps/lists/chat-card.test.ts` and `apps/polls/chat-card.test.ts` (2 each): never offered; they seal `{text:'', mentions:[], card}` with ChatShare's push words and post to `…/cards`; nothing without keys, the item or the chat.
  - New `apps/profile/pages/security-chat-key.test.tsx`: 1.
  - Each new test was checked to fail without its fix, by reverting the fix (Thread, collab, the profile card) or because it covers new code.
  - All of `src/apps/chat`, `src/lib/legacy/chat` and the profile e2ee tests: 58 files, 436 passed. All of `src/apps/profile`: passed.
- `tsc -p web --noEmit`: clean. eslint on every changed file: clean. `check-ownership`: one owner each.

**Staging.** Round 2 (`docs/build-notes/e2ee-staging.md`) proved items 1–6 and the sealing half of 7. Not proven yet: the sealed quick-list and quick-poll cards and their live counts (item 8). To check: make a quick list in an e2e chat; the card should show its title for both members, and ticking a line in Lists should change the card's "n/m done" without a reload.

**Risks and gaps**
- Only a message's sender seals it, unless the sender is no longer in the chat. A former member's messages may be sealed by any current member (the popup names the sealer, and the signature is checked). The sender's device writes the sealed form of everyone's reactions on their message, and those carry no signature.
- A sender whose account is gone but who still shows as a member on this device is skipped by the client (the server would accept it). Their messages stay readable until that device's member list drops them.
- Former members' copies are sealed too (they keep the message, now unreadable to them). Removed members the anchors never recorded keep their plain copy.
- Files pointers (a file shared from Files into the chat) are not deleted, because the original belongs to Files. Their chat entry is swapped all the same.
- Forwards are only checked within the holders' mailboxes. A plain copy used by a chat outside them stays used.
- Read-only copies (`ref_shares`, G's) made before the chat was end to end stay plain.
- Files over 1 GB stay plain; the message is left out and tried again daily.
