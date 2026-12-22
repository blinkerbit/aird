# End-to-end encryption in the Aird Android app: brief

The server and the web app now support end-to-end encryption (E2EE) for chats, lists, polls, blinks, meetings, notifications, calls and a new **Encrypted storage** area. This brief is what the native Android app needs to match. It is written for the team that builds the app.

**What wins where.** This brief is shorter than the contract. Where they differ, the contract wins:
- `docs/e2ee-format.md`: every byte. This brief repeats the parts the app needs, but the format file is the source.
- `docs/e2ee-api.md`: routes, and what each section does.
- `docs/build-notes/e2ee-built-A.md`: the server as built: routes, device-signed requests, error codes. Where it differs from `e2ee-api.md`, it is right.
- `docs/build-notes/e2ee-built-B.md`: the web library: behaviour the format doesn't spell out.
- `docs/build-notes/e2ee-built-C.md`: the web screens, whose words the app matches.
- `docs/e2ee-built-<D…I>.md`: each section as built: D chat, E lists, polls and search, F Encrypted storage, G notifications, references, tags, blinks and meetings, H calls, I mail. §5 carries their field names, shapes and routes as of 2026-12-20, including each file's "Wave 3" section. Read the file when a detail here isn't enough.
- `docs/build-notes/e2ee-integration.md`: the lead's list of what is done and what is still open across sections.
- `docs/e2ee-plan.md`: the product rules.

**Where the code is.** The live 3.x app source isn't on the server. The places named below come from the older v2.0.1 source (`~/airchat-android-signin`, package `com.aird`). They may have moved or changed in 3.x.

**Status.** Everything sits behind the server flag `e2ee`, which is **off by default**. While it is off, every `/api/keys/*` route answers `404 {"error":"disabled"}` and every section behaves as today. Staging gets the flag first. The admin switch **Require end-to-end encryption** stays off until this app is out.

