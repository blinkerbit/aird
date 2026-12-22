# E2EE on staging: what was tried, what broke, what was fixed

Tried on 2026-12-20 against staging slot 1 only:

- checkout `/home/vis/staging-e2ee/aird`;
- edge `http://127.0.0.1:28610`, Aird on 28611;
- mail domain `s1.staging.test`, with the `e2ee` flag on.

The people were ana, ben and cleo, with adam as admin. Real Chromium was driven by Playwright with persistent profiles, one per device.

Screenshots are in `/tmp/claude-1001/-home-vis/cc227cdb-7048-461a-8a52-2b6e111a8645/scratchpad/staging-e2ee/shots/` (named `NN-…png` below). Every fix was made in `/home/vis/aird`, copied file by file to the staging checkout, rebuilt there with `node scripts/build-web.mjs` (and Python restarted with `down.sh`/`up.sh`), and tried again in the browser. Nothing was committed, built for production or deployed.

## Summary

Every step in the brief works on staging now, apart from what the brief said can't be tried here (calls, phone push, Android) and one part of guest links: the edge blocks `/v/*` when signed out, the same as the live edge would.

Getting there took 15 fixes. Five of them were serious:

1. Notifications and Blinks didn't start at all.
2. Groups made before the flag never became end-to-end.
3. Any sign-out broke the person's key log for everyone ("log hash mismatch").
4. Lists shared with people who turned encryption on later kept their title and lines in plain text on the server, while every badge said "End-to-end".
5. Raw ciphertext showed as list and poll names on the chat shelf.

On disk, nothing typed into chats, lists, polls or Encrypted storage was found, even after VACUUM (step 9). The exceptions are mail subjects, which are readable by design, and chat messages from before the change, which stay plain.

## Results by step

| Step | Result | Evidence |
|---|---|---|
| 1. Turn on (ana, ben, cleo): passphrase, kit PDF, confirm word | **Pass** | `01`–`13`. The kit PDF holds the site, the username and 24 words (pdftotext). A wrong confirm word shows an error. Each migration took about 1 s. |
| 2. Second devices by six words, passphrase, kit words, passkey (virtual authenticator with PRF) and QR | **Pass after fixes 4 and 5** | `20`–`43`. The QR was decoded as `aird-approve:1:ana:<id>:<fp>` and read by the real scanner through Chrome's fake camera. |
| 3. Remove a device | **Pass** | `50`–`54`. The account generation went 1→2. All six spaces rotated to epoch 2 within about 20 s. The removed device got 401, wiped itself, came back as a new pending device, and couldn't read `walrus4410`. |
| 4. Chat: a group "waiting for…" then 🔒; the DM with messages, an edit, a reaction, an image, a file and a mention; old messages; ben reads everything | **Pass after fixes 2, 3 and 7** | `10`–`14`, `60`–`73`. Ben's download of the file was byte-identical. |
| 5. Lists and polls: a private list, a list shared with ben, a mention, a reminder, a poll | **Pass after fix 8** | `80`–`98`. The reminder fired at the set minute. Ben's notification opened on his device as "Kiwi trip plans — Pack the rambutan3030 snacks is due". Ben voted in the poll. |
| 6. Encrypted storage: 32 MB file, mp4 seek, image/PDF/text previews, guest link | **Pass after fixes 9–12, except the edge** | `100`–`120`. Details are below the table. |
| 7. References and peeks to an end-to-end list from chat | **Pass after fixes 13–15** | `121`–`129`. The chip, the peek with opened lines and "Linked from" work, on both sides. |
| 8. Mail switch for ana | **Pass** | `130`–`138`. Details are below the table. |
| 9. On disk | **Pass**, with the notes in "On disk" below | See the "On disk" section. |

**Step 6 details:**

- The 32 MB upload took about 13 s with the rest. Its sha256 matched on download from ana's first device and from her third device (`d26f7c56…`).
- The 20 s mp4 seeked to 15 s and played through the service-worker stream. You can see Range requests to `/__e2ee/<token>`, and ciphertext Range reads behind them.
- Image, PDF (canvas) and text previews work.
- Content search on the device finds text files, and PDFs after fix 9.
- The guest page works signed out when reached directly on Aird, with a byte-identical download, and shows "This link was turned off" after turning off.
- **Through the edge, `/v/*` redirects to sign-in** (`114`).

**Step 8 details:**

