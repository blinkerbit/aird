# End-to-end encryption: the API the parts share

This covers server tables and routes (`aird/next/keys`), the Python calls sections make, the web library (`web/src/lib/e2ee`), the key screens (`web/src/apps/keys`), and what each section must do. It is read together with `docs/e2ee-format.md` (the bytes) and `docs/e2ee-plan.md` (the product).

What builders actually built, and any differences from this file, go in `docs/build-notes/e2ee-builders.md`. Where the two differ, that file is right.

**Flag:** `e2ee`, **off by default** (`aird/next/flags.py`). While it is off:
- every `/api/keys/*` route answers `404 disabled`;
- `GET /api/next/me` reports `e2ee: false`;
- every section behaves exactly as today;
- web code under `lib/e2ee` and `apps/keys` is never loaded.

This lets the build sit in the live checkout safely until it is deployed.

## 1. Server package `aird/next/keys`
Hooks: `routes()`, `ensure_schema(conn)`, `jobs()` and `live_areas()` (topic `keys`), as in `aird/next/__init__.py`. Tables live in the main database, through `aird.plugins.collab.schema.collab_conn()`, like `aird/next/refs`.

### 1.1 Tables
| Table | Columns (all `*_at` are ms) |
|---|---|
| `e2e_accounts` | `username` PK, `state` (`on`), `gen`, `keyring_json`, `rotate_needed` (0/1), `created_at`, `updated_at` |
| `e2e_bundles` | (`username`, `gen`) PK, `bundle_json` (`{bundle, self, prev?}`), `created_at` |
| `e2e_unlocks` | (`username`, `kind`, `id`) PK, `unlock_json`, `created_at` |
| `e2e_devices` | (`username`, `device_id`) PK, `state` (`pending`/`active`/`removed`), `record_json`, `cert_json`, `wrap_json`, `name`, `platform`, `approved_by` (device id or `self:<kind>`), `created_at`, `approved_at`, `last_seen`, `last_ip`, `removed_at` |
| `e2e_device_sessions` | (`session_hash`, `device_id`) PK, `username`. Links sessions to the device that used them; `session_hash` = SHA-256 of the session id, never the id itself. |
| `e2e_log` | `seq` INTEGER PK, `username`, `kind`, `subject`, `body`, `prev`, `hash`, `at` (`docs/e2ee-format.md` §4). Index on (`username`, `seq`). |
| `e2e_spaces` | `space` PK, `kind`, `ref_id`, `state` (`plain`/`e2e`), `epoch`, `rotate_needed`, `created_at`, `updated_at` |
| `e2e_epochs` | (`space`, `epoch`) PK, `record_json` (`{record, sig}`), `created_at` |
| `e2e_wraps` | (`space`, `member`) PK, `epoch`, `gen`, `wrap_json`, `by`, `created_at`. Newest only. |
| `e2e_grants` | (`space`, `member`) PK, `created_at` |
| `e2e_migrations` | (`username`, `section`) PK, `state` (`todo`/`running`/`done`), `progress_json`, `updated_at` |
| `e2e_config` | `key` PK, `value_json`. `require` (bool, default false) and `inactive_days` (int, default 180). |
| `e2e_vault` | (`owner`, `folder_id`) PK, `rev`, `manifest_json`, `updated_at`. The manifest blob (`docs/e2ee-format.md` §7.3). |
| `e2e_vault_shares` | `id` PK (22 random b64u), `owner`, `folder_id`, `objects_json` (object ids, or `*` for the whole folder), `expires_at`, `revoked_at`, `created_at`, `opens` (count; for later limits) |

### 1.2 Who the device is
- The web library and the Android app send **`X-Aird-Device: <deviceId>`** on every `/api/keys/*` request once they have a device id. Other requests don't need it: removing a device revokes its sessions, which cuts it off everywhere.
- On any `/api/keys/*` call, the server:
  - links the session to the device (`e2e_device_sessions`);
  - updates `last_seen` (at most once a minute) and `last_ip`.
