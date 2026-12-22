# Builder B: web crypto library `web/src/lib/e2ee`

What was built against `docs/e2ee-format.md` and `docs/e2ee-api.md` §2, how it differs, and what other builders need to do. Nothing here runs unless the page imports `@lib/e2ee`, the `e2ee` flag is on, and the server answers `/api/keys/me`. Today only `kit/e2ee/lib.ts` and `shell/sign-out.ts` import it, both with `import()`, so it is never in the shell's first chunk.

## API changes
These are changes to the §2 surface, newest last. Any signature not listed here is as in `e2ee-api.md` §2.

- **New: `configureE2EE(config)`**, exported from `@lib/e2ee`.
  - Why: `lib/` may not import `@engine` or `@shell` (the `aird-web/boundaries` lint rule). So, as with `lib/refs`, the page hands the library what it needs before calling `startE2EE()`:
  ```ts
  configureE2EE({
    http: getEngine().http,          // required
    user: me.value.user.username,    // the signed-in username
    flags: me.value.flags,           // flags.e2ee === false keeps the state 'disabled'
    followTopic: () => getEngine().watch({ source: 'keys', account: 'me', type: 'Key' }, []).close(),  // optional
    worker: () => new Worker(workerUrl('keys')!, { type: 'module' }),  // optional, see "Worker" below
    // Also optional: live (a socket with subscribe(); default chatSocket()),
    // host (default location.hostname), deviceName (default: from the user agent).
  });
  await startE2EE();
  ```
  - `startE2EE()` keeps its signature.
  - The state stays `disabled` if `http` was never configured, or if `/api/keys/me` answers 404 or `disabled`.
- **New, asked for by C in `kit/e2ee/lib.ts`:**
  - `newRecoveryKit(): Promise<{words}>`
  - `keyChanges(): Promise<readonly KeyChange[]>`
  - `acceptKeyChange(user): Promise<void>`
  - `openKitBlob(blob, code): Promise<string[]>`
  - `KeyChange` is exported from `@lib/e2ee/types` in C's shape: `{user, at, kind?: 'reset'|'broken'|'changed'}`.
- **`locked` vs `pending`:** `startE2EE()` does not register a device by itself.
  - If the server has no device for this browser yet, the state is `locked`.
  - `requestApproval()`, or any `unlockWith*`, registers the device. The state then becomes `pending` (or `on`).
- **New: `emailKit(blob): Promise<{sentTo}>`.** The kit email is a write, so it must be device-signed (format §3.0), and `emailKit` signs it. Send it after `setUp()` resolves.
- **New: `kitTextFor(words): string`**, the kit text with this site and user filled in.
- **New: `keysRequest(method, path, json?)` and `deviceHeaders(method, pathAndQuery, bodyText?)`.** They are for anyone else who calls `/api/keys/*`, such as the vault routes or migration PUTs.
  - `keysRequest` signs the request, sends it, and retries once after a `stale` refusal.
  - `deviceHeaders` gives the two headers for a body you send yourself. Sign exactly the text you send.
- **`space(id, options?)`**: `options` is `{ legacyKey?: () => Promise<Uint8Array | null>; cutHistory?: boolean }`.
  - There is one handle per space id. Options passed later replace earlier ones.
  - `callKey(room, epoch?)`: `epoch` defaults to the newest. Pass the epoch the call started in, so people who join late get the same key.
  - The handle has these extras beyond §2.3: `epoch` (a getter), `stale()` (ask the server again next time), `rotate()`, `grant(epoch, members)`, `openLegacy({iv, ct}, aad?)`, `legacyKey()` and `forget()`.
  - `setLegacyKeySource(kind, (spaceId) => Promise<Uint8Array | null>)` registers the legacy-key hook for every space of one kind. Builder D uses `'chat'`.
- **`decryptRange(fetchCipher, size, key, a, b)`**:
  - `a` and `b` are **inclusive** plaintext offsets, as in an HTTP Range.
  - `fetchCipher(a, b)` is asked for inclusive ciphertext offsets too, so it can be passed straight to a `Range: bytes=a-b` fetch.
  - A `b` past the end is clipped. `b < a` gives an empty result.
- **New: `fileKeyOf(header, containerKey): Promise<CryptoKey>`** gets the file key from a file's header. It is for sharing one file (format §7).
  - For the same reason, `encryptFile(...).fileKey` is **extractable**. Container keys are not.
- **Unlock records carry a `sig` field.** This is a format addition (see Requests).
  - `sig = hsign(account gen, "unlock", {v:1, user, kind, id, params, pub})`.
  - Rotation won't wrap the new AMK for an unlock that none of the account's generations signed. It rejects with `E2EEError('unlock_unsigned')`. That way a server can't slip in its own unlock method.
- **`resetAccount()`** rejects with `E2EEError('fresh_sign_in')` when the server answers 403 `fresh_sign_in` (the session is older than 10 minutes). Send the person to sign in again.
- **`safetyNumber(user)`**:
  - For someone who hasn't turned encryption on, it gives `{digits: '', qr: '', changed: false}`. C's page treats empty digits as "not on".
  - Otherwise `digits` is 12 groups of five digits, separated by spaces.
- **`confirmKitWord(words: string[], index, answer)`**: the signature is as in §2. The answer is trimmed and compared case-insensitively.