- With the switch on, ben's mail was stored as `multipart/encrypted` (`application/pgp-encrypted` plus `encrypted.asc`), with an empty preview, and opened in Aird Mail as "Encrypted. Opened on this device".
- After turning off, new mail is stored as `multipart/alternative` (readable), and the old encrypted mail still opens.

## Fixes (all in `/home/vis/aird`, uncommitted)

Each fix has a test that fails without it. For fixes 5, 8, 9, 10, 11, 13, 14 and 15 I checked that by running the new test in the staging copy before copying the fix over.

1. **Notifications and Blinks didn't start (free-threaded DB wrapper).**
   - What broke: `_add_columns` set `cursor.row_factory` on the `_LockedCursor` wrapper, which has `__slots__`, so it raised AttributeError. Both plugins failed setup, and `/api/next/notifications/*` returned 404.
   - The fix:
     - `aird/next/notifications/store.py` and `aird/next/blinks/db.py` now read `PRAGMA table_info` rows by index.
     - `aird/db/sync.py` `_LockedCursor` gained `__setattr__`, which sets the attribute on the inner cursor under the lock. This also covers `keys/schema.py`, `refs/schema.py`, `meet/e2ee.py` and notifications `_Rows`.
   - Tests: `tests/test_free_threading.py`, `test_locked_cursor_takes_row_factory` and `test_next_schemas_set_up_on_the_wrapped_connection`.

2. **Groups made before the flag had no members in their space.**
   - What broke: everyone got 403 `not_member` and the badge said "You're not in this anymore", because nothing on the web called `/api/chat/e2ee/sync`.
   - The fix: `web/src/apps/chat/e2ee/migrate.ts` calls `POST /api/chat/e2ee/sync` once at the start of the chat migration.
   - Test: `web/src/apps/chat/e2ee/migrate.test.ts` (new).

3. **Tooltip grammar.** "…once Cleo Chen turn on" now reads "turns on" (a plural form).
   - Files: `web/src/apps/keys/i18n/en.json` `badge.waitingDetail` and `web/src/kit/e2ee/badge.tsx` (passes `count`).
   - Test: `badge.test.tsx`.

4. **The QR scanner had no camera.**
   - What broke: with calls off, the `Permissions-Policy` header sent `camera=()`.
   - The fix: `aird/handlers/base_handler.py` `_permissions_policy` allows `camera=(self)` when keys are on.
   - Test: `tests/test_security_comprehensive.py` `test_permissions_policy_camera`.

5. **Key log `why` wasn't hashed on the client.**
   - What broke: after any sign-out, the device removal is logged with `why:"left"`. Every client then failed with "log hash mismatch", and the passkey unlock failed with `key_change`.
   - The fix:
     - `web/src/lib/e2ee/api.ts`: `LogEntry.why`.
     - `web/src/lib/e2ee/people/log.ts`: hashes `why` when present.
     - `testing/fake-server.ts`: logs `why:'left'`.
   - Tests: a server vector in `vectors.test.ts`, and an assert in `devices/devices.test.ts`.
   - Note: the fake server uses the client's own hash, so only vector tests catch this kind of bug.

6. **Kit approval read "by unlocking it there".**
   - What broke: the client sends `via:'kit'`, but the server only knew `recovery`.
   - The fix: `aird/next/keys/devices.py` maps it.
   - Test: `tests/next/keys/test_devices.py` `test_self_approve_with_the_kit_reads_as_recovery`.

7. **Sealed reactions showed as 🔒.** Live reactions stayed 🔒 until a reload, and reactions on old messages in end-to-end chats stayed 🔒 forever.
   - The fix: `web/src/apps/chat/data/decrypt.ts` (`openSealedReactions`, run for every message batch) and `data/store.ts` (the live `chat_reaction` event).
   - Test: `data/decrypt.test.ts`.

8. **List and poll badges said "Not end-to-end" on other members' devices.**
   - What broke: keys kept on the device open the lines without asking the server, so the space status was never asked for.
   - The fix: `web/src/apps/lists/e2ee/ui.tsx` and `web/src/apps/polls/e2ee/ui.tsx` call `handle.refresh()` once the handle is there.
   - Test: `web/src/apps/lists/e2ee.test.tsx`. Its fake now only knows the status after `refresh()`.