- A **removed** device's linked sessions are revoked with `aird.db.sessions.revoke_session_by_id`. Any later request carrying that device id gets `401 device_removed`, and the client then clears its keys.

### 1.3 HTTP routes (JSON; errors are `{error: code}` through `NextJsonHandler`)
**Account**
- `GET /api/keys/me` returns:
  ```
  {state:'off'|'on', gen, keyring?, bundles:[…], unlocks:[…], devices:[…],
   thisDevice?:{id,state}, rotateNeeded, require, migrations:{section:state}}
  ```
  The keyring and unlocks are only ever encrypted. A pending device gets them too, which is how passphrase, kit or passkey unlock works.
- `POST /api/keys/setup` takes `{bundle, keyring, unlocks:[recovery, passkey?|passphrase?], device:{record, cert, wrap}}`.
  - It answers 409 `exists` if the account already exists.
  - It writes the log entries `account`, `unlock-set` (one each) and `device-add`.
  - It sends the "Encryption is on" email.
- `POST /api/keys/unlocks` takes `{unlock}` and adds or replaces a method (for example, adding a passkey later). Log entry `unlock-set`.
- `DELETE /api/keys/unlocks/<kind>/<id>` refuses (409 `last_unlock`) to remove the last method besides `recovery`. Log entry `unlock-remove`.
- `POST /api/keys/rotate` takes `{bundle, keyring, unlocks:[{kind,id,unlock}], devices:[{id,wrap,cert}]}`. It is atomic.
  - Every unlock and every active device must be included, or it answers 422 `incomplete`.
  - It bumps `gen`, clears `rotate_needed`, and marks every space the person is in as `rotate_needed`.
- `POST /api/keys/reset` takes `{confirm:'RESET', bundle, keyring, unlocks, device}` and starts over with a new generation 1.
  - This is for someone who lost everything. Old encrypted data stays unreadable.
  - Log entry `reset`; contacts see a key-change warning.
- `POST /api/keys/kit-email` takes `{blob}`, the locked kit (§2.4).
  - It sends the kit to the person's recovery email (`aird/core/recovery_email.py`, falling back to their mailbox) through `aird/mail/send.py` `send_system`.
  - It returns `{sentTo:'a***@gmail.com'}`.

**Devices**
- `POST /api/keys/devices` takes `{record}` and makes a pending device. It returns `{id}`.
- `GET /api/keys/devices` returns `[{id,state,name,platform,created,approvedAt,approvedBy,lastSeen,place?,this}]`. `place` is a coarse location (country/city) from the IP if a GeoIP lookup exists; otherwise it is left out.
- `POST /api/keys/devices/<id>/approve` takes `{cert, wrap}`. The caller must be an active device of the same person, or the device itself (self-approve after unlocking).
  - The server checks the Ed25519 half of `cert` with `cryptography`.
  - It writes log entry `device-add`.
  - It emails the person ("A new device can open your encrypted things: Chrome on Windows, near Bengaluru") and adds a Notifications entry.
- `PATCH /api/keys/devices/<id>` takes `{name}`.
- `DELETE /api/keys/devices/<id>` marks the device removed, revokes its sessions and deletes its wrap.
  - It writes log entry `device-remove` and sets `rotate_needed` on the account, so the next active device rotates (`docs/e2ee-format.md` §3.1).

**Keys of other people**
- `GET /api/keys/people?u=a&u=b` returns, for each person, `{user, state, bundles:[…], devices:[{record,cert}], log:[…]}`.
  - At most 100 people per call. Sends an ETag.
  - Somebody who hasn't turned encryption on gets `{user, state:'off'}`.

**Spaces**
- `GET /api/keys/spaces/<space>` returns:
  ```
  {space, state, epoch, rotateNeeded, ready, members:[{user,on}], waiting:[users who are off],
   myWrap?:{epoch,gen,wrap}, epochs:[{record,sig}] (newest first, up to 20; ?before=<e> for more)}
  ```
  It answers 403 `not_member` if the caller isn't a member (decided by the space kind's resolver, §1.4).
