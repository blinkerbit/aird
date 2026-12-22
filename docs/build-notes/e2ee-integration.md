# E2EE wave 3: integration list

Collected by the lead from the "Requests" sections of `docs/e2ee-built-*.md` (2026-12-20). Tick each item when it's done. Items marked **(lead)** are cross-cutting and handled by the lead; the others go back to the named builder.

## Security (do first)
- [x] **Calls downgrade (H, lead).** Done, including right after page load (waits up to 5 s for keys when the flag is on).
- [x] **Vault paths, everywhere content is read (F's list).** Done by F (85 guard tests), with refs shares, chat source_path, zip walks, listing, mail attach and assets.
  - G: `refs/shares.owner_file` uses `resolve_rel` directly; refuse `is_vault_rel`.
  - D: chat `source_path` joins paths itself (single-user mode); refuse vault paths.
  - Foundation (lead):
    - `core/zip_download` folder walks skip `.aird-vault`;
    - `util.get_files_in_directory` hides it;
    - mail `AttachHandler` returns `vault_refused`.
- [x] **Old plain titles left behind (E, G).** `notifications.title/body` and `ref_uses.place_title` written before a migration. Add a migration hook that blanks them for a place. (G: `aird/next/refs/blank.py`, called from keys at epoch 1.)
- [x] **Mail compose (G's list):** opened titles mustn't go into outgoing mail without a warning. (G: "Send it readable?" dialog.)
- [x] **Tags (G's list):** `shell/parts/tags.tsx` and `/api/user-tags` `ensureTag(name)` match by name. They must open sealed names and not make plain duplicates; `aird/db/user_tags.py` returns `id` and `nameSpace`. (G.)
- [x] **Mail bridge (E):** (done) every caller of `bridge.on_list_item` checks `lists.e2ee.is_e2e`.
- [x] **Blinks to a mixed audience (G):** a blink is posted readable when someone in its audience hasn't turned encryption on. The composer must say so before posting ("Not end-to-end: Ana hasn't turned on encryption"), like chat's badge. (G: `POST /api/next/blinks/ready` and the composer line.)
- [x] **Sent mail (I):** done: re-encrypted after the undo window, plus a Sent pass in the `mail` migration for closed tabs; Bcc and drafts are said plainly.

## Library and kit (B, C)
- [x] `SpaceHandle.openPush(sealed)` (B, done) (D, G). Chat toasts and notifications use it.
- [x] Keep a decrypt-only `push` key (B, done) in `spaceKeys['<space>|<epoch>']` for every epoch opened (G).
- [x] `setLegacyKeySource` reaches handles (B, done) made before it was called, including the grants worker's (D).
- [x] Export `person` / `isOn(user)` (B, done), and file `decipher` and stream header helpers (D).
- [x] `signAsMe(label, record)` (B, done) and `checkSignedBy(user, gen, label, record, sig)` (I).
- [x] `runMigrations` can queue a section again (B, done) during a run (I).
- [x] Sections register their own migration (E). Done by the lead: manifests carry `e2eeMigrate: () => import('./e2ee/migrate')` (types in `contracts/e2ee-migrate.ts`); the shell's `useE2EEMigrations` (`shell/main.tsx`) hands them to `registerMigrations` only with the `e2ee` flag; `lib` no longer imports `apps`, and the lint disables are gone. 8 migration tests pass, as do 235 shell and lib tests.
- [x] `@kit/e2ee/testing` fake gets `migrationStatus` (done) (I).
- [x] Shared stream client (B, done) (D, F): move `apps/files/vault/stream.ts` to `lib/e2ee/` and drop chat's copy.
- [x] Shared action "save into Encrypted storage" (D, F), done: `files.vault-save`, so chat's Save to Files can offer it.

## Section to section
- [x] Chat toasts open `frame.e2e` (D, done) (G → D). Chat notifications pass `sealed=` (G → D).
- [x] Chat refs (G → D) (D, done):
  - titles under `title` in `chat:<cid>`;
  - send `tokens` to `/api/refs/uses` and `mentions=` / `push=` to `on_text`;
  - share snapshots sealed as `{e2e, files?}`.
- [x] Chat cards (D ↔ E, G): (done) lists, polls and meetings post sealed cards into e2e chats (`POST /api/chat/conversations/<cid>/cards` with v2 `e2e`). The chat UI opens card titles, or shows "A list", "A poll" or "Meeting".
- [x] Blink replies seal in e2e direct chats (D, done) (G → D).
- [x] Search screen merges `kind:'chat'` hits (done) (D → E).
- [x] `chat_access.py` and the share pickers (done) show opened titles or "a group" (D → E).
- [x] List and poll field names confirmed (done) with refs (`title`, `item:<id>:text`, `question`), plus `tokens=` / `mentions=` / `push=` (G → E). Stop cutting `place_title` at `aird/next/polls/refs.py:85`. Meetings made from list events get sealed titles.
- [x] Refs types (lead): add the optional `space` / `field` to `ResolvedRef`, `LinkedPlace` and the share types (`web/src/contracts/refs.ts`, `lib/refs/api.ts`). Switch the other `useResolvedRef` users: (G.)
  - `apps/mail/compose/refs.tsx`, `apps/files/refs/peek.tsx`, `apps/calendar/refs/*`;
  - `shell/command-bar.tsx`, `shell/person-search.ts`, `shell/person-peek.tsx`;
  - `apps/mail/refs-views.tsx`, `apps/calendar/model/refs.ts`.
- [x] A route that lists vault folders shared with the person (F → A), done and used by F, for "Shared with you".
- [x] Incoming-call popup shows 🔒 (D, done) (H → D). Meet's Join notice points to "Copy link with call key" (H → G).
- [x] Profile → Notifications: a `security` group for `keys.device` and `keys.reset`, which can't be muted (G). (G.)

- [x] **Shares from the kit (G's last request):** done by G (`kit/ref/share-e2ee.ts`; never sent plain for an end-to-end place).
- [x] **Mail drafts (G → I):** done by I (`apps/mail/e2ee/draftchips.ts`: drafts keep `$$name <link>` only; titles reopen on the device).

## Foundation and build (lead)
- [x] Accept D's ~10-line edit to `aird/plugins/chat/ws.py` (foundation-owned). Reviewed: it catches `PlainRejected` from `insert_message` and answers with its code, and `sealed_push` only keeps a push for that conversation's space (None with the flag off). The rest of that file's diff is another session's earlier presence work.
- [x] `package.json` `vendor:livekit-e2ee` step (H). Done: `scripts/vendor-livekit-e2ee.mjs`, also run by `vendor:livekit`; its output is byte-identical to H's copy. The worker file ships with the build.
- [x] `assets._SKIP` and the i18n loader know `public-vault`. Done by F. Don't load `public-*` namespaces for signed-in people (F).
- [x] The service worker serves `sw-e2ee-push.js` and `sw-e2ee-stream.js` unhashed (F: no-cache) (check `assets.py`).
- [x] Lint: F's `stream.test.ts:15` (fixed by F), and 22 unused eslint-disable warnings in `apps/mail` tests. No errors now; the 22 unused-disable warnings are older and left for their owners.
- [x] Failing or slow tests: `apps/meet/data/join.test.ts` (5 `unbound-method` errors), and calendar `editing.test.tsx` / `views.test.tsx` (probably timing under load; re-run on a quiet machine). The full vitest passes on a quiet machine, so the calendar failures were load. `join.test.ts` lints clean in the full run.
- [x] One full `npm run web:check` on a quiet machine, then the full Python `tests/next`. Done 2026-12-20 18:16–18:26: everything passed. 0 lint errors (22 old warnings); vitest 2934 passed, 2 skipped. Python `tests` (not slow, without `calendar/test_freebusy.py`, which needs the missing `fastjsonschema`): 4449 passed, 5 failed, all from before this work (3 mail `test_files` and 1 blinks test from the quota change in progress, plus `test_next_timers`).
- [x] Size budgets: chat chunk (kit/e2ee), Mail first load (+3 KB gz), initial bundle unchanged. Within budget (staging build): initial 70.9 of 71 KB (+0.3 KB, tight), keys worker 39.8 of 100, public-vault 52.8 of 60, Mail screen 167.8 of 170, Chat screen 128.5 of 170.
- [x] CSP review; SRI and a signed build manifest (plan §10). See the lead's notes below.

## Before production (needs the user's OK)
- [ ] Edge/Authentik: let `/v/*` and `/api/public/vault/*` through without sign-in. Pass `/api/keys/*` through unchanged. Make "sign in again" really ask for the password (`prompt=login`).
- [ ] Staging run-through (plan "Verification").
- [ ] Backups, restart aird, `web:build` (message the Grafana session first). The admin Require switch stays off.

## Android (J's brief, folded in when all docs are in)
- [x] Fold built-D…I details into `docs/e2ee-android.md` (J, done). Still open there, §12: passkey `assetlinks.json` with the release certificate's SHA-256; what 3.x shows for sealed items (chat socket frames carry no `required-app-update`); livekit-android data packets; 3.x mail screens; notifications without the socket; a staging address for the phone.

## Lead's notes from wave 3
- **Chat link and unlink re-sync key spaces** (E's request). `aird/plugins/collab/refs.py` `link_ref` and `unlink_refs` now call `chat_access.space_changed` after they commit, so someone who loses a list or poll through a chat unlink doesn't get the next epoch's key, without waiting for the sweep. Tests are in `tests/next/lists/test_e2ee_chat_links.py`: 3 tests, which fail without the change. The 75 related existing tests pass.
- **Invitees and cards** (E's request, left as is on purpose). `collab/live.py` `pin_for_chat` gives a list or poll posted in a chat to everyone in the chat, invitees who haven't accepted included. Chat's own key space (`aird/plugins/chat/e2ee.py` `members`) includes invitees too, since a message request shows the chat to them. So the card follows the same rule as the chat itself, as it already did before E2EE. This exposes nothing new.
- **CSP** (`aird/core/csp.py`, tests in `tests/test_csp_e2ee.py`). With the `e2ee` flag on:
  - `script-src` gains `'wasm-unsafe-eval'`, because Argon2 runs in the page when the keys worker can't load. Before, it was added only with calls on.
  - `connect-src` gains `blob:`, because "Save to Encrypted storage" reads a decrypted chat file back from its blob: URL.
  - With the flag off the policy is unchanged. The 170 tests that check the header pass.
- **SRI and signed manifest: changed on purpose.** Integrity hashes in a page the same server writes don't protect against the threat named in plan §10, a taken-over server, because it would send new hashes along with new scripts. An import map of every chunk's hash would also add about 25 KB to every page load. A signature made on the server proves nothing either. What can be checked from outside is a fingerprint:
  - `scripts/build-web.mjs` now writes every file's SHA-256 plus one `fingerprint` into `manifest.json`, which is served publicly at `/static/app/manifest.json`.
  - `scripts/verify-build.mjs <https://server> [expected]` downloads what that server actually serves and checks every file and the fingerprint. `--local` and `--dir` check files on disk. Tested on a copy of the build: it passes when everything matches, and fails on a changed file or a wrong fingerprint.
  - Profile → Security shows the fingerprint under "What the server can still see".
  - Each release's fingerprint is recorded at deploy, so `node scripts/verify-build.mjs <site> <fingerprint>` can check it.
  - The Android app's signed code remains the one check a taken-over server can't get around.

## Wave 4: after the first staging run (2026-12-20)
The first staging run (`docs/build-notes/e2ee-staging.md`) fixed 15 bugs. The gaps it left went to four builders, each with notes in a built doc:
- **K (chat, `e2ee-built-D.md`):**
  - seals old readable history (`e2ee_seal.py`, `seal-history.ts`);
  - reference names in the chat list;
  - the group placeholder;
  - the old key database removed;
  - the backup warning;
  - the old key card hidden;
  - quick lists and polls sealed through `lists.seal-now`/`polls.seal-now` (hooks placed by the lead).
  - **Lead's rule:** only a message's sender may seal it. Any member may seal it only once the sender has left.
- **L (lists/polls, `e2ee-built-E.md`):**
  - polls move when opened;
  - `$$list/` line search on the device;
  - Enter's blank line, and keys typed after Enter;
  - poll peeks and `%%` suggestions opened;
  - the `openNow` race.
  - **Lead's server fix:** polls `migrate` takes the record's own time (`records.iso`), so moves no longer conflict on microseconds.
- **M (keys/mail, `e2ee-built-A.md`, `e2ee-built-C.md`):**
  - VACUUM after any later move (`keys/vacuum.py`, `mark_dirty`);
  - the setup tile moves to Security;
  - a removed device wipes its keys and says so;
  - no PGP chips in mail rows.
  - **Lead's fixes:** the paperclip hidden on encrypted mail rows (`chips.ts` `showsPaperclip`), and `removed`/`forgetRemoved` added to the kit fake.
- **N (Encrypted storage, `e2ee-built-F.md`):** search catches up on every device (`vault/catchup.ts`, `feed.ts`, `AlwaysOn.tsx`). The lead added `alwaysOn` to the files manifest, and the `vault` kind to global search ("Encrypted storage").
- **Lead's rollout list:** `/api/me` hides `e2ee` from people not on `e2ee_preview` (`aird/next/core/me.py`; `tests/next/keys/test_preview.py`).
- **Still open:**
  - `closeTile` isn't exported from `@shell`, so the setup tile moves instead of closing;
  - the old create routes and the chat link don't update key-space members until a device asks;
  - G's read-only copies made before a chat went end-to-end stay readable;
  - removed members the anchors never recorded keep their readable copy.