9. **PDFs in Encrypted storage.**
   - What broke: pdf.js 6.5's document has no `destroy()`. As a result:
     - PDF text was never indexed, so content search couldn't find PDFs;
     - Back from a vault PDF crashed the Files tile ("Something went wrong in this tile", `107`).
     - The plain Files PDF viewer threw the same error on close. That one is also a live production bug.
   - The fix: close through `doc.loadingTask.destroy()` in `web/src/apps/files/vault/text.ts`, `vault/VaultViewer.tsx` and `viewer/MediaViews.tsx`.
   - Test: `web/src/apps/files/vault/text.test.ts` (new).

10. **The guest link hint said "The key is in the part after 1".**
    - What broke: `#` inside an ICU plural is the count.
    - The fix: `web/src/apps/files/i18n/en.json` `vault.linkFilesHint` keeps the literal `#` outside the plural.
    - Test: `vault/vault.test.ts` "guest link words".

11. **Owners couldn't see or turn off guest links.**
    - What broke: the server answers `{shares:[…]}`, but `listLinks` expected an array, so the list was always empty.
    - The fix: `web/src/apps/files/vault/data.ts`.
    - Test: `vault/vault.test.ts` "guest links".

12. **A link to one picture said "2 files".** It counted the thumbnail as a file.
    - The fix: `vault/share.ts` `linkFileCount`, used in `vault/ShareDialog.tsx`.
    - Test: `vault/vault.test.ts`.

13. **Lists shared with people who turned on later were never sealed.**
    - What broke: once everyone is on, any member's grants worker makes the space's first key. The record then says `e2e`, so the owner's "move it when opened" never ran. The title and lines of "Lisbon trip" and "Q3 tasks" stayed plain on the server, while the badge said "End-to-end" to both people.
    - The fix: `web/src/apps/lists/e2ee/ui.tsx`:
      - `stillPlain()`: the space is e2e but the title or notes are not sealed;
      - the owner's device moves the list on open;
      - meanwhile the badge says "Turning on end-to-end", not "End-to-end".
    - Verified: both lists were sealed when their owners opened them (`123`, `124`).
    - Test: `web/src/apps/lists/e2ee.test.tsx`.

14. **The chat shelf showed raw ciphertext** (`e2e1.1.hNpXS…`) as the names of end-to-end lists and polls, including in the "Remove …" labels.
    - The fix: `web/src/apps/chat/ui/access.tsx` `refTitle()` opens them, and `composer/Shelf.tsx` uses it.
    - Test: `ui/composer/Shelf.test.tsx`.

15. **`$$` in chat found no end-to-end lists**, and recent suggestions would show ciphertext.
    - The fix: `web/src/apps/lists/refs.ts` opens sealed titles before matching.
    - Test: `web/src/apps/lists/e2ee.test.tsx`.

**Checks run after the fixes:**

- `npx tsc -p web --noEmit`: clean.
- eslint on every changed web file: clean.
- vitest over `src/lib/e2ee src/apps/{chat,lists,polls,files,keys} src/kit/e2ee src/kit/ref`: 902 passed, 1 skipped.
- pytest for the changed Python, with `-o addopts=""` because there's no xdist: 42 passed.
- Earlier, the wider free-threading and Next suites: 59 passed. One failure was already there before this work: blinks `test_quota_is_checked`.

## On disk (step 9)

How it was checked:

- The staging DB and each person's `.aird-chats/mailbox.sqlite3` were copied with the SQLite backup API and VACUUMed.
- The copies, the live `data/` folder, `root/*` (outside `data/`), `cache`, `tmp` and `run` were searched for 35 strings typed during steps 4–8.

**Not found anywhere:**

- chat: `zebra7781`, `walrus4410`, `marmalade3391`, `apricot7720`, `nectarine8812`, `guava6603`, "See the plan", "before Friday";
- the attachment's `persimmon5521`;
- lists: `tamarind1177`, `lychee4242`, `medlar9090`, `feijoa2468`, `boysenberry5150`, `rambutan3030`, "Persimmon errands", "Kiwi trip plans";
- the poll: `jackfruit8484`, `durian2626`, `starfruit7373`;
- vault: file names, `sapodilla4949`, `loquat8080`, `quenepa5`, `cranberry6161`;
- the encrypted mail body `soursop7272`.

**Found, as expected:**

- The mail subject `pomelo6161` is in `notify_outbox`, as "subject + 🔒 Encrypted". Subjects are readable by design.
- The plain mail sent after the switch went off (`cherimoya3434`) is there too.

**Found, needs attention:**