- `POST /api/keys/spaces/batch` takes `{spaces:[…]}` (≤ 200) and returns the same answers, minus the older epochs.
- `POST /api/keys/spaces/<space>/epochs` takes `{record, sig, wraps:{member: wrap}}`.
  - The caller must be a member, and `record.epoch` must be `epoch + 1`; otherwise it answers 409 `stale_epoch`.
  - There must be a wrap for every current member who is on; otherwise it answers 422 `missing_wraps` with `{missing:[…]}`.
  - Epoch 1 also needs `ready`, unless the space is `self:` or a single-person space; otherwise 409 `not_ready`. For epoch 1 the request sets `state=e2e`.
  - The request may also carry `legacy:{epoch0:{record,sig}}` for chat (`docs/e2ee-format.md` §6.4).
  - It clears `rotate_needed` and any grants that the request fulfils.
- `POST /api/keys/spaces/<space>/wraps` takes `{epoch, wraps:{member: wrap}}` and fills grants at the current epoch. It answers 409 `stale_epoch` if the epoch has moved on.
- `GET /api/keys/grants` returns `{grants:[{space, epoch, members:[…]}], ready:[{space, kind}], rotate:[space…]}`. These are the jobs any device of the caller can do now.

**Migrations**
- `GET /api/keys/migrations` and `PUT /api/keys/migrations/<section>` take `{state, progress}`.

**Admin** (admin role only)
- `GET` and `PUT /api/admin/keys/settings` take `{require, inactiveDays}`.
- `GET /api/admin/keys/people` returns `[{user, state, devices, lastSeen, createdAt}]`. No keys or content.

**Encrypted storage** (in the same package, so builder F has its server half here; see §6 for the full flow)
- `GET /api/keys/vault/<owner>/<folderId>` returns `{rev, manifest}`.
  - The owner can always read it.
  - Anyone else needs to be a member of space `vault:<owner>/<folderId>` or of a shared parent.