- **Unlocks check the keyring (lead, 2026-12-20).** Every `unlockWith*`, the open from this device's wrap (start, after an approval or a rotation elsewhere) now rejects with `E2EEError('key_change')` when the opened keyring isn't the published account (see "Keyring check" below). `startE2EE()` and `refreshState()` reject with it too; the state is then `locked`.
- **`signOutClear()` tells the server first (lead, 2026-12-20):** `DELETE /api/keys/devices/<this id>?leaving=1`, device-signed, at most 4 s, errors ignored; then it wipes as before.
- **New (lead, 2026-12-20), for chat (format §6.2):**
  - `deviceOf(user, deviceId): Promise<DeviceLookup | null>`: one of `user`'s devices from their verified key log, `{record, ed, state: 'active' | 'removed', removedAt: number | null}`. Asks again once when the cached answer doesn't know the device.
  - `checkMessageSig({user, dev, sig, space, e, iv, ct, at}): Promise<MessageVerdict>`: `'ok' | 'after_removal' | 'bad' | 'unknown' | 'key_change'`. `after_removal` is a good signature on a message newer than the device's removal ("sent after this device was removed").
  - `signMessage({space, e, iv, ct}): {dev, sig}`: this device's signature for a message it sends.
- **Wave 3, the integration round (lead, 2026-12-20).** Details in "Wave 3" at the end.
  - `SpaceHandle.openPush(sealed): Promise<{title, body, url?}>` opens a notification sealed with `sealPush`. It makes the service worker's checks.
  - `setLegacyKeySource(kind, source)` now also reaches handles made before it was called, the grants worker's included.
  - New exports:
    - `person(user)`, `isOn(user)` and `type Person`;
    - `decipher(fileKey, plainSize)`, `decipherBlob(cipher, fileKey, type?)`, `parseHeader`, `HEADER_BYTES`, `cipherSizeOf`, and the types `FileHeader`, `DecipherRead`, `FetchCipher`;
    - `openStream`, `forgetAllStreams`, `StreamSource`, `OpenStream`.
  - `signAsMe(label, record | (gen) => record): {gen, sig, record}` and `checkSignedBy(user, gen, label, record, sig): Promise<boolean>`.
  - `runMigrations(sections?, {again?})`: `sections` is a list of section ids. Tests may pass their own loaders instead. A call made during a run is queued.

**Error codes** (`E2EEError.code`):
- Account and setup: `disabled`, `locked`, `exists`, `fresh_sign_in`, `no_unlock`, `unlock_unsigned`.
- Kit and secrets: `bad_kit`, `bad_code`, `wrong_secret`.
- Passkeys: `passkey_unsupported`, `passkey_cancelled`.
- Devices: `fingerprint_mismatch`, `not_yours`, `device_unknown`.
- Spaces and content: `no_key`, `not_member`, `key_change`, `not_e2e`, `bad_file`.

Server errors the library doesn't map come through as the engine's `EngineError`.

## Module map
Everything is under `web/src/lib/e2ee/`. Each file starts with a comment saying what it does and why.