- "Lisbon trip", "Hotel near Alfama" and "Q3 tasks" are gone from the vacuumed copy. They are still in the live `aird.sqlite3` and its `-wal`, as old pages from before fix 13 moved them.
  - The nightly `keys.vacuum` (03:30) only runs when a *migration* finished since the last run.
  - A list moved later by the owner opening it doesn't trigger that.
- Old plain chat messages stay plain in end-to-end chats. For example, the seeded "Perfect, thank you" in ana–cleo is in 4 places in the chat mailboxes. The plan only re-wraps old P-256 keys; nothing seals plain history. This needs a decision.

**Identity files:**

- There is no `e2e-conv.json` for anyone.
- The `e2e-identity.json` files of ana, ben and cleo hold only `publicJwk` (no `privateJwk`).

## Not fixed: needs a decision or more work

- **Guest links through the edge.**
  - `/v/<id>` signed out redirects to the sign-in flow (`114`). The staging edge mirrors the live one.
  - The live Authentik provider needs the unauthenticated paths `^/v/` and `^/api/public/vault/` (built-F §7). The page and its API work when reached directly.
- **Polls shared with people who turn on later.** Polls have no "seal when the owner opens it" path like lists (fix 13). It wasn't testable here (no seeded polls), but the same gap is likely.
- **Search on another device.**
  - Content search in Encrypted storage on ana's third device found nothing for files uploaded on her first. The index is per device, and nothing catches up for Encrypted storage. The plan only promises a catch-up for chat history.
  - The `$$list/` line search uses the server only, so it can't find lines of end-to-end lists.
- **Small things to tidy:**
  - The chat list preview shows the reference's random name ("See the plan $$58a8jk-f089 before Friday").
  - The mail list row shows the PGP parts as an attachment chip (`encrypted.asc`).
  - The `/keys/setup` pane stays in the workspace after setup and shows "already on".
  - The old "Chat encryption key — Back up or restore" card still shows after E2EE is on.
  - The group composer placeholder keeps member names after the title is sealed (`ui/Thread.tsx`: `chatTarget` is computed once).
  - New devices log "chat e2e: this browser key differs from the account backup".
  - The old `aird-chat-e2e` IndexedDB stays after sign-out.
  - Enter at the end of a new list line adds a blank line.
- **Sign-out.** A removed device's browser isn't really signed out: SSO signs it straight back in, and it comes back as a new pending device. This matches the open `prompt=login` item.
- **Staging artifacts, not Aird bugs:**
  - two-step returns 503;
  - the fake Authentik flow returns 404 on sign-out;
  - sessions expire during long runs, so you sign in again.

## Not tried

