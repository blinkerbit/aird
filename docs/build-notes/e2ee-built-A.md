# E2EE built: builder A, server package `aird/next/keys`

What was built against `docs/e2ee-api.md` §1, how it differs, the shared test vector and what other owners need to do. Everything is behind the flag **`e2ee`**, which is off by default: while it is off, every route answers `404 {"error":"disabled"}`, `/v/<id>` shows a plain "link doesn't work" page, and the Python API treats every space as plain and writes nothing.

Files: `aird/next/keys/*.py`, `tests/next/keys/*.py`, and three lines in `aird/next/flags.py` (`E2EE = "e2ee"`, its description, and `constants.FEATURE_FLAGS.setdefault(E2EE, False)` in `_register_defaults`). Nothing else was touched.

## 1. Modules

| Module | What it holds |
|---|---|
| `__init__.py` | The hooks (`routes`, `ensure_schema`, `jobs`, `live_areas`) and the Python API for sections. |
| `wire.py` | `canon`, b64u, `L()`, `kid`, digests, the log hash and the test vector. |
| `errors.py` | `KeysError(ApiError)`, `malformed(detail)` (422), `fail(status, code, detail="", **extra)`, `PlainRejected`. |
| `schema.py` | Tables, connection and transaction helpers, admin config. |
| `verify.py` | Shape, size and signature checks for everything clients send. |
| `keylog.py` | The key log (format §4): append, read, check the chain. |
| `store.py` | Small read helpers (accounts, bundles, devices, unlocks). |
| `accounts.py` | `/me`, setup, reset, unlocks, rotate, people. |
| `devices.py` | Device linking and last seen, pending/approve/rename/remove, session revoke, inactive sweep. |
| `spaces.py` | Space kinds, membership sync, epochs, wraps, grants, `space_state` / `require_sealed`. |
| `vault.py` | Encrypted storage: manifests, shared folders, guest links, object paths. |
| `migrations.py` | Per-person, per-section migration state. |
| `limits.py` | In-memory token-bucket rate limits. |
| `reqsig.py` | Device-signed requests (format §3.0): the signed bytes, the header check, the replay cache. |
| `alerts.py` | Emails and the Notifications entry. |
| `live.py` | Live topic `keys`. |
| `upkeep.py` | Jobs `keys.sweep`, `keys.inactive`, `keys.vacuum`. (Not `jobs.py`: a submodule of that name would replace the package's `jobs()` hook the first time it was imported.) |
| `http.py` | `KeysDb`, `KeysHandler`, `serve_ciphertext`. |
| `handlers.py`, `space_handlers.py`, `vault_handlers.py`, `admin_handlers.py` | The routes (each module's docstring lists its routes and answers). |

### 1.1 Python API for sections (`from aird.next import keys`)
```python
keys.FLAG                                   # "e2ee"
keys.enabled() -> bool
keys.is_on(conn, username) -> bool          # False while the flag is off
keys.register_space_kind(kind, members, *, public=None)
    # kind: ^[a-z][a-z0-9]{0,15}$ (ValueError otherwise); members(conn, ref_id) -> set[str];
    # public(conn, ref_id) -> bool. Registering again replaces it. Built in: "self", "vault".
keys.space_state(conn, space) -> SpaceState
    # frozen dataclass: space, kind, state ('plain'|'e2e'), epoch, ready, rotate_needed,
    # members (tuple), on (tuple), public; properties .e2e and .waiting (sorted, members who are off).
    # Read-only: it never writes. Flag off -> plain, epoch 0.
keys.is_sealed(value) -> bool               # ^e2e1\.\d{1,9}\.<16 b64u iv>\.<22+ b64u>$
keys.require_sealed(conn, space, values: dict[str, Any]) -> None
    # Raises keys.PlainRejected (422 plain_rejected, extra {fields, space}; .fields, .space)
    # when the space is e2e and a non-empty value isn't sealed. None, "" and [] / {} pass.
keys.members_changed(conn, space) -> None   # never raises; no-op with the flag off
keys.forget_space(conn, space) -> None      # deletes the space's rows (epochs, wraps, grants, members)
keys.sealed_push(payload) -> dict | None    # {v:1, space, e, iv, ct} only; <= 3 KB; extra keys dropped
keys.vault_rel(rel) -> bool                 # first path segment is .aird-vault (case-folded, / or \)
keys.check_migration_rate(username)         # raises KeysError 429 rate_limited; for sections' migration PUTs
keys.KeysError, keys.PlainRejected, keys.SpaceState
```
All of these take any connection to the main database (the app's `db_conn`, `collab_conn()` or `schema.connect()`), whatever its `row_factory`. Writes run in `BEGIN IMMEDIATE` and commit. If the caller already has a transaction open, they join it and commit it at the end.

Space ids are `<kind>:<ref>` (`SPACE_RE`: kind as above, ref 1 to 400 characters with no spaces or control characters). Built-in kinds:
- `self:<user>`: just that person.
- `vault:<owner>/<folderId>`: the owner plus the people in `e2e_vault_members`. Public = never.

### 1.2 Tables (`schema.py`, created by `ensure_schema` and on first use)
- All the contract tables in §1.1, with the columns it lists.
- Extra table `e2e_space_members(space, member)`: the membership as last seen. Used for diffing and for "spaces a person is in".
- Extra table `e2e_vault_members(owner, folder_id, member, created_at)`.
- Extra columns:
  - `e2e_spaces.ready`;
  - `e2e_vault.parent_id` (structure only);
  - `e2e_vault.key_sealed` (the sealed root folder key, `root` only).
- Indexes:
  - `e2e_log(username, seq)`;
  - `e2e_wraps(member)`, `e2e_grants(member)`;
  - `e2e_space_members(member)`, `e2e_vault_members(member)`;
  - `e2e_device_sessions(username, device_id)`;
  - `e2e_vault(owner, parent_id)`, `e2e_vault_shares(owner, created_at)`.
- Connection helpers:
  - `schema.connect()` opens `constants.DB_PATH` with `timeout=10`, `PRAGMA busy_timeout=10000` and `sqlite3.Row`.
  - `schema.write(conn)` is the transaction context manager.
  - `schema.config(conn)` returns `{require, inactive_days}`.

### 1.3 Device identity (`devices.identify`, run in `KeysHandler.prepare`)
- Every signed-in `/api/keys/*` request with a well-formed `X-Aird-Device` (22 b64u characters) goes through it. Malformed or unknown ids are ignored here; a write then fails its signature check (§1.3a).
- A `removed` device gets `401 {"error":"device_removed"}`.
- Otherwise the server:
  - links the session (SHA-256 hex of the session id) in `e2e_device_sessions`;
  - updates `last_seen` / `last_ip` at most once a minute.
- Removing a device (DELETE, reset, inactive sweep):
  - revokes every linked session still alive, by matching the hashes against the person's `user_sessions` and calling `aird.db.sessions.revoke_session_by_id`;
  - nulls the device's wrap.
- When the device had been active, removal also:
  - writes log entry `device-remove`;
  - sets the account's `rotate_needed`;
  - sends a `rotate` event.

### 1.3a Device-signed requests (`reqsig.py`, checked in `KeysHandler.prepare`)
A session cookie alone never changes keys (format §3.0). Every `POST`, `PUT`, `PATCH` and `DELETE` on a `KeysHandler` route (everything under `/api/keys/`; the admin and guest routes are separate handlers and need none) carries:
```
X-Aird-Device: <deviceId>
X-Aird-Device-Sig: <ts>.<b64u Ed25519 signature>      ts = ms, 1–16 decimal digits; signature 86 characters
signed bytes = L("req|" + METHOD + "|" + pathAndQuery + "|" + ts + "|" + b64u(SHA-256(raw body bytes)))
```
- `pathAndQuery` is the request target exactly as sent (`request.uri`, percent-encoding kept: `/api/keys/spaces/self%3Aana/epochs`). `ts` is signed as the header's digits. The body is the raw bytes (empty for a DELETE without one).
- The key: the stored `record.ed` of the `X-Aird-Device` device. For `POST /api/keys/setup`, `POST /api/keys/reset` (`device.record`) and `POST /api/keys/devices` (`record`) it is the record in the body, which must have the header's id (else 422 `device.record.id` / `record.id`; an unreadable `ed` is 422 `…record.ed`).
- Refused with `401 {"error":"bad_device_sig","detail":…}`:

| `detail` | When |
|---|---|
| `device` | no usable `X-Aird-Device` header |
| `missing` | no `X-Aird-Device-Sig`, or not `<digits>.<86 b64u>` |
| `unknown_device` | the device isn't stored (on a route without a body record) |
| `stale` | `ts` more than 5 minutes from the server's clock, either way |
| `signature` | doesn't verify (wrong key, changed method, path, query or body) |
| `replay` | the same (device, signature) was accepted in the last 10 minutes |

- The replay cache is in memory, per process. A pair is remembered only after its signature verifies, so junk can't fill it.
- **Pending devices** may sign only `POST /api/keys/devices` (their own record), their own self-approve (`POST /api/keys/devices/<own id>/approve`) and `POST /api/keys/reset`. Any other write from a pending device is `403 {"error":"forbidden","detail":"device_required"}`, after the signature is checked. A removed device still gets `401 device_removed` first.
- The active-device checks inside the handlers stay as they were.

### 1.4 Routes as built
Signed-in JSON routes need the XSRF header on writes (the `NextJsonHandler` rules), and every write needs a device signature (§1.3a). "Device" means the request's `X-Aird-Device` must be an active device of the caller, else `403 forbidden / device_required`. So every write except setup, reset, a new device and self-approve needs an active device; that includes `POST /api/keys/spaces/batch` (a read sent as a POST), the kit email and migration PUTs.

**Account** (`handlers.py`)

| Route | Body | Answer / notes |
|---|---|---|
| `GET /api/keys/me` | | `{state:'off', require, migrations, bundles:[], unlocks:[], devices:[], rotateNeeded:false}` or `{state:'on', gen, keyring, bundles, unlocks, devices, thisDevice?, rotateNeeded, require, migrations}`. `thisDevice` is `{id, state}`, plus `wrap` when that device is active. |
| `POST /api/keys/setup` | `{bundle, keyring, unlocks, device:{record, cert, wrap}}` | `{state:'on', gen:1, device}`; 409 `exists`. Log: `account`, `unlock-set` × n, `device-add`. Then "Encryption is on" email. The device is active at once (`approved_by='self:setup'`) and linked to the session. `X-Aird-Device` must equal `record.id`, and the request is signed by that record's key. |
| `POST /api/keys/unlocks` | `{unlock}` | `{kind, id, log}`. Device. Adds or replaces. Log `unlock-set`. |
| `DELETE /api/keys/unlocks/<kind>/<id>` | | `{removed:true}`. Device. 409 `recovery_required` (the kit), 409 `last_unlock`, 404. Log `unlock-remove`. |
| `POST /api/keys/rotate` | `{bundle (with prev), keyring, unlocks:[{kind,id,unlock}], devices:[{id,wrap,cert}]}` | `{gen, spaces}`. Device. Atomic. 422 `incomplete` with `missing:{unlocks:['kind/id'], devices:[id]}`. Certs checked against the new bundle. Log `rotate`. Every space the person is in gets `rotate_needed` plus a `rotate` event. |
| `POST /api/keys/reset` | `{confirm:'RESET', bundle, keyring, unlocks, device}` | `{state:'on', gen:1, device}`. Signed by the new device in the body (§1.3a), then **403 `fresh_sign_in`** unless this request's session (`user_sessions.created_at`) is from the last 10 minutes; then 422 `confirm`, 409 `not_on`. On success: the "was reset" email and a `keys.reset` Notifications entry (§1.8). See deviations. |
| `POST /api/keys/kit-email` | `{blob}` (≤ 64 KB text) | `{sentTo:'a***@example.com'}`. 409 `no_address`, 503 `not_sent`. 5 an hour. |

**Devices**

| Route | Body | Answer / notes |
|---|---|---|
| `GET /api/keys/devices` | | `[{id, state, name, platform, created, approvedAt, approvedBy, lastSeen, this}]` (pending and active only) |
| `POST /api/keys/devices` | `{record}` | `{id}`. Pending. 409 `not_on` / `removed` / `exists` (same id, different record); 429 `too_many_pending` (20); 10 an hour. The same record again is fine. |
| `POST /api/keys/devices/<id>/approve` | `{cert, wrap, via?}` | `{approved:true}`. The caller is an active device of the same person, or the device itself (`approved_by='self:'+(via or 'unlock')`). 409 `not_pending`, 422 `bad_signature` / `wrong_key`. Log `device-add`. Then the email and the Notifications entry. |
| `PATCH /api/keys/devices/<id>` | `{name}` | `{ok:true}` |
| `DELETE /api/keys/devices/<id>[?leaving=1]` | | `{removed:true, wasActive, left}`. Revokes sessions (above). **`?leaving=1` signed by that same device** (sign-out): removed and sessions revoked, log `device-remove` with `why:"left"`, and **no** `rotate_needed` or `rotate` event (the device wiped its own keys). From any other device, or without `leaving=1`, it rotates as before (`left:false`). |

**Other people, migrations**
- `GET /api/keys/people?u=a&u=b[&after_a=<seq>]`
  - Answers `{people:[{user, state:'off'} | {user, state:'on', gen, bundles, devices:[…], log, logNext}]}`.
  - `log` is at most 2000 entries, **oldest first**: from the start, or after `after_<user>=<seq>` (a client with a pinned head fetches only what's new). `logNext` is the `seq` to continue from, or `null` when that was the newest.
- `GET /api/keys/log/<user>?after=<seq>` answers `{user, log, logNext}`: the next 2000 entries after that `seq`, oldest first. Any signed-in person may read anyone's log (like `/people`); an unknown user gives an empty log. A bad `after` is 422.
  - `devices`: active ones as `{record, cert}`, then removed ones that had been approved as `{record, cert, state:'removed', removedAt}`, so readers can still check signatures made before the removal and flag ones made after. Pending devices, and devices removed while pending (no cert), aren't listed. After a reset the old generation's bundles are no longer served, so pre-reset certs can only be checked against bundles a reader already pinned.
  - 1 to 100 names. Sends an `ETag`; `If-None-Match` gives 304.
- `GET /api/keys/migrations` answers `{migrations:{section:{state, progress, updatedAt}}}`.
- `PUT /api/keys/migrations/<section>` (section `^[a-z][a-z0-9_-]{0,31}$`)
  - Takes `{state:'todo'|'running'|'done', progress?}` (progress ≤ 16 KB).
  - Answers `{section, state, progress, updatedAt}`.
  - 409 `not_on`. 60 a minute per person and 600 a minute in all.

**Spaces** (`space_handlers.py`). The space id goes in the path URL-encoded, so `vault:ana/root` becomes `/api/keys/spaces/vault%3Aana%2Froot`.

| Route | Body | Answer / notes |
|---|---|---|
| `GET /api/keys/spaces/<space>[?before=<e>]` | | `{space, kind, state, epoch, rotateNeeded, ready, public, members:[{user,on}], waiting, epochs:[{record,sig}], myWrap?:{epoch,gen,wrap}}`. Newest 20 epochs. 403 `not_member`, 404 `unknown_kind`, 422 `malformed`. |
| `POST /api/keys/spaces/batch` | `{spaces:[…]}` ≤ 200 | `{spaces:[answer (newest epoch only) or {space, error}]}`. 413 over 200. |
| `POST /api/keys/spaces/<space>/epochs` | `{record, sig, wraps:{member:wrap}, legacy?}` | `{space, epoch, ignored:[members not in the space]}`. Device. In order: 403 `not_member`; 409 `not_on`; 422 `bad_signature` (hybrid sig against the caller's bundle at `record.gen`, label `epoch`); 409 `stale_epoch` (extra `epoch`); 409 `not_ready` (extra `waiting`); 422 `missing_wraps` (extra `missing`); 422 `wrong_key` (a wrap's kid isn't the member's newest bundle key). The record's `space`, `by` (the caller), `dev` (the header device) and `gen` (the account's current gen) must match. Replaces every wrap, deletes the grants, sets `state='e2e'`, clears `rotate_needed`, then sends the `epoch` event. `legacy:{epoch0:{record,sig}}` is accepted only for `chat:` spaces at epoch 1. |
| `POST /api/keys/spaces/<space>/wraps` | `{epoch, wraps}` | `{space, epoch, filled, skipped}`. Device. The caller must already hold a wrap at that epoch (403 `no_key`). 409 `stale_epoch`. Only fills members who are on and have no wrap at that epoch; the rest are `skipped`. |
| `GET /api/keys/grants` | | `{grants:[{space, epoch, members}], ready:[{space, kind}], rotate:[space]}`. `grants` covers spaces where the caller holds the current key; `ready` covers plain spaces now ready; `rotate` covers spaces with `rotate_needed`. |

Membership rules (`spaces.sync`, run by `members_changed`, `keys.sweep`, epoch writes, setup and reset):
- **Someone removed:** their wrap and grant are deleted. An `e2e` space gets `rotate_needed`, and the remaining members get a `rotate` event.
- **Someone added who is on, in an `e2e` space:** a grant, and a `grant` event to the members who hold the key.
- **`ready`:** the space has members, isn't public, and every member is on. When a plain space becomes ready, its members get a `ready` event, except when the sync is part of an epoch write (the `epoch` event follows).

**Encrypted storage** (`vault_handlers.py`; files at `<home>/.aird-vault/<folderId>/<objectId>.e2e`; folder ids are `root` or 22 b64u)

| Route | Body | Answer / notes |
|---|---|---|
| `GET /api/keys/vault/<owner>/<folderId>` | | `{rev, manifest, parent, key?}`. Owner, a member, or a member of a shared parent (up to 64 levels); otherwise 404. |
| `PUT …same` | `{baseRev, manifest, parent?, key?}` | `{rev}`. Owner only (403). 409 `not_on`; 409 `stale_rev` with `{rev, manifest}`; manifest ≤ 2 MB (413). `parent` for non-root folders (kept when left out); `key` (sealed) for `root` only. Creates the folder directory. |
| `DELETE …same` | | `{deleted:true}`. Owner. 409 `not_empty` while it has object files or child folders. Revokes its links, forgets its space, removes the directory. |
| `GET …/members` | | `{owner, folder, space, members}` |
| `POST …/members` | `{user}` | the same. Owner only. The user must be an active Aird user (404). Then `members_changed`. |
| `DELETE …/members/<user>` | | `{removed}`. The owner, or the member leaving. |
| `GET/HEAD …/o/<objectId>` | | Ciphertext with Range, for anyone who may read the folder. |
| `GET /api/keys/vault-shared` | | `{folders:[{owner, folder, space, role:'reader', addedAt, rev, updatedAt}]}`: folders other people shared with me (direct memberships; subfolders reached through them aren't listed), newest first, at most 500. Pointers only: the sealed box with its `fk` and the folder name come from `GET /api/keys/vault/<owner>/<folder>`, as for any member. For builder F's "Shared with you". |
| `GET /api/keys/vault-shares[?folderId=]` | | `{shares:[{id, folderId, objects, expiresAt, revokedAt, createdAt, opens}]}` |
| `POST /api/keys/vault-shares` | `{folderId, objects:[ids] or '*', expiresAt?}` | `{id, share}`. 404 if the folder has no manifest; 422 for an expiry in the past. ≤ 1000 objects, ≤ 500 live links. |
| `DELETE /api/keys/vault-shares/<id>` | | The share, revoked (404 when it isn't yours). |
| `GET /api/public/vault/<id>` (no sign-in) | | `{objects:[{id, size}], manifest?:{rev, manifest}}`. The manifest is included only for `*`. Counts `opens`. |
| `GET/HEAD /api/public/vault/<id>/o/<objectId>` (no sign-in) | | Ciphertext. 200 or 206 with `Content-Range`, 416 with `bytes */size`, HEAD. `application/octet-stream`, `nosniff`, `no-store`, `no-referrer`. |
| `GET /v/<id>` (no sign-in) | | The guest page: `<div id="app" data-section="vault" data-share="<id>">` plus `public_entry_tags(handler, "vault")`. 503 "Not built" while the build has no `vault` public entry. 404 / 410 / 429 notice pages carry no scripts. `noindex`, `no-referrer`, `no-store`, the app's CSP. |

Public routes allow 300 requests a minute per address and answer 404 `not_found`, 410 `expired` or 410 `revoked`. Object files are found with a realpath check, so a symlink out of `.aird-vault/<folder>/` is never served or listed.

**Admin** (`admin_handlers.py`; admin role, as for the other admin JSON routes)
- `GET /api/admin/keys/settings` answers `{require, inactiveDays}`.
- `PUT /api/admin/keys/settings` takes `{require?: bool, inactiveDays?: 7..3650}`.
  - It writes an audit row `e2ee_settings`.
- `GET /api/admin/keys/people` answers `[{user, state, devices, lastSeen, createdAt}]`. It lists every active user plus anyone with an account, and includes no keys.

### 1.5 Checks on what clients send (`verify.py`)
**Canon.** Everything signed or hashed must pass `wire.check_canon`, which rejects:
- floats;
- integers beyond ±(2^53−1);
- non-BMP object keys;
- lone surrogates.

The reason: Python's and JS's canonical text could differ for these.

**Sizes** (b64u, exact lengths):

| Field | Bytes |
|---|---|
| X-Wing public key | 1216 |
| KEM ciphertext | 1120 |
| Ed25519 public key / signature | 32 / 64 |
| ML-DSA-65 public key / signature | 1952 / 3309 |
| IV | 12 |
| commit | 32 |
| kid | 16 (22 characters) |

**Size limits:**

| Item | Limit |
|---|---|
| keyring | ≤ 64 KB |
| wrap | ≤ 2 KB |
| manifest | ≤ 2 MB |
| device record | ≤ 8 KB |
| unlock params | ≤ 2 KB |
| batch | ≤ 200 spaces |
| wraps in one epoch | ≤ 2000 |

Request bodies are capped per handler: 512 KB for setup and reset, 4 MB for rotate, 2 MB + 64 KB for a vault PUT, 68 KB for the kit email, and the base 256 KB elsewhere. Anything over a limit answers 413 `too_large`.

**Signatures**, `m = b"aird-e2ee/v1/" + label + b"\x00" + canon_bytes(value)`. The Ed25519 half is checked with `cryptography`:

| What is signed | Label | Signed by |
|---|---|---|
| bundle `self` | `bundle` | the bundle's own keys |
| rotation `prev` | `bundle-next` | the previous generation |
| device `cert` | `device` | the account bundle |
| epoch `sig` | `epoch` | the signer's bundle at `record.gen` |
| unlock `sig` (required), over `{v:1, user, kind, id, params, pub}` | `unlock` | the new bundle for setup and reset; the current generation for `POST /unlocks`; for rotate, the new bundle, or the unchanged stored unlock with its stored `sig` (see deviation 9) |

The ML-DSA-65 half is checked for size only. Set `verify.VERIFY_PQ = True` to check it too; `cryptography` 50 has ML-DSA-65, and the tests cover that path.

**Errors:**
- Malformed input answers 422 `malformed` with `detail` = the JSON path, for example `bundle.bundle.enc` or `device.cert.pq`.
- A signature that doesn't verify answers 422 `bad_signature`.
- A wrap for the wrong key answers 422 `wrong_key`.

### 1.6 Live topic `keys`
`live.event(usernames, kind, space=None)` calls `aird.next.live.publish_state(user, "keys", {"type": kind, "space"?: space})` for each person. Kinds:
- `grant`: to the key holders when there is a grant to fill, and to the newcomer once it is filled;
- `device`: to the person, on create, approve and remove;
- `epoch`: to the members who are on;
- `ready`: to the members;
- `rotate`: to the members of the space, or spaceless to the person for account rotation, or when more than 20 spaces are marked at once.

Events are gathered during a write and sent after it commits. The area allows only the topic itself (scope `None`).

### 1.7 Jobs (`upkeep.py`, flag `e2ee`, worker 0)
- **`keys.sweep`** runs every 60 s.
  - It syncs up to 500 known spaces a run, round-robin, on its own connection in an executor.
  - It catches membership changes nobody reported. A failing resolver is logged and the space is skipped.
- **`keys.inactive`** runs daily (`devices.sweep_inactive`). It removes:
  - active devices not seen for `inactive_days`;
  - pending devices older than 14 days.
  - It also prunes session links whose session is gone.
- **`keys.vacuum`** is checked every 15 minutes and runs once a night between 03:30 and 05:00 server time. It only runs when:
  - a migration finished since the last run;
  - **no** migration is `running` (one not updated for 2 hours counts as stalled and doesn't block).
  - It runs `VACUUM` plus `wal_checkpoint(TRUNCATE)` on the main DB and on the chat mailbox (`aird.plugins.chat.mailbox.mailbox_path_for`) of each person whose `chat…` migration finished. Each database gets its own connection with `busy_timeout=30000`. A failure is logged, never raised.

### 1.8 Email and Notifications (`alerts.py`)
- **Recipient:** the verified recovery email (`recovery_email.current_state`), else the person's Aird mailbox address (`aird.mail.identity.own_mailbox`).
- **Sending:** through `aird.mail.send.send_system`, looked up at call time, on a background thread after the request answers.
- **"Encryption is on"** after setup.
- **"A new device can open your encrypted things: <name>"** after approval, plus a Notifications entry:
  - `kind="keys.device"`, `group=f"keys:device:{id}"`, `url="/profile/security"`, push on;
  - the kind is registered as `store.GROUP_OF["keys.device"] = "security"` in `ensure_schema`.
- **"Your end-to-end encryption was reset"** after a reset, naming the new device and the time (`20 December 2026, 14:20 UTC`), plus a Notifications entry:
  - `kind="keys.reset"`, `group=f"keys:reset:{ms}"`, `url="/profile/security"`, push on;
  - registered as `store.GROUP_OF["keys.reset"] = "security"`.
- **The kit email** sends the locked kit text. It is the only email whose answer depends on the send result.

### 1.9 Rate limits (`limits.py`, in memory, per process)

| Kind | Who | Limit |
|---|---|---|
| `write` | person | 120 a minute (every POST, PUT, PATCH and DELETE under `/api/keys`) |
| `migration` | person | 60 a minute |
| `migration_all` | everyone | 600 a minute |
| `device` | person | 10 new devices an hour |
| `kit` | person | 5 kit emails an hour |
| `public` | IP address | 300 a minute (guest links) |

Over a limit: 429 `rate_limited`, `detail` = the kind, plus `Retry-After`.

## 2. Canon and the log hash: the shared test vector
Python canon is `json.dumps(obj, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False)`, hashed over its UTF-8 bytes. This is the same text as the web library's canon (sorted keys by UTF-16 code unit, which equals code point order for BMP keys, the only keys `check_canon` allows), given the canon rules above. A log entry's hash is `b64u(SHA-256(canon({seq, user, kind, subject, body, prev, at})))` (`wire.entry_hash`; other fields are ignored). `body = b64u(SHA-256(canon(x)))` of what the entry is about:
- `account`, `rotate` and `reset`: the inner bundle;
- `device-add` and `device-remove`: the device record;
- `unlock-set` and `unlock-remove`: the unlock without its `wrap`.

Optional field **`why`** (only `"left"` so far, on a `device-remove` made by `?leaving=1`): it is in the hashed object only when present, so entries without it keep their hashes. Stored in the new column `e2e_log.why` (added with `ALTER TABLE` to an existing table), and returned in log entries only when set. Vector: entry 2 below with `kind:"device-remove"` and `why:"left"` hashes to `Ro0WSMMXKlRpRmJ5qqAlNFr7o5JEYjFvRTXpTBnmOEk`.

Vector (`wire.LOG_VECTOR_*`, checked in `tests/next/keys/test_wire.py`):

```
entry = {"seq":1,"user":"asha","kind":"account","subject":"1",
         "body":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU","prev":"","at":1766188800000}
canon = {"at":1766188800000,"body":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU","kind":"account","prev":"","seq":1,"subject":"1","user":"asha"}
hash  = lwQi9HTYg93HBRl9qleBg8pfuRLJty9Rdit86qFASps
```
(`body` here is b64u(SHA-256 of zero bytes).)

Second entry, chained:

```
{seq:2, kind:"device-add", subject:"AAAAAAAAAAAAAAAAAAAAAA", prev:<hash above>, rest as above}
hash = jQ7e7-Qmle2wAm5pc2A2NJKIPLP0wu4GDXFMD87WU2g
```

Ed25519, from seed 32 × `0x01`: the public key is `iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w`. The test signs `L("device") || 0x00 || canon(record)` and verifies it.

Request signature (format §3.0; `tests/next/keys/test_reqsig.py`), same seed 32 × `0x01`:

```
POST /api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve   ts 1766188800000   body {"via":"passphrase"} (20 bytes)
signed bytes = aird-e2ee/v1/req|POST|/api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve|1766188800000|1gMSDUppd-DSaAMDS0KtFirDYOb9aHVBiX9IESfhvIE
X-Aird-Device-Sig: 1766188800000._G1hOhgtbcbBYqsVepBmaSuRNYXSV_o0wr4E3p-DlxouB9PyMGHYw-AyYdFLL_TNKuYAw499MgphPiIe2dx4Bw
```
There is no `0x00` byte here: the whole text is inside `L()`. An empty body hashes to `47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU`.

## 3. Deviations from `docs/e2ee-api.md` §1

**Database and tables**
1. **Connection.** The tables are in the main DB file (`constants.DB_PATH`, the file `collab_conn()` opens too). Handlers and jobs open their own connection with `schema.connect()`, which sets a 10 s busy timeout. The Python API accepts any connection.
2. **Extra tables and columns:** `e2e_space_members`, `e2e_vault_members`, `e2e_spaces.ready`, `e2e_vault.parent_id` and `e2e_vault.key_sealed` (§1.2).
3. **The key log's `seq` is one sequence for everybody.** It is the table's primary key. The chain is per person through `prev`.

**Account and devices**

4. **Active device required, and every write device-signed** (§1.3a, format §3.0). Unlock add and remove, rotate, epochs and wraps check that the device is active (403 `device_required`). Because every write must be signed by a stored device that isn't pending, these also need an active device now:
   - the kit email (so it comes after setup, from the new device);
   - migration PUTs (409 `not_on` can no longer be reached over HTTP: someone who is off has no device);
   - vault writes and links;
   - `POST /api/keys/spaces/batch`, which is a read sent as a POST.
   A pending device's other writes are 403 `device_required`.
5. **Approve** takes an optional `via` (`passphrase` / `kit` / `passkey`), recorded as `approved_by='self:<via>'`.
6. **`/me` `thisDevice`** carries the device's `wrap` when it is active, so a device can open the keyring without a second call. Setup makes its device active directly (`approved_by='self:setup'`). `/me` `devices` carry `record` and `cert` for every pending and active device (`cert` is null while pending), as builder B asked.
7. **Rotate doesn't delete the rotating person's wraps.** Their keyring keeps old generations. It marks every space they are in as `rotate_needed`. Unlock entries in `rotate` are `{kind, id, unlock}` and must cover every stored unlock; devices must cover every active device.
8. **Reset** needs a fresh sign-in: the session making it must have been created in the last 10 minutes (403 `fresh_sign_in`; a session up to a minute "in the future" is allowed for clock drift). This is checked after the device signature and before anything else in the body. When it works, the person is emailed and notified (§1.8). It then does all of the following:
   - removes all old devices and revokes their sessions, except the session making the reset;
   - deletes the person's wraps;
   - adds a grant for the person in every space they held a wrap in, for the members who still hold the key to fill;
   - marks those spaces `rotate_needed`;
   - writes log entry `reset` (the chain continues, so contacts see the key change).
   - It answers 409 `not_on` when there is nothing to reset.
9. **Unlock log bodies** hash the unlock without its `wrap` (the wrap changes on every rotation), so they include its `sig`. Every unlock must carry `sig` (builder B's format addition), stored and served back unchanged. A rotation accepts an unlock signed by the new generation, **or** one carried over unchanged (same `kind`, `id`, `params`, `pub` and the same `sig` the server checked when it was stored), because the web library's `rewrapUnlock` keeps the old `sig` and only replaces the wrap. A changed unlock signed only by an old generation is refused (422 `bad_signature`). The kit is `recovery/kit`, the passphrase `passphrase/pass`, passkeys `passkey/<credential id>`. The kit can't be removed (409 `recovery_required`).
10. **No `place` on devices.** There is no GeoIP lookup on the server, so it is left out, as the contract allows. The new-device email doesn't say "near …".
11. **Pending devices** expire after 14 days, at most 20 per person.
12. **`GET /api/keys/devices`** and **`GET /api/admin/keys/people`** return bare JSON arrays, as written in the contract.

**Spaces**

13. **Space answers** add `kind` and `public`. Epoch answers add `ignored`; wrap answers add `filled` and `skipped`.
14. **Filling grants** needs the caller to hold the key at that epoch (403 `no_key`).
15. **An epoch write** deletes all the space's grants. Every on-member must be wrapped (`missing_wraps`), so every grant is fulfilled.
16. **Live events** travel as `publish_state(user, "keys", {"type", "space"?})`. That is the `changed` dict of the existing live API on topic `keys`.

**Encrypted storage**

17. **Manifest** is kept in `e2e_vault.manifest_json`, not as a file on disk, as the table in §1.1 says.
18. **PUT** also accepts `parent` (folder structure for shared-parent reads) and `key` (the sealed root key, root only). GET returns them.
19. **DELETE** can't read the sealed manifest, so "no entries" is checked as no object files and no child folders. Otherwise 409 `not_empty`.
20. **Shared folders.** There are documented member routes (`/members`). Members only read; only the owner writes manifests. Members download objects through `GET /api/keys/vault/<owner>/<folderId>/o/<objectId>`, because the old file routes only serve the signed-in person's own home.
21. **`POST /api/keys/vault-shares`** returns `{id, share}`. The list is `{shares:[…]}`.

**Signatures, limits and jobs**

22. **ML-DSA-65:** only sizes are checked (`VERIFY_PQ = False`). It is a server sanity check; clients verify fully.
23. **Rate limits are per process.** With several workers, the real limit is the number of workers times the table above.
24. **Vacuum** ignores a `running` migration that hasn't been updated for 2 hours. Otherwise a crashed tab would block it forever.
25. **The admin flags list** (`/api/admin/settings`, which uses `next_flags.ALL`) now shows an `e2ee` switch, off.

## 4. Tests
```
.venv/bin/python -m pytest tests/next/keys -q -o addopts="-m 'not slow'" -p no:cacheprovider
```
`pytest.ini` adds `-n 18`, but `pytest-xdist` isn't installed in `.venv`, so the plain `pytest tests/next/keys -q` stops with "unrecognized arguments: -n". The `-o addopts=…` override runs the same tests in one process.

| File | Covers |
|---|---|
| `support.py` | The fake world: a temp DB and homes, ana, ben, cleo, dee (eve switched off). Patches `DB_PATH`, `ROOT_DIR`, flags, `publish_state`, `send_system`, `recovery_email.current_state` and `notifications.store.put`; every address is `@example.test`. A fake client signs with real Ed25519 and ML-DSA-65 keys, and signs every write as its device the way the real client must (§1.3a). Real `user_sessions` rows. |
| `test_wire.py` | The canon, the hash vector and the chain, b64u, `L()`, `kid`, and the Ed25519 vector. |
| `test_package.py` | Routes, schema, live area, jobs, flag registration and default off, the exported API, the feed kind, `vault_rel`, flag off → 404 everywhere, 401 signed out, XSRF. |
| `test_accounts.py` | A 4500-entry log (pages of 2000 / 2000 / 504 oldest first through `/people` and `/log/<user>`, interleaved with another person's entries, the whole chain verifying from generation 1, `logNext` null at the end); `after_<user>` for a pinned head; bad `after`. Unlock signatures (setup: a bad, changed-after-signing, other-user or missing `sig`; served back unchanged and in the log; `POST /unlocks` needs the current generation, also after a rotation; rotation takes new signatures or unchanged carried-over ones, not a changed old-gen one or a stranger's; reset against the new bundle); `/me` devices with `record` and `cert` (pending and active). Setup, the log, every 422 / 413 path, unsafe numbers, `VERIFY_PQ`, `/me`, migrations, unlocks, rotate atomicity (`incomplete`, bad cert, nothing changes), rotate `prev`, rotate marks spaces, reset (a fresh sign-in: none, 11 minutes old, someone else's, checked before the body, 9 minutes old works; nothing changes when refused; the email and the `keys.reset` entry with the device name and time), the kit email (masking, `no_address`, `not_sent`, size, 429), people (ETag / 304, limits). |
| `test_devices.py` | Leaving on sign-out (`?leaving=1` from the device itself: removed, sessions revoked, `why:"left"`, chain intact, no rotation; from another device or without the flag: rotation; the query is signed); removed devices in `/people` with `{record, cert, state, removedAt}` (not ones removed while pending; the ETag changes). Pending → approved (email and Notifications), self-approve, approve permissions and signature checks, create rules, rename, remove (two linked sessions revoked, the other session kept, `rotate_needed`, log, 401 `device_removed`), pending removal, last seen once a minute, the inactive sweep and admin days, link pruning. |
| `test_spaces.py` | `self:` epochs; stale / not ready / missing wraps; signature, `by`, `space`, wrong key and member checks; ignored wraps; public spaces; unknown kinds; legacy epoch 0; batch; grants (add → grant → fill → newcomer's wrap; `no_key`); remove → wrap gone + rotate; ready events; off newcomers; a failing resolver; `require_sealed`; `is_sealed`; `sealed_push`; `forget_space`; joining the caller's transaction; two devices racing for epoch 1 on real threads (exactly one wins, the other gets `stale_epoch`). |
| `test_vault.py` | `vault-shared` (newest first, pointers only, not the owner's own, leaving and removal drop it, 401 signed out, 404 with the flag off); Manifest rev 409, root key and parent rules, owner-only writes and limits, delete only when empty (revokes links), shared folders (member read, subfolder through the parent, epoch and leave → rotate), member objects with Range, guest links (Range 206 / 416 / suffix / HEAD, objects outside the link, `opens`), the whole-folder manifest, expiry, revoke, share rules, the guest page (503 not built, 200 with tags, 410 without scripts), the symlink escape. |
| `test_reqsig.py` | The request-signature vector; the check itself (stale either way, replay, missing, malformed, a bad signature); the replay cache expiring after 10 minutes. Over HTTP: a valid signature; a wrong key (a stranger, or another of the person's own devices); an old and a future `ts`; a replay; a changed body, query or method (nothing changes); missing or unknown devices; percent-encoded space paths. A pending device refused (403) on 13 other writes, from rename and remove to epochs, vault writes and the kit email, with nothing changed; its own record, self-approve and reset allowed. Setup, a new device and reset checked against the body's record (a wrong signer is 401; a record that isn't the header's device is 422). |
| `test_admin_limits_jobs.py` | Admin settings (audit, validation, 403) and people; write, migration, device and public limits and refill; size limits (wrap, batch, body); the sweep (membership catch-up, round-robin); vacuum (not due, running, nothing, the main DB plus a chat mailbox, once a night, a real VACUUM); stalled running migrations; live events only to the people affected. |

## 5. Requests for other owners
1. **Foundation (`/api/next/me` or `/api/me`):** report `e2ee` among the flags, so the shell knows whether to load the keys code. A shell-side consumer of `keys.live_areas()` already works through the hook.
2. **Edge / Authentik:** let `/v/*` and `/api/public/vault/*` through without sign-in, as for the public booking pages. Until then guest links only work for signed-in people. Also, pass `/api/keys/*` request targets through unchanged (no path normalising or re-encoding), or every request signature fails with `signature`.
3. **CSP for `/v/<id>`:** the guest page needs `'wasm-unsafe-eval'` in `script-src` if the web build's crypto uses WebAssembly. The page uses `BaseHandler._set_csp_header()` as it is.
4. **Builder F (Encrypted storage):**
   - add the `.aird-vault` prefix to `aird/core/user_storage.py` and the path guard in the old file handlers (use `keys.vault_rel`);
   - upload objects to `.aird-vault/<folderId>/<objectId>.e2e` through the existing upload routes;
   - members of a shared folder download through `/api/keys/vault/<owner>/<folderId>/o/<objectId>`;
   - before F's guard lands, the old file pages can list, rename or delete files under `.aird-vault`. Nothing writes there while the flag is off.
5. **Builder B (web library):**
   - run `vectors.json` through `aird.next.keys.verify` (with `VERIFY_PQ = True`) and `wire.entry_hash`;
   - send space ids URL-encoded in the path;
   - send `X-Aird-Device` on every `/api/keys/*` call, and `X-Aird-Device-Sig` on every write (§1.3a and the vector in §2), signing the exact request target you send (with its percent-encoding and query) and the exact body bytes;
   - on `401 bad_device_sig` `stale`, sign again with a fresh `ts` (the device clock may be off; the server allows 5 minutes); never resend the same signature;
   - send the kit email after setup, from the new device; call `POST /api/keys/spaces/batch` only from an active device (use `GET /api/keys/spaces/<space>` otherwise);
   - treat `401 device_removed` as "clear keys".
6. **Section builders:**
   - call `keys.register_space_kind` at import;
   - call `keys.members_changed` after membership changes;
   - call `keys.require_sealed` on writes;
   - call `keys.forget_space` on delete;
   - call `keys.check_migration_rate` on their own migration PUTs;
   - the chat package should keep `mailbox_path_for` stable, because the vacuum job uses it.
7. **Builder G / Notifications:** two new feed kinds, `keys.device` and `keys.reset`, in group `security`, registered with `GROUP_OF.setdefault` like refs and tags. Add a label or icon for them in the Notifications page if groups are shown.
8. **Environment:** `.venv` lacks `pytest-xdist` (needed by `pytest.ini`'s `-n 18`) and `fastjsonschema` (needed by several other `tests/next` packages: calendar, share, account, booking, mail, timers, contracts, push).
9. **Builder C (key screens) and the shell:** on `403 fresh_sign_in` from reset, send the person to sign in again (a new Aird session), then let them retry. Do it before showing the new recovery kit, since a refused reset changes nothing.
10. **Edge / Authentik:** "sign in again" should make Authentik ask for the password again (for example `prompt=login` or a short `max_age` on that flow). Otherwise a still-valid Authentik session can mint a fresh Aird session without the person being there.

## 6. Open risks
1. **Reset and sign-in.** A reset now needs an Aird session less than 10 minutes old, and the person is emailed and notified when one happens. An old stolen cookie can't reset any more. What is left: someone who can sign in (they know the password, or a still-valid Authentik session silently creates a new Aird session, see Request 10) can still reset within those 10 minutes. The email and the contacts' key-change warning make that visible, but they don't stop it.
2. **Per-process caches.** The replay cache and the rate limits are per process. With several workers, a captured signature could be replayed once on each other worker within its 5-minute window (it is only useful for the exact same request), and the rate limits multiply by the number of workers.
3. **Clock skew.** A device clock more than 5 minutes off is refused (`stale`) until the client corrects for it, for example from the server's `Date` header.

## Wave 4 (after staging)

### VACUUM after any later move (Builder M)
Old readable text survives a move to sealed form in SQLite's free pages, in FTS5 index segments and in the WAL. Before this, `keys.vacuum` only ran after a migration recorded in `e2e_migrations` finished. Now any code that turns a space end-to-end, or replaces a readable item with its sealed form, records "something moved", and the nightly job cleans every database that held it.

**For Builder K (and anyone else replacing readable rows): `aird.next.keys.vacuum.mark_dirty`** (also `keys.mark_dirty`)
```python
from aird.next.keys import vacuum
vacuum.mark_dirty()                        # the main DB
vacuum.mark_dirty("chat:ana", "chat:ben")  # these people's chat mailboxes (mailbox_path_for)
vacuum.mark_dirty(box.path)                # any other SQLite file, by absolute path
vacuum.mark_dirty("main", conn=conn)       # inside your own transaction on the main DB
```
- Call it **after** your own write commits, for example after the mailbox transaction that replaced the readable message. If the mark ends up older than your commit, tonight's VACUUM could run before the rows changed.
- It never raises (it logs a warning instead) and does nothing with the `e2ee` flag off. Names that aren't `main`, `chat:<user>` (no `/` or `\`) or an absolute path are ignored, with a warning.
- It is cheap: one upsert into `e2e_vacuum(store, marked_at)` on the main DB. Calling it once per message is fine, and once per batch is better.

**Already marked by this package:**
- `spaces.new_epoch` at epoch 1 (`_turned_e2e`) marks the main DB for every kind except `self` and `vault` (`SEALED_FROM_START`). For `chat` it also marks `chat:<member>` for each member.
- `keys.check_migration_rate(user)`, which every section's migration PUT already calls (lists, polls, meet, tags, lists' move on open), now also marks the main DB.

**The job (`upkeep.vacuum`).** It is still checked every 15 minutes and runs at most once a night (03:30 to 05:00), and only when a migration finished **or** something is marked.
- A `running` migration still holds it back.
- Targets: the main DB first, then `chat:<user>` mailboxes, then absolute paths, deduplicated by real path, so each file is cleaned once.
- For each file:
  - FTS5 `optimize` on every FTS5 table, so deleted tokens leave the index;
  - `VACUUM`;
  - `wal_checkpoint(TRUNCATE)`, retried up to 3 times, 1 s apart, while a reader holds the log, and logged if it is still busy.
- A store's mark is cleared only when its file was cleaned, and only for marks older than the run's start minus 5 minutes (`GRACE_MS`). A move racing the job is cleaned the next night.
- Marks for a store whose file no longer exists are dropped.

**Files:**
- `aird/next/keys/vacuum.py` (new);
- `upkeep.py` (`_optimize_fts`, `_checkpoint`, `_path_of`, `_targets`, `vacuum`);
- `schema.py` (table `e2e_vacuum`);
- `spaces.py` (`_turned_e2e`);
- `__init__.py` (`mark_dirty`, `check_migration_rate`).

**Tests: `tests/next/keys/test_vacuum.py`, 15 tests, all pass.**
- Marks:
  - names, newest time, flag off, never raises;
  - a section PUT marks;
  - first key marks, but not for `self` or on epoch 2;
  - a chat's first key marks each member's mailbox.
- The job:
  - marks alone are enough;
  - once a night;
  - nothing marked does nothing;
  - grace;
  - a failed VACUUM keeps the mark;
  - one VACUUM per file;
  - a running migration holds it back;
  - a real WAL database with an FTS5 table and an idle open app connection: the word is gone from the file and the WAL, and the WAL is truncated. This fails with either the optimize or the checkpoint removed;
  - checkpoint retry while busy.

All of `tests/next/keys` (173 tests) and the lists, polls, tags and meetings e2ee tests (57) pass.

**What's left:**
- Builder K still has to call `mark_dirty("chat:<user>", …)` wherever chat replaces a readable message with its sealed form outside a recorded migration.
- With the flag on, every section migration PUT and every new shared space now leads to that night's VACUUM. It is capped at once a night, but on a large main DB it is a nightly full rewrite while people keep moving things.
- There is no Python linter in `.venv` (no ruff or flake8), so the Python wasn't linted.
