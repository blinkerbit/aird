# E2EE built: builder F, 🔒 Encrypted storage in Files

Everything here only happens while the `e2ee` flag is on. With it off,
`.aird-vault` is an ordinary name and Files, the server and the transfer
engine behave exactly as before (the tests check this both ways).

Plan: `docs/e2ee-plan.md` §6. Format: `docs/e2ee-format.md` §7. Routes of
builder A: `docs/e2ee-api.md` §1.3, as built in `docs/build-notes/e2ee-built-A.md`.

## 1. Server guard

Storage: `<home>/.aird-vault/<folderId>/<objectId>.e2e`, beside `data/`
(`aird/core/user_storage.py`, `USER_VAULT_DIRNAME`, a reserved home name).
In the browse paths it is `.aird-vault/…`, mapped like the other meta folders
only while the flag is on. `folderId` is `root` or 22 b64u characters;
`objectId.e2e` is 22 b64u characters plus `.e2e`.

Codes (body `{error, detail, feature?, e2e?}`, `vault_refused_body`):

| code | when | status |
|---|---|---|
| `vault_refused` | a feature that needs the content (raw view, zip, edit, thumbnails, refs, share, copy, super search, stream socket, mail attach, bulk actions other than delete) | 403 |
| `vault_path` | a path or name the vault doesn't keep (mkdir of a non-id, rename to a plain name, move across the boundary, upload of a non-`.e2e` name, a page for a non-object) | 400 (404 when the folder dir is missing on upload) |
| `vault_client` | aird-cli (`User-Agent: aird-cli…`) and the Android app without `e2ee/1` in its UA, on any vault path; adds `e2e: "required-app-update"` | 403 |

Where (all behind `is_vault_rel`, which checks the path first and the flag
only for paths that start with `.aird-vault`):

- `aird/handlers/base_handler.py` `resolve_handler_rel`: vault paths resolve
  only for handlers that set `vault_paths = True` (and only for the shapes
  `top`/`folder`/`object`, and not for refused clients); `@owner/.aird-vault`
  never resolves (others' vaults go through A's member routes).
  Opted in: `MainHandler` (listing, Range download), `FileListAPIHandler`,
  `CreateFolderHandler`, `DeleteHandler`, `RenameHandler`, `MoveHandler`.
  Every other handler (mail attach, transfer socket download, chat sources
  that use it, …) gets "not found" for vault paths.