- **Out of scope here:** calls (LiveKit is off in staging), phone push and the Android app.
- **Recovery kit:**
  - scanning the kit's QR by camera;
  - the emailed kit (system mail isn't configured in staging).
- **Mail:**
  - "Also encrypt the mail I already have";
  - Aird-to-Aird mail with both people's switches on;
  - Sent copies after Undo;
  - Outlook, IMAP and phone views of encrypted mail.
- **Encrypted storage:** sharing a folder with another Aird person (members, re-key on removal) and zips.

## Round 2 (after the wave-4 fixes)

Same slot 1 (`http://127.0.0.1:28610`, `e2ee` on), same people and state as round 1, after the copy was re-synced with every wave-4 fix. One browser at a time; slot 2 was not touched.

### Summary

- **Every wave-4 fix holds** in a real browser once the four bugs below are fixed. Old readable chat history is sealed by each sender's own device, and the seeded words leave every database after the vacuum. Plain polls move, quick lists and polls are sealed at once, and `$$list/` finds sealed lines. Enter in lists works, and a removed device wipes its keys. Setup lands on Security. Mail rows are clean. Encrypted storage search catches up on a second device, and the small chat items are all fixed.
- **Everything round 1 couldn't try was tried and works:**
  - "Also encrypt the mail I already have";
  - Aird-to-Aird mail with both switches on;
  - Sent copies after Undo;
  - IMAP;
  - sharing a folder in Encrypted storage, and removing the person again;
  - zipping a folder;
  - scanning the kit's QR with a fake camera.
- **Four bugs were found and fixed** (below), each with a test that fails without the fix. Two of them stopped old readable files from ever being swapped.

### Results

| Item | Result |
|---|---|
| A1 Old chat history sealed | Passes. ana's device sealed only ana's messages. ben's stayed readable until ben opened the chat, and cleo's until cleo did (`metadata.sealedBy` always equals the sender, in all three mailboxes). `/plain` then listed nothing for anyone. The old messages show the 🔒 note; its tooltip reads "Sent before this chat was end-to-end. Ana Alvarez sealed it later; it's encrypted now." To test the file swap I made a readable file myself: a plain `.txt` file sent in ana's plain chat with adam, and then adam turned on E2EE. The file was swapped only after fixes 1 and 2. After the swap it downloads with the same bytes, and the plain file is gone from disk. I ran the vacuum job (`upkeep.vacuum(force=True)`, pointed at the staging files) on the live files. After it, none of the ten seeded chat lines is in any file: the main DB, the four chat mailboxes, or their `-wal` files. |
| A2 A plain poll for ben | Passes, simulated. Everyone was already on, so the poll was made plain through `POST /api/next/polls/set`. ana's device made the space key within a second. ben's badge then read "Turning on end-to-end" ("Everyone here has turned it on. A device here is locking it now."). ana opening the poll sealed the question and both options. |
| A3 Quick list and poll in an end-to-end chat | Passes. Both were sealed right away (title, question and option labels, epoch 1). The chat shelf chips show the titles. The cards in the bubble still say "A list" / "A poll" (see "Left"). |
| A4 `$$list/` line search | Passes. `$$<slug>/boysen` offered "Book the boysenberry5150 ferry" from the sealed Kiwi list, and picking it inserted `$$58a8jk-f089/sznbmd-8ede`. |
| A5 Enter on a new list line | Passes. Three lines typed with Enter between them: no blank line, every key landed in the new line, and they were stored sealed. |
| A6 Removing a device | Passes. ana's passphrase device was removed from her first device and signed out. After SSO it showed "This device was removed from your account". Every `aird-e2ee` store was empty. **Set this device up again** made a new pending device with six words. The old `aird-chat-e2e` store stayed until the tab closed (it is deleted once the tab closes); with fix 4 it is no longer made again. |
| A7 `/keys/setup` → Done | Passes: Done goes to `/profile/security`. |
| A8 Mail rows of encrypted mail | Passes: "🔒 Encrypted", no `encrypted.asc` chip and no paperclip, in Inbox and Sent, also after all the old mail was encrypted. |
| A9 Encrypted storage search on another device | Passes. A file was renamed on ana's first device. Her other approved device started with an empty search index and opened only `/chat`. The catch-up then filled the index with 29 entries. Content search (`sapodilla4949`) and name search (`orchard-renamed`) found the renamed file in Files search and in **Search and commands**, labelled "Encrypted storage · end-to-end". |
| A10 Small things | Pass, with two fixes. The chat list preview reads "Plan in Kiwi trip plans", also right after a reload. There is no "differs" warning. The old "Chat encryption key" card is gone from Profile, and the chat list's lock button is gone too. The group composer placeholder needed fix 3, and `aird-chat-e2e` needed fix 4. |
| B "Also encrypt the mail I already have" | Passes. All 13 of ana's messages (Inbox, Junk and Sent) became `multipart/encrypted` over IMAP. Unread flags and folders were kept. The shared `team@` mailbox was left alone, as the page says. In Aird Mail they open ("Encrypted. Opened on this device."), and so does the `.docx` attachment (a valid file). |
| B Aird to Aird with both switches on | Passes. ana's Sent copy and ben's Inbox copy are the same Aird-made PGP/MIME message (boundary `aird-pgp-…`, no plain words), so it was encrypted before it left. ben opens it in Aird Mail. |
| B Sent copy after Undo | Passes. To cleo (switch off): during Undo, ana's Sent copy was plain `multipart/alternative`. After Undo ended (under 50 s), the same message is `multipart/encrypted`. Pressing **Undo** instead sent nothing, left nothing in Sent, and put the message back in Drafts, stored encrypted ("Sending stopped. The message is back in Drafts."). |
| B IMAP view | Done with an app password made for this test on staging, and revoked afterwards. IMAP clients see subject, from, to and date. The body is `multipart/encrypted; protocol="application/pgp-encrypted"`: either Stalwart's "OpenPGP/MIME message (Automatically encrypted by Stalwart)", or Aird's "This is an OpenPGP/MIME encrypted message (RFC 3156)". Under it are a `Version: 1` part and an `encrypted.asc` part holding `-----BEGIN PGP MESSAGE-----`. Nothing readable. |
| B Sharing a folder in Encrypted storage | Passes. ben was added to a new folder; he saw "Shared with you by ana" and downloaded the file with the right bytes. ana removed him: the folder moved to epoch 2 and a new file was added. ben then got "This folder isn't there". The folder's keys API answers him 404. A direct request for the object files answered 400, but I didn't confirm that this is the URL a member would use. |
| B Folder zip | Passes. **Download as zip** gave both files with the right contents. |
| B The kit's QR by camera | Passes. I made a Chromium fake camera from ana's kit PDF (`pdftoppm`, then `ffmpeg` to `.y4m`). **Scan the kit's QR code** filled all 24 words in under 2 s, and **Unlock** approved the device (`approved_by = self:recovery`). |

### Fixes (all in `/home/vis/aird`, uncommitted, synced to the copy)

1. **Old chat files could never be swapped: `.e2e` uploads into the chat folder were refused.**
   - Symptom: `POST /upload` answered 415 "Unsupported file type".
   - Cause: the history sealer, like any end-to-end chat file over the direct-upload size, uploads `<id>.e2e` objects into `.aird-chats/c/<cid>/<batch>`. The upload extension list never holds `.e2e`, and only Encrypted storage was exempt. So on any server that checks the list (`allow_all_file_types` = 0, the default, as on staging), big end-to-end chat files fail the same way.
   - Fix: `aird/handlers/file_op_handlers.py` `_is_chat_object_upload`. With the `e2ee` flag on, `<16–64 chars>.e2e` names are allowed in `.aird-chats/c/<cid>/<batch>` only. Other names and other folders still check the extension.
   - Test: `tests/next/files/test_vault_guard.py`, two new tests.
2. **Old chat files: the check before the swap always failed.**
   - Symptom: after the upload, no swap request was sent. The message counted as "left out", to be tried again a day later, and the uploaded object was left orphaned.
   - Cause: `seal-history.ts` compared the sealed payload with what opened back using `JSON.stringify`. Sealed JSON opens back with its keys sorted, but `sealFile` makes `{id, name, type, size, key}`, so every message with a file failed.
   - Fix: `sameJSON` compares with the keys sorted.
   - Test: `apps/chat/e2ee/e2ee.test.ts` "an old file message sealed later". It seals with the real library and shows that plain `JSON.stringify` differs.
3. **The group composer placeholder kept the members' names** ("Message Ben Brooks, Cleo Chen"), although the field's `aria-label` had become "Message Q3 planning".
   - Cause: TipTap draws the placeholder per transaction, so a new label showed only after typing.
   - Fix: `ChatEditor.relabel(label)` (`ui/composer/editor.ts`) sets the label and dispatches an empty transaction. `Composer.tsx` calls it when the label changes.
   - Test: `ui/Composer.test.tsx`, with the real editor.
4. **The old chat engine started itself on every page load, even once its store was marked gone.**
   - Cause: `aird/static/js/chat-e2e.js` boots itself when its file is evaluated (`bootBackground`, whenever `__AIRD_CHAT_USER__` is set). So the `aird.chat.e2ee.oldStoreGone` mark only stopped the always-on layer's own call.
   - Effect, on every page load of a device whose chats had all moved:
     - `aird-chat-e2e` was made again (then dropped again, and deleted only when the tab closed);
     - a new old-engine key was generated and published (`PUT /api/chat/e2e/identity` and `PUT /api/chat/e2e/keys`, seen in the log on every reload).
   - Fix: `bootBackground` returns when the mark names this user. `initE2E` still starts the engine when a plain chat needs it again: `decrypt.ts` takes the mark away first.
   - Tests:
     - `tests/js/chat-e2e-old-store-gone.test.js` (new; the real engine file): with the mark, no request and no store; without it, or for someone else, it starts.
     - `apps/chat/e2ee/old-store.test.ts` pins the mark's exact localStorage key, which `chat-e2e.js` reads.
   - After the fix, on staging: reloads make no `aird-chat-e2e` and no key uploads. Old version-1 messages still open (through epoch 0).

Checks:
- `tsc -p web` is clean.
- eslint is clean on the touched files. `chat-e2e.js` has 7 warnings, all from before.
- vitest `apps/chat` and `lib/legacy`: 439 passed.
- Old-engine JS tests (`tests/js`: the new one, the golden test, the OneDrive key backup and restore tests, `chat-ws`): 22 passed, 1 skipped.
- pytest: the vault guard, upload extension, upload and file-op suites, 216 passed; chat E2EE and ranged-upload suites, 54 passed.

### Left (not fixed: needs a decision or a section's work)

- **Cards of quick lists and polls in end-to-end chats say "A list" / "A poll", even for their owner.**
  - The quick paths link through the refs route, so the server makes the card, and in an end-to-end chat it keeps no title.
  - `cardTitle` only opens a title that the card itself carries sealed.
  - The shelf chip above the composer shows the real title.
  - This is the "until then" case in `e2ee-built-D.md` §5. Fixing it means either posting the card sealed (the v2 `cards` form), or letting the card ask the reference for its title.
  - Their counts are the snapshot from when they were shared: "0/0 done" for the quick list, which now has 3 lines.
- **A poll made plain keeps its plain share notification in `notify_outbox` for up to 24 h after it is sealed.** Here: "Guava picnic day 8812?", the only seeded or typed word left in the main DB after the vacuum. Sealing (`movePoll`, and the same for lists) could drop or blank the item's pending outbox rows.
- **An orphaned `.e2e` object from a failed swap stays in the chat folder** (`.aird-chats/c/<cid>/<batch>/`). It is ciphertext, but nothing removes it. With fix 2 this no longer happens on the normal path.
- **A removed device's old store** is deleted only when its tab closes, because a connection from that page load is still open. With fix 4 it isn't made again.
- **The floating chat button covers controls in the bottom-right corner:** the composer's "Encrypted" pill in Mail, and the right edge of **Set this device up again** on the removed-device pane.
- **Console noise:** ben's device logs a 404 for `GET /api/keys/vault/ana/root` while it opens a folder ana shared with him. The catch-up downloads each object twice.
- **Not checked:** whether Stalwart keeps the plain blob of a Sent copy (or of mail encrypted later) until its own purge. That needs a look inside its data store.

### Notes for whoever runs this next

- Progress of history sealing is in localStorage `aird.next.aird.chat.e2ee.sealed`, with `@lib/storage`'s `aird.next.` prefix. A chat with something left out is tried again after 24 h; delete its entry to retry at once.
- To vacuum now: call `aird.next.keys.upkeep.vacuum(conn, force=True)` with `_path_of` pointed at the staging files (`main`: `data/aird/aird.sqlite3`; `chat:<user>`: `root/<user>/.aird-chats/mailbox.sqlite3`). Marks made in the last 5 minutes stay for the next night, as designed.
- Staging's IMAPS is `127.0.0.1:28993`. Make an app password in Profile → Mail app passwords, and revoke it afterwards.

### Lead's follow-up to round 2 (2026-12-20)
- **Can a removed member fetch a chat's files?** Only what they already had. `ChatMessageFileHandler` serves an attachment only for a message in the caller's own mailbox (`chat_db.get_message(name, …)`), and only while `exchange_open(name, cid)`. A removed member keeps only messages from before the removal, which they could open with the old epoch keys anyway. Nothing posted after removal reaches their mailbox. The objects sit in the sender's own `.aird-chats/c/…`, which no Files route serves to anyone else.
- **Plain notification text after a late move (fixed):** the lists and polls migrate routes now call `aird.next.refs.blank.items_moved`, so old feed items and "Linked from" names about a moved list or poll get the fallback words at once. Tests: `tests/next/refs/test_blank.py`, plus the moves in `tests/next/lists/test_e2ee.py` and `tests/next/polls/test_e2ee.py`.
- **Push outbox (fixed after round 2b):** blanking now also rewrites `notify_outbox` rows tagged `aird-n-<group>` for the place (queued and recently sent pushes, kept up to their 24 h TTL) with the same fallback words; pushes sent sealed are left alone. Test: `tests/next/refs/test_blank.py`.
- **Title-less cards (fixed after round 2b):** a card posted without its title (from a device without keys, or before cards went in sealed) now shows the title the chat's refs hold for the item, opened on the device (`chat/e2ee/parts.tsx` `cardTitle`). Test: `chat/e2ee/screen.test.tsx` "cards".
- **Not E2EE, left for later:** a narrow Polls tile squeezes an option's name to one letter per line (`.polls-option` doesn't wrap the count; unchanged by this work).
- **Quick list and poll cards in end-to-end chats:** sent to Builder K (a sealed card first, then `/refs`; and the stuck counts).
- **Stalwart and "Also encrypt the mail I already have":** the old readable messages are destroyed over JMAP. Whether Stalwart's blob store keeps their bytes until its own purge isn't checked. That's in Stalwart's data folder, not Aird's; note it for the user.