| File | What |
|---|---|
| `index.ts` | The public surface (§2), plus `safetyNumber`, `signOutClear` and `plainSize`. It wires three hooks: opened → grants worker; rotation needed → `rotateNow`; device cleared → forget. |
| `types.ts` | Public types: Bundle, HybridSig, Wrap, Unlock, DeviceRecord, MeInfo, PendingDevice, SpaceStatus, SealedPush, SpaceHandle, SearchDoc/Hit, EncryptedFile, KeyChange and others. |
| `config.ts` | `configureE2EE` and its getters. |
| `errors.ts` | `E2EEError`, `isE2EEError`. |
| `api.ts` | Every `/api/keys/*` route. It signs writes with the device key (§3.0) and retries after clock skew, handles `device_removed`, and URL-encodes path segments. |
| `live.ts` | Follows the live topic `keys` (an engine watch plus `live_state` frames on the chat socket) and tells listeners. |
| `store.ts` | IndexedDB `aird-e2ee` (record shapes below). |
| `grants.ts` | The grants worker: polling, single-flight, backoff. |
| `heavy.ts`, `worker.ts`, `worker-client.ts` | Argon2id and bulk wraps. They run in a comlink worker when one is configured, otherwise on the page. |
| `crypto/bytes.ts` | Strict b64u, standard base64 for old chat keys, UTF-8, concat and compare, u32be, wipe, `FormatError`. |
| `crypto/canon.ts` | canon JSON (format §0). It gives the same text as Python's `json.dumps(sort_keys, compact, ensure_ascii=False)`. |
| `crypto/label.ts` | `L(label)`. |
| `crypto/random.ts` | The one random source (`randomBytes`, swappable with `setRandomSource`) and `testDrbg(seed)`. Every function that draws random bytes also accepts an `rng`. |
| `crypto/hash.ts`, `hkdf.ts`, `aead.ts` | SHA-256, HMAC and kid; HKDF-SHA-256 (WebCrypto); AES-256-GCM (WebCrypto). |
| `crypto/kem.ts` | X-Wing key pairs from a 32-byte seed; `wrap` and `unwrap` (format §1). |
| `crypto/sign.ts` | `hsign`/`hverify` (Ed25519 + ML-DSA-65, hedged by default, `'deterministic'` for vectors); `dsign`/`dverify`; raw Ed25519. |
| `crypto/argon2.ts` | Argon2id (hash-wasm) with parameter checks. `m` must be at least 19456 KiB unless a test allows weak parameters. |
| `account/session.ts` | The state signals and the open session (user, device, AMK, keyring). |
| `account/keyring.ts` | Generations; sealing and opening the keyring; bundles and their `self` and `prev` signatures. |
| `account/unlocks.ts`, `methods.ts`, `kit.ts`, `passkey.ts` | Unlock key pairs and signed unlock records; the recovery kit (BIP-39, 24 words) and the locked kit blob; passphrase; passkey PRF. |
| `account/open.ts`, `start.ts`, `setup.ts`, `unlock.ts`, `rotate.ts` | Opening the account on this device; `startE2EE`; setup, reset and unlock methods; the three unlocks; rotation (§3.1). |
| `devices/local.ts`, `fingerprint.ts`, `approve.ts`, `name.ts` | This device's keys (under a non-extractable wrap key); fingerprint, QR and six words; approving and removing devices; a device name from the user agent. |
| `people/log.ts`, `verify.ts`, `pins.ts`, `safety.ts`, `index.ts` | The key-log chain; verifying a person (bundles, certs, log); TOFU pins and key changes; safety numbers; a 60 s cache. |
| `spaces/derive.ts`, `sealed.ts`, `push.ts`, `legacy.ts`, `space.ts`, `index.ts` | Keys derived from an epoch key (commit, sub keys, prevCt, call key); sealed fields and push text; opening push text with the service worker's checks; the legacy-key sources; the space handle. |
| `account/signed.ts` | `signAsMe` and `checkSignedBy`, for self-signed data in sections. |
| `files/format.ts`, `encrypt.ts`, `decrypt.ts`, `image.ts` | The §7 file object; `encryptFile`, `decryptRange`, `decryptBlob`, plus `decipher` and `decipherBlob`, which take the file key; thumbnails and cleaned photos. |
| `stream.ts` | The page side of the service-worker stream (`/__e2ee/<token>`). It moved here from `apps/files/vault/stream.ts`. |
| `search/tokens.ts`, `search/index.ts` | The on-device encrypted index (§2.5). |
| `testing/fake-server.ts`, `testing/browsers.ts` | Test-only. An in-memory `/api/keys` with the server's main checks, and several "browsers", each with its own module copy and IndexedDB. |
| `vectors.test.ts`, `vectors.json` | Test vectors for every wire format. |

## How it behaves (what the format doesn't spell out)
- **startE2EE** reads `/me` and sets the state:
  - Encryption off → `off`.
  - Encryption on, and the server knows this browser's local device as active → `on`. Before that it opens the AMK and the keyring. The AMK is kept sealed on this device; after a rotation on another device it comes from the server's `thisDevice.wrap`. Then it starts the grants worker, and rotates if `rotateNeeded` is set.
  - This device is pending → `pending`, and it polls `/me` every 15 s.
  - Otherwise → `locked`.
- **Unlocking** (`unlockWithPassphrase`, `unlockWithKit`, `unlockWithPasskey`):
  1. Registers this device if needed.
  2. Opens the AMK from the matching unlock method.
  3. Self-approves: `POST devices/<id>/approve` with `via`.
- **Approving another device:**
  - `findPending({qr})` recomputes the fingerprint from the record the server serves. If it differs from the one in the QR, it throws `fingerprint_mismatch`.
  - `findPending({words})` returns only a pending device whose words match.
  - `approve(device)` signs the cert with the newest generation and wraps the AMK for the device.
- **Removing a device** (`removeDevice`):
  - This device: forget everything stored here.
  - Another device: `DELETE` it, then run `rotateNow()` in the background.
- **Rotation** (`rotateNow`, single-flight):
  - A new AMK and generation; the keyring sealed again.
  - The new bundle is signed by itself and by the previous generation.
  - Every unlock method is wrapped again. Each must carry a valid `sig` from one of my generations.
  - Every active device gets a new cert and wrap. Each device other than this one must already have a cert from one of my generations, or rotation stops with `device_unknown`.
- **People:** every answer from the server is verified:
  - the log chain;
  - each bundle's `self` and `prev` signatures;
  - the newest bundle matches an `account`, `rotate` or `reset` log entry;
  - each device cert comes from a bundle in the chain, and the device is listed in a `device-add` entry.
- **Pins** record generation 1's identity, plus the newest log hash and seq.
  - A new identity, with the pinned log still intact, is a `reset`.
  - A log that shrinks or forks, or an answer that fails verification, is `broken`.
  - Until the change is accepted (`acceptKeyChange`), spaces won't wrap keys for that person, and making an epoch fails with `key_change`.
- **Spaces:**
  - The newest epoch's record must verify. The signature must come from one of the signer's verified generations, and the signer must be a member (unless the server says `rotateNeeded`).
  - Its commit must match the unwrapped key.
  - Older epochs come down the `prevCt` chain and are checked by their commit.
  - Keys are kept per epoch in IndexedDB, sealed under the device wrap key.
  - Making an epoch retries once on 409 or 422: a stale epoch, missing wraps, or a member's newer key.