## Contents
0. What changed under you (today's app, no update)
1. Libraries and the test vectors
2. The user agent
3. Device keys: making, storing, approving, signing requests, admin recovery (§3.11)
4. First open with the update
5. Spaces and each section
6. The key log, pins, key-change warnings and safety numbers
7. Migration and the old app
8. Errors and words
9. Order to build
10. Test plan (staging)
11. Acceptance checklist
12. Open points

---

## 0. What changed under you

None of this happens while the flag is off. Once it is on:
- **People can turn encryption on in the browser** (Profile → Security). Their spaces become end-to-end once every member has turned it on.
- **The app sends no `e2ee/1` today.** So for end-to-end items the server adds `"e2e":"required-app-update"` and leaves the sealed values in. It refuses plain writes to those items with `422 {"error":"plain_rejected"}`. §7 covers what that looks like.
- **Server-made chat keys are gone for end-to-end chats** (builder D). The v2.0.1 `ChatE2E.kt` relies on `conv_key` in `GET/PUT /api/chat/conversations/<id>/e2e`, on the identity backup at `/api/chat/e2e/identity` (it holds a `privateJwk`) and on the `chat_e2e_need_key` socket message, and it mints and uploads a conversation key when it finds none. For an end-to-end chat:
  - the `GET` now answers `{"wraps":{},"keys":{},"conv_key":"","e2ee":"e2e"}`;
  - the `PUT` answers `409 {"error":"e2e"}`;
  - the identity `PUT` drops `privateJwk` once the person's encryption is on.
  The updated app must not mint, upload or ask for keys at all (§5.6).
- **Android sessions are tied to a device.** Removing the phone's device in Profile → Security revokes the phone's Aird sessions (§3.9).

---

## 1. Libraries and the test vectors

### 1.1 What to add
Check every version against the vectors (§1.4); a version that fails them is wrong, whatever its number.

| Need | Use | Version | Notes |
|---|---|---|---|
| ML-KEM-768, X25519, X-Wing, Ed25519, ML-DSA-65, SHA3-256, SHAKE256, HKDF, Argon2id | BouncyCastle `org.bouncycastle:bcprov-jdk18on` | **1.87** (newest on Maven Central on 2026-12-20) | Use the lightweight API classes directly. Don't register BC as a JCA provider: Android ships its own cut-down provider named `BC`. |
| AES-256-GCM, SHA-256, HMAC-SHA-256, random | the platform (`javax.crypto`, `MessageDigest`, `SecureRandom`) | — | As `ChatCrypto.kt` already does: `AES/GCM/NoPadding`, 128-bit tag. |
| The device wrap key | Android Keystore (`AndroidKeyStore`) | API 23+ (app minSdk 26) | The pattern in `auth/TokenVault.kt`. See §3.2. |
| BIP-39 English words | a 2048-line asset, `assets/bip39-english.txt` | — | No library needed. The file's SHA-256 (LF line ends, trailing LF) must be `2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda`: the standard list, and the one the web uses (`@scure/bip39` 2.5.0). |
| QR codes, shown | `io.github.alexzhirkevich:qrose` | 1.3.1 (already in the app) | |
| QR codes, scanned | ML Kit barcode scanning (bundled model) with CameraX | current release | The app already has the `CAMERA` permission. |
| Passkey PRF | `androidx.credentials` | 1.6.0 (already in the app) | §3.7. |
| Calls | `io.livekit:livekit-android` | 2.18.2 in v2.0.1; any version with `E2EEOptions` | §5.11. |
| Encrypted media playback | `androidx.media3` (already in the app) | 1.8.0 | A custom `DataSource` (§5.7). |
| Optional: faster Argon2id | `com.lambdapioneer.argon2kt:argon2kt` | 1.6.0 | Native code. Use it only if BC's pure-Java Argon2 is too slow or runs out of memory on low-end phones. It must pass the same vectors. |
| Optional: an encrypted local database | `net.zetetic:sqlcipher-android` | 4.22.0 | Recommended for the Room store (§5.15). |

The web side, for reference: `@noble/post-quantum` 0.6.1, `@noble/curves` 2.5.1, `@noble/hashes` 2.5.1, `hash-wasm` 4.13.0.

### 1.2 The primitives, exactly
- **b64u:** base64url without padding, for every binary value in JSON. Parse strictly. Legacy chat messages (`{v:1}`) use standard base64 with padding.
- **`L(label)`:** the UTF-8 bytes of `"aird-e2ee/v1/" + label`.
- **`kid(pk)`:** `b64u(SHA-256(pk)[0..16])`, 22 characters.
- **HKDF-SHA-256, 32 bytes out.** An empty salt means the RFC 5869 default (32 zero bytes). BC's `HKDFBytesGenerator(SHA256Digest())` with an empty or null salt does this. `sub()` uses `salt = utf8(space)`.
- **AES-256-GCM:** key 32, IV 12, tag 16, appended to the ciphertext.
- **Ed25519:** RFC 8032 pure. The key comes from a 32-byte seed: `Ed25519PrivateKeyParameters(seed, 0)` and `Ed25519Signer`.
- **ML-DSA-65:** FIPS 204, pure, empty context. The key comes from a 32-byte seed ξ (`KeyGen_internal`). In BC, `MLDSAKeyPairGenerator` fed with that seed (through BC's `FixedSecureRandom`) does this; check the public key against the `hsign` vector. Signing:
  - **in the app: hedged** (`MLDSASigner.init(true, ParametersWithRandom(sk, SecureRandom()))`);
  - **for the vectors: deterministic** (no random, so rnd = 32 zero bytes).
  - Public key 1952 bytes, signature 3309.
- **Hybrid signature:** `m = L(label) || 0x00 || canon(obj)`, gives `{ed: b64u(Ed25519(m)), pq: b64u(ML-DSA-65(m))}`. It is valid only if **both** halves verify. `dsign` is the Ed25519 half alone.
- **X-Wing** (draft-connolly-cfrg-xwing-kem, final form): public key 1216, secret key = a 32-byte seed, ciphertext 1120, shared secret 32.
  ```
  keygen(seed):        x   = SHAKE256(seed, 96 bytes)
                       (pkM, skM) = ML-KEM-768.KeyGen_internal(d = x[0:32], z = x[32:64])
                       skX = x[64:96];  pkX = X25519(skX, base)
                       pk  = pkM (1184) || pkX (32)
  encapsulate(pk, r):  r = 64 random bytes
                       (ctM, ssM) = ML-KEM-768.Encaps_internal(pkM, m = r[0:32])
                       ekX = r[32:64];  ctX = X25519(ekX, base);  ssX = X25519(ekX, pkX)
                       ss  = SHA3-256(ssM || ssX || ctX || pkX || "\.//^\")   (label bytes 5c 2e 2f 2f 5e 5c)
                       ct  = ctM (1088) || ctX (32)
  decapsulate(ct, seed): expand the seed again; ssM = Decaps(skM, ctM); ssX = X25519(skX, ctX); same combiner.
  ```
  - BC 1.87's `org.bouncycastle.pqc.crypto.xwing` (`XWingKeyPairGenerator`, `XWingKEMGenerator`, `XWingKEMExtractor`, `XWingPrivateKeyParameters(seed)`) follows exactly this. This was read from BC's source on 2026-12-20. Its generator draws ML-KEM's 32 bytes first and then X25519's 32 from the same `SecureRandom`, so a `FixedSecureRandom(r)` reproduces the vector.
  - Older BC releases shipped earlier X-Wing drafts. If the `wrap` vector fails with BC's class, compose X-Wing yourself from BC's ML-KEM-768, X25519, `SHAKEDigest(256)` and `SHA3Digest(256)` as above.
- **Argon2id:** version 0x13, 32 bytes out.
  - Parameters for real use: m = 65536 KiB, t = 3, p = 1, salt 16.
  - BC: `Argon2BytesGenerator` with `Argon2Parameters.Builder(ARGON2_id).withVersion(ARGON2_VERSION_13).withSalt(salt).withIterations(t).withMemoryAsKB(m).withParallelism(p)`.
  - Refuse served parameters outside m 19456…2097152, t 1…16, p 1…8, as the web does. A bad server could otherwise make the hash free or endless. The vectors use m = 64, t = 1, p = 1 and need a test-only switch.
  - Run it on `Dispatchers.Default` with a spinner and the words "Unlocking takes a few seconds on a phone."
  - Passphrases and codes go in as `Normalizer.normalize(text, NFKC)`, then UTF-8.

### 1.3 Canonical JSON (`canon`)
Everything signed or hashed as JSON goes through `canon`. Don't use `org.json`'s `toString()` for it: it doesn't sort keys, escapes `/` as `\/`, and may print numbers as doubles. Write a small encoder:
- Object keys are sorted by UTF-16 code unit. Kotlin's `String.compareTo` does exactly that. Sort recursively.
- No whitespace. Arrays keep their order. Fields with no value are left out (not `null`).
- Integers only, within ±(2^53−1). The server refuses floats.
- Strings are escaped as `JSON.stringify` and Python's `json.dumps(ensure_ascii=False)` do:
  - `\"`, `\\`, `\b`, `\f`, `\n`, `\r` and `\t`;
  - other characters below U+0020 as `\u00xx`, lower-case hex;
  - everything else raw UTF-8, including `/`, U+2028 and non-ASCII.
- Refuse lone surrogates.
- The `canon` vector covers sorting (`Z` before `a` before `é`), escapes and an emoji.

### 1.4 The test vectors (the app must pass every one)
- **The file.** `web/src/lib/e2ee/vectors.json` is made and checked by `web/src/lib/e2ee/vectors.test.ts`. The server's Python checks pass the same file.
  - Copy it into `app/src/test/resources/e2ee/vectors.json`.
  - Copy it again whenever it changes in the web repo. It is the shared contract.
  - Read `vectors.test.ts` next to it: it shows the order in which each section draws its random bytes.
- **Random bytes** come from `testDrbg(seed)`: block i = `SHA-256(utf8("aird-e2ee/test-drbg/" + seed) || uint32be(i))`, blocks concatenated, bytes taken in order. Seeds are `vectors/<section>`: `hkdf`, `aead`, `wrap`, `hsign`, `keyring`, `unlocks`, `device`, `epoch`, `file`, `safety` and `kit-blob`. Implement it in test code only.
- **Check each section both ways:**
  - **Rebuild:** run the same steps with the same inputs and compare byte for byte.
  - **Open and verify:** unwrap, decrypt and verify every signature.

| Section | What it proves |
|---|---|
| `canon`, `label`, `hkdf`, `aead` | the basics |
| `wrap` | X-Wing keygen from the seed (`publicKey`, `kid`), encapsulation with the given `kemRand`, and the wrap with the given `iv` and `ctx`. Also unwrap. |
| `hsign`, `dsign` | Ed25519 and ML-DSA-65 keys from seeds; the signed message bytes; the signature bytes (ML-DSA deterministic) |
| `keyring` | the generations, the sealed keyring (`kk`, AAD) and the bundles with `self` and `prev` |
| `unlocks` | recovery (words ↔ secret, seed, unlock, `sig`), passphrase (Argon2 at test parameters) and passkey (PRF output → seed). Also the wraps. |
| `device` | the record, fingerprint, QR string and six words |
| `epoch` | commit, `sub()` for field, file, push and call, the call key for a room, `prevCt`, the epoch signature, a sealed field and a sealed push |
| `file` | a 3-segment object (header, total SHA-256, last tag); decrypting any range |
| `safety` | ids, digits and QR |
| `log` | builder A's log hashes (the second entry chains to the first) |
| `request` | builder A's request signature: method, path, `ts`, body hash and header |
| `kitBlob` | the locked kit (Argon2 at test parameters) |

- **Also run them on a release build.** R8 can strip or change BC code, so run them on the phone too: an instrumented test, or a hidden debug screen in the release build. A JVM pass alone isn't enough.

---

## 2. The user agent
- **Send `User-Agent: AirdAndroid/<versionName> e2ee/1`**, for example `AirdAndroid/3.1.0 e2ee/1`.
  - In v2.0.1 the header is set by the first interceptor in `session/AirdHttp.kt` (`"AirdAndroid"`). `AirdSocket` reuses that client, so the socket upgrade carries it too.
  - Don't put it in the WebView's or Custom Tabs' user agent: those are browsers.
- **What changes on the server when `e2ee/1` is there:**
  - **No marker.** End-to-end items come without `"e2e":"required-app-update"`. Their sealed values (`e2e1.…`, sealed message meta, sealed push) come as they always would.
  - **No help reading them.** The server never builds readable text for those items. The app must open them itself, or show the "Open in your browser to see this" notice (§8) for anything it can't open.
  - **Writes must be sealed.** In an end-to-end space, a plain write is still refused (`422 plain_rejected`). The app is expected to send sealed values, plus `mentions`, `refs` and `tags` lists where the server used to parse text (§5).
- **What stays the same:**
  - Session handling still keys off `AirdAndroid` in the header (`aird/db/sessions.py`): long-lived phone sessions.
  - The chat socket still treats it as the app, for presence.
  - With the `e2ee` flag off, nothing changes at all.
- **Rule: send `e2ee/1` only once all of it works.** Every section's builder asks the same thing (D, E, F, G, H). The token tells the server "this client opens sealed values, seals its writes, encrypts its calls and keeps out of Encrypted storage unless it can read it". Before that, every build must leave it out:
  - **Chat** v2 messages, files, reactions, titles and photos (§5.6–5.7);
  - **lists and polls** (§5.8), **notifications** (§5.9), **references, tags, blinks and meetings** (§5.10);
  - **calls** that really encrypt, send `"e2ee": true` and refuse a downgrade (§5.11). With `e2ee/1` the server stops answering the old app's sentence and expects the phone to encrypt;
  - **Encrypted storage** (§5.12). With `e2ee/1` the server lets the app reach `.aird-vault` paths. A build without the vault screens must at least hide the `.aird-vault` folder in Files and never show its object names;
  - **mail**, where the app has mail screens (§5.13).
  - Where a screen can't open one item, it shows the notice, never the raw `e2e1.…` text.
  - Debug builds may send it against staging while the work is under way. Release builds send it only when §11 is all ticked.

---

## 3. Device keys

### 3.1 What a device is
One install of the app, for one account on one server, is one **device**. It has its own X-Wing key pair and Ed25519 key pair, made on the phone. They never leave it.

Its record (format §3):
```json
{"v":1,"user":"asha","id":"<b64u 16 random bytes, 22 chars>","enc":"<b64u X-Wing pk, 1216 bytes>",
 "ed":"<b64u Ed25519 pk>","name":"Pixel 8","platform":"android","created":1766188800000}
```
- `name` is the phone's model, for example `Build.MODEL`. Keep it under 60 characters; people can rename it later.
- `platform` is `android`. The web's Devices list then shows "Android app".
- The record must stay under 8 KB.

Other parts:
- **cert** = `hsign(current account generation, "device", record)`, made by whoever approves it.
- **AMK wrap** = `wrap(record.enc, AMK, "amk|<user>|device|<id>")`. The server keeps it, so after a restart (or after another device rotates the account) the phone opens the AMK from `GET /api/keys/me` → `thisDevice.wrap`.
- **Fingerprint** = `SHA-256(L("device-fp") || enc || ed)`, over the raw key bytes.
  - **QR string:** `aird-approve:1:<user>:<deviceId>:<b64u(fingerprint[0..16])>`.
  - **Six words:** the first 66 bits of the fingerprint as six 11-bit indexes into the BIP-39 list. Read 9 bytes big-endian, shift right by 6, then take 11 bits at a time from the top.

### 3.2 Storing them (Keystore)
Android Keystore can't hold X-Wing keys, or an Ed25519 key made from a seed. So, as on the web, the seeds are sealed under a key that can't leave the phone:
- **The wrap key:** an AES-256-GCM Keystore key, one per account and server, for example alias `aird_e2ee_v1|<host>|<user>`. Make it like `TokenVault`:
  - `PURPOSE_ENCRYPT | PURPOSE_DECRYPT`, GCM, no padding;
  - **no** user-authentication requirement and **no** `setUnlockedDeviceRequired`: notifications must be opened while the screen is locked (§5.9);
  - StrongBox only if it is quick on your test phones; the TEE is fine.
- **The device file** (app-private, for example `files/e2ee/<host>/<user>/device.json`) holds `{v:1, user, id, record, sealed:{iv, ct}}`:
  - `ct` = AES-GCM under the wrap key of `canon({enc: b64u X-Wing seed, ed: b64u Ed25519 seed, amk?: b64u, data: b64u 32 random})`;
  - AAD `L("device|<user>|<id>")`;
  - the Keystore picks the IV, so store the one the cipher returns.
- **The data key** (`data`, above) seals everything else the phone keeps in-process (space keys, pins). Open it once per process. One Keystore call per space key would be slow.
- **Space keys** are kept as `(space, epoch) → keyCt`, where `keyCt` = AES-GCM(data key, `K_e`, AAD `L("space-key|<space>|<epoch>")`), the same shape as the web's `spaceKeys` store. Keep the derived `field`, `file` and `push` keys in memory only.
- **Backups:** add the `e2ee` folder to both `res/xml/backup_rules.xml` and `data_extraction_rules.xml` (cloud backup and device transfer). Databases are already excluded there.
- **If the device file won't open** (a restore, or a Keystore reset): delete it and start as a new device. `TokenVault` handles the same case the same way.
- **On sign-out, or when the device is removed:** delete the Keystore key, the device file, the space keys, the pins and the decrypted caches (§5.15). In v2.0.1, `Session.end()` already clears `ChatE2E`; add the new store there.

### 3.3 The states, from `GET /api/keys/me`
Send `X-Aird-Device: <id>` on every `/api/keys/*` request once the phone has a device id.

| Answer | State | What the app does |
|---|---|---|
| `404 {"error":"disabled"}` | disabled | Nothing new shows. Ask again at the next start. |
| `{state:'off'}` | off | First open: set up automatically (§4.2). |
| `on`, `thisDevice` absent, or not this phone's id | locked | Make the device (`POST /api/keys/devices {record}`), then pending. |
| `on`, `thisDevice.state == 'pending'` | pending | Show "Approve this device" (§3.5). Ask `/me` again every 15 s while that screen shows, and on every `keys` live frame. |
| `on`, `thisDevice.state == 'active'` | on | Open the account (below), start the grants loop (§3.10), rotate if `rotateNeeded`. |
| `401 {"error":"device_removed"}` | — | §3.9. |

**Opening the account:**
1. Get the AMK: the one kept in the device file, or else unwrap `thisDevice.wrap` with the device's X-Wing seed (context `amk|<user>|device|<id>`).
2. Open the keyring:
   - `kk = HKDF(AMK, "", L("keyring"))`;
   - AES-GCM open with AAD `L("keyring|" + user)`;
   - parse `{v:1, user, gens:[{gen, enc, ed, pq, created}]}`, newest last.
3. The newest `gen` must equal `/me`'s `gen`. If the kept AMK fails (another device rotated), use the served wrap.
4. **Check the keyring against what is published**, as the web now does (`web/src/lib/e2ee/account/check.ts`, `checkOwnKeyring`; `docs/build-notes/e2ee-built-B.md` "Changes after the lead's review" §1). Refuse with `key_change` unless:
   - the keyring's generations are exactly the bundles in `/me`, and each generation's public keys derived from the opened seeds (X-Wing `enc`, Ed25519 `ed`, ML-DSA-65 `pq`) equal that bundle's;
   - your own `GET /api/keys/people` answer verifies (§6.1), starts at generation 1 with no reset inside it, and its bundles equal the keyring too;
   - every unlock in `/me` has a `sig` from one of these generations and is the one the key log last set (the `unlock-set` body is the unlock without its `wrap`);
   - this phone's pin for you, if it has one, still matches. The first open pins it.
   - Run it after every unlock (kit, passphrase, passkey) and every time the AMK comes from the device file or the served wrap. On a refusal, store nothing and stay locked.
   - After this phone sets up or resets the account, replace your own pin with the new generation 1, so your own reset doesn't read as a key change.
   - This stops a server that wraps a keyring of its own for a public unlock key. On a phone with no pin yet it can't catch a server that forges the whole account consistently; the pin and the safety number guard that case, as for other people.
5. Seal the AMK into the device file.

### 3.4 Device-signed requests (format §3.0)
A session cookie alone must never change keys. **Every `POST`, `PUT`, `PATCH` and `DELETE` under `/api/keys/`** carries two headers:
```
X-Aird-Device:     <deviceId>
X-Aird-Device-Sig: <ts>.<b64u Ed25519 signature, 86 chars>
signed bytes = L("req|" + METHOD + "|" + pathAndQuery + "|" + ts + "|" + b64u(SHA-256(body bytes)))
```
- **`ts`** is ms, signed as the same decimal digits as in the header.
- **`pathAndQuery`** is the request target exactly as sent, percent-encoding kept, for example `/api/keys/spaces/self%3Aana/epochs`.
  - Build space ids into paths the way the web does: encode `:` as `%3A` and `/` as `%2F`.
  - Sign what OkHttp will send: `request.url.encodedPath` plus `"?" + encodedQuery` when there is a query.
- **The body** is the exact bytes sent. In v2.0.1, `AirdHttp.request()` sends `{}` for a body-less `DELETE`. That's fine, as long as you hash those same bytes. An empty body hashes to `47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU`.
- **No `0x00` byte here:** the whole text is inside `L()`.
- **Where to sign:** in an OkHttp **network** interceptor for `/api/keys/` paths. It reads the body into a buffer, signs, and adds both headers. As a network interceptor it signs each attempt afresh: `BearerInterceptor`'s retry and OkHttp's own retries never resend an old signature.
- **Which key:** for `POST /api/keys/setup`, `POST /api/keys/reset` and `POST /api/keys/devices`, the server checks against the record in the body. That record's `id` must equal the header's. Everywhere else, it checks the stored record of the header's device.
- **Refusals:** `401 {"error":"bad_device_sig","detail":…}`, with `detail` one of `device`, `missing`, `unknown_device`, `stale`, `signature` or `replay`.
  - **`stale`** (the phone's clock is more than 5 minutes off): read the server's time from the response's `Date` header, halfway through the round trip. Keep the offset and sign again with a fresh `ts`. Retry **once**. Never resend the same signature.
  - **`replay`**: the same pair was accepted in the last 10 minutes. This can only happen after a network retry. Ask the server for the current state (for example `GET /api/keys/me`) rather than signing the same write again blindly.
  - **Don't treat these as a lapsed session.** These 401s (and `device_removed`) mean something else. Don't send the person to the sign-in screen for them, except for `device_removed` (§3.9).
- **A pending device** may sign only three writes: `POST /api/keys/devices` (its own record), its own `POST /api/keys/devices/<own id>/approve`, and `POST /api/keys/reset`. Every other write answers `403 {"error":"forbidden","detail":"device_required"}`. That includes `POST /api/keys/spaces/batch`, the kit email and migration PUTs. Use `GET /api/keys/spaces/<space>` until the phone is active.
- **Ordinary JSON writes** still need the XSRF header, as `AirdHttp` already sends.
- **Vector:** `request` in `vectors.json` (seed 32 × `0x01`, `POST /api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve`, ts `1766188800000`, body `{"via":"passphrase"}`).

### 3.5 Approving this phone (pending)
Screen **"Approve this device"** (web `/keys/approve`; words in §8):
1. **Show** the QR code (qrose) of the `aird-approve:1:…` string, the six words, and "Waiting for approval…".
   - Under them: "There, open Profile → Security → Approve a device, then scan this code or type the six words."
   - When the state turns `on`: "This device is approved".
2. **"Or approve it here"**, with buttons only for the kinds in `/me` `unlocks` (the kit is always there). Never one for kind `admin` (§3.11):
   - **Use my passkey** (§3.7);
   - **Use my passphrase**: Argon2id with the unlock's `params`;
   - **Use my recovery kit**: type or paste the 24 words (checked as typed: count, unknown word by position, checksum); or scan the kit's QR code (it holds the 24 words, one space apart); or **"Use the emailed kit"**: paste the block from the email and type the 10-character code (§4.3).
3. **Self-approve** after any unlock:
   1. derive the unlock key pair: `seed = HKDF(secret, "", L("unlock|" + kind))`, then X-Wing keygen;
   2. unwrap the unlock's `wrap` with context `amk|<user>|<kind>|<id>` to get the AMK;
   3. open the keyring and check it against the bundles (§3.3);
   4. `POST /api/keys/devices/<own id>/approve {cert, wrap, via}`. `via` is `passphrase`, `kit` or `passkey`; the cert is signed with the newest generation; the wrap is the AMK wrapped for this record.
   - A wrong secret makes the unwrap fail. Say "That passphrase didn't work…" or "Those words didn't work…".
4. **"Lost everything? Start over (your old encrypted things can't be opened)"** opens a dialog that needs `RESET` typed. Then `POST /api/keys/reset {confirm:'RESET', bundle, keyring, unlocks, device}` with a new generation 1. It is signed by the new device in the body.
   - On **`403 {"error":"fresh_sign_in"}`** (the session is older than 10 minutes): "For your safety, sign in again to start over". Sign out with `AuthFlow.signOut()`, which sets `force_login`, so Authentik asks with `prompt=login`. Sign in again and come back to this screen. A refused reset changes nothing.
   - Then show the new kit as in §4.3, with the line "You have new keys. Save your new recovery kit now."
   - **Managed accounts** (`/me` `managed: true`, §3.11): leave out the "Lost everything?" line and the dialog. If the server still answers **`409 {"error":"managed"}`**, say `error.managed`: "Starting over isn't available for this account. Try your other devices, your passkey, your passphrase or your recovery kit." A refused reset changes nothing.
   - In the dialog, leave out "Ask the admin?" / "They can't help…" (`reset.adminTitle`, `reset.adminBody`) for a managed account.
5. **"Later"** is allowed. Encrypted items then show "This needs your keys" with **Approve this device**.

### 3.6 Approving another device from the phone
In the app's Security screen: **Approve a device** → **Scan the code** or **Type six words**.
1. **Scan:** parse `^aird-approve:1:([^:\s]+):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{22})$`.
   - The user must be you; otherwise "That device isn't one of yours."
   - Find the pending device with that id in `/me` `devices`; they carry `record` and `cert`, and `cert` is null while pending.
   - **Recompute** the fingerprint from the record the server served. Its first 16 bytes must equal the QR's. If they differ: "That device's code doesn't match. Don't approve it, and ask for a new code on it." Never approve then. This stops the server swapping in a key of its own.
2. **Six words:** lower-case them and split on any whitespace. Find the pending device whose six words match exactly.
3. **Confirm:** show the device's name, platform and "asked {when}", with "Is this your device?" and "Approve it only if you're holding it, or it's yours and you just signed in on it."
4. **Approve:** `POST /api/keys/devices/<id>/approve {cert, wrap}`. The cert is `hsign(newest gen, "device", record)`; the wrap is `wrap(record.enc, AMK, "amk|<user>|device|<id>")`. Then: "Approved {name}".
- The server emails the person and adds a Notifications entry (`keys.device`, group `security`).

### 3.7 Unlock methods: passkey, passphrase, kit
- **Recovery kit** (`recovery/kit`, always there, can't be removed):
  - the secret is 32 random bytes;
  - its words: the 256 bits followed by 8 checksum bits (the first byte of `SHA-256(secret)`), read as 24 × 11-bit indexes;
  - words are lower-case, one space apart; parsing takes any case and any whitespace;
  - when parsing kit text, take the **last** run of 24 list words whose checksum holds, because the kit's other words may be list words too.
  - Unlock record: `{v:1, kind:'recovery', id:'kit', params:{created:ms}, pub, wrap, sig}`.
  - **Make a new kit:** `POST /api/keys/unlocks {unlock}` with a fresh secret. It replaces the old kit at once.
- **Passphrase** (`passphrase/pass`):
  - the secret is `Argon2id(NFKC(passphrase), salt16, 65536, 3, 1)`;
  - params `{salt, m:65536, t:3, p:1}`;
  - at least 10 characters, typed twice, with the strength meter's words.
- **Passkey** (`passkey/<b64u credential id>`): the secret is the WebAuthn **PRF** output `results.first` for `eval.first = params.salt` (32 bytes). Params are `{salt, name}`.
  - The web makes a **separate** credential for this:
    - rp id = the site's host (for example `aird.example.com`);
    - user id = `SHA-256(L("passkey-user|") || utf8(user))[0..16]`;
    - display name `"<user> (Aird encryption)"`;
    - user verification required.
    It never replaces a sign-in passkey (`session/PasskeyDevice.kt` is about sign-in passkeys, a different thing).
  - **On Android:** use Credential Manager's `GetPublicKeyCredentialOption` and `CreatePublicKeyCredentialRequest` with WebAuthn JSON:
    - request: `"extensions":{"prf":{"evalByCredential":{"<b64u id>":{"first":"<b64u salt>"}}}}` (or `"eval"` when creating);
    - answer: read `clientExtensionResults.prf.results.first`.
    - This needs the app tied to the site in `https://<site>/.well-known/assetlinks.json` (`delegate_permission/common.get_login_creds`), with the **release** signing certificate's SHA-256. That certificate isn't on the server; whoever holds the signing key must provide it.
    - If the provider gives no PRF output, hide the passkey choice. It is the same as the web's `passkey_unsupported`: "This device can't use a passkey for this. Try another way."
- **Every unlock carries `sig`** = `hsign(current gen, "unlock", {v:1, user, kind, id, params, pub})`, and the app must make it. The web refuses to rotate for an unlock without a valid `sig` (`unlock_unsigned`).
- **Removing a method:** `DELETE /api/keys/unlocks/<kind>/<id>`. `409 recovery_required` for the kit; `409 last_unlock` keeps at least one method besides the kit.

### 3.8 Devices list, rename, remove, rotate
- **List:** `GET /api/keys/devices` → `[{id, state, name, platform, created, approvedAt, approvedBy, lastSeen, this}]`.
  - Show this device marked, the platform ("Android app" / "Browser"), how it was approved and when it was last seen.
  - `approvedBy` is another device's id (show its name), or one of `self:setup`, `self:recovery`, `self:passphrase` or `self:passkey`: "when you turned it on", "with the recovery kit", and so on. Any other `self:` value reads "by unlocking it there".
  - There is no `place` today.
  - Keep it beside the existing sessions screen (`feature/extras/SessionsScreen.kt`), not instead of it.
- **Rename:** `PATCH /api/keys/devices/<id> {name}`.
- **Remove:** `DELETE /api/keys/devices/<id>` → `{removed:true, wasActive, left}`. Ask first, with the web's words.
  - Removing another device: the server revokes its sessions and sets `rotateNeeded`. **This phone then rotates** (below).
  - Removing this phone: wipe and sign out (§3.9).
- **Rotation** (format §3.1). The app must be able to do it, because the phone may be the person's only active device. Single-flight. It runs when `/me` says `rotateNeeded`, or after removing a device:
  1. Make a new generation `g+1` (three new seeds) and a new AMK. Keep the old generations in the keyring.
  2. Seal the keyring under the new AMK.
  3. Make the new bundle `{v:1, user, gen, enc, ed, pq, created}`. Store it as `{bundle, self: hsign(gen g+1, "bundle", bundle), prev: hsign(gen g, "bundle-next", bundle)}`.
  4. Re-wrap the new AMK for **every** unlock's `pub`.
     - Keep each unlock's `kind`, `id`, `params`, `pub` and `sig` unchanged; only `wrap` changes.
     - First check its `sig` against one of your generations. Refuse any unlock without a valid one.
  5. Make a new cert and AMK wrap for **every** active device. Each one other than this phone must already have a cert from one of your generations; otherwise stop.
  6. Send it all in one request: `POST /api/keys/rotate {bundle, keyring, unlocks:[{kind,id,unlock}], devices:[{id,wrap,cert}]}` → `{gen, spaces}`.
     - `422 incomplete` comes with `missing:{unlocks, devices}`. Fetch `/me` again and redo it.
  7. In the background, make a new epoch in every space the server marked (§5.3).

### 3.9 `device_removed` and signing out
- **When `401 {"error":"device_removed"}` comes on any `/api/keys/*` call:**
  1. Stop the grants loop and any migration.
  2. Wipe everything in §3.2 plus the decrypted caches (§5.15).
  3. Call `Session.signOut()`, which also revokes the Authentik tokens. Without that, the phone's still-valid Authentik token would silently mint a new Aird session.
  4. Show "This device was removed. Sign in again."
  - After the person signs in again, the phone is a new device and needs approving.
- **Plain sign-out** first tells the server the phone is leaving, as the web's `signOutClear()` does:
  1. `DELETE /api/keys/devices/<this id>?leaving=1`, signed by this phone. The `?leaving=1` is part of the signed `pathAndQuery`.
     - The server removes the device and revokes its sessions. It logs `device-remove` with `why:"left"`, and it does **not** mark the account for rotation, because the phone wiped its own keys. The answer has `left:true`.
     - Give it at most 4 s. Ignore every error: offline, refused (a pending phone can't sign it), slow.
  2. Then wipe everything in §3.2 and §5.15, stop the grants loop and migrations, and sign out as today.
  - The same `DELETE` from another device, or without `leaving=1`, is an ordinary removal and makes the account rotate.

### 3.10 The live topic `keys` and the grants loop
- **Subscribe** on `/ws/chat` with `{"type":"live_subscribe","topics":["keys", …]}`. The answer is `live_subscribed`.
  - A later `live_subscribe` **replaces** the whole list, so always send every topic the app follows (`notifications`, `blinks`, `lists`… from the other briefs).
- **Frames** look like `{"type":"live_state","topic":"keys","changed":{"type":"grant|device|epoch|ready|rotate","space"?:…},"at":…}`. They carry no data; they mean "ask again".
- **The loop** asks `GET /api/keys/grants` → `{grants:[{space, epoch, members}], ready:[{space, kind}], rotate:[space]}`. These are the jobs any of your devices can do now:
  - **`grants`:** wrap the current `K_e` for each listed member with a verified, pinned key (§6), then `POST /api/keys/spaces/<space>/wraps {epoch, wraps:{member: wrap}}`. `409 stale_epoch` means the epoch moved on: ask again.
  - **`ready`:** make epoch 1 (§5.3). **Skip `chat:` spaces** unless the app can supply the legacy key (§5.6). Otherwise the old history would be lost.
  - **`rotate`:** make epoch e+1 with `prevCt`.
- **When it runs:**
  - every 60 s while the app is in front;
  - 1 s after any `keys` frame, which also drops cached people and space answers;
  - after the socket reconnects.
  - The foreground service already holds the socket (`AirdConnectionService` + `AirdSocket`), so the phone can fill grants fast even in the background. Most "Waiting for keys" delays then disappear.
- **After errors** wait 2, 4 and 8 minutes, then every 15. Only one run at a time.
- **Cost:** a new epoch for a 50-member space is about 50 wraps, roughly 2 s of CPU on the web. Run it off the main thread.

### 3.11 Admin recovery (managed accounts)
The contract is `docs/e2ee-admin-recovery.md`. The server has at most one **admin recovery key**, held by an admin as an offline kit. Accounts the admin marks as **managed** get an **admin lock**: one more unlock, which lets the admin approve a new device for that person with the kit. The phone never sees the admin's kit. It only adds the lock, keeps it, and hides it. The admin screens (making the key, choosing managed accounts, recovering an account) stay on the web.
- **Off unless the server operator turns it on** (`AIRD_E2EE_ADMIN_RECOVERY`). Then `/api/keys/me` has `managed: false` and no `adminRecovery`, `/api/me` has `flags.e2eeManaged: false`, and nothing below happens. Locks made earlier stay in `unlocks` and still need re-wrapping on rotation.
- **What `/api/keys/me` adds:**
  ```
  managed: boolean
  adminRecovery?: { key: {record, sig}, has: boolean }   // only when managed and a key exists
  record = {v:1, id, pub, created, by, gen}              // id = kid(pub), pub = 1216-byte X-Wing key
  ```
  `unlocks` **includes** the admin lock (kind `admin`). Rotation needs it.
- **Check the key before using it** (contract §2.3), as the web's `account/adminkey.ts` does:
  1. `record.id == kid(record.pub)`, and `pub` is 1216 bytes.
  2. `sig` verifies with both halves (`hverify`, context `"admin-key"`) against **`by`'s** bundle of generation `record.gen`, from `GET /api/keys/people?u=<by>`, after the usual key-log check (§6.1).
  3. `by`'s key log has an `admin-key` entry with `subject == id` and `body == b64u(SHA-256(canon(record)))`.
  4. **Pin it**, one pin per signed-in account, kept with the other pins (§6.2): `adminPin = {id, pub, created}`.
     - No pin yet: accept, then pin.
     - Same `id`: accept.
     - A different `id`: accept only if `record.created > pin.created` and 1–3 pass. Then re-pin.
     - Anything else: refuse. Log it, add no lock, show nothing to the person.
- **Adding the lock** (the web's `syncAdminLock`, `account/adminlock.ts`). Run it once the phone is `on`, after every `/me` refresh, and one at a time. Skip it while `rotateNeeded` (rotate first; the refresh after brings you back here).
  1. Nothing to do when `managed` is false or there's no `adminRecovery.key`. Also nothing when `has` is true, the account's admin lock has the key's `id` and `pub`, and this phone's pin already has that `id`.
  2. Check the key (above). On a refusal, stop quietly.
  3. Make the lock: `{v:1, kind:'admin', id: record.id, params:{created: now ms}, pub: record.pub, wrap: wrap(pub, AMK, "amk|<user>|admin|<id>"), sig: hsign(newest gen, "unlock", {v, user, kind, id, params, pub})}`. Then `POST /api/keys/unlocks {unlock}`, device-signed.
  4. If the account had an admin lock for an **older** key id, the server drops it and sets `rotateNeeded`. **Rotate at once** (§3.8), so the old kit opens nothing current.
  - `409 admin_key_stale`: the key changed meanwhile. Fetch `/me` again and repeat once.
  - `409 admin_recovery_off`: the setting was turned off. Do nothing.
- **Setting up** (§4.2): when `/me` has `adminRecovery.key` and it passes the check, put the admin lock in the setup's `unlocks`, next to the kit. Without it, `POST /api/keys/setup` answers **`422 admin_unlock_missing`**. If the key is refused, set up without it (and log it). For an account that isn't managed, an admin lock is refused with `422 malformed`.
- **Rotation** (§3.8 step 4) re-wraps the admin lock like every other unlock and keeps its `kind`, `id`, `params`, `pub` and `sig`.
- **Hide it, always:** kind `admin` never shows in the Security screen's "Ways to unlock", is never offered on "Approve this device" (§3.5) and never counts toward `last_unlock` (the server counts neither `recovery` nor `admin`). The phone never removes it: `DELETE /api/keys/unlocks/admin/<id>` answers `409 admin_required` while the account is managed.
- **Start over** is refused with `409 managed` while the account has an admin lock (§3.5 step 4).
- **A device the admin approved** has `approvedBy: "admin:<admin>"`. In the devices list (§3.8) say `card.devices.approvedByAdmin`: "Approved {when} by {name} with the admin recovery kit" (`card.devices.byAdmin` without a date). The server emails the person, as for any new device.
- **Words for managed accounts.** Pick them with `/api/me` `flags.e2eeManaged` (or `/api/keys/me` `managed`). Each is a `…Managed` key next to the usual one in `web/src/apps/keys/i18n/en.json`:

  | Usual key | Managed account |
  |---|---|
  | `setup.why.lead` | `setup.why.leadManaged` (§4.4) |
  | `setup.why.noBackDoor` | left out (§4.4) |
  | `card.offHint` | `card.offHintManaged`: "Lock your chats, lists, polls and files on your devices, so the server can't read them." |
  | `card.offWhat` | `card.offWhatManaged` (the same words today) |
  | `card.unlock.passphraseLead` | `card.unlock.passphraseLeadManaged`: drops "Nobody can reset it for you." |
  | `badge.onDetail` | `badge.onDetailManaged`: "This is end-to-end encrypted: the server can't read it." |
  | `pdf.how4` | left out (§4.3) |
  | `approve.startOver` and its dialog | left out (§3.5) |
  | `reset.adminTitle`, `reset.adminBody` | left out |

  The sections' "only you" one-liners have managed variants too, for screens the app has: `e2ee.vaultBodyManaged` (chat), `vault.doorHintManaged` (files), `mail.e2ee.hintManaged` (profile), `e2ee.lockHintManaged` (mail), `e2e.titleNoteManaged` (meet). The kit's own lead (`kit.lead`) and the PDF subtitle stay as they are.
- **Vector:** `adminKey` in `vectors.json`: kit secret bytes `00..1f` → `words`, `seed`, `pubSha256`, `kid`, the wrap context `ctx`, `kitText`, and a signed `record`, `sig`, `logBody` and `lock`, with one `signer` key set. Pass it as the other vectors (§1.4): derive the pair, check `kid`, verify `sig` and the lock's `sig`, and open the lock's `wrap` to get `amk`.

---

## 4. First open with the update

### 4.1 What decides
After sign-in (or on the first start of the updated app with an existing session), read `GET /api/keys/me` and follow §3.3:
- `disabled`: nothing. The app works as today, but still sends `e2ee/1`.
- `off`: the person has no keys yet. **Set them up on the phone** (§4.2).
- `on`, and this phone isn't approved: **approve this phone** (§3.5).
- `on`, and the phone is active: nothing to show.

The decision (`docs/e2ee-plan.md`): **the updated app turns encryption on automatically at first open, and tells the person.** It doesn't wait for the admin's Require switch.

### 4.2 No account yet: automatic setup
In one go, on the phone (show "Making your keys. This can take a few seconds."):
1. Make the AMK (32 random bytes), the keyring with generation 1 (three seeds), and the bundle with `self` (no `prev`).
2. Make the recovery kit: a 32-byte secret, its 24 words, and the `recovery/kit` unlock with `sig`.
   - **Only the kit.** The server needs exactly one recovery unlock, and others are optional, so the app doesn't ask anything here. A passkey or passphrase is offered after the kit (step 4 of §4.3).
3. Make this phone's device: the record, a cert signed by generation 1, and the AMK wrap.
4. `POST /api/keys/setup {bundle, keyring, unlocks:[recovery], device:{record, cert, wrap}}`, with `X-Aird-Device` = `record.id`, signed with that record's key.
   - Answer `{state:'on', gen:1, device}`. The phone is active at once (`approved_by = self:setup`).
   - The server writes the log entries and sends the "Encryption is on" email.
   - **`409 exists`:** the person turned it on elsewhere meanwhile. Throw the new keys away and go to "Approve this device".
5. Show **"End-to-end encryption is now on"** (§4.4), then the kit step (§4.3).

### 4.3 The recovery kit step (required, can't be skipped)
- **No way out of it:**
  - no "Not now";
  - Back does nothing (or asks "Save your kit first");
  - leaving the app and coming back returns to it.
  - Set `FLAG_SECURE` on every screen that shows the words, a QR code or the email code.
- **The words are never written to disk.** If the app dies before the step is done, keep a local "kit not confirmed" mark for this account. At the next open, make a **new** kit (`POST /api/keys/unlocks` with a fresh `recovery/kit` unlock) and show that one. The old words never left the phone's memory, and they stop working.

The steps, with the web's words:
1. **"Save your recovery kit"**: "These 24 words open your encrypted things if you lose your devices. They're shown only now." Show 24 numbered words in two columns. Then the ways to keep them; Next stays disabled until one is done ("Save the kit or tick the box first."):
   - **Save PDF:** draw the web's page with `android.graphics.pdf.PdfDocument`:
     - title, site, username, "Made on" date;
     - the 24 words in two columns of 12;
     - a QR code of the 24 words joined by single spaces;
     - the four "How to use it" lines and the footer (`pdf.*` strings, §8). For a managed account, leave out the fourth (`pdf.how4`, "…not even the admin"): three lines.
     Save it with `ACTION_CREATE_DOCUMENT`, never to a shared folder by itself.
   - **Print:** the same page through `PrintManager`.
   - **Email it to me locked:**
     1. Make a 10-character code from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`: draw random bytes and drop any byte ≥ 248, so every symbol is as likely.
     2. Show it big as two groups of five, with "Write this code down" and "The email holds your kit locked with this code. The code isn't in the email, so keep it apart from your email."
     3. Make the locked kit:
        - `key = Argon2id(NFKC(code without spaces or dashes, upper case), salt16, 65536, 3, 1)`;
        - `ct = AES-GCM(key, iv, utf8(kit text), AAD L("kit-blob"))`;
        - `blob = "aird-kit:1:" + b64u(utf8(canon({v:1, salt, m, t, p, iv, ct})))`;
        - the kit text is `"Aird recovery kit\nSite: <host>\nUsername: <user>\nDate: <YYYY-MM-DD>\n\n<24 words>\n"`.
     4. Send `POST /api/keys/kit-email {blob}` (device-signed; only after setup, from this phone) → `{sentTo:'a***@…'}`. Show "Sent to {to}".
     - Errors: `409 no_address` and `503 not_sent` with the web's words; `429` "Too many tries…".
     - The email holds the blob between `----- BEGIN AIRD RECOVERY KIT -----` and `----- END AIRD RECOVERY KIT -----`.
   - **"I wrote the 24 words down"** (a tick box) also counts.
2. **"Check your kit"**: "Type word number {n} from your kit, to be sure you have it." Pick `n` at random from 1 to 24. Compare trimmed, ignoring case. If wrong: "That's not word {n}. Look at your kit again." Offer "Back to the kit".
3. **Done:** "End-to-end encryption is on". "Your things are moving to end-to-end. Keep Aird open." (The web says "Keep this tab open".) Clear the "kit not confirmed" mark.
4. **Optional, after done:** "How do you want to unlock?". Offer **Passkey (recommended)** if PRF works (§3.7), or **Passphrase**, with "You'll use this to approve a new device yourself, when no other device is at hand." This step has a **Not now**.

### 4.4 The "now on" screen
Title **"End-to-end encryption is now on"**. Body, from the web's guide:
- "Your chats, lists, polls and files get locked on your devices before they're sent. Only you and the people you share them with can open them. Not even the server can read them."
  - Managed account (`setup.why.leadManaged`): "Your chats, lists, polls and files get locked on your devices before they're sent, so the server can't read them."
- "What changes":
  - "Each new device you sign in on needs approving: from a device you already use, or with your passkey, passphrase or recovery kit."
  - "You get a recovery kit: 24 words to keep somewhere safe."
  - "Shared chats and lists become end-to-end once everyone in them has turned it on."
  - "If you lose your devices, your passphrase and your recovery kit, nobody can get your encrypted things back, not even the admin."
    - Managed account: leave this line out (`setup.why.noBackDoor` has no managed variant).
- One button, **"Save my recovery kit"**, which leads into §4.3. There is no Not now.
- Leave out the web's line "The Android app can't open encrypted items until its next update": this is that update.

### 4.5 Already has an account: approve this phone
Show §3.5 at once. Until it is approved, end-to-end items show "This needs your keys" + **Approve this device**, and new end-to-end writes wait.

### 4.6 After either path
- **Start the grants loop** (§3.10) and the migration (§7.1).
- **Show "What the server can still see"** in the app's Security screen (`card.sees.*`, §8).

---

## 5. Spaces and each section

### 5.1 Spaces
A **space** is anything with its own members and key:
- `chat:<conversationId>`, `list:<id>`, `poll:<id>`, `blink:<id>`, `meet:<id>`;
- `tag:<id>`, a shared tag;
- `vault:<owner>/<folderId>`, a shared Encrypted storage folder;
- `self:<user>`: your personal tag names, your own reference titles, private settings, sealed notifications to yourself, the Encrypted storage root key and the mail keys.
- (`secure:<roomId>` is not a space: it is only the label Secure Chat signs under, §5.6.)

**Routes:**
- **`GET /api/keys/spaces/<space>[?before=<e>]`** → `{space, kind, state, epoch, rotateNeeded, ready, public, members:[{user,on}], waiting, epochs:[{record,sig}] (newest 20), myWrap?:{epoch,gen,wrap}}`.
  - `403 not_member`, `404 unknown_kind`.
  - Keep the answer briefly, and drop it on `keys` frames.
- **`POST /api/keys/spaces/batch {spaces:[…≤200]}`** → the same, with the newest epoch only. Active device only.
- **Public items** (`public: true`) never become end-to-end. Show "Public: not end-to-end", and for the owner, "Make private and encrypt".

**Badge** next to the title of every space:
- `on` "End-to-end";
- `waiting` "Not end-to-end yet: waiting for Ana, Ben, Cy and 2 more";
- `starting` "Turning on end-to-end" (everyone is on, a device is locking it now);
- `public`;
- a problem state for `key_change` and `not_member`.

### 5.2 Getting a space key (and checking it)
1. **Unwrap** `myWrap.wrap` with your keyring's generation `myWrap.gen` X-Wing seed. The context is `space|<space>|<epoch>|<you>|<gen>`.
2. **Check the epoch record** `{v:1, space, epoch, by, dev, gen, commit, prevCt, at}`:
   - `commit` must equal `b64u(HKDF(K_e, "", L("commit|" + space + "|" + e)))`;
   - for the newest epoch, `sig` must verify as `hsign` (label `epoch`) against `by`'s verified bundle at `record.gen` (yours from the keyring; others from §6);
   - `by` must be a member, unless the space is waiting to rotate.
   - A failed signature or signer is `key_change`. A failed commit or unwrap is `no_key`.
3. **Older epochs** come down the chain. In each epoch `e`'s record:
   - `prevCt = {iv, ct}` = `AES-GCM(HKDF(K_e, "", L("chain|"+space+"|"+e)), iv, K_{e-1}, AAD same label)`;
   - check each older key against its record's `commit`;
   - a null `prevCt` means history is cut on purpose: show "New members can't see older content".
4. **Derive** from each epoch key: `sub(K_e, p) = HKDF(K_e, salt = utf8(space), info = L(p + "|" + space + "|" + e))`, with `p` one of `field`, `file`, `push`, `call`. Keep `K_e` sealed (§3.2).

### 5.3 Making epochs
- **When:**
  - **epoch 1** when a plain space becomes ready (every member is on);
  - **epoch e+1** when the server says `rotateNeeded` (someone left, or a member rotated). Always do it **before sealing anything new** in that space.
- **How:** `POST /api/keys/spaces/<space>/epochs {record, sig, wraps:{member: wrap}, legacy?}`.
  - **`record`:** `{v:1, space, epoch: e+1, by: you, dev: this device id, gen: your current gen, commit, prevCt, at}`.
    - `prevCt` seals the previous key, unless the space cuts history.
    - The server checks `by`, `dev` and `gen` against the request.
  - **`sig`:** `hsign(your newest gen, "epoch", record)`.
  - **`wraps`:** one for **every member who is on**, you included. Each is `wrap(member's newest bundle.enc, K_e, "space|<space>|<e>|<member>|<memberGen>")`.
  - **Wrap only for people whose keys verified and whose pins hold** (§6). If someone's keys changed, stop with "Asha's keys changed. Check the safety number." until the person taps "I checked".
- **Refusals:** `409 stale_epoch` (someone was first: fetch and use theirs), `409 not_ready`, `422 missing_wraps` (`missing`), `422 wrong_key` (a member has newer keys) and `422 bad_signature`. On a 409 or 422, refresh the space and people and try once more.

### 5.4 Sealed fields (format §6.1)
- **Seal:** `seal(space, e, field, text)` = `"e2e1.<e>.<b64u iv>.<b64u ct>"`, where `ct = AES-GCM(sub(K_e,"field"), iv, utf8(text), AAD L("field|" + space + "|" + e + "|" + field))`.
- **Recognise:** a value matching `^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$` is sealed. To open it, take the epoch from the second part.
- **Structured values** (labels, options) are sealed as `canon(json)` text.
- **Field names** are fixed by each section (for example `item:<itemId>:text`, `title`, `reaction:<messageId>`). The section files list them.
- **A value that isn't sealed** (a plain space, an old row) is shown as it is. One that won't open shows 🔒.
- **Vector:** `epoch.field`.

### 5.5 What the app sends instead of what the server worked out
On writes with sealed text, send the lists the server used to work out from the text: mentions (usernames), references (tokens) and tags. The server records them from these lists and never parses sealed text; sealed text without a list changes nothing and tells nobody. Mention detection, `#tag` parsing, reference tokens (`tests/fixtures/ref_tokens.json`, see `docs/references-android.md`) and link previews now run on the phone. Each section's exact field names are in its part below (chat `mentions`; lists and polls `mentions` and `refs:[{kind, name}]`; `POST /api/refs/uses {tokens}`).

### 5.6 Chat
From `docs/build-notes/e2ee-built-D.md` (format §6.2–6.4). Everything below applies only with the flag on and in a chat whose space is end-to-end.

**Which chats are end-to-end.** Space `chat:<conversationId>`. The server's conversation list marks them `"e2ee":"e2e"`, and so do the answers to `POST /api/chat/conversations` (start or open a direct chat) and `PATCH /api/chat/conversations/<cid>`. The space answer (§5.1) says so too. Members include pending invitees, because a message request shows the chat to them.
- Badge: "End-to-end"; "Not end-to-end yet: waiting for X"; the locked notices (off, locked, no key, not a member) as on the web.

**Sealed parts:**

| What | Where it lives | Field (format §6.1) |
|---|---|---|
| A message (text, mentions, files, card) | `metadata.e2e`, a version 2 meta | `msg` |
| A group's name | `conversations.title` | `title` |
| A reaction | `reactions.emoji` | `reaction:<messageId>` |
| A group photo | the object `group-avatars/<cid>.e2e` | a file object (§5.7) under `sub(K_e,"file")` |

**The version 2 meta:**
```json
{"v":2,"e":1,"iv":"<16 b64u>","ct":"<b64u>","dev":"<deviceId, 22 b64u>","sig":"<86 b64u>"}
```
- `iv` and `ct` are the last two parts of the sealed field `seal(space, e, "msg", canon(payload))`. To open, rebuild `e2e1.<e>.<iv>.<ct>` and open it as a sealed field (AAD `L("field|chat:<cid>|<e>|msg")`).
- `sig` is the sending device's raw Ed25519 signature over `L("msg|" + space + "|" + e + "|" + iv + "|" + ct)`, with `iv` and `ct` as their b64u strings. There is no `0x00` and no `canon`. `dev` is that device's id.
- The server checks the shape, never the signature. It requires `e` ≥ 1 (epoch 0 is only the old key) and caps `ct` at 96 000 characters.

**The payload** (canon JSON):
```
{ text: string,                 // chat's HTML wire body, '' for files only
  mentions: [usernames],        // the same list sent beside it in clear
  card?: {kind, id, title},     // a card's words; the server keeps kind, id and counts
  reply?: string,               // reserved: reply_to_id stays plain, as before
  files?: [{id, name, type, size, key, thumb?, thumbKey?, voice?}] }
```
- `files[].id` is the object's random name: 16 random bytes, b64u. The attachment's `original_name` is `<id>.e2e`; find the attachment by that name.
- `key` is the object's **own file key**, raw, b64u. The object opens with it alone, so a forward copies the same object and key.
- `thumb` and `thumbKey` name a separate small object, made on the device for pictures of 512 KB or more. `voice` marks a voice note.
- Drop unknown or malformed parts when reading.

**Checking who sent it.** Look the device up in the sender's verified device list (§6.1), which now includes removed devices with `removedAt`. The web's `checkMessageSig` gives `ok`, `after_removal` (a good signature on a message newer than the device's removal), `bad`, `unknown` or `key_change`. Anything but `ok` shows the text with "Couldn't confirm who sent this" (hint: "This message didn't come with a signature from one of {name}'s devices."). Use the message's server time for the removal check.

**Routes** (the existing ones; with sealed values):
- **Send:** `POST /api/chat/conversations/<cid>/messages {type:'text', e2e:<meta>, mentions:[…], reply_to_id?, push?}`. Over the socket, the same fields in the send frame.
- **Edit:** `PATCH …/messages/<mid> {e2e, mentions, push?}`. An edit must be version 2 and keeps the files and card.
- **Files:** `POST …/attach`, multipart: `e2e` (JSON), `mentions` (JSON), `push` (JSON), `reply_to_id`, `media_kind=voice`, then `file` parts, each an encrypted object named `<id>.e2e`, or `source_path` for big ones.
  - Big objects go up first through the ranged upload (§5.7) into `.aird-chats/c/<cid>/<ts>/`, one folder per send. The server takes `source_path` only from that folder and checks the format's magic.
  - Download: `GET …/messages/<mid>/file?i=<n>`, served as stored (`application/octet-stream`) with `Accept-Ranges`, and `206` for `Range: bytes=a-b`. The download route does the same.
- **Forward:** `POST …/messages/<mid>/forward {conversation_ids, e2e:{<targetCid>: <meta sealed for that chat>}}`.
  - A v2 message with files can't go to a plain chat: "Files from an end-to-end chat can't go to a chat that isn't end to end."
  - Plain files can't go into an end-to-end chat.
- **Reactions:** `POST …/messages/<mid>/reactions {emoji: <sealed in reaction:<mid>>}`. To take yours off, send your stored sealed value back. Show 🔒 until a reaction opens. Old plain reactions stay as they are.
- **Group name:** `PATCH /api/chat/conversations/<cid> {title: <sealed in title>}`. New groups start with a plain name, because the chat isn't end-to-end until epoch 1; the first member's tidy (below) seals it.
- **Group photo:** clean it on the phone (upright, no metadata, 512 px), encrypt it under `sub(K_e,"file")` and `POST …/avatar?e2e_epoch=<e>`. It is served with `?e2e=1`; a plain photo is refused.
- **Cards:** lists, polls and meetings shared into an end-to-end chat go through `POST /api/chat/conversations/<cid>/cards {kind, id, e2e:<meta>, push}` with the payload `{text:'', mentions:[], card:{kind, id, title}}`, then the usual `/refs` POST. To show a card's title, take the first of: the sealed message's card words; a title sealed in the card's own `<kind>:<id>` space (field `title`, or `question` for polls), never one from another item's space; the plain title; else "A list", "A poll" or "Meeting".
- **Refs shares** from a chat are sealed (§5.10, read-only copies).
- GIFs (Klipy) stay allowed and plain.

**Refusals:** `422 {"error":"plain_rejected","space","fields"}` over HTTP, or a socket error frame `{"type":"error","message":"plain_rejected",…}`. Refused: a plain body or caption, an old v1 meta, a plain attachment, a plain edit, reaction, title or photo. A v2 meta into a plain chat gets `400` "This chat is not end-to-end yet".
- On a `422` or a socket `plain_rejected`, mark the chat end-to-end, seal and send once more. A socket send that fails this way shows as failed; Retry seals it.

**Previews and search on the server:** previews say "Encrypted message", with `last_e2e` = the v2 meta, so the conversation list can open the last message itself. Mention, auto-tag and request titles use "a group" for sealed names. Server search skips sealed values.

**Sealed push:** beside every write (the HTTP body, the socket frame, the attach form field) send `push` = the sealed push (§5.9) of `{title, body, url:'/chat?c=<cid>'}`. The title is the sender's name, or "Name · Group" in a group; the body is the text cut to 600 characters, which keeps the payload under 3 KB.

**Legacy v1 messages** (`{"v":1, iv, ct}`, standard base64) open with **epoch 0**'s key `K_0`, used **directly** as the AES key with AAD = the conversation id (UTF-8). That is today's `ChatCrypto.decrypt`, so keep that function. Try the phone's own old key first, then epoch 0.
- `K_0` comes down the chain from epoch 1: epoch 1's `prevCt` seals it, checked against epoch 0's commit (`HKDF(K_0, "", L("commit|chat:<cid>|0"))`).
- **Making epoch 1 for a chat with old history** needs `K_0`, and the request carries `legacy:{epoch0:{record, sig}}` (a record like epoch 1's, with `epoch: 0`, the commit of `K_0` and `prevCt: null`). While the chat is still plain, the old `GET …/e2e` still serves the wraps for the phone's old P-256 identity, so `ChatE2E` can unwrap `K_0` (without ever minting one).
- **If the phone can't get `K_0`, it must not make epoch 1.** The web's legacy source throws rather than return nothing, for the same reason: epoch 1 without epoch 0 loses the old messages for good, because the old wraps are deleted once the chat is cleaned up. Leave such chats to another device (§3.10).

**Tidy, once a chat is end-to-end** (the web does it 15 s after start, and in the migration, §7.1): seal a plain group name, seal a plain group photo, then `POST /api/chat/e2ee/conversations/<cid>/cleanup`. Cleanup deletes every member's `e2e-conv.json` and the old wraps (`409 not_e2e` while plain, `403` for non-members). Remember per device which chats are tidied. Only some members may rename a group; a refusal leaves it for them.

**New signed routes** (`404 disabled` with the flag off): `POST /api/chat/e2ee/sync` → `{count, e2e:[ids]}` (anchors you in your conversations and brings their spaces up to date; call it once after the phone turns active), the cleanup above, and `POST /api/chat/e2ee/identity` → `{ok, identity}`, which drops the private key from your server-held identity backup (`409 not_on` while your encryption is off).

**Secure Chat** (`EnhancedSecureScreen.kt`): the ephemeral key's signature changes form.
- It is `<deviceId><sig>`, 22 + 86 b64u characters (the server's old base64 check accepts it).
- `sig` is the device's Ed25519 signature made exactly like a message signature, over the made-up space `secure:<roomId>` with e `0`, iv `epk` and ct `<x>.<y>` (the ephemeral P-256 public key's JWK `x` and `y`): `L("msg|secure:<roomId>|0|epk|<x>.<y>")`.
- Sign this way only when the peer has encryption on; otherwise sign the old P-256 way, which is what their browser checks.
- Check a 108-character signature against the sender's verified device list. **A person with encryption on is never believed on the old signature.**

**Also:** blink replies are ordinary chat messages and seal the same way. The incoming-call screen shows "🔒 End-to-end encrypted" for an end-to-end chat.

**Remove from the app:**
- `ChatE2E.prepare()`'s identity upload (it PUTs a `privateJwk`);
- `keyFor()`'s minting and `PUT …/e2e` with `conv_key`;
- every `chat_e2e_need_key` message;
- `KeyBackupSheet.kt`, the key file export and import without a passphrase. The web hides its download and OneDrive key backup while encryption is on: "End-to-end encryption is on: your recovery kit replaces this key file…". Restore stays.

### 5.7 Files: segments, Range reads, uploads (format §7)
- **Object layout:**
  ```
  0   8  magic "AIRDE2E\x01"
  8   4  segment size S = 65536, uint32 big-endian
  12  16 file id (random)
  28  7  nonce prefix (random)
  35  12 key iv
  47  48 wrapped file key = AES-GCM(containerKey, keyIv, fileKey32, AAD L("filekey|" + b64u(fileId)))
  95  1  0x00
  96  …  segments
  ```
- **Segment `i`** = `AES-GCM(fileKey, nonce = prefix(7) || uint32be(i) || flag(1), plaintext slice, AAD = header[0..96])`.
  - `flag` is `0x01` on the last segment and `0x00` on the others.
  - Each segment is `len + 16` bytes. An empty file has one empty segment.
  - **A reader requires** flag 1 at the end of the file and 0 everywhere else, so a cut or reordered file fails.
  - Segment `i` starts at `96 + i·(S+16)`.
  - Plaintext size from ciphertext size: `n = ceil((C−96)/(S+16))`, `P = C − 96 − 16n`.
- **Range reads:** for plaintext bytes `[a, b]`, fetch ciphertext `96 + floor(a/S)·(S+16)` through `96 + floor(b/S)·(S+16) + S + 15` (clamped to `C−1`). Keep the 96-byte header cached, decrypt the segments the range covers, and slice.
  - For video and audio, write a Media3 `DataSource` that does this over `OkHttpDataSource`, so ExoPlayer can seek.
  - For images and PDFs, decrypt to memory or to a cache file that is deleted after use.
- **Container key:**
  - chat, blinks, meetings and sealed reference copies: `sub(K_e,"file")` of the space, with the epoch from the message, blink or snapshot. Chat readers don't need it: the message payload carries each object's own file key (§5.6);
  - Encrypted storage: the folder key, also in shared folders (§5.12);
  - a guest link: the folder key, or each chosen file's own key from the link's note (§5.12).
- **Thumbnails** are separate small objects in the same format, at most 320 px, WebP (JPEG if the phone can't encode WebP).
- **Photos for chat and blinks** are made upright, stripped of metadata (location included), shrunk and re-encoded on the phone **before** encrypting. Never upload the original file.
- **Uploads** use the existing routes in `chat/data/FilesRepository.kt` (`/upload`, `/api/upload/range/session`, `PUT /api/upload/range/<id>` with `Content-Range`).
  - Encrypt per slice. The ciphertext size is known in advance: `96 + P + 16·n`.
  - A resumed upload re-encrypts a slice to the same bytes, as long as it keeps the same header (file id, nonce prefix, wrapped key) and file key. Keep them for the upload's life.
  - **If the source file changed** (size or modified time) before a resume, start over with a new file key and header. Encrypting different bytes under the same key and nonce would break AES-GCM.
- **Vector:** `file` (three segments, the last short; any range).

### 5.8 Lists and polls
From `docs/build-notes/e2ee-built-E.md`. Only for lists and polls whose space (`list:<id>`, `poll:<id>`) is end-to-end, with the flag on.

**Sealed fields:**

| Space | What | Field |
|---|---|---|
| `list:<listId>` | list title | `title` |
| | list description | `notes` |
| | line text | `item:<itemId>:text` (line ids are made by the phone) |
| | line notes | `item:<itemId>:notes` |
| | line labels | `item:<itemId>:labels`: `canon(JSON)` of the labels, sent as a **one-element list** `[sealed]` |
| | a meeting on the list | `event:title` (the server makes the event id, so no id) |
| `poll:<pollId>` | question | `question` (references open it there too, not as `title`) |
| | an option's label | `option:<optionId>` (option ids are made by the phone: `{id, label}`) |

Votes, counts, people, due and remind times, order, depth, done and closing time stay readable. Records carry `e2e: true|false`.

**Making a new end-to-end list or poll (claims).** The space must exist before the first value is sealed, but the server makes list and poll ids. So:
1. `POST /api/next/lists/e2ee/claim` (or `/api/next/polls/e2ee/claim`) → `{id}`. `409 not_on` if your encryption is off.
2. Make epoch 1 of `list:<id>` (§5.3; a claimed id with no list yet has just you as its member) and seal the title.
3. Create through the engine's set (`POST /api/next/lists/set`, `type: 'List'`) with `{id, title: <sealed>, …}`. The server checks that the claim is yours and unused, the space is end-to-end, title and notes are sealed, the list isn't public and there is no `copyOf`. Refusals come as `invalidProperties` with description `claim`, `not_e2e`, `plain_rejected` or `e2e`.
- With keys on, a new **private** list or poll is end-to-end from the start, as on the web. An owner's private list moves to end-to-end as soon as its space can, when they open it (once per app start).

**Writes:**
- Sealed values are stored whole (up to 24 000 characters), never clipped. Newest-edit-wins and the op log work on the opaque values.
- Plain values are refused: the engine's ListItem set answers **`422 plain_rejected`** for the whole call (detail: the fields); List and Poll set give `invalidProperties` / `plain_rejected`; the old `/api/lists` routes answer as for no access; `/api/lists/<id>/sync` (`transfer/TransferWorkers.kt`) answers per op `{"ok":false,"reason":"plain_rejected"}`; old poll edits are refused.
- **Beside the sealed values** (flag on only), worked out by the phone from the plain text:
  - ListItem create and update: `mentions` (usernames named now), `refs` (`[{kind, name}]`), `push` (the sealed change alert, kept per list) and `remindPush` (the sealed reminder text; `null` drops it);
  - Poll create and update: `mentions`, `refs`, and `push` when the question names people.
  - The offline sync route stores sealed op payloads as they are, but carries none of these. Send changes that mention people, add references or set a reminder through the engine's set.
- `visibility: "public"` on an end-to-end list or poll is refused (`e2e`). So is a server-side copy (`copyOf`) from or into one: **copy on the phone**, line by line, sealing again for the new list.
- **After sharing a list or poll into a chat, or taking it out**, call `POST /api/next/lists/nudge` (lists) or `POST /api/next/polls/e2ee/sync {ids}` (polls), so the key space follows. "Add to a chat" into an end-to-end chat posts the sealed card first (§5.6, cards).
- Meetings scheduled on an end-to-end list: the reply carries `meet_draft: true` and `meet_e2e_ready`. Then do the meeting's draft step (§5.10): make the `meet:<id>` epoch, seal the title and a push, and `PATCH /api/meet/<id>`. If that space can't be end-to-end, PATCH "Aird list item" instead, so the list's text never goes out plain.

**What the server says instead of the text:**
- List reminders: title "Aird", body "A list reminder is due", with the `remindPush` the phone sent.
- Change alerts: "Asha changed a list" / "Asha and Ravi changed a list", with the newest `push` a device sent.
- "Shared with you": "A list" / "A poll"; poll votes "1 new vote".
- Calendar copies (Stalwart, CalDAV, ICS) of lines and list meetings: only the times, titled **"Aird list item"**. Email invites to outsiders: **"You're invited — open Aird"** plus the links. The item dialog says so ("calendars get only the time").
- Server search skips end-to-end items. `GET /api/next/lists/<id>/preview` answers `409 e2e`; the preview runs on the phone.
- Short names of new end-to-end items are random. Show the opened title.
- Chat names shown in list and poll screens (header, settings, chips, "Add to a chat") are opened from `chat:<id>` / `title`, or say "A group".

**Reminders on the phone:** `chat/data/ListAlarms.kt` puts the title and text into `PendingIntent` extras, which sit in the system's memory. For end-to-end lists, put only the item id, space and epoch there, and open the text when the alarm fires. Seal `remindPush` when the reminder is set, and again whenever the line changes.

### 5.9 Notifications and push
- **How the app notifies today** (v2.0.1; check 3.x):
  - **No FCM and no Web Push.** The foreground service `AirdConnectionService` keeps the chat socket open (`AirdSocket`).
  - `ChatRepository.onEvent()` builds local notifications from frames (`chat_message`, `chat_notify` with `kind: chat` or `collab`) through `ChatNotifier.show()`.
  - The web uses Web Push and its service worker. The app doesn't, and nothing here changes that.
- **The sealed push** (format §8): `{v:1, space, e, iv, ct}`, where `ct = AES-GCM(sub(K_e,"push"), iv, canon({title, body, url?}), AAD L("push|" + space + "|" + e))`. Payloads stay under 3 KB. Vector: `epoch.push` (its `sealed`).
- **What the server sends** (`docs/build-notes/e2ee-built-G.md`, D and E). Sections store it with the notification (`notifications.sealed_json`), and it travels **beside** general fallback words in `title`/`body`:
  - the feed item (`GET /api/next/notifications`) and the Web Push payload carry it as `e2e`;
  - the socket's `chat_notify` frame carries it as **`push` for a chat message** (there `e2e` is the v2 message meta itself), and as **`e2e`** for everything else (a note from Notifications, a list or poll alert, a meeting);
  - fallback words: chat "New message from <name>" (title "Aird"); lists "A list reminder is due", "Asha changed a list"; "A list" / "A poll" for "Shared with you"; meetings "Aird meeting"; mentions get the sealed push and empty words.
- **Opening it** follows the web's `openPush` (`docs/build-notes/e2ee-built-B.md`, Wave 3), which makes the same checks as the service worker:
  1. **Shape:** `v` is 1; `space` is the space you expect for this item (for chat, `chat:<the conversation>`); `e` is an integer from 1 to 999 999 999; `iv` is 12 bytes of b64u; `ct` is b64u of at least 16 bytes and at most 4096 characters. Anything else: show the fallback.
  2. **Key:** the epoch's push key, kept for every epoch the phone has opened (epoch 0, the legacy chat key, has none). If it isn't kept yet, get the space key (§5.2), then try once.
  3. **Text:** `title` and `body` must be strings. Cut them to 256 and 2048 characters, ending in "…". Keep `url` only if it is a path on this site (`/…`, but not `//…` or `/\…`); tap goes there, as the Notifications brief describes.
  4. **Wait at most 3 s** for keys to load. Otherwise, or on any failure (no key, a changed text), show the fallback words.
- **What the app does with it:**
  1. **Chat messages** (`chat_notify` with `push`): open `push`, and show its title and body. Or open the message meta in `e2e` (§5.6), which also gives the text.
  2. **Collab toasts** (`kind: collab`) for an end-to-end list, poll or meeting carry a sealed `title`. Open it in `<kind>:<id>` (field `title`, or `question` for polls) for the sender line and preview; if it won't open, say "A list", "A poll" or "Meeting".
  3. **The Notifications screen:** open each item's `e2e`. Show the fallback words until it opens, with an "End-to-end" mark; if it can't open here, "End-to-end: open Aird on a device with your keys to read this".
  4. **Fallback only when the phone can't open it:** no key yet, not approved, or keys not loaded yet. For example after a reboot before the first unlock (app-private storage isn't readable), or when the service was killed.
  5. **Writing:** when the phone makes a change that notifies, it sends the sealed push beside the write. The field per section: chat `push` (§5.6); list lines `push` and `remindPush`, polls `push` (§5.8); meetings `push` on the PATCH and on `/token` (§5.10); mentions through the section's own write. A push sealed for any other space is dropped by the server, and the item still goes out with the fallback.
     - Reminders: seal the text when the reminder is set, and again when the item changes.
     - Cut long text before sealing, so the payload stays under 3 KB: chat cuts the body to 600 characters; the web's `fitPush` cuts the title to 200 bytes and the whole object to about 2000 bytes, ending in "…".
- **New feed kinds** `keys.device` (icon shield) and `keys.reset` (shield with alert), group `security`, link to `/profile/security`; open the app's Security screen for them. **They can't be turned off or muted:** the server always pushes them and ignores mutes. Offer no "Mute this kind" for them; in notification settings show a Security row, "New devices on your account and encryption resets. These can't be turned off.", set to "Always in Aird and push", with no control.
- **Old notifications are blanked** when a list, poll, meeting or chat turns end-to-end (at epoch 1): their plain title and body become fallback words ("A list", "A poll", "Aird meeting", "A chat", and "Open Aird to read this"). Don't expect the old text there.
- **What the app needs:**
  - **The service running** for any of this. That is unchanged from today.
  - **Optional, later:** a server push that doesn't need the socket (UnifiedPush, or FCM if wanted) would carry the same `{e2e, title, body}` payload and need no other change. It isn't part of this build.
- **Mail pushes** for people with "Encrypt my stored mail" on say "🔒 Encrypted" instead of the preview (§5.13).

### 5.10 References, tags, blinks, meetings
From `docs/build-notes/e2ee-built-G.md`, including its "Wave 3" round on references, tags and titles (read at 18:12 UTC on 2026-12-20).

**References** (`docs/references-android.md` for the rest):
- **Sealed titles** are stored as given (up to 4096 characters, never cut). Where an answer's title is sealed, `ok` answers from resolve add `space` and `field`; open the title with them:

  | kind | space | field |
  |---|---|---|
  | list | `list:<id>` | `title` |
  | line | `list:<listId>` | `item:<itemId>:text` (show the first line) |
  | poll | `poll:<id>` | `question` |
  | meet | `meet:<id>` | `title` |
  | chat conversation | `chat:<cid>` | `title` |
  | tag | `tag:<id>` or `self:<owner>` | `tag:<id>:name` |
  | your own registry title | `self:<owner>` | `ref:<kind>:title` |

  - Hidden and gone answers have `title: ""` and no space or field; so does a sealed title in someone else's `self:` space.
  - `GET /api/refs/linked` and `GET /api/refs/access/<id>` add `space`/`field` the same way. The hub (`/api/refs/hub/<user>`) puts a sealed title in `sealedTitle` with `space`/`field`, and `title` is `""`.
  - Chips, peeks, the viewer and "Linked from" show "…" while a title opens, then the title, or 🔒 after about 10 s (the web's `openTitle`).
  - **Writing a reference into something readable** (a mail, a calendar description): a sealed title never goes in with its opened words, only as `$$name <link>`. If 3.x composes mail with references, ask first, as the web does: "Send it readable?", one line per title "This goes out readable: '<title>' is end-to-end in Aird.", buttons "Send anyway" and "Don't send".
  - Names minted for sealed titles are random (`^[a-z][a-z0-9]{5}-[0-9a-f]{4}$`), never made from the words. The server's own words are "a list", "a poll", "a meeting", "a tag" or "someone".
- **Uses and mentions:** `POST /api/refs/uses {tokens}` takes the tokens the phone found, written out (`"$$abc"`). Sections pass mentions and the sealed push for you (§5.8, §5.6).
- **Read-only copies** (`POST /api/refs/shares`) of a place whose space is end-to-end:
  - the snapshot is sealed in that place's space, field `share:<kind>:<name>`: `{"e2e": "<sealed canon(snapshot)>", "files"?: [{size}], "start"?, "movedFrom"?}`; only a mail's file sizes and an event's `start`/`movedFrom` go beside it plain;
  - copied attachments are encrypted on the phone as file objects under `sub(K_e,"file")` of the snapshot's epoch, and are served as `application/octet-stream`, named `attachment-<n>.e2e`;
  - a plain snapshot gets `422 plain_rejected`; reusing a sealed one for another place `409 snapshot_needed`; a sealed snapshot for a person (no space) `400 snapshot`. Make a fresh one for every place.
  - `file` refs are unchanged: the server copies nothing for them.

**Tags:**
- **A personal tag**'s name is sealed in `self:<owner>`; only the owner reads it.
- **A shared tag** (people or groups) is space `tag:<id>`: the owner, the people and the chat, org and nested-tag groups, minus exceptions. Its name is sealed in `tag:<id>` only once that space is end-to-end; until then it stays readable.
- **Automatic tags (✦)** are never sealed.
- **Field** `tag:<id>:name`. A tag being created has no id yet, so its name goes sealed as `tag:name` in `self:<owner>`, and is sealed again as `tag:<id>:name` straight after. Readers try `tag:<id>:name`, then `tag:name`.
- **`GET /api/next/tags`:** own tags carry `version` (used as the If-Match), `nameSpace` when sealed, and `nameReseal: true` when a shared tag is sealed only in `self:` (the owner's phone seals it again in `tag:<id>`). A shared tag you can't open comes as `name: "🔒 Tag"`, `nameLocked: true`.
- **`POST` / `PATCH /api/next/tags[/<id>]` `{name: <sealed>, nameSpace}`:** `nameSpace` must be `self:<owner>` or `tag:<id>` (else 400) and end-to-end (else `409 not_e2e`); a plain name where it should be sealed gets `422 plain_rejected`. The server can't catch duplicate names any more, so the phone checks them ("taken").
- **Tag items** (`GET /api/next/tags/<id>/items`): sealed titles carry `titleSpace`/`titleField`, lines also `listSpace`/`listField`. **Groups** (`/api/next/tags/groups/<id>`, `/api/refs/groups`): `name` is always fallback words ("🔒 Tag", "🔒 Group"); `sealedName`, `nameSpace` and `nameField` go only to people who can open it.
- Opened names stay in the tags search; locked names are left out of search and `#` references.
- **The old `/api/user-tags` routes** (and tag chips on resources) now give a sealed name as `{name, nameSpace, nameField}` to people who can open it and `{name:"🔒 Tag", nameLocked}` to others, both with `display_name:"🔒 Tag"`. A sealed name never matches by name. `POST /api/user-tags` with a readable new name answers `422 plain_rejected` once your `self:` space is end-to-end.
- **Tagging by name** (the web's `ensureTag(name)`; do the same wherever the app tags by typed name):
  1. match the **opened** names, ignoring case; locked names are never matched or offered;
  2. if none matches, create it sealed: `POST /api/next/tags {name: <sealed tag:name>, nameSpace:'self:<you>'}`, then `PATCH` it with the name sealed as `tag:<id>:name` (best effort; the reseal pass catches up);
  3. if some of your names can't be opened on this phone, create nothing and say so: the new tag could be a duplicate;
  4. if the phone's keys aren't open, make it the old way; a `422` then is an error to show.

**Blinks.** Each blink is its own space `blink:<id>`: the poster plus the audience, **fixed when the id is prepared**.
1. **Prepare:** `POST /api/next/blinks/prepare {audience?}` → `{id, audience, expiresAt, space, state, epoch, ready, waiting}`. `ready` is false while someone in the audience hasn't turned encryption on; `waiting` names them. The draft lasts an hour and counts toward the live-blink limit.
2. **If ready:** make the space's epoch (§5.3), then seal and post **with that `id`**:
   - text: `POST /api/next/blinks/text {id, text: <sealed in body>, bg, font, audience?}`;
   - photo or video: `POST /api/next/blinks/media`, multipart: `kind`, `id`, `e2e=1`, `epoch`, `caption` (sealed in `caption`), `mediaType` (what the file decrypts to: `image/webp`, `image/jpeg`, or a video type), `width`, `height`, `duration` (video), `file`, and `poster` (video). Every file is a file object (§5.7) under the space's `sub(K_e,"file")`.
   - Photos: upright, no location or metadata, at most 1080 px, then encrypted. Videos are encrypted as picked; the poster frame is made small, then encrypted. Limits: photo 15 MB, video 60 MB + 64 KiB, poster 2 MB.
3. **If not ready, or the phone has no keys:** post **plain**, with the prepared id and its fixed audience. Without keys, skip prepare and post as before.
- **Say so before posting.** While the phone's keys are on, ask `POST /api/next/blinks/ready {audience?}` → `{ready, waiting:[{username, name}]}` (it drafts nothing) about 250 ms after the audience last changed, and show under the audience: "End-to-end" when everyone is ready, otherwise "Not end-to-end: <names> hasn't/haven't turned on encryption", with at most 3 names, then "and N more".
- **Refusals:** sealed values into a space that isn't end-to-end `409 not_e2e`; plain text, caption or files into an end-to-end one `422 plain_rejected` (detail: the field names, or `file`); a bad header `400 bad_type`; an unknown `mediaType` `400 bad_request`; an epoch the space doesn't have `400` (detail `epoch`); someone else's, unknown or expired draft `404 not_found`.
- **Reading:** blink JSON adds `e2e: true, space, epoch`; open `text` and `caption` with the fields above and decrypt the files (served as `application/octet-stream`, with ranges) in memory. Never hand the ciphertext URL to an image or video view. Show "…" while opening, or 🔒 "Can't open this here". Audience tags (`GET /api/next/blinks/audience`) carry `nameSpace`/`nameField` when sealed.
- Replies and reactions are chat messages (§5.6). Blinks have no search entry (they last 24 hours) and no migration.

**Meetings.** Space `meet:<id>`: the organizer plus everyone invited by name or through a tag. Email addresses aren't members. Booked meetings and meetings anyone signed in can open are public and stay plain. The sealed field is `title`.
1. **Draft:** `POST /api/meet {…, e2e: true, visibility: 'private'}`. The answer is a draft with an empty title, `title_pending: true` and `e2e_ready`. The short name is 10 random characters unless one was typed; the calendar event is "Aird meeting", and invites wait.
2. **Seal:** make the `meet:<id>` epoch (§5.3), seal the title and a push, then `PATCH /api/meet/<id> {title: <sealed>, push}`. Finishing the draft sends the invites (`meet.invite`, titled "Aird meeting", with the sealed push).
3. **If the space isn't ready**, the PATCH carries the plain title.
- Try end-to-end only when the flag is on, the phone's keys are on, the meeting is invite-only and every invited person is on (`/api/keys/people`).
- **Refusals:** a plain title in an end-to-end space `422 plain_rejected`; making an end-to-end meeting public `409 e2e_public`.
- **Editing** seals a changed title. When the organizer opens a meeting whose space has turned end-to-end, their phone seals the old plain title.
- **Join:** `POST /api/meet/<id>/token {push?, e2ee: true}` (calls, §5.11). A sealed meeting's "started" notice is titled "Aird meeting", with the sealed push. When the phone can't join for want of a key or because of an old link, and the person organises the meeting, add the web's line: "You organise this meeting: on a device that has your keys, use “Copy link with call key” on the meeting's page and send that link to people who can't join, in an end-to-end chat."
- **Reads:** rows carry `e2e: true`, drafts `title_pending`. Open titles, or show "🔒 Encrypted meeting". The meeting's chat is named "Meeting"; its chat card snapshot carries `space`.
- **Calendars and email guests** get "Aird meeting" with only the time and the link. Say so under the title and next to the guests, as the web's dialog does. Events made before sealing are renamed without update emails.
- End-to-end meetings get no short-name suggestion and can't be made "Anyone signed in".
- If the app closes between the draft and the PATCH, the meeting stays an untitled draft and its Aird invites aren't sent (the web has the same gap). Keep the pending draft and finish it on the next start.

### 5.11 Calls
Settled by builder H (`docs/build-notes/e2ee-built-H.md`, format §10). The web and the app must do exactly this, or calls between them won't decrypt. Only when the call's space (`chat:<cid>` or `meet:<meetId>`) is end-to-end; plain calls are as before.

**The key rule:**
- `callKey_e = HKDF(sub(K_e,"call"), "", L("call|" + roomName))`, 32 bytes.
  - `roomName` is `aird-call-<callId>` for a chat call (the token answer's `room`) and `aird-meet-<meetId>` for a meeting.
  - The space is the one the **phone** works out (the chat it is calling, the meeting it is joining), never the server's `e2ee.space`, so a server can't make the phone use another space's key.
- **Give LiveKit the string** `b64u(callKey_e)` (43 characters), never the bytes. Both SDKs turn a string into the frame key the same way: PBKDF2-SHA-256, 100 000 iterations, salt `"LKFrameEncryptionKey"`, AES-GCM 128. (The web SDK would use HKDF for raw bytes, which Android lacks.)
- **Shared-key mode, ring of 16, key index = `epoch % 16`.** No automatic ratchet and no failure tolerance. In livekit-android:
  ```kotlin
  val keyProvider = BaseKeyProvider(
      ratchetSalt = "LKFrameEncryptionKey", ratchetWindowSize = 0,
      enableSharedKey = true, failureTolerance = -1, keyRingSize = 16)
  keyProvider.setSharedKey(b64u(callKey), epoch % 16)
  // and make epoch % 16 the sending index (room.e2eeManager?.keyIndex, or the SDK's equivalent)
  ```
  Put it in `RoomOptions(e2eeOptions = E2EEOptions(keyProvider = keyProvider))` in `call/CallController.kt` `callRoomOptions()`, before `connect()`.
- **Data packets are encrypted too.** The web uses LiveKit's `encryption` option, which covers reactions, raised hands and in-call messages on the `aird.call` topic. An app that encrypts media but not data would miss them and send its own in the clear. Use a livekit-android version that encrypts data packets in an E2EE room; check it in the test call (§10).
- **A newer epoch during the call** (someone left the chat or meeting, or the account rotated): set the new key at its index and make it the sending one; keep the older key **30 s** for frames still on their way; then overwrite the older slot with a random key, so someone who kept only the old key stops seeing and hearing the call. **Never use LiveKit's ratchet**: it would derive keys the removed member can derive too.
- **Noticing a newer epoch:** refresh the space every 20 s during the call, and at most every 5 s while someone's frames don't open (the SDK's decryption-failure event for that participant).
- **Media from anyone who publishes anything unencrypted** is never played: detach everything of theirs, and say so on their tile ("Not encrypted"). Someone whose frames don't open shows "Can't decrypt" (clear it 12 s after the last error).
- **Vector** (also checked on the web in `web/src/lib/calls/e2ee.test.ts`): `K_e` = bytes `00 01 … 1f`, space `meet:m1`, epoch 3, room `aird-meet-m1` → key string `BmYjxMMox224v54GSHurv9ifrZcVwxQIB83crGvGU0M`, key index 3, AES-GCM frame key (the PBKDF2 output) `7433ff813f15a83fc2018427beaf285d`. Check it on the phone.

**Asking for a call:**
- Send **`"e2ee": true`** in `POST /api/chat/conversations/<cid>/call` and `POST /api/meet/<id>/token` once the phone encrypts calls; never before.
- The server's answers:

  | Who asks | Answer |
  |---|---|
  | flag off, or a plain space | as before |
  | end-to-end space, no `"e2ee": true` | `409 {"error":"e2ee_required","detail":"This call is end-to-end encrypted, and this device doesn't have its key yet."}` |
  | end-to-end space, old app (`AirdAndroid` without `e2ee/1`) | `409 {"error":"This call is end-to-end encrypted; join from the browser", …, "reason":"e2ee_required","e2e":"required-app-update"}`, even with `"e2ee": true` |
  | end-to-end space, `"e2ee": true` | as before, plus `"e2ee": {"space":"chat:<cid>","epoch":N}` |
  | flag on, the space's state can't be read | `503 {"error":"e2ee_unavailable"}` |

  The server refuses before anyone is rung, a token is minted or the call is marked started.
- **Before asking with `"e2ee": true`,** check that the phone holds the space's newest key (the web derives a key for a room no call has and zeroes it at once). If it doesn't: end the call at once with "This call is end-to-end encrypted, and this device doesn't have its key yet."
- **The downgrade rule.** A token answer **without** `e2ee`, for a space the phone knows is end-to-end (its space answer says `e2e`, the meeting's title is sealed, or it holds a link with a call key), is never joined: "This call should be end-to-end encrypted, but the server didn't set it up. Not joining." Right after a cold start (a call answered from its notification), wait up to 5 s for the keys to load before deciding. A phone with no keys and no link can't tell, and joins plain; the 🔒 pill is the sign.
- In a chat, a refused start has already rung people, so send `call_end`; an answer refused on this phone sends none, so another device can still answer.
- **The words** (hold them 8 s on the call screen): no key, above; old link "The call key in your link is out of date. Ask for a new link."; encryption didn't start "Couldn't start end-to-end encryption for this call. Try again."; downgrade, above.
- **The call screen:** a "🔒 End-to-end encrypted" pill in the header, with "Only the people in this call can see and hear it. The server can't." when pressed. The incoming-call screen shows the lock too.
- **Links with the call key:** a meeting link may carry `#ck=<b64u callKey_e>&ce=<epoch>` in the fragment. If the app opens meeting links itself, use that key when the phone has none for the meeting (its own keys are tried first). It is out of date when `ce` is older than the epoch in the token answer. The web's "Copy link with call key" is for end-to-end chats only; the app needn't offer it.
- **Recording and server-side processing:** there is none. Aird runs no LiveKit egress, ingress or agents, and call tokens grant no recording, admin or agent rights. The server still sees who is in a call, when and for how long.

### 5.12 Encrypted storage
From `docs/build-notes/e2ee-built-F.md` (format §7.3–7.4); the routes are builder A's (`docs/build-notes/e2ee-built-A.md` §1.4).

**On the server:** `<home>/.aird-vault/<folderId>/<objectId>.e2e`, beside `data/`. In browse paths it is `.aird-vault/…`. `folderId` is `root` or 22 b64u characters; an object name is 22 b64u characters plus `.e2e`. People never see these ids: names, sizes and types are inside the sealed manifest.

**The guard on ordinary file routes** (flag on). Body `{error, detail, feature?, e2e?}`:

| code | when | status |
|---|---|---|
| `vault_refused` | anything that needs the content: raw view, zip, edit, thumbnails, refs, shares, copy, super search, the stream socket, mail attach, bulk actions other than delete | 403 |
| `vault_path` | a path or name the vault doesn't keep: mkdir of a non-id, rename to a plain name, a move across the boundary, an upload of a non-`.e2e` name | 400 (404 when the folder is missing on upload) |
| `vault_client` | aird-cli, and the Android app **without `e2ee/1`**, on any vault path; adds `e2e: "required-app-update"` | 403 |

- Only listing, Range download, mkdir, delete, rename and move inside the vault are allowed, and only on your own vault (`@owner/.aird-vault` never resolves; others' folders go through the member routes).
- Uploads take only `.e2e` names, into an existing folder; quota counts the ciphertext. Downloads aren't compressed, so Range stays exact.
- WebDAV and SMB shares can't start on a folder that holds Encrypted storage. Folder walks (zip, listings) skip `.aird-vault`. Say in the app: "WebDAV and aird-cli can't open Encrypted storage", and that previews, search and zips happen on the phone.

**Folder keys:**
- **The root folder key** (32 random bytes) is the sealed field `vault:root:key` (holding the b64u key) in your `self:<user>` space, stored as `key` with `PUT /api/keys/vault/<you>/root`.
- **A subfolder's key** sits in its parent's manifest entry (`key`).
- **A folder shared with Aird people** becomes the space `vault:<owner>/<folderId>`. Members open it through **`fk`** on the manifest box: `fk = seal("vault:<owner>/<folderId>", e, "vault:key", b64u(folderKey))`, a sealed field in that space.
- **Files are encrypted with the folder key as the container key** (format §7.1's wrapped key under the folder key), not `sub(K_e,"file")`. This differs from the format text; F's way is what is built.
- **Re-keying** after a member is taken off: a new folder key; the parent entry first gets `{key: new, prev: old}`; then the folder is written again with `gen + 1` and the old key moved into `keys`; then `prev` is dropped. Subfolders aren't re-keyed (the server still checks membership on every read).

**The manifest box and manifest:**
- `GET /api/keys/vault/<owner>/<folderId>` → `{rev, manifest: <box>, parent, key?}`. The box is `{v:1, iv, ct, fk?}`, with `ct = AES-GCM(folderKey, iv, canon(manifest), AAD L("manifest|" + owner + "|" + folderId))`.
- Inside:
  ```
  manifest {v:1, folder, parent, name, rev, gen?, entries, keys}
  entry    {kind:'file', name, type, size, mtime, thumb, text, kg?}
         | {kind:'folder', name, key, prev?}
  keys     [{epoch: <older gen>, key: <b64u>}]
  ```
  - `gen` is the folder key's generation (0 until the first re-key). A file whose `kg` is older than `gen` opens with the key in `keys` whose `epoch` equals its `kg`; a file without `kg` uses the current key.
  - `size` is the plaintext size; `thumb` names the thumbnail object in the same folder (or null); `text` says whether its text went into a device's search.
- **Write:** `PUT … {baseRev, manifest: <box>, parent?, key?}` → `{rev}` (owner only, device-signed). On `409 stale_rev`, which carries the current `{rev, manifest}`: read it, apply your change again, and retry (the web tries 6 times). Keep `fk` on every write.
- **Delete a folder:** `DELETE …` (owner; `409 not_empty` while it holds objects or child folders). Delete objects through the ordinary delete route first.

**Objects:**
- **Upload** through the ordinary routes (§5.7) to `.aird-vault/<folderId>/<objectId>.e2e`, small ones in one POST, large ones as a ranged session. The phone must send `e2ee/1`, or it gets `vault_client`.
- **Download:** your own as `/files/.aird-vault/<folderId>/<objectId>.e2e?download=1` with Range; a folder shared with you as `GET /api/keys/vault/<owner>/<folderId>/o/<objectId>` (Range, HEAD).
- **Thumbnails** are separate objects (images only for now), named in the entry's `thumb`.
- **No moving between vault folders** (a file's key is wrapped by its folder's key). Rename works.
- **Moving in and out:** "Move to Encrypted storage" reads a plain file, encrypts and uploads it, then deletes the plain one; "Move out" does the reverse after asking. The app may offer these later.

**Sharing:**
- **With Aird people:** `GET/POST …/members {user}`, `DELETE …/members/<user>` (the owner, or a member leaving). The folder then becomes a space (§5.1), and `fk` is added to the box.
- **"Shared with you":** `GET /api/keys/vault-shared` → `{folders:[{owner, folder, space, role:'reader', addedAt, rev, updatedAt}]}`, newest first, at most 500. These are pointers only: open each folder's name from its box (one GET per `rev`), lazily, and keep the names in memory only.
- **Guest links:** `POST /api/keys/vault-shares {folderId, objects: [ids] | '*', expiresAt?}` → `{id, share}`; list with `GET /api/keys/vault-shares[?folderId=]`; turn off with `DELETE /api/keys/vault-shares/<id>`. The server keeps only which objects, the expiry and the turned-off time.

**The guest link format (v1):**
```
https://<host>/v/<id>#k=<b64u key>&n=<b64u(iv12 ‖ ct)>
https://<host>/v/<id>#p=<b64u salt16>.<b64u sealed key48>.<b64u iv12>&n=<…>
n:  ct = AES-GCM(key, iv, utf8(JSON note), AAD L("vault-link|" + id))
p:  sealed key = AES-GCM(Argon2id(NFKC password, salt, m 65536, t 3, p 1), iv, key, AAD L("vault-link-pw|" + id))
note = {v:1, owner, folder, name}                    whole folder: key = the folder key
     | {v:1, owner, folder, name, files:[{id, name, type, size, key, thumb?:{id, key}}]}
                                                     chosen files (≤ 50): key = a new link key,
                                                     and each file's own key (raw, b64u) in the note
```
- The part after `#` never reaches the server. Share the link through Android's share sheet; guests open it in a browser, so the app doesn't need to handle `/v/` links.
- A whole-folder link stops working after the folder is re-keyed (the guest page says so). Chosen-files links keep working.

**Unchanged:** camera backup (`transfer/CameraBackup.kt`) and "Save to Aird" go to ordinary Files. Encrypted storage as a target can come later.

### 5.13 The mail switch
From `docs/build-notes/e2ee-built-I.md`. "Encrypt my stored mail" is a per-person switch in the web's Profile → Mail, only with the flag on. When it is on, Stalwart stores the person's **new** mail encrypted to a key only their devices hold (OpenPGP, PGP/MIME, RFC 3156). Subjects, people and dates stay readable; bodies and attachments don't. Shared mailboxes aren't encrypted. v2.0.1 has no mail screens, so what the app needs depends on 3.x.

**The key is Curve25519, not post-quantum.** openpgp.js can't make ML-KEM keys yet, so the browser makes an **RFC 9580 v6 Curve25519 key** (Ed25519 primary, X25519 subkey), or the **v4 legacy form** (EdDSA + cv25519) if Stalwart refuses the v6 one. The web says "It isn't post-quantum yet…". The server already takes `algo: 'mlkem768-x25519'` for later.

**What every build of the app must show:**
- **If 3.x has no mail screens:** nothing new. Profile → Mail stays on the web. Where the app links to mail settings, it opens the web page.
- **If 3.x lists mail natively:**
  - Encrypted messages (an `application/pgp-encrypted` part in a `multipart/encrypted` message) have no preview: show "🔒 Encrypted" in the row. Subject, people and date show as usual.
  - Search finds encrypted mail by subject and people only. Say so in the search box ("Encrypted mail is found by subject and people only.") to anyone with the switch on.
  - New-mail notifications already say "🔒 Encrypted" instead of the preview (the server does it).
  - **Until the reader can decrypt:** "Encrypted" with **Open in browser**. Never show the ciphertext as the body.
- **If 3.x reads mail and should open it on the phone:**
  1. `GET /api/mail/e2ee` → `{state, ready, available, mailbox, address, fp, keyType, warnings, existing, onAt, offAt, keys:[{fp, algo, publicKey, sealed, created, used}], shared:"not_supported"}`.
  2. Each key's `sealed` is a sealed field in your `self:<user>` space, field `mail:pgp`, holding `canon({v:1, fp, armored})`, the armored **private** key. Turning the switch off keeps every key, so try them all, newest first.
  3. Decrypt the PGP/MIME part and read the MIME inside (inline `cid:` pictures included). The reader says "Encrypted. Opened on this device."; a locked phone shows the locked notice; when no key opens it: "None of your mail keys opens it. You can still download the encrypted file."
  - This needs an OpenPGP library with RFC 9580 v6 keys and X25519 (for example BouncyCastle's `bcpg-jdk18on` at the same version as `bcprov`, or PGPainless). Check it against I's fixtures in `web/src/apps/mail/e2ee/fixtures.testdata.ts` (v6 and v4 messages shaped like Stalwart's).
  - Replies, forwards and continued drafts quote the decrypted text, and their files come from the decrypted message.
- **If 3.x sends mail:** send as today. Two rules from the web:
  - **Drafts aren't encrypted** while they are written: the server can read a draft until it is sent. Show that note in the composer to people with the switch on.
  - **The Sent copy** of a plain send is readable until it is re-encrypted. The web does that after Undo is over, or at its next start through the `mail` migration's Sent pass. After a send from the phone, if `GET /api/keys/migrations` says `mail` is `done`, `PUT /api/keys/migrations/mail {state:'todo', progress:<the progress it already had>}`, so the next web start picks the copy up. Keep the progress exactly; the web resumes from it.
  - Aird-to-Aird encryption before sending (the 🔒 in the web's composer) stays web-only in this build.
- **Turning it on or off** stays on the web: it makes the key, seals it, signs its attestation and asks for `ENCRYPT` to be typed. The app doesn't offer the switch in this build.
- The switch's warning applies to the phone too: "Outlook, the Outlook proxy, phone mail apps and IMAP stop showing new mail…". A phone's own mail app (IMAP) can't read encrypted mail.

**Routes, for reference** (`/api/mail/e2ee`, device-signed like `/api/keys`, `404 disabled` with the flag off): `POST …/keys`, `POST …/on`, `POST …/off`, `POST …/existing`, and `GET …/lookup?a=…` (keys of Aird mailboxes whose owner has the switch on; each comes with an attestation `{record:{v:1, user, address, fp, keyHash, gen, at}, sig}` with `sig = hsign(gen, "mail-pgp", record)` and `keyHash = b64u(SHA-256(utf8(publicKey)))`). A sender must check that attestation against the owner's verified key log before using a key.

### 5.14 Search on the phone
- **What to index:** end-to-end items are searched only on the phone, as the web does (D, E, F, G):
  - chat messages, v2 and v1 alike in end-to-end chats (the web's document is `{id:'chat:<messageId>', space:'chat:<cid>', kind:'chat', title:<conversation name>, text, at, url:'/chat?c=<cid>&m=<messageId>'}`);
  - lists and their lines, polls;
  - opened meeting titles (`kind:'meet'`, url `/meet?id=<id>`) and opened reference titles (`kind:'refs'`, url `/r/<word>/<name>`);
  - opened tag names (locked ones are left out);
  - Encrypted storage names and the text of text files. PDF text needs a PDF text library: later.
  - **Not blinks:** they last 24 hours, and an index entry would outlive them.
- **How it fills:**
  - as data arrives and opens;
  - with a background catch-up of old chat history (WorkManager, while charging or on Wi-Fi). The web walks 50 messages a page, one page every 4 s, at most 40 pages per chat per start, and remembers where it got to;
  - sections remove entries when items or spaces go away.
- **Merge** these results with the server's results in the app's search screen (`chat/ui/AirdSuperSearchScreen.kt`), each hit once (by reference kind and id, or by url; the server's copy wins). Label them as the web does: "Lists · end-to-end", "Chat · <conversation> · end-to-end", under a heading "End-to-end, on this device". A conversation name that is still sealed is left out, never shown.
- **The index format is the app's own** (format §5.1 reserves `search`, which isn't shared across devices). The existing Room FTS4 table (`messages_fts`) is fine if the database itself is encrypted (§5.15).

### 5.15 What the phone keeps, and where
| What | Where | Protected by |
|---|---|---|
| Device seeds, AMK, data key | `files/e2ee/<host>/<user>/device.json` | the Keystore wrap key (§3.2) |
| Space keys `K_e` | a table or file keyed `space\|epoch` | the data key, AAD `L("space-key\|<space>\|<epoch>")` |
| Pins and log hashes | a table, by username | the data key, or the encrypted database |
| Decrypted messages, list text, FTS index, widget data | the Room store (`data/db/*`) and widget prefs | **SQLCipher** (`sqlcipher-android` 4.22.0 through Room's `openHelperFactory`), with its passphrase sealed by its own Keystore key; at least, app-private storage excluded from backup (already true for databases) |
| Decrypted attachments, previews | `cacheDir` | deleted after use or on a short timer |

Wipe all of it on sign-out and on `device_removed`. Never write decrypted content to shared storage unless the person saves it there.

---

## 6. The key log, pins, key-change warnings and safety numbers

### 6.1 Reading other people's keys
- **`GET /api/keys/people?u=a&u=b[&after_a=<seq>]`** (1 to 100 names) → `{people:[{user, state:'off'} | {user, state:'on', gen, bundles, devices:[…], log, logNext}]}`.
  - It sends an `ETag`; send `If-None-Match` and accept `304`.
  - Keep answers for 60 s, and drop them on any `keys` frame.
  - **`devices`:** the active ones as `{record, cert}`, then **removed ones that had been approved** as `{record, cert, state:'removed', removedAt}`, so readers can still check what they signed before the removal and flag what came after. Pending devices, and ones removed while pending, aren't listed.
- **The log comes in pages** (`docs/build-notes/e2ee-built-B.md`, "The key log in pages"):
  - `log` holds at most 2000 entries, **oldest first**: from the start, or after `after_<user>=<seq>`. `logNext` is the `seq` to go on from, or `null` when that was the newest.
  - While `logNext` isn't null, ask `GET /api/keys/log/<user>?after=<logNext>` → `{user, log, logNext}` and append. More than 200 pages, or a `logNext` that doesn't move forward, is an error, not a loop.
  - **With a pin** (§6.2), ask only for what's new: `after_<user>=<pinned logSeq>`. The entries that come back must chain on from the pinned head. A server that sends the whole log anyway is checked whole, and the pinned head must be in it.
- **A log entry** is `{seq, user, kind, subject, body, prev, at, why?}` plus its `hash`:
  - `hash = b64u(SHA-256(canon({seq, user, kind, subject, body, prev, at, why?})))`. `why` is in the hashed object only when present; today it is only `"left"`, on a `device-remove` from a sign-out (§3.9). Check: the `log` vector's `second` entry with `kind:"device-remove"` and `why:"left"` hashes to `Ro0WSMMXKlRpRmJ5qqAlNFr7o5JEYjFvRTXpTBnmOEk` (`docs/build-notes/e2ee-built-A.md` §2; not in `vectors.json` yet, the server's `tests/next/keys/test_wire.py` checks it);
  - `kind` is one of `account`, `rotate`, `reset`, `device-add`, `device-remove`, `unlock-set` or `unlock-remove`;
  - `seq` is **one sequence for everybody**, so a person's entries skip numbers. Follow `prev`, not `seq`.
  - `body` = `b64u(SHA-256(canon(x)))` where x is:
    - the inner bundle, for account, rotate and reset;
    - the device record, for device-add and device-remove;
    - the unlock **without** its `wrap`, for unlock-set and unlock-remove.
- **Verify every answer**; the web does the same (`docs/build-notes/e2ee-built-B.md`, "People"):
  1. the chain: each `prev` is the hash of the entry before, and every hash recomputes;
  2. each bundle's `self` signature, and `prev` for every generation after 1. A generation without a valid `prev` is a **reset**;
  3. the **newest** bundle entry in the log (by `seq`, among `account`, `rotate` and `reset`) is about the newest bundle served. Any older match isn't enough: a server could otherwise serve older keys as current;
  4. each active device's cert verifies against a bundle in the chain, and its record's hash appears in a `device-add` entry. An active device that the log says was removed makes the person **broken**;
  5. **removed devices** are kept apart, never wrapped for. Keep one only if its cert checks against a bundle of the current chain and the log has its `device-add`; otherwise drop it (devices from before a reset can't be checked, since those bundles are gone). Its `removedAt` is the earlier of the log's `device-remove` and the server's `removedAt`, or 0 when neither says, so everything it signed is flagged.
  - Anything that fails is **broken**: don't use those keys.
- **Signatures on sections' data** (Secure Chat, chat messages, the mail key attestation) are checked against this verified list, and only while the person is trusted (no unaccepted key change). The web's `checkSignedBy(user, gen, label, record, sig)` is the rule for `hsign` records: both halves against that generation's bundle in the person's current, checked chain.
- **Vector:** `log`.

### 6.2 Pins (trust on first use)
Remember, for everyone the phone has dealt with: `{user, gen1:{ed, pqHash = SHA-256(pq)}, logHash, logSeq, facts, seenAt, change?}`. `facts` is the verified log boiled down to the newest entry of each `kind|subject` (`{seq, body, at}`): the newest bundle entry, each device's `device-add` and `device-remove`, each unlock's last `unlock-set` or `unlock-remove`. That is all later checks need, however long the log; merge new entries' facts onto the pin. On each new answer:
- **Same generation-1 identity, and the pinned entry is still in the log with the same hash:** update `logHash` and `logSeq`.
- **New generation-1 identity, with the pinned log intact and a `reset` entry after the pin:** a key change of kind **`reset`**.
- **The pinned entry is missing or different** (the log shrank or forked), or verification failed: **`broken`**.
- **Any other identity change:** **`changed`**.
- If another check moved the pin while an answer was on its way, don't compare or write: fetch again from the new head and judge then. A log shorter than the pin on that second look is a key change. "I checked" reads the whole log again before pinning anew.

Until the person taps **"I checked"** (or accepts after comparing safety numbers), the phone:
- **won't wrap space keys** for that person;
- **won't make epochs** that include them (`key_change`).

### 6.3 Warnings
- **Where:** on the person's profile, in every chat you share with them, and before you share keys with them.
- **Words:** title "{name}'s keys changed." and the hint "This can mean a new phone, or that they started over. Check the safety number with them before you share anything new."
- **Buttons:** **Check safety number** and **I checked**.
- **The Security screen** lists them under "Keys that changed".

### 6.4 Safety numbers
- **Each person's id:** `id(X) = SHA-256(L("safety") || utf8(X.user) || X.gen1.ed || SHA-256(X.gen1.pq))`, using raw key bytes.
- **The number:** `n = SHA-256(low || high)`, where low and high are the two ids sorted bytewise.
- **The digits:** take the first 30 bytes as six 5-byte chunks. Read each as a big-endian integer, take it mod 10¹⁰, pad it to 10 digits and split it into two groups of five. That gives 12 groups, 60 digits, separated by spaces.
- **The QR form** is `aird-safety:1:<b64u(low || high)>`. The app can scan the other person's code and say whether it matches.
- **Someone who hasn't turned encryption on** has no number: "{name} hasn't turned on end-to-end encryption yet, so there's no number to compare."
- **Vector:** `safety`. This is the rule in format §4 and what the web built.

---

## 7. Migration and the old app

### 7.1 Moving the person's own data
**How the web does it.** Each section writes its own migration (`web/src/apps/<id>/e2ee/migrate.ts`) and names it in its manifest (`e2eeMigrate`). The shell hands those to the runner (`web/src/lib/e2ee/migrate.ts`) only with the `e2ee` flag on, and the runner moves one section at a time, keeping progress on the server so a run resumes after a reload or **on another device**.
- **Progress:** `GET /api/keys/migrations` → `{migrations:{<section>:{state, progress, updatedAt}}}`, and `PUT /api/keys/migrations/<section> {state:'todo'|'running'|'done', progress}` (device-signed, active device only, progress ≤ 16 KB, 60 a minute; over it `429 rate_limited` with `Retry-After`).
- **A run of one section:** PUT `running` with the saved progress; after every confirmed batch PUT `running` with the section's note plus `done` and `total`; at the end PUT `done`. Sections already `done` are skipped. Sign-out or a removed device stops a run between batches.
- **Each batch** seals about 50 items and writes them with a version check (`ifMatch`, `base` or `version`, per section). The server deletes the plain copies, op log, activity and search rows in the same transaction. Every migration is safe to run again: items already sealed are skipped, and items changed since they were read come back as conflicts or `stale`.

**The sections:**

| Section id | What it moves, and how | Its progress note |
|---|---|---|
| `chat` | Conversations in id order, 50 a batch. A ready one: make epoch 1 with epoch 0 (needs `K_0`, §5.6). An end-to-end one: tidy it (seal a plain group name and photo, `POST …/cleanup`). After the last batch, once: `POST /api/chat/e2ee/identity`. | `{after: <last conversation id>, identity: true\|false}` |
| `lists` | Your own lists that aren't public: make the space's epoch; `PUT /api/next/lists/e2ee/migrate` with `{items:[{listId, id, ifMatch, text, notes, labels}]}` (lines), then `{events:[{listId, id, title}]}` (plain meeting titles from `GET /api/next/lists/e2ee/events?list=<id>`), then the list itself last, `{lists:[{id, ifMatch, title, notes}]}`. `ifMatch` is the record's `updatedAt` as read, per record. Answer `{done, conflicts:{id: updatedAt}, refused:{id: code}}`. | `{moved: [list ids]}` |
| `polls` | Your own polls: `PUT /api/next/polls/e2ee/migrate {polls:[{id, ifMatch, question, options:[{id, label}]}]}` (option ids kept, so votes stay). | `{done: <count>}` |
| `tags` | Your own plain, non-automatic tags, oldest first: `POST /api/next/tags/seal {tags:[{id, name, nameSpace, version}]}` → `{sealed, stale, skipped, refused}`. Personal tags seal in `self:`; shared ones in `tag:<id>` only once that space is end-to-end, otherwise later. Read a `stale` one again once. | `{after: <last tag id>}` |
| `meet` | `GET /api/meet/e2ee/plain?after=<id>` (up to 50 of your own private, non-booked meetings with plain titles), then `POST /api/meet/e2ee/seal {items:[{id, title, base}]}` → `{sealed, stale, skipped}`. | `{after: <last id>, done: <count>}` |
| `mail` | Existing mail (only if the person asked) and Sent copies, re-encrypted through JMAP. **Web only.** | `{full, pass, position, done, sentSince}` |

Blinks have no migration (new ones are sealed, old ones expire within a day). The routes above are device-signed, rate-limited per person (`429`), take at most 50 records, and answer `404 disabled` with the flag off. Read `docs/build-notes/e2ee-built-D.md`, `-E.md`, `-G.md` and `-I.md` and each `migrate.ts` before porting one.

**What the app does:**
1. **Run the `chat`, `lists`, `polls`, `tags` and `meet` migrations** for the sections it shows natively, because many people who turn encryption on in the app may never open a browser. Never run `mail`: it stays for the web, which is where the mail switch lives.
2. **Use the same section ids and the same progress notes as the web, exactly.** Progress is shared: a run the phone stops is resumed by a browser from the phone's note, and the other way round. A note the other side can't read would make it skip items or start over.
3. **When:** once the phone is `on` (an active device) and the flag is on, at start and again after `keys` frames that change what is ready, in a WorkManager job that needs the network. One run at a time. Stop between batches on sign-out or `device_removed`.
4. **Read `GET /api/keys/migrations` first.** Skip `done`. Resume from `progress`, whoever wrote it. Leave a section the server shows `running` with an `updatedAt` from the last 10 minutes: another device is on it. Running both at once is safe, only wasteful.
5. **Never move a note past an item that wasn't done.** For example, a ready chat whose `K_0` the phone can't get: stop the `chat` run there and PUT the section back to `todo` with the note from before that chat, so a browser that holds the old key finishes it. Otherwise the web would resume after it and skip it.
6. **A section the app doesn't run yet** stays as it is on the server for the web to finish. Nothing breaks meanwhile: plain items stay plain and readable, and they become end-to-end when a browser runs the section.
7. **Outside the migration,** do what the web does when an item is opened: an owner's private list moves to end-to-end as soon as its space can (§5.8); an organizer's phone seals a meeting's old plain title once its space is end-to-end (§5.10); an end-to-end chat gets tidied (§5.6).

### 7.2 The marker for the old app
- **The server's rule** (`docs/e2ee-api.md` §1.6): a request whose user agent has `AirdAndroid` but not `e2ee/1` gets `"e2e":"required-app-update"` on end-to-end items. The sealed values stay in. As built, per section:
  - **Chat:** the conversation list and messages **over HTTP** carry it. Socket frames don't: they come as they are.
  - **Lists and polls:** end-to-end records, and every line of an end-to-end list, on the engine routes; the old `/api/lists` routes (rows and detail) and the old poll detail always add it for end-to-end items.
  - **Blinks:** `e2e: true` becomes `"e2e": "required-app-update"` on `blink` and `blinks`.
  - **Meetings:** rows of end-to-end meetings.
  - **References and tags:** resolve, linked and share answers with sealed titles, and tag answers with sealed or locked names.
  - **Encrypted storage:** any vault path answers `403 vault_client` with the marker.
  - **Calls:** `409` with the sentence "This call is end-to-end encrypted; join from the browser" and the marker, before anyone is rung (§5.11).
- **Plain writes** to end-to-end items are refused: `422 {"error":"plain_rejected"}` (chat, list lines, blinks, meetings, tags, refs), `invalidProperties` / `plain_rejected` on the lists and polls engine, "no access" on the old `/api/lists` routes, `{"ok":false,"reason":"plain_rejected"}` per sync op, and a socket error frame for chat. The web's words for it: "Update Aird to keep editing this".
- **What the updated app does with the marker:** it should never see it. If it does (a server or protocol mismatch), treat it like any item it can't open:
  - show "Open in your browser to see this", with **Open in browser**;
  - the button opens the item's web address in Custom Tabs;
  - in that browser, the person approves the browser as a device, as on the web.

### 7.3 What the old app shows meanwhile
The old app can't be changed, so this is about what it does by itself, and what the server now stops it doing.
- **Chats** (as v2.0.1 does it; check 3.x):
  - `ChatE2E.decrypt()` gives nothing for a `v:2` meta, so the bubble and the notification say "Encrypted message" / "New message". Server previews say "Encrypted message" too.
  - It may then send `chat_e2e_need_key`, and `keyFor()` may try to mint and `PUT` a `conv_key`. **The server refuses that PUT** (`409 {"error":"e2e"}`), serves no key (`conv_key:""`), and refuses v1 and plain sends (`422 plain_rejected`, or the socket error frame). So nothing plain, and no key the server knows, reaches an end-to-end chat (builder D).
  - Calls in end-to-end chats and meetings get the sentence above; nobody is rung.
- **Lists, polls, blinks, meetings, tags and references:** the records carry the marker, but the sealed strings `e2e1.…` are still in the fields, and an old app that ignores the marker shows them as text. Only a phone with 3.x installed can show what it really does; the test plan has a step for it (§10).
- **Encrypted storage:** not reachable at all (`vault_client`).
- **Getting people onto the new app:** the in-app updater. The app asks `GET /api/android/latest`, which is served from `~/aird-releases/android/latest.json` by `aird/handlers/android_update_handlers.py`, and installs the signed APK.
  - Publish the update **before** an admin turns on Require.
  - The web's warning line "The Android app can't open encrypted items until its next update; use the browser meanwhile." stays on the web until the update is published.

### 7.4 Removed from the app
- `/api/chat/e2e/identity` (download and upload of a private key).
- `/api/chat/e2e/keys`.
- `conv_key` reads and writes.
- `chat_e2e_need_key`.
- `KeyBackupSheet.kt` (export and import of a key file without a passphrase).
- Building notification text from server previews for end-to-end items.

---

## 8. Errors and words
Use the web's words (`web/src/apps/keys/i18n/en.json`, namespace `keys`). The ones the app needs most:

| Code or place | Words |
|---|---|
| `no_key` | Waiting for keys from someone here |
| `not_member` | You're not in this anymore |
| `key_change` | Someone's keys changed. Check the safety number. (`{name}'s keys changed.` where the person is known) |
| `plain_rejected` | Update Aird to keep editing this |
| `device_removed` | This device was removed. Sign in again. |
| `required-app-update`, or anything the app can't open | Open in your browser to see this |
| `fresh_sign_in` | For your safety, sign in again to start over |
| `managed` (409 on reset) | Starting over isn't available for this account. Try your other devices, your passkey, your passphrase or your recovery kit. |
| `admin_key_refused` (the phone's own check, §3.11) | nothing: log it and add no lock |
| `fingerprint_mismatch` | That device's code doesn't match. Don't approve it, and ask for a new code on it. |
| `not_yours` | That device isn't one of yours. |
| wrong passphrase / kit / code | That passphrase didn't work. Check it and try again. / Those words didn't work. Check them against your kit. / That code didn't work. Check it and try again. |
| `no_address` / `not_sent` | There's no email address to send it to. Download or print the kit instead. / The email couldn't be sent just now. Download or print the kit instead, or try again later. |
| `rate_limited` (429) | Too many tries. Wait a minute, then try again. |
| `last_unlock` / `recovery_required` | Keep at least one other way to unlock besides your recovery kit. / The recovery kit can't be removed. Make a new one instead. |
| `too_many_pending` | Too many devices are waiting. Approve or remove some first. |
| `stale_epoch`, `incomplete` | Something changed on another device. Try again. (Usually handled quietly by retrying.) |
| locked notice | This needs your keys. Approve this device to open your encrypted things here. [Approve this device] |
| no key yet (badge detail) | Someone here needs to open Aird to share the keys with you. |
| not end-to-end yet | Not end-to-end yet: waiting for {names} |
| public | Public: not end-to-end · [Make private and encrypt] |
| a chat signature that doesn't check | Couldn't confirm who sent this |
| `e2ee_required` (no key for a call) | This call is end-to-end encrypted, and this device doesn't have its key yet. |
| a call answer without `e2ee` for an end-to-end space | This call should be end-to-end encrypted, but the server didn't set it up. Not joining. |
| an old call-key link | The call key in your link is out of date. Ask for a new link. |
| call encryption didn't start | Couldn't start end-to-end encryption for this call. Try again. |
| a sealed push that won't open | the server's fallback words, with "End-to-end: open Aird on a device with your keys to read this" in the Notifications screen |
| a sealed title or name that won't open | 🔒 ("🔒 Encrypted meeting", "🔒 Tag"), or "A list", "A poll", "Meeting", "A group" where a noun fits |
| files from an end-to-end chat to a plain one | Files from an end-to-end chat can't go to a chat that isn't end to end. |

The screen texts are the `setup.*`, `kit.*`, `confirm.*`, `approve.*`, `kitWords.*`, `reset.*`, `newKit.*`, `card.*` and `pdf.*` strings in that file.
- **The one new string** is "End-to-end encryption is now on" (§4.4).
- **Managed accounts** use the `…Managed` variants listed in §3.11.
- **Words that change for the app:** "tab" becomes "Aird" or "the app", and "browser" becomes "device" where the web says "This browser can't…".
- **Every action** gets visible pressed, busy and done or failed states, as in the other briefs.

---

## 9. Order to build
1. **Crypto core and vectors** (§1): every vector green on the JVM and on a release build on a phone, plus the call-key vector (§5.11).
2. **Device and signing** (§3.1–3.4): the Keystore store, `/me` states, the keyring check, the signing interceptor, the clock retry and the `keys` topic. Debug builds send `e2ee/1` against staging from here on; release builds don't (§2).
3. **First open** (§4): automatic setup with the required kit, approving this phone (QR, words, kit, emailed kit, passphrase, passkey), start over, and sign-out with `?leaving=1` (§3.9).
4. **Spaces, chat, notifications** (§5.1–5.6, §5.9) and the key log, pins and warnings (§6).
5. **Attachments, blinks, references, tags and meetings** (§5.7, §5.10), then **lists and polls** (§5.8), **calls** (§5.11), **Encrypted storage** (§5.12), **mail** where 3.x has it (§5.13) and **search** (§5.14).
6. **The Security screen:** devices, approving others, ways to unlock, a new kit, safety numbers, rotation (§3.6–3.8).
7. **Migrations** (§7.1).
8. **Only now, `e2ee/1` in release builds**, once all of §11 is ticked on staging.

Build on the VPS as before; the signing key isn't there. Publish through the in-app updater only after step 8 passes §10 on staging.

---

## 10. Test plan (staging)
- **Use staging with the `e2ee` flag on.** Never use a production server for this, and never real people's accounts. Staging runs on the server from a worktree (see the deployment notes); the lead gives the address and how the phone signs in there (§12).
- **You need:**
  - two test accounts, A and B, plus C for "added later";
  - one test phone with the new build;
  - a desktop browser;
  - a second phone with today's 3.x app.

1. **Vectors:** all pass on the JVM and on the phone's release build.
2. **Automatic setup (A has never turned it on):**
   - Open the new app. You see "End-to-end encryption is now on", then the kit.
   - There's no way past the kit without saving it or ticking the box, then confirming a word.
   - On the web, Profile → Security shows the phone as "Android app", approved "when you turned it on".
   - The "Encryption is on" email reaches the test address.
3. **Kit interrupted:** force-stop the app on the kit screen and reopen. A **new** kit shows. On the web, the first kit's words are refused ("Those words didn't work…") and the new ones work.
4. **Emailed kit:** from the kit step, send the locked kit. On a fresh browser profile: "Use my recovery kit" → "Use the emailed kit" → paste the block and type the code. The browser is approved.
5. **Approve this phone (B turned it on in the browser first):**
   - Install the new app and sign in as B. "Approve this device" shows a QR code and six words.
   - Approve it in each of these ways, starting over between them (Remove the phone on the web, sign in again):
     - by scanning the QR code from the web's Devices → Approve a device;
     - by typing the six words;
     - with the passphrase;
     - with the kit words;
     - with the kit's QR code;
     - with the emailed kit;
     - with a passkey, if the phone's provider gives PRF.
   - Each time, it turns into "This device is approved".
6. **The phone approves a browser:**
   - Open a new browser profile as A, then scan its QR code with the phone. The browser opens A's chats.
   - Do it again with the six words.
7. **Signed requests:**
   - Set the phone's clock 10 minutes ahead. Approving, renaming and sealing still work, after one quiet retry.
   - In debug logs, no signature is ever sent twice.
8. **Remove and sign out:**
   - **The phone, from the web:** at its next `/api/keys` call the phone says "This device was removed. Sign in again." It is signed out and its keys are wiped. Signing in again makes it a new pending device.
   - **A browser, from the phone** (with the phone as the only other active device): the phone rotates. Generation 2 appears in A's key log, and the remaining browser still opens everything.
   - The removed browser can't read anything new.
   - **Sign out on the phone:** on the web the phone is gone from Devices, A's key log has `device-remove` with `why:"left"`, and nothing rotates.
9. **A mixed chat (A on; C not yet):**
   - It shows "Not end-to-end yet: waiting for C".
   - C turns it on (web). Within a minute the chat shows "End-to-end", and the phone may be the device that made epoch 1 (with epoch 0, from the phone's old key).
   - Messages go both ways: text, a reply, an edit, a reaction (and taking it off), a forward, a group rename and photo, a mention (C gets the mention notification).
   - Old (v1) history still opens on the phone, and on a browser that never had the old key.
   - Debug: change one byte of a message's `sig`; the bubble says "Couldn't confirm who sent this". Remove the web device that sent a message; messages it sent before still check, and a forged later one doesn't.
   - A Secure Chat room between the phone and the web opens; the web accepts the phone's `<deviceId><sig>` signature.
10. **Attachments:** from the phone, send a photo (upright, no location on download), a voice note and a 50 MB video. Seek in the video on the phone and on the web. Forward the photo to another end-to-end chat. Truncate a downloaded object in a debug build: it is refused.
11. **Notifications:**
    - With the app in the background, a message from the web shows its real text on the phone's lock screen.
    - After a reboot, before the first unlock, the fallback "New message from …" shows.
    - The Notifications screen opens sealed items. A debug push sealed for another space shows the fallback.
    - Approving a device puts a `keys.device` entry there, with no mute choice.
12. **Lists and polls (E):**
    - Make a private list and a poll on the phone: both are end-to-end from the start (a claim, then epoch 1). The web opens them.
    - Tick a line, mention C in a line, and set a reminder. C gets the mention. The reminder fires with its real text, and no plain title shows in `adb shell dumpsys alarm`.
    - Share the list into the end-to-end chat: the card shows the list's title on both sides.
    - Schedule a meeting on the list: its calendar copy says "Aird list item", and the meeting's title opens.
13. **Calls (H):**
    - The call-key vector passes on the phone.
    - A phone ↔ browser call in the end-to-end chat and in an end-to-end meeting: audio and video flow both ways, and reactions and raised hands arrive (data packets).
    - Media on the LiveKit server is ciphertext; a debug client with no key sees nothing.
    - A third member joins late and hears everyone.
    - Take a member out of the group during the call: everyone moves to the new epoch within about 20 s, and the removed member's view freezes within about 50 s.
    - Debug server answer without `e2ee` for the end-to-end chat: the phone doesn't join and says so.
14. **Blinks and meetings (G):**
    - Post a blink from the phone to people who are all on: the web opens its text and photo. To an audience with someone not on: it goes plain, and the composer said so first.
    - Make an invite-only meeting with people who are all on: the draft, then the sealed title; the calendar and guests' email say "Aird meeting".
    - A reference chip to the end-to-end list opens its title on the phone. A personal tag made on the phone opens on the web.
15. **Encrypted storage (F):**
    - Upload a large video from the phone, switching airplane mode on and off in the middle; it resumes.
    - Seek in it on the phone and on the web.
    - Open the web's uploads on the phone, including a folder shared with the phone's account ("Shared with you").
    - Make a guest link on the phone (whole folder, chosen files, with a password) and open each in a signed-out browser.
16. **Key change:**
    - B resets on the web (Start over).
    - On A's phone, B's chat shows "B's keys changed."
    - The phone won't add B to a new epoch until "I checked".
    - The safety numbers on A's phone and B's browser are the same 60 digits, and scanning the QR code says they match.
17. **Migration:** on a new test account with plain lists, polls, tags, meetings and old chats, turn encryption on from the phone. The `chat`, `lists`, `polls`, `tags` and `meet` sections run. Kill the app halfway through one; a browser opened next resumes from the phone's note without redoing or skipping anything.
18. **Old app (second phone, 3.x, same account as B):**
    - Note what an end-to-end chat, list, poll, blink and meeting look like there (§7.3).
    - Sending a message or editing a line is refused, and nothing plain reaches the server. A call in the end-to-end chat shows "This call is end-to-end encrypted; join from the browser", and nobody is rung.
    - The in-app updater offers the new version.
19. **Search:** a word from an end-to-end chat, list, meeting title and Encrypted storage file name is found by the phone's search, merged with server results.
20. **Mail (only if 3.x has mail screens):** with "Encrypt my stored mail" on (set on the web), a new mail shows "🔒 Encrypted" in the list and opens on the phone, or says "Encrypted" with Open in browser.
21. **Backups:** a device-to-device transfer or `adb` restore to another phone doesn't carry the keys. The restored app starts as a new device that needs approving.
22. **Flag off:** with `e2ee` off on staging, the new app works exactly as today (`/api/keys/me` → 404).
23. **Admin recovery** (staging with `AIRD_E2EE_ADMIN_RECOVERY=1`; an admin made the key on the web and marked A as managed):
    - A turns it on from the phone: setup succeeds, and on the web Admin → Security → Who is managed shows A as "Protected". The PDF has three "How to use it" lines, and the now-on screen has neither "Only you…" nor "not even the admin".
    - The phone's Ways to unlock show no admin lock; "Approve this device" has no Start over.
    - The admin makes a new key on the web. At A's next open the phone swaps the lock and rotates (generation +1 in A's key log), and A's row stays "Protected".
    - A signs in on a new browser profile and leaves it waiting. The admin recovers A on the web with the kit and the six words. The browser opens A's chats, and the phone's devices list says "Approved … by <admin> with the admin recovery kit".
    - Debug: serve an `adminRecovery.key` with a bad `sig`. The phone adds no lock and shows nothing.

---

## 11. Acceptance checklist
- [ ] Every section of `vectors.json` and the call-key vector pass on the JVM and on a release build on a phone.
- [ ] `User-Agent: AirdAndroid/<v> e2ee/1` on OkHttp requests and the socket, and not in WebViews or Custom Tabs, **in release builds only once every other line here is ticked**.
- [ ] Device seeds and the AMK sealed under a Keystore key; excluded from backup and device transfer; a store that won't open becomes a new device.
- [ ] The opened keyring is checked against `/me`, the key log and the pin after every unlock, as the web's `checkOwnKeyring` does.
- [ ] Every `/api/keys/*` call carries `X-Aird-Device`. Every write carries a fresh `X-Aird-Device-Sig` over the exact target and body, with one retry after `stale`.
- [ ] First open with no account: automatic setup → "End-to-end encryption is now on" → the required kit (PDF, print, locked email or "I wrote them down") → confirm a word. An interrupted kit gets replaced by a new one.
- [ ] First open with an account: approve this phone by QR, six words, passphrase, kit words, kit QR, emailed kit, and a passkey where PRF works; start over with the fresh sign-in rule.
- [ ] The phone approves other devices by scanning or typing, refusing a fingerprint mismatch.
- [ ] Devices list, rename and remove. Rotation runs from the phone and covers every unlock and device.
- [ ] `device_removed` wipes everything, revokes the sign-in and says so. Sign-out sends `?leaving=1` first, then wipes.
- [ ] Spaces: keys checked by commit, signature and signer; `prevCt` followed; epochs made when ready or rotating; grants filled; nobody with changed keys wrapped until accepted.
- [ ] Chat: v2 messages, edits, forwards, files, reactions, group names and photos sealed; signatures checked against active and removed devices; `push` beside every write; v1 history through epoch 0; epoch 1 never made without `K_0`; tidy and cleanup; Secure Chat's `<deviceId><sig>`; no `conv_key`, identity backup or `chat_e2e_need_key` left.
- [ ] Attachments and blinks encrypted in segments. Photos cleaned and shrunk first. Video seeks through the decrypting `DataSource`.
- [ ] Lists and polls: the field names in §5.8, claims for new ones, `mentions`/`refs`/`push`/`remindPush` beside sealed writes, copies on the phone, the nudge after chat shares.
- [ ] Notifications open sealed pushes with the `openPush` checks, and show the fallback otherwise. Collab toasts open sealed titles. Reminders keep no plain text in alarms. Security kinds can't be muted.
- [ ] References, tags, blinks (prepare, then post) and meetings (draft, then seal) as in §5.10.
- [ ] Calls: the string key, PBKDF2, ring 16, index `epoch % 16`, no ratchet, retire after 30 s, `"e2ee": true`, data packets encrypted, unencrypted publishers not played, downgrades refused.
- [ ] Encrypted storage as in §5.12, or at least `.aird-vault` hidden from Files.
- [ ] Mail, where 3.x has mail screens: "🔒 Encrypted" rows and Open in browser at the least (§5.13).
- [ ] Key log read in pages and verified, removed devices kept apart; pins with facts; key-change warnings in all three places; safety numbers match the web's.
- [ ] Migrations for `chat`, `lists`, `polls`, `tags` and `meet` use the server's progress and the web's notes exactly, and never redo or skip the web's batches.
- [ ] No raw `e2e1.…` text anywhere in the app: anything that can't be opened shows "Open in your browser to see this".
- [ ] Decrypted local data encrypted at rest (SQLCipher or equivalent) and wiped on sign-out.
- [ ] Admin recovery (§3.11): the key checked and pinned; the lock added after setup and every `/me`, swapped with a rotation on a new key, included in setup when offered, carried by rotation, and never shown; no Start over and the managed words for a managed account; the `adminKey` vector passes.
- [ ] The words match the web's, and every action shows pressed, busy and done or failed states.

---

## 12. Open points (for the lead and the section builders)
Settled since the first version of this brief: the wave-2 details (now in §5 and §7.1); LiveKit across web and Android (H: string key, PBKDF2, ring 16, §5.11); checking an unlocked keyring (B now does it, §3.3); chat signatures from removed devices (A lists them in `/people`, B checks them, §6.1); sign-out and the device record (`?leaving=1`, §3.9); migrations from the app (§7.1: the app runs the same per-section migrations with the web's notes, except `mail`); G's last round (tags by name, the blinks note for a mixed audience, old titles blanked at epoch 1, security notices always on, §5.9–5.10).

Still open:
1. **Passkeys on Android:** using the web's PRF credential from the app needs `assetlinks.json` on the site with the release signing certificate's SHA-256, which isn't on the server. Whether the phone's passkey provider returns PRF to native apps needs checking on a real phone.
2. **What 3.x does with the marker and sealed strings** can only be seen on a phone with 3.x installed (§7.3, §10 step 18). If it shows raw `e2e1.…` text, the lead may want the server to send a readable placeholder to old apps as well. Chat's socket frames carry no marker at all (D).
3. **Data packets in livekit-android:** the web encrypts data packets as well as media. Whether the livekit-android version the app uses does so in an E2EE room needs checking before calls ship (§5.11).
4. **Mail in 3.x:** whether 3.x has mail screens, and if it should decrypt, which OpenPGP library reads RFC 9580 v6 Curve25519 keys on Android (§5.13).
5. **Still open on the web side** (`docs/build-notes/e2ee-integration.md`), which the app should match once done: read-only copies made from the kit (`kit/ref/access.ts`) aren't sealed yet, though chat's are and every reader opens both; chip titles in mail drafts saved to the server.
6. **Later changes:** G's "Wave 3" was folded in as of 18:12 UTC on 2026-12-20. Recheck the `docs/e2ee-built-*.md` files and `docs/build-notes/e2ee-integration.md` for anything newer before the app's build starts.
7. **Notifications without the socket:** today the app notifies only while its foreground service runs. A socket-free push (UnifiedPush or FCM) isn't part of this build; the sealed payload is ready for it.
8. **Staging from a phone:** staging runs on the server without Authentik. The lead needs to give the phone a reachable address and a way to sign in there.