## Round 2b (Builder K's card fixes and the late-move blanking)

This round ran on slot 1 after the copy was re-synced and restarted (Aird's log starts at 22:56, after the coordinator's 22:40 restart). I first checked that the staging sources for these fixes match `/home/vis/aird` and that the web build is newer than them. One browser was open at a time, as before.

**The other person's live changes.** To see one person's change land in the other's open chat, I made it over HTTP, not in a second browser: Playwright's request client, signed in through `/__staging/login`. Ticking a list line and voting go through the normal list and poll routes, and neither needs a device signature.

### Results

| Item | Result |
|---|---|
| 1. Quick list card | **Passes.** ana made "Rambutan card list 4242" from the composer in the ana–ben chat. The card shows the title to ana and to ben.<br>On the server:<ul><li>the card is a version 2 sealed message, with `title: ""` and only `{done, total}` in its snapshot;</li><li>the list's title and lines are `e2e1.` values, and its space is `e2e` epoch 1.</li></ul>The card's count changed in the open chat within a second, without a reload, every time. With the chat in one tile and the list in another:<ul><li>ana adding 2 lines (0/0 → 0/2) and ticking one (→ 1/2), in her own tiles;</li><li>ben ticking one (→ 2/2) and adding one (→ 2/3), in his;</li><li>ana unticking a line while ben's chat was open (2/3 → 1/3 on ben's card);</li><li>ben ticking one while ana's chat was open (1/5 → 2/5 on ana's card).</li></ul>The older "A list" card (Feijoa) now shows its real count too: 0/3, not 0/0. |
| 2. Quick poll card | **Passes.** This time ben made "Jabuticaba card poll 5353?" from the composer. The card shows the question to both people.<br>On the server:<ul><li>the card is sealed, with `title: ""` and `{total_votes, options}`;</li><li>the question and both options are `e2e1.` values.</li></ul>The vote count followed in the open chat within a second:<ul><li>ben voting in a Polls tile beside his chat (0 → 1);</li><li>ana voting beside hers (1 → 2);</li><li>ben taking his vote back and voting again over HTTP while ana's chat was open (2 → 1 → 2).</li></ul> |
| 3. A late move blanks old feed items | **Passes**, with one note about when it happens.<ol><li>ana made the poll "Cupuacu late move 6464?" for ben through `POST /api/next/polls/set`, the same way as in A2. ben's feed row then had the plain question as its title.</li><li>When ben's browser opened, his device made the poll's space key. At that moment `space_turned_e2e` blanked the row, so ben's feed already said "A poll / Open Aird to read this" before the organizer did anything.</li><li>While the poll was still plain on the server (space `e2e`, question readable), ben voted. ana's new feed row was written already worded "A poll / 1 new vote".</li><li>ana opened the poll. Her device sealed the question and the options, and the slug changed from `cupuacu-late-move-6464-dec20-1dce` to a random one. In the same second the log shows `refs: poll:w3ct… is end to end; blanked 2 notifications`, which is the move's `items_moved`. ana's row now reads "A poll / Open Aird to read this", in the database and in her feed.</li></ol>So the feed is blank straight away. Most of the blanking happens when the space turns end-to-end; the move's `items_moved` catches what is left. |
| 4. Smoke after the restart | **Passes.** The ana–ben chat opens with its history and cards. Lists and Polls work in tiles. Encrypted storage opens the shared folder and downloads a file with the right bytes. Mail opens an encrypted message ("Encrypted. Opened on this device."). |

**On disk.** After the vacuum, none of this round's words is left: the list title, its lines, the poll question, the old slug. Nothing is in the main DB or in any chat mailbox, with one exception: the plain push copy of the share in `notify_outbox`, below.

### Found (not fixed)

- **The push outbox still holds the plain question after the move.** ben's share push for "Cupuacu late move 6464?" keeps its title and body for its 24 h TTL. It had been sent already. `items_moved` blanks `notifications` and `ref_uses`, not `notify_outbox`. This is the round 2 item, still open.
- **A narrow Polls tile draws the option buttons one letter per line** ("J / a / b / u …"): with four tiles open, the vote button's label column shrinks to one character. Screenshot `shots/r2b-15-ben-feed-before.png` in the scratchpad. This is a layout problem, not an E2EE one.
- **Lines typed into a list just made from the chat were lost once.** I typed two lines and pressed Escape, and the list stayed empty. Later tries kept everything (typing then clicking away, and typing then Escape, on both people's devices). I couldn't reproduce it; it may have been a click that landed before the list's editor was ready.