- **Grants worker:**
  - It runs every 60 s, and 1 s after a `keys` live event. The event also drops cached people and space answers.
  - After errors it waits 2, 4 and 8 minutes, then 15.
  - It leaves ready chat spaces alone until `setLegacyKeySource('chat', …)` is registered; otherwise they would lose epoch 0. They show up in `lastGrantsReport().skipped` as `legacy_hook`.

## IndexedDB `aird-e2ee` (version 1)
`signOutClear()` and a removed device delete the whole database. CryptoKeys are stored as structured-clone CryptoKey objects, and none can be extracted.

| Store | Key | Value |
|---|---|---|
| `device` | `'device'` | `{user, id, wrapKey: CryptoKey (AES-GCM), sealed: {iv, ct}, record: DeviceRecord, createdAt}`. `sealed` = AES-GCM(wrapKey, canon({enc: b64u X-Wing seed, ed: b64u Ed25519 seed, amk?: b64u})), aad `L('device\|<user>\|<id>')`. |
| `device` | `'search'` | `{enc: CryptoKey (AES-GCM), mac: CryptoKey (HMAC-SHA-256)}`, made on first use. |
| `spaceKeys` | `'<space>\|<epoch>'` | `{space, epoch, field?: CryptoKey, file?: CryptoKey, push?: CryptoKey, legacy?: CryptoKey, keyCt: {iv, ct}, at}` (field notes below). |
| `pins` | username | `{user, gen1: {ed, pqHash}, logHash, logSeq, seenAt, facts?: {'<kind>\|<subject>': {seq, body, at}}, change?: {kind, at}}`. `logSeq`/`logHash` are the verified head; `facts` the log up to it, boiled down (see "The key log in pages"). |
| `search` | `k` (keyPath) | `{k, sp, toks, iv, ct}` (field notes below). Indexes: `toks` (multiEntry) and `sp`. |

The `spaceKeys` fields:
- `push` is `sub(K_e,'push')`, an AES-GCM key that can **only decrypt**. The service worker opens push text with it (format §8): aad `L('push|<space>|<e>')`, plaintext canon `{title, body, url?}`.
- `legacy` is epoch 0's key K_0 (format §6.4).
- `keyCt` is K_e sealed under the device wrap key, with aad `L('space-key|<space>|<epoch>')`.

The `search` fields:
- `k` = b64u HMAC(`'doc|'` + id).
- `sp` = b64u HMAC(`'space|'` + space).
- `toks` = b64u HMAC(`'tok|'` + token)[0..12], one per token.
- `ct` = AES-GCM(enc, canon(doc)), aad `L('search-doc')`.

## Worker
`worker.ts` exposes `{argon2id, wrapMany, ping}` through comlink.

The build makes worker entries only for the engine worker and for section workers (`apps/<id>/workers/<name>.worker.ts`), and `lib/` may not add one. So **C** needs to add `web/src/apps/keys/workers/keys.worker.ts`:
```ts
import { startE2EEWorker } from '@lib/e2ee/worker';
startE2EEWorker();
```
and pass `worker: () => new Worker(workerUrl('keys')!, { type: 'module' })` to `configureE2EE`.

The client pings the worker first and waits up to 5 s. If the worker doesn't answer, or none is configured, the work runs on the page. That still works, but a 64 MiB Argon2 then blocks the page for about a second.

## Tests
- **Command:** `npx vitest run --config web/vitest.config.mjs src/lib/e2ee`
- **Result:** 8 files, 81 tests, all passing, in about 14 s. The passphrase tests use the real 64 MiB Argon2. A ninth file, `perf.bench.test.ts`, is skipped unless `E2EE_PERF=1` is set.
- **Setup:**
  - fake-indexeddb;
  - a fake `/api/keys` that refuses what A's server refuses: bad device signatures, stale timestamps, replays, missing wraps, stale epochs, bad certs, and a reset without a fresh sign-in;
  - several browsers in one test.

What each file covers:
- `crypto/crypto.test.ts`:
  - encodings, canon, AEAD, HKDF;
  - wrap: wrong ctx, wrong key, tampered;
  - signatures: wrong label, changed object, swapped halves;
  - Argon2 parameters.