- `PUT /api/keys/vault/<owner>/<folderId>` takes `{baseRev, manifest}` and answers 409 `stale_rev` with the current `{rev, manifest}` if `baseRev` is out of date.
- `DELETE /api/keys/vault/<owner>/<folderId>` removes the folder and its objects. It is only allowed once its manifest has no entries.
- Objects are uploaded and downloaded through the **existing** file routes, at the browse path `.aird-vault/<folderId>/<objectId>.e2e` (§6.1).
- `POST /api/keys/vault-shares` takes `{folderId, objects|'*', expiresAt?}` and returns `{id}`. Also `DELETE /api/keys/vault-shares/<id>` and `GET /api/keys/vault-shares`.
- Public, no sign-in:
  - `GET /v/<id>` serves the guest page (the web build's `public/vault` entry);
  - `GET /api/public/vault/<id>` returns `{objects:[{id,size}], manifest?}` (the manifest only when the share is the whole folder);
  - `GET /api/public/vault/<id>/o/<objectId>` returns ciphertext with Range support.
  - All three answer 410 `expired` or `revoked` when the share has ended.

### 1.4 Python API for sections
```python
from aird.next import keys
keys.FLAG                                  # "e2ee"
keys.enabled() -> bool                     # the flag
keys.is_on(conn, username) -> bool         # has this person turned encryption on?
keys.register_space_kind(kind, members, *, public=None)
    # members(conn, ref_id) -> set[str]: who may hold the key now
    # public(conn, ref_id) -> bool: public items never become end-to-end
keys.space_state(conn, space) -> SpaceState
    # .e2e .epoch .ready .waiting .rotate_needed
keys.is_sealed(value) -> bool              # matches the sealed-field pattern
keys.require_sealed(conn, space, values: dict[str, str | None]) -> None
    # raises keys.PlainRejected (HTTP 422 plain_rejected) if the space is e2e
    # and any non-empty value isn't sealed
keys.members_changed(conn, space) -> None
    # call after you change membership: queues grants, deletes removed members'
    # wraps, sets rotate_needed, and updates ready
keys.forget_space(conn, space) -> None     # the item was deleted
keys.sealed_push(payload) -> dict | None   # checks and returns a sealed push object (format §8)
keys.vault_rel(rel) -> bool                # is this browse path inside Encrypted storage?
```
A sweep job (`keys.sweep`, every minute, worker 0) calls `members_changed` for spaces whose membership may have changed without the section calling it (tag and org group changes). It does this the same way `aird/next/tags/groups.py`'s sweep catches up.

### 1.5 Jobs (worker 0)
- `keys.sweep`, every minute: the membership catch-up above.
- `keys.inactive`, daily: removes devices not seen for `inactive_days`.
- `keys.vacuum`, nightly at 03:30 server time: `VACUUM` and `wal_checkpoint(TRUNCATE)` on the databases that had a migration finish since the last run (main DB and per-user chat mailboxes).

### 1.6 What every section's server does
- **Stores and serves sealed strings** unchanged in the existing columns.
- **Calls `require_sealed`** on writes to spaces that are end-to-end.
- **Accepts an optional `push` object** (format §8) beside writes that notify. It stores it in the notification row and puts it in the Web Push payload with the fallback text. It never builds notification text from sealed values.
- **Skips server work on sealed values:** search, mention parsing, `#tag` parsing, `refs.plain_text` and previews. The browser sends what the server would have worked out:
  - `mentions:[users]` for who to notify;
  - `refs:[tokens]` for references used;
  - `tags:[ids]`.
- **Answers the old Android app** (User-Agent `AirdAndroid` without `e2ee/1`): for an end-to-end item, it adds `"e2e":"required-app-update"` and leaves the sealed values in. The app shows "Open in browser".

### 1.7 Admin recovery
The contract is `docs/e2ee-admin-recovery.md`; the code is `aird/next/keys/adminrecovery.py`, `admin_handlers.py` and `recovery_handlers.py`.
- **Deploy setting:** `AIRD_E2EE_ADMIN_RECOVERY` (`1`/`true`/`yes`/`on`). Off: every route below answers `404 not_found` (after the flag's `404 disabled`), `/api/keys/me` has `managed: false` and no `adminRecovery`, and `flags.e2eeManaged` is false. Stored admin locks are kept; only `python -m aird.next.keys.adminrecovery sweep --yes [--db PATH]` removes them (without `--yes` it only prints the count).
- **Table** `e2e_admin_keys` (`id` PK, `record_json`, `sig_json`, `by`, `created_at`, `retired_at`, at most one row with `retired_at IS NULL`); rules in `e2e_config` key `managed`; key-log kind `admin-key`; unlock kind `admin` (`id == kid(pub)`).
- **`GET /api/keys/me`** adds `managed` and, for a managed account while a key exists, `adminRecovery: {key: {record, sig}, has}`. `unlocks` includes the admin lock.

**Admin JSON** (cookie session, admin role):
- `GET /api/admin/keys/recovery` returns `{key: {id, by, created, fingerprint} | null, history: [{id, by, created, retiredAt}], rules, counts: {managed, off, protected, waiting}}`. `history` lists the retired keys, newest first.
- `POST /api/admin/keys/recovery/preview` takes `{domains, people, patterns}` (unsaved) and returns `{total, people: [{user, email?, state, lock}]}`, at most 500 listed.
- `PUT /api/admin/keys/recovery/rules` saves the rules and returns the same as `GET`. Every account holding an admin lock that the new rules don't mark loses it (`unlock-remove`, `rotate_needed = 1`). Audit `e2ee_managed`.
- `GET /api/admin/keys/recovery/people?q=` returns `{total, people}` like the preview, for the saved rules; `q` filters by username or address.
- Rule errors: 422 `bad_pattern` with `{index}`, 422 `too_many`, 422 `malformed` (detail `domains.<i>`). People that match no account are dropped.

**Device-signed** (`KeysHandler`; the caller is an admin, 403 `admin_only`, on one of their own active devices, 403 `forbidden`/`device_required`):
- `POST /api/keys/admin/key` takes `{record, sig}` and returns `{id}`. Errors: 422 `malformed` (`record.by`, `record.gen`, `record.id`, …), 422 `bad_signature`, 409 `not_on`, 409 `exists` (a known id that isn't the current record). Key log `admin-key`; audit `e2ee_admin_key`.
- `GET /api/keys/admin/recover/<user>` returns `{user, gen, keyring, bundles, unlock, pending: [{record}]}` (pending newest first). 404 `no_lock` unless the person is on, managed and holds the lock for the current key. Audit `e2ee_recover_read`.
- `POST /api/keys/admin/recover/<user>/approve` takes `{device, cert, wrap}` and returns `{ok: true}`. It is `devices.approve` with `approved_by = "admin:<caller>"`. Errors: 404 `no_lock`, 404 `not_found`, 409 `not_pending`, 422 `bad_signature`/`wrong_key`/`malformed`. It writes the `device-add` entry and sends the person's normal new-device alert. Audit `e2ee_recover`.

**Changes to the account routes** (deploy setting on):
- `setup`: a managed account with a current key must bring the admin lock for it (422 `admin_unlock_missing`). An unmarked account may not bring one (422 `malformed`, `unlocks.admin`).
- `reset`: 409 `managed` while the account has an admin lock. Otherwise it may bring the current lock, by the same rules as `setup`, but doesn't have to.
- `POST /api/keys/unlocks` of kind `admin`: only for a managed account and the current key (409 `admin_key_stale`). It removes any other admin lock and sets `rotate_needed`.
- `DELETE /api/keys/unlocks/admin/<id>`: 409 `admin_required` while the account is managed.
- Setting off: `admin` unlocks (and `setup` with one) answer 409 `admin_recovery_off`; removing one and `reset` are allowed. `last_unlock` never counts `recovery` or `admin`.

## 2. Web library `web/src/lib/e2ee`
Everything is loaded on demand (`import('@lib/e2ee')`), never from the shell's first chunk. Heavy work runs in a comlink worker (`worker.ts`). The public surface is `web/src/lib/e2ee/index.ts`:

### 2.1 State
```ts
type E2EEState = 'disabled' | 'off' | 'locked' | 'pending' | 'on';
// disabled: flag off. off: not turned on. locked: on, but this device has no keys yet.
// pending: this device is waiting for approval. on: ready.
export const e2ee: { state: ReadonlySignal<E2EEState>; me: ReadonlySignal<MeInfo | null>;
                     deviceId: ReadonlySignal<string | null> };
export function startE2EE(): Promise<void>;
// Called once after sign-in by the shell's later hook. Reads /api/keys/me, opens
// this device's keys, starts the grants worker, and sets the X-Aird-Device header
// on the shared http client.
```

### 2.2 Setup, unlock, devices
```ts
export function setUp(opts: { passphrase?: string; passkey?: boolean }): Promise<{ words: string[] }>;
// Makes the AMK, keyring, gen 1, this device, the recovery kit (words) and the
// chosen unlock methods, then POST /api/keys/setup. Words are shown once.
export function confirmKitWord(words: string[], index: number, answer: string): boolean;
export function kitBlob(words: string[], code: string): Promise<string>; // locked kit for email (§2.4)
export function unlockWithPassphrase(p: string): Promise<void>;          // pending → on (self-approve)
export function unlockWithPasskey(): Promise<void>;
export function unlockWithKit(wordsOrText: string): Promise<void>;
export function requestApproval(): Promise<{ qr: string; words: string[] }>; // pending device shows these
export function findPending(input: { qr?: string; words?: string[] }): Promise<PendingDevice | null>;
export function approve(device: PendingDevice): Promise<void>;
export function removeDevice(id: string): Promise<void>; // then rotates in the background
export function addPasskey(): Promise<void>;
export function setPassphrase(p: string): Promise<void>;
export function rotateNow(): Promise<void>;
export function resetAccount(): Promise<{ words: string[] }>;
export function signOutClear(): Promise<void>;           // the shell's sign-out calls this
export function passkeyPrfSupported(): Promise<boolean>;
export function safetyNumber(user: string): Promise<{ digits: string; qr: string; changed: boolean }>;
```

### 2.3 Spaces and sealing
```ts
export function space(id: string): SpaceHandle;
interface SpaceHandle {
  readonly id: string;
  readonly status: ReadonlySignal<SpaceStatus>;
  // {e2e, ready, waiting: string[], epoch, error?: 'no_key'|'not_member'|'key_change'}
  refresh(): Promise<void>;
  ensure(): Promise<boolean>;           // make epoch 1 when ready; true if e2e now
  seal(field: string, text: string): Promise<string>;       // newest epoch; rotates first if needed
  open(field: string, sealed: string): Promise<string>;     // any epoch (follows prevCt)
  sealJSON(field: string, v: unknown): Promise<string>;
  openJSON<T>(field: string, s: string): Promise<T>;
  sealPush(n: { title: string; body: string; url?: string }): Promise<SealedPush>;
  fileKey(epoch?: number): Promise<CryptoKey>;              // container key for attachments
  callKey(room: string): Promise<Uint8Array>;
}
export function isSealed(v: unknown): v is string;
export function openSafe(space: SpaceHandle, field: string, v: string | null | undefined): Promise<string>;
// openSafe gives v back unchanged if it isn't sealed (plain spaces, old rows)
// and '🔒' if it can't be opened.
```
A grants worker runs while the app is open. It polls `GET /api/keys/grants` every 60 seconds and on every `keys` live event. It fills grants, makes epochs for spaces that are ready, and rotates spaces that need it.

### 2.4 Files
```ts
export const SEG = 65536;
export function encryptFile(src: Blob, containerKey: CryptoKey): { header: Promise<Uint8Array>; size: number;
  slice(start: number, end: number): Promise<Uint8Array>; fileKey: Promise<CryptoKey> };
// slice() gives ciphertext bytes [start, end) for the ranged uploader
export function decryptRange(fetchCipher: (a: number, b: number) => Promise<Uint8Array>, size: number,
  containerKey: CryptoKey, a: number, b: number): Promise<Uint8Array>;
export function decryptBlob(cipher: Blob, containerKey: CryptoKey, type?: string): Promise<Blob>;
export function plainSize(cipherSize: number): number;
export function makeThumb(file: Blob): Promise<Blob | null>;                  // ≤ 320 px
export function cleanPhoto(file: Blob, longSide: number): Promise<Blob>;     // upright, no metadata, WebP/JPEG
```

### 2.5 Search (on the device)
```ts
export const search: {
  put(doc: { id: string; space: string; kind: string; title?: string; text: string; at: number; url: string }): Promise<void>;
  remove(id: string): Promise<void>;
  removeSpace(space: string): Promise<void>;
  query(q: string, opts?: { kinds?: string[]; limit?: number }): Promise<SearchHit[]>;
  clear(): Promise<void>;
};
```
The index lives in IndexedDB:
- Tokens are lower-cased, accent-folded words and prefixes of 2–10 characters.
- Each is stored as `HMAC-SHA-256(searchKey, token)[0..12]`.
- Documents are AES-GCM sealed under the device's `searchKey`, a non-extractable key made on first use and kept in the `device` store.
- Results are ranked by matched tokens, then recency.

Sections feed it as they load or change data. The app-wide search (`web/src/apps/search`) merges `search.query` results with the server's.

### 2.6 Push and the service worker
- `aird/static/js/sw.js` learns to open `payload.e2e` (format §8). It reads the `spaceKeys` store of IndexedDB `aird-e2ee`, looks up the push key, opens the sealed text, and falls back to `payload.title`/`payload.body`.
- It also serves `/__e2ee/<token>` streams (§6.3).

## 3. Key screens `web/src/apps/keys` (builder C)
- **Profile → Security**, in a new card "End-to-end encryption" in `web/src/apps/profile/pages/security.tsx` (owned by builder C for this change):
  - shows the state;
  - "Turn on" opens the guide;
  - once on: Devices, Unlock methods (passkey, passphrase), Recovery kit (make a new one, which rotates the `recovery` unlock), Safety numbers, "What the server can still see".
- **The guide** (`/keys/setup`), full-screen, five steps: why → unlock method → recovery kit (show the words; download PDF / print / email locked) → confirm a word → done.
  - The email option shows a 10-character code on screen, which the person writes down.
- **Approve this device** (`/keys/approve`) is shown automatically when the state is `pending`.
  - It shows a QR code and the six words, the options "Use my passkey", "Use my passphrase" and "Use my recovery kit", and "Ask the admin? They can't help, here's why".
- **Approve a new device**: Devices → "Approve a device" scans a QR code (`BarcodeDetector`, or `jsqr` on a camera frame) or takes six words, then shows the device's name and confirms.
- **Banners and badges** (kit components in `web/src/kit/e2ee/`, owned by C):
  - `<E2EEBadge status=…/>`: "🔒 End-to-end", "Not end-to-end yet: waiting for Ana, Ben", "Public: not end-to-end".
  - `<E2EEBanner/>`: the gentle "Turn on end-to-end encryption" banner, dismissable for 14 days.
  - `<LockedNotice/>`: "This needs your keys", with a button to approve.
  - `<KeyChangeWarning user/>`.
- **Admin → Security** (`web/src/apps/admin`): the Require switch, inactive-device days, and the people list.
- **Recovery kit PDF**: made in the browser with a small built-in PDF writer (text and a QR code drawn as rectangles), with no new dependency.

## 4. Old Android app and the coming app
- The coming app sends User-Agent `AirdAndroid/<v> e2ee/1` and uses the same routes.
- Without `e2ee/1`, end-to-end items carry `"e2e":"required-app-update"`.
- The brief is `docs/e2ee-android.md` (builder J).

## 5. Sections (filled in by each wave-2 builder: spaces, sealed fields, what moved to the device)
| Section | Space | Builder |
|---|---|---|
| Chat (incl. Secure Chat, attachments, reactions, titles, cards in chat) | `chat:<cid>` | D |
| Lists, polls (incl. op log, activity, reminders, list events) | `list:<id>`, `poll:<id>` | E |
| Encrypted storage | `vault:<owner>/<folderId>`, `self:<user>` | F |
| Notifications, references, tags, blinks, meetings | `blink:<id>`, `meet:<id>`, `self:<user>` | G |
| Calls (LiveKit end-to-end) | from `chat:` / `meet:` | H |
| Mail "Encrypt my stored mail" | — (OpenPGP key wrapped in `self:<user>`) | I |

## 6. Encrypted storage flow (builder F)
- **§6.1 Paths.** `.aird-vault` is a meta prefix in `aird/core/user_storage.py`, so `.aird-vault/...` maps into the owner's home, beside `data/`.
  - Only `<folderId>/<objectId>.e2e` and `<folderId>/` are allowed below it. Anything else is refused.
  - The server guard (`keys.vault_rel`) makes every content-reading feature refuse or skip these paths. The list is in `docs/e2ee-plan.md` §6.
- **§6.2 Upload and download.** These use the existing ranged upload and `/files/<p>?download=1` with Range, with the ciphertext made by `encryptFile` and read with `decryptRange`.
- **§6.3 Streaming.**
  - The page registers a stream with the service worker over `postMessage`: `{token, url, size, key (a non-extractable CryptoKey), type}`.
  - The worker serves `/__e2ee/<token>` with Range, by fetching and decrypting segments.
  - The worker may be stopped. If a token is unknown, it asks the open pages again over `clients.matchAll`.
- **§6.4 Guest links.** `public/vault` is a small signed-out page that reads the key from `location.hash`.

## 7. Errors the client shows
| Code | Meaning | Words |
|---|---|---|
| `no_key` | This device has no key for the space yet | "Waiting for keys from someone here" |
| `not_member` | | "You're not in this anymore" |
| `key_change` | | "Asha's keys changed. Check the safety number." |
| `plain_rejected` | A client tried a plain write to an end-to-end space | "Update Aird to keep editing this" |
| `device_removed` | | "This device was removed. Sign in again." |
| `required-app-update` | | "Open in your browser to see this" |