- `file_op_handlers.py`: upload (`.e2e` names only, into an existing
  folder dir, no extension policy; quota counts the ciphertext as it is the
  file's size), mkdir (only `.aird-vault/<folderId>`), rename and move
  (object to object in the vault), delete (objects only: folder dirs go
  with A's folder DELETE), copy
  refused, bulk (delete only), zip and edit refused.
- `view_handlers.py`: no compression on vault downloads (Range stays exact),
  the shell page for `/files/.aird-vault/…` (the web app's route), raw and
  page views refused, old clients refused.
- `api_handlers.py`: file stream socket closes with 1008 `vault_refused`;
  super search prunes `.aird-vault`; file list refuses old clients.
- `share_handlers.py`: vault paths can't be shared, added to a share, or
  served through one (also skipped inside shared folder walks).
- `ranged_upload_handlers.py`, `bulk_handlers.py`: old clients refused on
  vault upload dirs; bulk tickets refuse vault dirs.
- `aird/next/files/thumbs.py`, `refs.py`: `ApiError(403, vault_refused)`.
- `aird/network_share_manager.py`: WebDAV/SMB shares can't be started on a
  folder that holds Encrypted storage (`holds_encrypted_storage`).

Checked and unchanged: Files hooks only tag "large" (`.e2e` has no kind);
OneDrive reads only `data/` and `.aird/`; mail attach and transfer-socket
download are denied by `resolve_handler_rel`; transfer-socket upload goes
through the same upload validation.

## 2. Web: the Encrypted storage area

Route: `/files/.aird-vault/:rest*` in `web/src/apps/files/manifest.ts` (its
pattern scores above `/files/:path*`) loads `vault/VaultRoute.tsx`. With the
flag off it renders the ordinary `FilesScreen` for that path.

Paths: `/files/.aird-vault` (own root), `/files/.aird-vault/<folder>`,
`/files/.aird-vault/<folder>/<object>` (the viewer), and for a folder shared
by someone `/files/.aird-vault/@<owner>/<folder>[/<object>]`.

Files under `web/src/apps/files/vault/`:

| file | what |
|---|---|
| `model.ts` | manifest types, seal/open (`aad = L('manifest|'+owner+'|'+folder)`), checks, changes (`addEntry`, `renameEntry`, `replaceObject`, unique names), paths |
| `data.ts` | A's vault routes through `keysRequest`; folder keys (root key sealed as `vault:root:key` in `self:<user>`, subfolder keys in parent entries, `fk` for members); `changeFolder` re-reads, re-applies and retries on `stale_rev` (6 tries); `makeFolder`, `deleteFolderTree` |
| `ops.ts` | upload (per-slice `encryptFile` through the kept engine), thumbnail sidecars, text index, read/download, rename, delete, text save, Move in, Move out |
| `text.ts` | text extraction for search (text files; PDFs through pdf.js, 200 pages / 1 MB of text) |
| `zip.ts` | folder zip on the device: fflate `Zip` + `ZipPassThrough` (stored), 1 MiB decrypted parts, saved through the transfer list |
| `share.ts` | members (share, re-key on removal) and guest links (link format v1) |
| `stream.ts` | the page side of the SW stream (tokens, re-registering lost tokens, blob fallback) |
| `VaultScreen.tsx` | the area: locked/off states, crumbs, the notice, toolbar (Upload, New folder, More: zip, guest link), name filter + content search, rows with thumbnails and menus, "Shared with you", drop to upload, the transfer panel |
| `VaultViewer.tsx` | images, PDFs (canvas pages, 60 at most), text, video/audio through the SW stream; text editor for own files |
| `ShareDialog.tsx` | Aird people (add, remove, waiting) and guest links (whole folder or chosen files, expiry, optional password, list, turn off) |
| `flows.ts` | Move in / Move out with their questions |
| `Door.tsx` | the entry at the top of Files (only with the flag) |

Also: `Browser.tsx` shows the door at the top level of Files; `actions.ts`
has "Move to Encrypted storage" (`files.vault-in`, own plain files the person
may delete, flag on only); styles at the end of `files.css` (layer `files`);
strings `vault.*` and `action.vaultIn` in `files/i18n/en.json`.

The screen says plainly: "WebDAV and aird-cli can't open Encrypted storage",
and that previews, search and zips happen in the browser.

### Transfers

- `aird/static/js/file-transfer-http.js`: `options.cipher` (an object with
  `size` and async `slice(start, end)`) is sent instead of a File: small in
  one POST, large as a ranged session with parts of at most 8 MiB and 4
  lanes, resumed by the same session within the page (same slices: the
  encryption is deterministic per object). `options.decipher {url,
  plainSize, segment, filename, read}` downloads ranged in whole segments
  and calls `read(start, end, fetchCipher)` per part (no HEAD, no native
  download). `options.displayName` names the transfer.
- `web/src/lib/legacy/transfers/engine.ts`: `uploadEncrypted` and
  `downloadDecrypted` (both never reject; tracked in the transfer list under
  the file's real name; `keep` returns the blob instead of saving it).

## 3. Service-worker streams

`aird/static/js/sw-e2ee-stream.js`, loaded by one line in `sw.js`
(`try { globalThis.importScripts('/static/js/sw-e2ee-stream.js'); } catch {}`)
and asked first in `fetch` (`if (globalThis.airdE2EEStream?.(event, url)) return;`).

Messages (`type: 'aird-e2ee-stream'`):

- page → worker `{op:'register', token, url, size, plainSize, mime, segment, header, key}`
  (`key`: a non-extractable decrypt-only CryptoKey; the worker checks
  `size = 96 + plainSize + 16·max(1, ceil(plainSize/segment))`);
- page → worker `{op:'forget', token}`;
- worker → pages `{op:'lookup', token}` when asked for a token it lost
  (worker restarted); the page that opened it registers it again; the worker
  waits 3 s, then 404.

`GET /__e2ee/<token>` answers 206 with `Content-Range`, 200 without Range,
416 out of range, HEAD, 405 for other methods; it fetches ciphertext in Range
parts of 16 segments and ends the stream with an error on a segment that
doesn't open (never wrong bytes). At most 64 tokens. Without a controlling
worker the viewer decrypts the file whole into a blob URL.

## 4. Guest page `web/src/public/vault`

`/v/<shareId>#…` renders `#app[data-share]` (builder A). Signed out; the key
comes from `location.hash` and never reaches the server. Lists the files,
downloads them decrypted, previews pictures, PDFs, text, video and audio up
to 300 MB (decrypted whole), shows "turned off" / "ended" (410), and "stale"
for a whole-folder link to a folder re-keyed since. Subfolders are left out
with a note. Argon2 for password links runs on the main thread, loaded only
when needed.

### Link format v1

```
https://<host>/v/<id>#k=<b64u key>&n=<b64u(iv12 ‖ ct)>
https://<host>/v/<id>#p=<b64u salt16>.<b64u sealed key48>.<b64u iv12>&n=<…>
n:  aead(key, iv, JSON note, L('vault-link|' + id))
p:  aead(Argon2id(NFKC password, salt, ARGON2_PARAMS), iv, key, L('vault-link-pw|' + id))
note = {v:1, owner, folder, name}                      whole folder: key = the folder key
     | {v:1, owner, folder, name, files:[{id, name, type, size, key, thumb?:{id, key}}]}
                                                       chosen files (≤ 50): key = a new link key,
                                                       each file's own key (raw, b64u) in the note
```

The server keeps only `{folderId, objects | '*', expiresAt}` and the turned-off
time (A's `vault-shares` routes).

## 5. Deviations

- **Container key.** Files are encrypted with the folder key as the
  container key (format §7.1's `wrapped key` under the folder key), not
  `sub(K_e, "file")`; a re-keyed folder keeps older keys in `keys:[{epoch,
  key}]` and file entries name theirs with `kg`.
- **`fk` on the box.** Members open a shared folder through `fk` =
  `space('vault:<owner>/<folder>').seal('vault:key', b64u(FK))`, stored on the
  manifest box (`{v, iv, ct, fk}`), not in the manifest.
- **Re-key** on member removal: new key; the parent entry gets `{key: new,
  prev: old}` first, then the folder is rewritten (gen + 1, old key into
  `keys`), then `prev` is dropped. Subfolders of a re-keyed folder are not
  re-keyed (the server still checks membership for every read).
- **Guest whole-folder links stop working after a re-key** (the link carries
  the old key; the guest page says so). Chosen-files links keep working.
- **No moving between vault folders** (a file's key is wrapped by its
  folder's key; it would need re-encrypting). Rename works.
- **Resume** works within the page session only (the same `encryptFile`).
- **Zip** is made in memory and has no zip64: folders over 2 GB are refused with a message.
- **Shared with you** lists A's `GET /api/keys/vault-shared` (direct
  memberships, newest first). Each row's name is opened lazily as the row
  scrolls into view (one `GET /api/keys/vault/<owner>/<folder>` per rev),
  cached in memory only (the names are encrypted, so never stored in clear).
- `sw.js` uses `globalThis.importScripts` (for the linter).

## 6. Tests

- `tests/next/files/test_vault_guard.py` (51 tests, 77 cases): path rules,
  flag off, resolve opt-in, uploads, every route handler, compression, pages,
  shell eligibility, raw, thumbs, refs, shares, super search, stream socket,
  file list, bulk tickets, WebDAV/SMB, tags.
- `web/src/apps/files/vault/vault.test.ts`: paths, names, seal/open bound to
  owner and folder, manifest checks, root made once, conflict merge and
  retry, subfolder keys, re-key on removal, zips (round trip, tamper).
- `web/src/apps/files/vault/stream.test.ts`: the SW stream (Range, lookup
  after a restart, size check, tamper).
- `web/src/lib/legacy/transfers/encrypted.test.ts`: the real kept engine:
  small and ranged encrypted uploads, segment-aligned decrypted downloads,
  empty file, tamper.
- `web/src/public/vault/*.test.ts(x)`: the guest page.
- `web/tests/vault-link.test.ts`: both ends of the link format.

Last runs (2026-12-20): pytest guard file 77 passed; vitest
`src/apps/files src/public/vault` 135 passed; `src/apps/files/vault
src/lib/legacy/transfers tests/vault-link.test.ts` 43 passed (the stream
test once timed out under a load average near 100, then passed on its own).
Byte comparisons in these tests use digests or plain loops: `toEqual` on
large typed arrays runs for minutes without yielding.
`npm run web:check` (once): gen-web, `tsc -p web` and `tsc -p e2e` passed;
`eslint web e2e` found one error, in this builder's `stream.test.ts`, fixed
after (the file then linted clean); the ownership check passes on its own.
The full vitest stage didn't run inside web:check (the run hit its 40 min
limit on the loaded machine); the vitest paths above were run separately.

## 7. Requests

- **Edge / Authentik:** let `/v/*` and `/api/public/vault/*` through without
  sign-in (the guest page and its API must work signed out, like the other
  public pages). Without this, guest links open the sign-in page.
- Done in wave 3 (§9): A's `vault-shared` route is used; the refs, chat,
  mail, zip, listing, assets and i18n requests were made as guard-only edits.
- **Android:** send `e2ee/1` in the User-Agent once the app can open the
  vault; until then it gets `vault_client` with `e2e: "required-app-update"`.

## 8. Risks

- Not tried against the live server or in a real browser: the guard, the
  routes and the screens are tested with fakes only.
- Big uploads keep a whole 8 MiB part encrypted in memory per lane (4 lanes).
- PDF text extraction runs on the main thread for each uploaded PDF.
- Move in reads each plain file whole into the page before encrypting it
  (fine for documents; very large files would be better uploaded again).
- Ciphertext reads use the engine's `http.get` with `Range`; a server that
  ignores Range would send the whole object for every part (it is sliced,
  so still correct, only slow).
- Thumbnails come from `lib.makeThumb` (images only for now).

## 9. Wave 3 (integration round)

Guard-only edits in other owners' files, as the lead asked (each small):

| where | change |
|---|---|
| `aird/next/refs/shares.py` | `create` refuses a file ref to a vault path with 403 `vault_refused`; `owner_file` returns None for vault paths (so refs resolve them as gone) |
| `aird/plugins/chat/handlers.py` `_chat_attachment_from_source_path` | vault `source_path` → 403 `vault_refused` before any join (single-user mode joined it straight under ROOT) |
| `aird/core/zip_download.py` `_skip_sensitive` | folder walks skip `.aird-vault` (flag on) |
| `aird/utils/util.py` `get_files_in_directory` | hides `.aird-vault` (flag on) |
| `aird/next/mail/files.py` `AttachHandler` | vault path → `ApiError(403, "vault_refused", extra={"feature": "attach"})` before the rate check |
| `aird/assets.py` `_SKIP` | `js/sw-e2ee-push.js` and `js/sw-e2ee-stream.js` join `js/sw.js`: out of the asset index and import map; `sw.js` loads them by plain URL, which `NoCacheStaticFileHandler` serves `no-cache, no-store, must-revalidate` (no `?v`), so a worker update always gets the current copy |
| `web/src/lib/i18n/index.ts` | `public-*` namespaces are lazy in the app (never in the default load); `public-share` stays, because the share section shows its guest P2P screen in the app. New `lazySpaces()`; `web/tests/setup.ts` loads all lazy ones for tests. Guest pages name their spaces, as before. The `public-vault` catalog was already generated by `scripts/gen-web.mjs` |
| `web/src/apps/chat/e2ee/save.ts` + one line in `ui/MessageBubble.tsx` + 4 strings in `chat/i18n/en.json` | Save to Files on an end-to-end message first offers "Save to Encrypted storage" (`saveEncrypted`); "Plain copy…" goes on to the existing plain-copy question |

Files' new shared action **`files.vault-save`** (in `apps/files/actions.ts`):
the selection is `files.path` refs whose `url` is a `blob:` URL and whose
`title` is the file name (bytes another section opened on this device). With
the flag on and keys on this device, the bytes are read through the engine,
encrypted and saved into the top folder of Encrypted storage, with a toast
that offers Open. Other sections call it with `ensureAction('files.vault-save')`
and `runAction(def, {...actionContext.value, selection})`, then revoke their
blob URLs.

"Shared with you" now uses `GET /api/keys/vault-shared` (see §5).

Tests: `tests/next/files/test_vault_guard.py` now 85 (refs, chat, zip,
listing, mail attach, assets, each with the flag off as before);
`web/src/apps/files/vault/save.test.ts` (the action), `vault.test.ts`
("shared with me", names once per rev), `web/src/apps/chat/e2ee/save.test.ts`
(the offer), `web/tests/lib/i18n.test.ts` (guest namespaces stay out of the app).
Runs: pytest guard file 85 passed; related suites (refs, util, zip,
mail files, chat plugin/refs/upload, wheel assets) 548 passed, 3 failed
(below); vitest `src/apps/files src/apps/chat/e2ee tests/lib/i18n.test.ts`
146 passed; `tsc -p web` clean; eslint on the touched files clean.
Not run: the full web:check (as asked).

Slip, put right: at 17:32 UTC a `npx prettier --write` (no prettier config
in the repo, so defaults) reformatted all of `chat/ui/MessageBubble.tsx`.
At about 17:37 it was rebuilt from the 12-19 scratch copy plus every later
edit from the transcripts, checked (formatting the rebuilt copy gives the
reformatted file byte for byte), and written back. It is as before plus the
one Save to Files line.

Found while testing, not mine: `tests/next/mail/test_files.py::test_save_to_files_goes_through_quota_and_audit`
fails with `Quota.reserve_bytes() got an unexpected keyword argument 'enforce'`
(the quota work in progress).


## 10. Wave 4 (after staging): search catches up on every device

The gap (staging, "Search on another device"): a file's name and words went
into the search index of the device that uploaded it only, so content
search in Encrypted storage on ana's third device found nothing uploaded on
her first. Now every device fills its own index.

### How

One document per file, as before: kind `vault`, id
`vault:<owner>/<folder>/<object>`, space `vault:<owner>/<folder>`, title =
the file's name, url `/files/.aird-vault[/@owner]/<folder>/<object>`. The
text is the name alone while the words weren't read on this device, and
`name + "\n" + words` once they were (an empty text file gives `name + "\n"`).
`feed.ts` reads a document back to tell which.

- **Upload** (`ops.ts`): as before, through `feed.putDoc`.
- **Open or preview** (`VaultViewer.tsx`, `useDecrypted`): 1.5 s after a text
  file or PDF is decrypted for viewing or editing, its words go in, unless
  its document already has words under the same name (`feed.feedOnView`;
  PDFs up to 30 MB as on upload, text files their first megabyte).
- **Folder shown** (`VaultScreen.tsx`, `FolderList`): on each rev, names go in
  for files missing from the index, renamed files take their new name and
  keep their words, and documents of files no longer in the folder leave
  (`feed.syncNames`; reads no file).
- **Background walk** (`catchup.ts`, `walkVault`):
  - Walks the person's own folders from the root down, then "Shared with
    you" (`GET /api/keys/vault-shared`) and their subfolders.
  - Every file goes in by name. Text files give their first megabyte and
    PDFs their text layer (`text.ts`, closed through `loadingTask.destroy()`),
    decrypted here with `decryptRange` over ranged reads (`cipherFetcher`).
    Caps: a file is read only if what is read of it is at most 5 MB
    (`FILE_CAP`; PDFs whole, so PDFs over 5 MB are names only). At most
    100 MB per page load (`PAGE_CAP`, shared by the walks of one page).
  - One file at a time. It waits for the tab to be visible and for an idle
    moment (`requestIdleCallback`) before each folder and each file read, and
    pauses 1.5 s after each file read and 0.4 s after each folder. A hidden
    tab looks again every 5 s and asks nothing of the server meanwhile.
  - Renames and deletes made elsewhere: a folder whose rev changed is walked
    again. Renamed files keep their words without being read again. Gone
    files' documents are dropped. A folder that answers `not_found`,
    `not_member`, `forbidden` or `no_key` leaves search (`removeSpace`).
    After a walk that read every folder, folders it no longer reached also
    leave (deleted, or no longer shared). After a passing failure (network)
    nothing is dropped.
  - Progress is remembered per device: `{v, user, folders: {"owner/folder":
    {rev, more?, tries?}}}`. An unchanged folder is skipped. `more` marks a
    folder with words still to read (budget spent, or a read failed; reads
    that fail in 3 walks in a row are left until the file is opened). The
    progress is sealed in the index's own store (below), so it goes with the
    index: after a sign-out or a removed device everything is walked again.
  - When it runs: `startVaultCatchUp()` (once per page, `e2ee` flag on only)
    waits 20 s, then for this device's keys to be `on`. It walks, and walks
    again every 30 minutes while the page stays open. It stops as soon as the
    keys aren't on, and walks again when they are back.
- **Same-device fixes found on the way:**
  - Rename used to drop the words of a file whose words were read (the
    document was put again with its name only), or, for files with
    `text: true`, kept the old name. Now `renameItem` uses `feed.retitle`.
  - Writes to one document are taken in turn (`feed.ts` `inTurn`). Before,
    an upload putting a file's words and the folder list putting names at
    the same moment could leave the name only.

### Files

- `web/src/apps/files/vault/feed.ts` (new): the document format, `putDoc`,
  `nameDoc`, `retitle`, `feedOnView`, `dropGone`, `syncNames`.
- `web/src/apps/files/vault/catchup.ts` (new): the walk, its caps, its
  progress, `startVaultCatchUp` / `stopVaultCatchUp`.
- `web/src/apps/files/vault/AlwaysOn.tsx` (new): starts the walk on every
  page, 15 s after the first screen (only with the flag; loads `catchup`
  lazily).
- `web/src/apps/files/vault/ops.ts`: uploads, edits and renames go through
  `feed`.
- `web/src/apps/files/vault/VaultViewer.tsx`: feed on view.
- `web/src/apps/files/vault/VaultScreen.tsx`: starts the walk, and syncs the
  names of the folder shown.
- `web/src/lib/e2ee/search/vault.ts` (new, vault-only; `index.ts` untouched):
  - `vaultDoc(id)` and `vaultDocsIn(space)` read documents back.
  - `readVaultWalk` and `writeVaultWalk` keep the walk's progress as an
    entry with no tokens, its own name (`meta|vault-walk`) and AAD
    (`search-vault-walk`): no query finds or opens it, `clear()` and
    `wipeStore()` take it.
  - It re-derives `index.ts`'s names (`doc|`, `space|`, 16 bytes) and AAD
    (`search-doc`) from the keys in the store. `vault.test.ts` checks that
    it reads what `index.ts` puts.

### Request (outside this brief's files)

`web/src/apps/files/manifest.ts` needs one line so the walk starts on every
page, not only once Encrypted storage is opened:

```ts
  alwaysOn: () => import('./vault/AlwaysOn'),
```

Until then, the walk starts when the person opens Encrypted storage on a
device. It then keeps going in the background for the rest of that page
load.

Also suggested (search section's file, not mine):
`apps/search/data/device.ts` `KINDS` has no `vault` entry, so vault hits in
global search show under "Other" with a lock icon.

### Tests

- `web/src/apps/files/vault/catchup.test.ts` (20). Fake vault API and key
  spaces; real crypto and the real index (fake-indexeddb); pdf.js mocked.
  - Names and words (text, PDF, picture by name only, subfolders).
  - Remembered per device (second walk reads nothing; a new file is read
    next time); starts over after the index is wiped; resumes after being
    stopped, without reading a file twice.
  - Caps: 5 MB / 100 MB; a PDF over the cap is name only and not tried
    again; a text file gives its first MB (ranges checked); the page budget
    stops reading, names still go in, and the next page load goes on.
  - Hidden tab: nothing asked of the server while hidden; waits between
    files; stops when told.
  - Shared folders: walked with their subfolders, found under `@owner`,
    dropped once no longer shared; renames and deletes in a shared folder.
  - Changes elsewhere: rename keeps words unread, delete drops, a deleted
    folder leaves; a passing failure drops nothing.
  - On view: once, pictures nothing, PDFs their text layer; upload and
    folder list at the same moment keep the words (fails without `inTurn`);
    rename here keeps the words (fails on the old `renameItem`).
  - On this page: flag only, once; waits for keys `on`, stops when they go,
    walks again when they're back.
- `web/src/apps/files/vault/viewer.test.tsx` (1): the viewer feeds what it
  opened.
- `web/src/apps/files/vault/always.test.tsx` (2): starts after 15 s with the
  flag, stops on unmount, nothing with the flag off.
- `web/src/lib/e2ee/search/vault.test.ts` (2): reads back what `index.ts`
  put, by id and by space; the walk progress is sealed, has no tokens,
  survives `removeSpace` and goes with `clear()`.

Runs (2026-12-20): vitest `src/apps/files/vault src/lib/e2ee/search` 67
passed (9 files). eslint on the changed files is clean. `tsc -p web` is
clean for these files. Its only errors are in other people's work in
progress (`apps/polls/e2ee.test.tsx`, `apps/polls/e2ee/migrate.ts`).

Staging (copied file by file, `node scripts/build-web.mjs` in the staging
copy; profiles `ana1` and `ana3` from the tester's run, one browser at a
time; script and screenshots in `scratchpad/N-stage/`):

- On ana1, uploaded `N-trip-notes.txt` ("pomelo7341") and `N-report.pdf`
  ("guava7341"). Searching on ana1 finds them at once.
- On ana3, opened Encrypted storage. 33–37 s later (the 20 s wait, then
  the walk), content search found `pomelo7341` (the new text file),
  `guava7341` (the new PDF) and `sapodilla4949` (`sapodilla-notes.txt`,
  uploaded on ana1 in the tester's run, which ana3 couldn't find before).
- A second page load on ana3 found `pomelo7341` at once. Its walk read no
  file: the only object request in 60 s was a thumbnail, with no Range.

### Left

- Without the manifest line above, a device catches up only after
  Encrypted storage is opened on it.
- PDF text extraction runs on the main thread (5 MB PDFs at most in the
  walk, one at a time, at idle moments).
- Two tabs of the same device can still race on one document. The next
  walk puts it right.
- A page left open for days reads at most 100 MB of words in total. The
  next page load goes on.
- Folder names aren't in the index, only file names.
- Not tried on staging: a rename or delete on one device seen on another,
  and shared folders. The unit tests cover both.
- Seen on staging, not mine: the Encrypted storage search box shows two
  clear buttons in Chromium (the kit's and the native `type="search"` one).