- `account/account.test.ts`:
  - setup: every write signed (checked against the record's key); a second setup refused; the flag off;
  - devices: approve by QR and by words; a record the server swapped (`fingerprint_mismatch`); someone else's QR (`not_yours`);
  - unlocking: by kit text and by passphrase, including a wrong passphrase; a kit with a bad checksum;
  - remove and rotate: gen 2; other devices keep working; the removed one is cleared; the passphrase still unlocks;
  - an unsigned unlock refused;
  - clock skew retried with a fresh signature;
  - reset needs a fresh sign-in;
  - sign-out deletes the database;
  - the locked kit.
- `spaces/spaces.test.ts`:
  - waiting for members; epoch 1; seal and open between members; JSON;
  - a value moved to another field, and `openSafe`'s lock;
  - grants for a newcomer;
  - rotation after a removal, with prevCt: the new member reads old content; the removed one can't read new content;
  - the grants worker making and rotating epochs, and skipping chat without the hook;
  - push text under 3 KB, opened with the kept push key;
  - call and file keys the same for every member;
  - legacy epoch 0;
  - a forged record (`key_change`) and a wrong commit (`no_key`);
  - `not_member`;
  - a member's reset blocks wrapping until it is accepted;
  - safety numbers the same both ways.
- `files/files.test.ts`:
  - three segments with a short last one; an empty file;
  - every kind of range, fetching only the segments needed;
  - any slicing gives the same bytes; the file key;
  - failures: cut at a segment boundary and inside a segment; reordered; extended (a duplicated segment, trailing bytes); a changed byte, header, reserved byte or magic; the wrong container key;
  - thumbnails and photos with a stand-in canvas: WebP only when the output really is WebP, else JPEG; never the original.
- `people/people.test.ts`:
  - A's log vector; chain breaks;
  - a bad self signature, a forged cert, a bundle missing from the log;
  - a generation not signed by the one before;
  - pins: first sight, a shrunk log, a fork, a reset, accepting;
  - safety numbers.
- `search/search.test.ts`:
  - tokens, prefixes, accents;
  - ranking, kinds, limit;
  - replace, remove, removeSpace, clear;
  - nothing readable is stored.
- `units.test.ts`:
  - A's request-signature vector, and what the signature covers;
  - fingerprints, QR and words; device names;
  - kit words found in pasted text;
  - the sealed form; cutting UTF-8; fitting a push;
  - passkey setup and unlock with a stand-in authenticator (PRF output only at `get()`, as in Chrome); a cancelled prompt; no PRF;
  - grants backoff.
- `vectors.test.ts`:
  - makes every vector from fixed seeds and compares it with `vectors.json`;
  - writes the file when it is missing, or with `E2EE_WRITE_VECTORS=1`;
  - also checks A's numbers literally.

**Cross-check with the server:** I ran every vector in `vectors.json` through A's Python checks. All pass.
- The checks used: `aird.next.keys.verify` with `VERIFY_PQ = True`, so `cryptography` verified the ML-DSA-65 signatures (a tampered message fails); `wire.canon`, `wire.kid`, `wire.entry_hash` and `reqsig.check`.
- What passed:
  - the bundles and `prev`;
  - the three unlocks and their `sig`;
  - the device record;
  - the epoch record and its signature;
  - the shapes of the sealed field and sealed push;
  - the log hashes;
  - the request signature.

The script was read-only; nothing was written to A's code:
```python
import json, sys; sys.path.insert(0, '.')
from aird.next.keys import verify, wire, reqsig
verify.VERIFY_PQ = True
v = json.load(open('web/src/lib/e2ee/vectors.json'))
k = v['keyring']; verify.check_prev(verify.bundle(k['bundles'][1], 'asha', gen=2), verify.bundle(k['bundles'][0], 'asha', gen=1))
# … likewise for hsign, dsign, unlocks (+sig), device, epoch (+sig), field, push, log, request
```

## Performance
Measured with node 26 under vitest on this VPS, while tsc and eslint were running alongside, so these are on the slow side.

| What | Time |
|---|---|
| X-Wing keygen from a seed | 11 ms |
| `wrap` (X-Wing encapsulate + HKDF + AES-GCM) | 42 ms |
| `unwrap` | 11 ms |
| `hsign` (Ed25519 + ML-DSA-65, hedged) | 34 ms |
| `hverify` | 10 ms |
| Argon2id, m = 64 MiB, t = 3, p = 1 | 1.26 s (0.54 s on an idle machine) |
| File, 64 MiB | encrypt 39 MiB/s, decrypt 34 MiB/s |

- To measure again: `E2EE_PERF=1 npx vitest run --config web/vitest.config.mjs src/lib/e2ee/perf --silent=false`.
- Gzipped sizes: hash-wasm's Argon2 is about 11 KB; X-Wing + ML-DSA + Ed25519 about 34 KB. Only the lazily loaded library pulls them in.
- A new epoch for a 50-member space costs about 2 s of wraps on this machine. `wrapMany` runs in the worker when one is configured.

## Requests
**C (screens: `apps/keys`, `kit/e2ee`):**
1. Add the worker file and the `worker` option (see "Worker").
2. Send the kit email with `emailKit(blob)`, or at least with `keysRequest` or `deviceHeaders`.
   - Today `apps/keys/api.ts` posts `kit-email` with only `X-Aird-Device`. A's server now refuses that, because writes need `X-Aird-Device-Sig`.
   - Send it after `setUp()` resolves.
3. `resetAccount()` can reject with `fresh_sign_in`. Send the person to sign in again, then bring them back.

**The lead (format and engine):**
1. **Engine 401s.**
   - The problem: the engine's http turns every 401 into `auth_expired` and calls `onAuthExpired`, which pauses the outbox. A's `/api/keys/*` also answers 401 for `bad_device_sig` and `device_removed`, so a stale clock or a removed device looks like a lapsed session.
   - The library recovers: it signs again once, and it clears a removed device. The outbox still pauses.
   - Suggested fix: treat a 401 as `auth_expired` only when the body's `error` is not `bad_device_sig` or `device_removed`. Also keep the body's `error` code on the `EngineError`. Today `detail` replaces it as the message, and other fields are lost.
2. **Safety-number format text.**
   - The problem: format §4 asks for the first 30 bytes as 12 groups of five digits, each group 5 bytes mod 100000. That needs 60 bytes; 30 bytes make only six 5-byte chunks.
   - What I built: six 5-byte chunks, each big-endian mod 10^10, each written as two groups of five digits. That gives 12 groups and 60 digits. The QR is `aird-safety:1:b64u(low id ‖ high id)`.
   - The ask: write that into the format and the Android brief, or tell me the intended rule.
3. **Unlock `sig`.**
   - Please add to format §3: every unlock carries `sig = hsign(gen keys, "unlock", {v:1, user, kind, id, params, pub})`, and rotation must refuse to wrap for an unlock without a valid one.
   - Android (J) must sign its unlocks too. Otherwise the web refuses to rotate (`unlock_unsigned`).
4. **Android vectors:** `web/src/lib/e2ee/vectors.json` is ready. Each section names its DRBG seed and says what it shows.

**A (server):**
1. `/me` devices: please keep `record` and `cert` on every pending and active device.
   - `findPending` needs the records of pending devices.
   - `rotateNow` needs the records and certs of active devices.
   - The library falls back to `GET /people?u=me` for records, but certs only come from `/me`.
2. Keep accepting the unlock's extra `sig` field, storing it, and including it in the body of `unlock-set` log entries. `verify.unlock` and `unlock_public` already do this; please don't strip it.

**D (chat):**
- Register `setLegacyKeySource('chat', (spaceId) => …)` before chats can become end-to-end. The hook returns the 32-byte conversation key, or null.
- Read old messages with `space(id).openLegacy({iv, ct})`. It accepts standard base64, and the aad defaults to the conversation id.
- Until the hook exists, the grants worker leaves ready chats alone.

**F (files):**
- Download with `decryptRange`. Its offsets are inclusive, so `fetchCipher` maps straight to `Range: bytes=a-b`.
- Share one file with `fileKeyOf(header, containerKey)`.
- The vault routes are writes too, so use `keysRequest` or `deviceHeaders`.

**Service worker owner:**
- Open `payload.e2e` with the `push` key from `spaceKeys['<space>|<e>']`. It is a decrypt-only AES-GCM key; the aad is `L('push|<space>|<e>')`.

## Risks and limits
- **Keys in IndexedDB are only as safe as the browser profile.**
  - The CryptoKeys can't be extracted.
  - But the device's X-Wing and Ed25519 seeds are sealed under a wrap key kept in the same profile. That wrap key can't be extracted either.
  - WebCrypto can't hold X-Wing keys, or an Ed25519 key made from a seed, as non-extractable keys, so the seeds have to be stored this way.
- **ML-DSA signatures are checked only on the web, and in tests with `VERIFY_PQ`.** The live server checks only the Ed25519 half.
- **Not proven in a real browser.** All of these have unit tests with fakes only:
  - passkey PRF (tested with a stand-in authenticator);
  - the comlink worker (there is no worker entry yet);
  - WebP detection;
  - the service worker reading the push key.

## Changes after the lead's review (2026-12-20)
Changes asked for while the Android brief was written. Tests: `account/check.test.ts` (7), `devices/devices.test.ts` (5) and one more in `people/people.test.ts`; the e2ee suite is now 11 files and 97 tests, all passing, including the migration file another session added (`migrate.ts`, `migrate.test.ts`; I kept its lines in `index.ts`).

The clock-skew test in `account/account.test.ts` now checks whichever write comes first after the clock moves: the migration runner's `PUT /api/keys/migrations/<section>` now runs on open and gets there before `/unlocks`.

### 1. Keyring check after every unlock (`account/check.ts`)
`openWithAmk` (passphrase, kit, passkey) and `deviceAmk` (this device's kept AMK or its server wrap: start, after an approval, after a rotation elsewhere) open the keyring and then call `checkOwnKeyring(user, keyring, me)` before anything is approved or kept. It refuses with `key_change` unless:
- the keyring's generations are exactly the bundles in `/me`, and each generation's public keys (`enc`, `ed`, `pq`), derived from the opened seeds, equal that bundle's;
- the person's own `GET /people` answer verifies (log chain, every bundle's `self` and `prev`, the newest bundle in the log, device certs), starts at generation 1 with no reset inside, and its bundles equal the keyring too;
- every unlock in `/me` has a `sig` from one of these generations, and is the one the key log last set (`unlock-set` body = the unlock without its wrap);
- this device's pin for the person, if it has one, still matches (the first open pins it).

On refusal nothing is stored: `selfApprove` checks before it registers, approves or saves; the start path drops the session and stays `locked`. After `setUp()` or `resetAccount()` on this device, the pin is replaced with the new generation 1 (`pinOwnAccount`), so this device's own reset doesn't read as a key change.

What it can't catch: on a device with no pin (a fresh browser), a server that forges the whole account consistently (keyring, bundles, log, unlocks) is accepted on first use. The pin and the safety number are the guard there, as for other people.

### 2. Sign-out leaves the server
`signOutClear()` first sends `DELETE /api/keys/devices/<id>?leaving=1` signed by this device (A's route: the device is removed and logged, `why: 'left'`, and the account is not marked for rotation). It loads the device from IndexedDB if `startE2EE` hasn't run. Best effort: offline, refused (a pending device can't sign it) or slower than 4 s, it wipes anyway.

### 3. Removed devices
- `PersonAnswer.devices` items may be `{record, cert, state: 'removed', removedAt}`. `verifyPerson` keeps them in a separate `removed` map, never in `devices` (keys are never wrapped for them).
- A removed device is kept only if its cert checks against a bundle of the current chain and the log has its `device-add`; otherwise it is dropped (devices from before a reset can't be checked, since their bundles are gone). Its `removedAt` is the earlier of the log's `device-remove` entry and the server's `removedAt` (0 when neither says, so everything it signed is flagged).
- An active device that the log says was removed still makes the person `broken`, as before.
- Rotation's fallback to `/people` for my own records skips removed devices.
- Exported for chat: `deviceOf`, `checkMessageSig`, `signMessage` (see "API changes").

### Risk found on the way (fixed, see "The key log in pages")
A's `/people` sent only the newest 2000 log entries, so a longer log would have read as broken. A now pages the log; the library follows it (next section).

### The key log in pages (lead, 2026-12-20; A's routes as in `docs/build-notes/e2ee-built-A.md` §1)
- **Reading:** `/people` gives each person's `log` (at most 2000 entries, oldest first) and `logNext`. While `logNext` isn't null the library asks `GET /api/keys/log/<user>?after=<logNext>` (`getLog` in `api.ts`) and appends, then checks the chain. More than 200 pages, or a `logNext` that doesn't move forward, is an error (`LogPagingError`), not a loop.
- **Kept:** the pin (IndexedDB `pins`) now also holds `facts`: the verified log boiled down to the newest entry of each `kind|subject` (`{seq, body, at}`), next to the head (`logSeq`, `logHash`) it already had. Everything later checks need from the log is in the facts: the newest bundle entry, each device's `device-add` and `device-remove`, each unlock's last `unlock-set` or `unlock-remove`. A person with a few devices has a few dozen facts, however long the log.
- **Next time:** with a pin that has facts and no unaccepted change, `/people` is called with `after_<user>=<logSeq>`. The entries that come back must chain on from the pinned head (`checkChain(user, log, head)`); their facts are merged onto the pin's. A server that sends the log from the start anyway is checked whole (the pin's head must be in it).
- **New check:** the newest bundle entry in the log (by seq, among `account`, `rotate`, `reset`) must be about the newest bundle served. Before, any matching entry would do, so a server could serve older keys as current.
- **Races:** if another check moved the pin on while an answer was being fetched, `checkPin` says `stale` without comparing or writing, and the person is fetched again from the new head and judged then. A log that is shorter than the pin on that second, final look is a key change.
- **Unchanged:** a log that forks after the head, a shrunk log, or a different identity is a key change (`broken`, `broken`, `reset`/`changed`), as before. `acceptKeyChange` reads the whole log again before re-pinning. The own-keyring check (§1 above) uses the same path, so it also reads only what's new after this device's pin.
- **API:** `verifyPerson(answer, base?)` takes `{head, facts}` and returns `facts`, `entries` (checked this time) and `from` (the head it continued from, or null). `checkPin(person, {final?})` lost its `log` argument. `getPeople(users, after?)` and `getLog(user, after)` are in `api.ts`. None of these are exported from `@lib/e2ee`.
- **Tests** (`people/paging.test.ts`, 10): pages followed to the end; the next check asks only after the head and still trusts; a server that ignores `after_`; a fork after the head; a rollback to older bundles; this device's own account with paged logs, opening and reopening from its head; a `logNext` going backwards; chain continuation from a head, facts merging.

## Wave 3: the integration round (lead, 2026-12-20)
The "Library and kit" items in `docs/build-notes/e2ee-integration.md`, from the Requests in D's, G's and I's built docs.

**What changed**
- **`openPush(sealed)`** (`spaces/push.ts`, `Space.openPush`).
  - It first checks the shape, the same way as `sw-e2ee-push.js`:
    - `v: 1`;
    - this handle's space id;
    - an epoch from 1 to 999 999 999;
    - a 12-byte b64u iv;
    - a b64u ct of at least 16 bytes and at most 4096 characters.
  - It then opens the text with the epoch's push key. That key is fetched and kept if this device didn't have it yet. If the key won't come, the handle asks the server once more, as `open` does.
  - The text must have string `title` and `body`. They are cut to 256 and 2048 characters with `…`. `url` is kept only when it is a path on this site (`/…`, but not `//…` or `/\…`).
  - A wrong shape throws `FormatError`. A changed text throws `OpenError`.
  - G's `notifications/data/sealed.ts` already calls it when it exists, so the fallback through `@lib/e2ee/store` stops being used.
- **A push key for every epoch** (`space.ts`, `derive.ts`).
  - The push key kept in `spaceKeys['<space>|<e>'].push` is now really decrypt-only (`usages: ['decrypt']`, not extractable). Until now it could also encrypt, although this doc's IndexedDB table already said decrypt-only.
  - `sealPush` makes its encrypt key from K_e when it needs one (`pushSealKey`) and never keeps it.
  - Every epoch this device keeps gets the push key. That covers epochs opened from a wrap, reached through prevCt, made here, or reached by `callKey`/`grant`.
  - An entry kept without it, or with a key that can also encrypt (an older build), is kept again with one the next time that epoch is used.
  - Epoch 0 (a legacy chat key) has no push key.
- **`setLegacyKeySource`** (`spaces/legacy.ts`).
  - The source is looked up when epoch 1 is made, not when the handle is made.
  - So a handle made before chat registered its source uses it, and so does the grants worker's. Before, the worker's handle could make epoch 1 without epoch 0.
  - `space(id, {legacyKey})` still wins over the registered source.
- **Exports for sections** (`index.ts`), so sections stop importing deep paths:
  - `person(user)` and `isOn(user)`. `isOn` rejects when the person's keys can't be fetched. Chat's Secure Chat check can use `.catch(() => false)` as it does now.
  - `decipher(fileKey, plainSize)` returns chat's range reader `(start, end, fetchCipher) => bytes`, with inclusive offsets. It fetches the header once, and again after a failure. Every segment is checked, and a short range from the server is `bad_file`.
  - `decipherBlob(cipher: Blob | Uint8Array, fileKey, type?)` opens the whole object.
  - Also exported: `parseHeader`, `HEADER_BYTES` and `cipherSizeOf`, which chat's stream code uses.
  - `decryptRange` and `decryptBlob` now share their code with these.
- **`signAsMe` / `checkSignedBy`** (`account/signed.ts`, I's request).
  - `signAsMe` signs with the newest generation (`hsign`, so `m = L(label) || 0x00 || canon(record)`).
  - Pass `(gen) => record` to put the signing generation into the record itself, as Mail's `mail-pgp` attestation does. The result carries the record that was signed.
  - `checkSignedBy` returns true only when the signature checks against that generation's bundle in the person's current, checked chain and the person is `trusted`. A key change not accepted yet gives false. For the signed-in person it checks against the keyring.
  - Labels must match `[a-z][a-z0-9-]{0,47}`. The format's own labels (`bundle`, `bundle-next`, `unlock`, `device`, `epoch`) throw a `TypeError` in both calls, so a section can't make or check one of those with the account keys.
- **`runMigrations(sections?, {again?})`** (`migrate.ts`).
  - One run at a time, as before. A call made while a run is going is queued: what it asks for is merged into one follow-up run, which starts as soon as the current one ends. The returned promise settles when that follow-up run ends.
  - `again: ['mail']` runs a section even when the server says it is done, from the start (`saved` is null).
  - I's Profile code (`PUT …/migrations/mail {state:'todo'}`, then `runMigrations()`) now works during a run too, without `again`, because the follow-up run reads the server's states again.
  - `stopMigrations()` (sign-out) drops what was queued.
  - `finished` means every registered section is done. After a run of a few sections, it counts the server's states for the others.
- **The shared stream client** (`stream.ts`).
  - `openStream`, `forgetAllStreams` and `resetStreamsForTests` moved here unchanged, apart from the import path and the header comment.
  - `apps/files/vault/stream.ts` is now a comment line plus `export * from '@lib/e2ee/stream'`, so F's viewer and tests work as they are.
  - `signOutClear()` now also calls `forgetAllStreams()`, so the worker drops this page's file keys.
  - D can drop `apps/chat/e2ee/stream.ts` and use `openStream({url, cipherSize, plainSize, type, header, fileKey, fallback})`.

**Tests**
- `spaces/push.test.ts` (6):
  - openPush between members, with the key kept decrypt-only;
  - the refusals (another space, a changed text, a bad epoch or iv, the wrong `v`, too big);
  - the cuts and site-path rule;
  - push keys for both epochs when one is reached through prevCt, and the service worker's own open with the kept key;
  - an older entry without a push key mended after a reload;
  - the legacy source reaching a handle made before it was set, through the grants worker (epochs 0 and 1, and the old message opening for the other member).
- `account/signed.test.ts` (3):
  - signing and checking, including a changed record, another gen, another label, another user and no sig;
  - the refused labels;
  - false after a reset until the key change is accepted;
  - `person` and `isOn`.
- `files/files.test.ts` (+2): `decipher` ranges with a single header fetch, `decipherBlob` from a Blob and from bytes, a short range, a changed byte, and the header fetched again after a failure.
- `migrate.test.ts` (+3): a run queued during a run (with `again`, and a second call merged into it), again from the start, and the queue dropped on stop.
- `stream.test.ts` (2), for the lib copy directly. F's `apps/files/vault/stream.test.ts` (16) passes through the re-export.

**Results**
- The e2ee suite, F's stream test and the notifications tests: 21 files, 172 passed and 1 skipped (the perf bench).
- `tsc -p web --noEmit`: exit 0, with no errors anywhere.
- `eslint web/src/lib/e2ee web/src/apps/files/vault/stream.ts`: clean. The first run found 5 errors: an `any` from `Array.isArray` on a readonly list, the run loop's complexity, and an unused variable in a test. All are fixed, and both files were linted again.
- No full web:check, as asked.

**For the other builders**
- **G:** `openWithLib` can now call `handle.openPush(e2e)` directly, and the `@lib/e2ee/store` and `spaces/sealed` fallback can go.
- **D:**
  - Use `isOn`/`person`, `decipher`/`decipherBlob`/`parseHeader`/`HEADER_BYTES`/`cipherSizeOf` and `openStream` from `@lib/e2ee`.
  - Registering `setLegacyKeySource('chat', …)` once is enough. Passing `legacyKey` per handle is no longer needed.
- **I:**
  - Profile: `signAsMe(ATTEST_LABEL, (gen) => ({...record, gen}))` gives the same bytes as today's `libSigner`.
  - Mail: `checkSignedBy(entry.user, record.gen, ATTEST_LABEL, record, sig)` replaces `libChecker`'s `person` + `hverify` + `signPub`.
