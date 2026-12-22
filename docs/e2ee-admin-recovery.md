# Admin recovery for managed accounts: the contract

**Plan:** `docs/e2ee-admin-recovery-plan.md`, approved 2026-12-21.

**Builders:**
- **A:** server.
- **B:** web crypto.
- **C:** the Admin section, the wording and the Android brief.

Each builder edits only its own files (§6). Where this file and the code disagree, fix one of them.

There is **one recovery key per server**, held by its admin as an offline kit. The admin marks some accounts as **managed**. The person's own device adds an admin lock to each managed account. With the kit, the admin can approve a new device for a managed account. Unmarked accounts are untouched.

## 1. Deploy setting
- **The setting:** `AIRD_E2EE_ADMIN_RECOVERY=1`, an environment variable read by `aird.next.keys.adminrecovery.enabled()`. The values `1`, `true`, `yes` and `on` count as on (case doesn't matter). Anything else, or unset, is off. Only the server operator can set it, and no admin route changes it.
- **On** needs `enabled()` and the `e2ee` flag.
- **Off:**
  - every route in §4 answers 404 `not_found`;
  - `/api/keys/me` has `managed: false` and no `adminRecovery`;
  - `/api/me` `flags.e2eeManaged` is false;
  - no lock is added or refused.
  - Existing locks are **kept**. Only `python -m aird.next.keys.adminrecovery sweep --yes` removes them (§5).

## 2. Formats (an addition to `docs/e2ee-format.md` §3)

### 2.1 The kit and the key
- **The kit:** 32 random bytes, shown as 24 BIP-39 words. The code is the same as a person's kit (`account/kit.ts` `secretToWords` / `wordsToSecret`).
- **Kit text:**
  ```
  Aird admin recovery kit
  Site: <host>
  Key: <key id>
  Made: <YYYY-MM-DD>
  <24 words>
  ```
- **The key pair:** `seed = hkdf(secret, salt = "", info = L("unlock|admin"))`, then `XWing.keygen(seed)`. That is `unlockKeyPair('admin', secret)`.
- **Key id:** `kid(pub)`, 22 characters.
- **Record and its signature:**
  ```json
  {"v":1,"id":"<kid(pub)>","pub":"<b64u 1216>","created":ms,"by":"<admin username>","gen":<admin's account gen when signed>}
  ```
  It is stored as `{record, sig: hsign(by's gen keys, "admin-key", record)}`.
- **Key log:** an `admin-key` entry in **by's** chain, with `subject = id` and `body = b64u(SHA-256(canon(record)))`.

### 2.2 The admin lock
It is an unlock (format §3) of kind `admin`:
```json
{"v":1,"kind":"admin","id":"<key id>","params":{"created":ms},"pub":"<the key's pub>",
 "wrap": wrap(pub, AMK, "amk|<user>|admin|<id>"),
 "sig": hsign(the person's current gen keys, "unlock", {v, user, kind, id, params, pub})}
```
- `id` must equal `kid(pub)`.
- An account has at most one admin lock.
- Rotation re-wraps it like every other unlock and carries it over unchanged.

### 2.3 Checking a key on the device
A device accepts `adminRecovery.key` only if all of these hold:
1. `record.id == kid(record.pub)`, and `pub` is 1216 bytes.
2. `sig` verifies, using both halves (`hverify`), against **by's** bundle of generation `record.gen`. That bundle comes from `GET /api/keys/people?u=<by>` and passes the usual key-log check (`people/log.ts`).
3. by's key log has an `admin-key` entry with `subject == id` and `body == b64u(SHA-256(canon(record)))`.
4. **Pinning**, in IndexedDB `aird-e2ee`, one row per (signed-in user): `adminPin = {id, pub, created}`.
   - No pin: accept, then pin.
   - Same id: accept.
   - A different id: accept only if `record.created > pin.created` and checks 1–3 pass. Then re-pin. This is a logged swap, never a silent one.
   - Otherwise refuse with `E2EEError('admin_key_refused')`. Log a `console.warn`, add no lock, and show nothing to the person.
   - Whoever is an admin is the server's word. That limit is in the plan.

## 3. `GET /api/keys/me` and `/api/me`
`/api/keys/me` gains:
```
managed: boolean                // deploy setting on and this account matches the rules (§5)
adminRecovery?: {               // only when managed and a current key exists
  key: {record, sig},           // the current key (§2.1)
  has: boolean                  // this account has an admin lock for this key id
}
```
- `unlocks` **includes** the admin lock. Rotation needs it. The UI hides it.
- `/api/me` (`aird/next/core/me.py`) adds `flags.e2eeManaged` (boolean), with the same meaning as `managed`, so sections can pick wording without loading `lib/e2ee`.

## 4. Routes
All return `{error: code}` on failure.

### 4.1 Admin JSON (`AdminJsonHandler`, `flag = "e2ee"`, 404 when `enabled()` is false)
These are cookie session and admin role only. They give no keys and no wraps.

**`GET /api/admin/keys/recovery`** returns:
```
{ key: {id, by, created, fingerprint} | null,   // fingerprint = the key id in groups of 4 for reading out
  history: [{id, by, created, retiredAt}],       // newest first
  rules: {domains: [...], people: [...], patterns: [...]},
  counts: {managed, off, protected, waiting} }
```

**`POST /api/admin/keys/recovery/preview`**
- Takes `{domains, people, patterns}` (unsaved).
- Returns `{total, people: [{user, email?, state:'off'|'on', lock:'protected'|'waiting'|'off'}]}`, sorted by user, with at most 500 people listed and `total` the full count.
- Errors:
  - 422 `bad_pattern` with `{index}`;
  - 422 `too_many`;
  - 422 `malformed`.

**`PUT /api/admin/keys/recovery/rules`**
- Takes `{domains, people, patterns}`.
- Saves to `e2e_config` key `managed`.
- Every account that **was** managed and no longer is loses its admin lock: the row is deleted, a key-log `unlock-remove` entry is written, and `rotate_needed = 1` is set.
- Audit entry `e2ee_managed` with the counts.
- Returns the same as `GET`.

**`GET /api/admin/keys/recovery/people?q=`** returns the managed accounts with their status, in the same shape as the preview's `people`.

### 4.2 Device-signed, under `/api/keys/` (`KeysHandler`: the caller's own device signs, format §3.0, and the caller must be an admin)

**`POST /api/keys/admin/key`**
- Takes `{record, sig}`.
- The caller's encryption must be on, with an active device.
- Checks:
  - `record.by == caller`;
  - `record.gen == caller's current gen`;
  - `id == kid(pub)`;
  - `sig` verifies against the caller's bundle.
- Writes:
  - the record becomes current, and the old current one gets `retired_at`;
  - a key-log `admin-key` entry in the caller's chain;
  - audit entry `e2ee_admin_key`.
- Returns `{id}`.
- Errors:
  - 409 `not_on`;
  - 422 `malformed`;
  - 403 `admin_only`.

**`GET /api/keys/admin/recover/<user>`**
- The user must be managed and have an admin lock for the **current** key. Otherwise it answers 404 `no_lock`.
- Returns `{user, gen, keyring, bundles, unlock, pending: [{record}]}`. `unlock` is the admin lock, wrap included. `pending` lists pending devices, newest first.
- Audit entry `e2ee_recover_read`.

**`POST /api/keys/admin/recover/<user>/approve`**
- Takes `{device: <id>, cert, wrap}`.
- It is `devices.approve` with `approved_by = "admin:<caller>"`:
  - the target must be a pending device of `<user>`;
  - `cert` must verify against `<user>`'s current bundle;
  - `wrap` must be for `record.enc`.
- Writes:
  - a key-log `device-add` entry;
  - the person's normal new-device alert;
  - audit entry `e2ee_recover`.
- Returns `{ok: true}`.

### 4.3 Changes to existing routes (`aird/next/keys/accounts.py`)
These apply only when `enabled()`:
- **`setup`:** for a managed account with a current key, `unlocks` must include an `admin` lock for that key id, or it answers 422 `admin_unlock_missing`. For an unmarked account, an `admin` lock is refused with 422 `malformed`.
- **`set_unlock`, kind `admin`:**
  - It is allowed only for a managed account, with `id == current key id` and `pub == current pub`; otherwise 409 `admin_key_stale`.
  - Any other admin lock of that account is deleted (key-log `unlock-remove`), and the account gets `rotate_needed = 1`. This is the swap after a new key.
- **`remove_unlock`, kind `admin`:** 409 `admin_required` while the account is managed.
- **`remove_unlock` "last method" count:** neither `recovery` nor `admin` counts.
- **`reset`:** 409 `managed` while the account has an admin lock.
- **`rotate`:** unchanged.

When `enabled()` is false:
- `set_unlock` of kind `admin` answers 409 `admin_recovery_off`;
- `remove_unlock` of kind `admin` is allowed;
- `reset` is allowed;
- `verify.unlock` still accepts the kind, so stored locks keep working in rotation.

## 5. Rules (`e2e_config` key `managed`)
`{domains: [str], people: [str], patterns: [str]}`, with these limits:
- **domains:** ≤ 200. Lower-cased, without a leading `@`. Each is a valid hostname with at least one dot.
- **people:** ≤ 5000 existing usernames.
- **patterns:** ≤ 20, each ≤ 200 characters. Compiled with `re.compile(p, re.IGNORECASE)`; one that fails gives 422 `bad_pattern` with `{index}`.

An account is managed if any of these hold:
- its username is in `people`, ignoring case;
- the domain of its email (`aird.db.invites.get_user_email`) or of its Aird mailbox (`mailboxes.address`) equals a domain, or ends with `"." + domain`;
- a pattern `fullmatch`es its username or one of those addresses.

`adminrecovery.managed(conn, username) -> bool` caches the rules for 5 seconds.

**The sweep:** `python -m aird.next.keys.adminrecovery sweep --yes` deletes every admin lock, writes `unlock-remove` entries and sets `rotate_needed = 1`. It prints the count. Without `--yes` it only prints what it would do.

**Table `e2e_admin_keys`:** `id` PK, `record_json`, `sig_json`, `by`, `created_at`, `retired_at` (NULL while current). At most one row has `retired_at IS NULL`.

**`keylog.KINDS`** gains `admin-key`.

## 6. Web library (builder B), exported from `web/src/lib/e2ee/index.ts`
```ts
// types.ts: UnlockKind gains 'admin'; MeInfo gains managed?: boolean and
// adminRecovery?: {key: {record: AdminKeyRecord; sig: HybridSig}; has: boolean}.
export function syncAdminLock(): Promise<'added' | 'swapped' | 'none' | 'refused'>;
//   Runs after the device is 'on' (called from account/start.ts) and after each /me refresh:
//   checks the key (§2.3), then POSTs the lock. 'swapped' then runs rotateNow().
//   setUp() includes the lock itself when me.adminRecovery is present.
export function createAdminKey(): Promise<{ words: string[]; id: string; kitText: string; save: () => Promise<void> }>;
//   Makes the kit; save() signs the record with this account's keys and POSTs /api/keys/admin/key.
export function openRecovery(user: string, kit: string): Promise<Recovery>;
export interface Recovery {
  readonly user: string;
  readonly pending: readonly PendingDevice[];
  find(input: { qr?: string; words?: string[] }): PendingDevice | null;  // fingerprint-checked, as findPending
  approve(device: PendingDevice): Promise<void>;                          // cert + wrap, POST …/approve
  close(): void;                                                          // wipes the AMK and keys
}
```
- The heavy work (Argon2-free here, but X-Wing and ML-DSA) goes through the keys worker as the other functions do.
- Wrong kit words give `E2EEError('kit_wrong')`. A missing lock gives `E2EEError('no_lock')`.
- Test vector in `vectors.json` → `adminKey`:
  - kit secret bytes `00..1f`;
  - expected `pub` SHA-256 and `kid`;
  - a fixed AMK wrap context string.

## 7. Wording (builder C)
- **Which flag picks the variant:**
  - `useMe()?.flags.e2eeManaged` everywhere;
  - `e2ee.me.value?.managed` inside the keys screens, if handier.
- **Variants:** each changed string gets a `…Managed` key next to it in the same catalog. Where the plan says "dropped", the `…Managed` choice is to render nothing.
- **The list:** the plan's "Wording for managed accounts".
- **Hidden for managed accounts:**
  - the admin lock in Profile → Security's list of methods (kind `admin`, always hidden);
  - Start over (`approve.startOver`, the start-over dialog).
- **Admin → Security → "Admin recovery"** (a new `SettingsGroup` on `web/src/apps/admin/pages/security.tsx`, or its own page file imported there) is shown only when `GET /api/admin/keys/recovery` doesn't answer 404:
  - **Recovery key:** create (kit guide: words, download PDF / print, confirm one word, save) / current key / new key / history.
  - **Managed accounts:**
    - domain chips;
    - a checkbox account list with a filter, "Select all shown" and "Clear";
    - patterns;
    - "Preview" then "Save" (`confirmDialog` when saving would unmark anyone);
    - a status table.
  - **Recover an account:** pick a managed account, enter or scan the kit, scan the device's QR code or type its 6 words, then Approve. Each step has clear states: loading, wrong kit, no pending device, approved.
- **Every control has hover, focus and pressed states.**

## 8. Who owns which files
- **A (server):**
  - `aird/next/keys/*` (new: `adminrecovery.py`, `recovery_handlers.py`);
  - `aird/next/core/me.py` (`flags.e2eeManaged` only);
  - `tests/next/keys/test_admin_recovery*.py`;
  - its own section in `docs/e2ee-api.md`.
- **B (web crypto):**
  - `web/src/lib/e2ee/**`, including `vectors.json`, its tests, and `docs/e2ee-format.md` §3.2.
- **C (the Admin section and wording):**
  - `web/src/apps/admin/**`, `web/src/apps/keys/**`, `web/src/apps/profile/pages/e2ee/**`;
  - `web/src/kit/e2ee/badge.tsx`;
  - the one-liner strings in `web/src/apps/{chat,files,profile,mail,meet}/i18n/en.json`, with their render sites only where a variant is needed;
  - `docs/e2ee-android.md`.
- **Nobody** touches `aird/static/js/chat-calls.js`, `Composer.tsx`, Blinks files, `Browser.tsx`, `rows.tsx`, `files.css`, or the quota code.
