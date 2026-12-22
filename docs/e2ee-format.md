# End-to-end encryption: wire formats (v1)

This document is the contract every part of the build follows: the web library (`web/src/lib/e2ee`), the server (`aird/next/keys`) and the Android brief. The product plan is `docs/e2ee-plan.md`. HTTP routes and the Python/TypeScript APIs are in `docs/e2ee-api.md`.

If code and this file disagree, fix one of them; don't let them drift. Test vectors live in `web/src/lib/e2ee/vectors.json`. They are made by `web/src/lib/e2ee/vectors.test.ts` and checked by the same test, so Android can use them.

## 0. Conventions
- **`b64u`**: base64url without padding. Every binary value in JSON uses it.
- **`canon(x)`**: canonical JSON.
  - Object keys are sorted by UTF-16 code unit, recursively.
  - No whitespace.
  - Numbers are integers only; strings are UTF-8.
  - Arrays keep their order. Fields whose value is `undefined` are left out.
  - Everything that gets signed or hashed as JSON goes through `canon`.
- **`L(label)`**: the bytes of `"aird-e2ee/v1/" + label`, UTF-8.
  - Every key derivation, signature and AAD starts with one, so a value made for one purpose can't be used for another.
- **`ms`**: milliseconds since the epoch.
- **`kid(pk)`**: `b64u(SHA-256(pk)[0..16])`, a 22-character key id.
- **Random bytes**: `crypto.getRandomValues` (web), `SecureRandom` (Android), `secrets` (server).

## 1. Primitives
| Name | What | Sizes |
|---|---|---|
| AEAD | AES-256-GCM (WebCrypto) | key 32, iv 12, tag 16 |
| KDF | HKDF-SHA-256: `hkdf(ikm, salt, info, 32)` | |
| KEM | **X-Wing** (draft-connolly-cfrg-xwing-kem; ML-KEM-768 + X25519), `@noble/post-quantum/hybrid.js` `XWing` | public key 1216, secret key 32 (seed), ciphertext 1120, shared secret 32 |
| Classic signature | Ed25519 (`@noble/curves/ed25519.js`) | public key 32, seed 32, signature 64 |
| PQ signature | ML-DSA-65 (FIPS 204, pure, empty context), `@noble/post-quantum/ml-dsa.js` `ml_dsa65`, key from a 32-byte seed | public key 1952, signature 3309 |
| Password hash | Argon2id (`hash-wasm`), m = 65536 KiB, t = 3, p = 1, salt 16, output 32 | |
| Hash | SHA-256 | |

`aead(key, iv, plaintext, aad)` returns ciphertext with the tag appended. AES keys are imported into WebCrypto as raw bytes when used. Long-lived keys are kept on the device as non-extractable `CryptoKey`s (see §9).

### 1.1 Hybrid signature
- **Signing key:** `sk = {ed: seed32, pq: seed32}`, with `pk = {ed: 32 bytes, pq: 1952 bytes}`.
- **`hsign(sk, label, obj)`:** `m = L(label) || 0x00 || canon(obj)` gives `{ed: b64u(Ed25519.sign(m)), pq: b64u(ML-DSA-65.sign(m))}`.
- **`hverify`:** valid only if **both** halves verify over the same `m`.
- **`dsign`/`dverify`:** the same with the Ed25519 half only. Used for each message (§6.2) and for device-signed records that change often.

### 1.2 Wrap (one key sealed for one public key)
`wrap(pk, secret, ctx)` takes the recipient's X-Wing public key, the bytes to seal (usually 32) and a context string:
```
(ct, ss) = XWing.encapsulate(pk)
k  = hkdf(ss, salt = "", info = L("wrap|" + ctx))
iv = random(12)
w  = aead(k, iv, secret, aad = L("wrap|" + ctx))
→ { "v":1, "kid": kid(pk), "kem": b64u(ct), "iv": b64u(iv), "w": b64u(w) }
```
`unwrap(sk, wrapObj, ctx)` reverses this. It fails if `ctx` differs, which stops a wrap made for one space being replayed in another.

Contexts:
- `amk|<user>|<unlockKind>|<unlockId>`: the account master key sealed for an unlock method or a device (§3).
- `space|<spaceId>|<epoch>|<member>|<memberGen>`: a space key sealed for a member (§5).
- `file|<shareId>`: a file or folder key sealed for an Aird person (§7.4).

## 2. Account keys
- **Account master key (AMK):** 32 random bytes.
- **Keyring:** each generation `g` (1, 2, …) has three seeds, `encSeed`, `edSeed` and `pqSeed`.
  - The X-Wing key pair is `XWing.keygen(encSeed)`, Ed25519 comes from `edSeed`, and ML-DSA-65 from `ml_dsa65.keygen(pqSeed)`.
  - Plaintext:
    ```json
    {"v":1,"user":"asha","gens":[{"gen":1,"enc":"<b64u seed>","ed":"…","pq":"…","created":ms}, …]}
    ```
    The newest generation is last. Old ones are kept to open old wraps.
  - Sealed: `kk = hkdf(AMK, "", L("keyring"))`, `iv = random(12)`, `{ "v":1, "iv", "ct": aead(kk, iv, utf8(canon(keyring)), aad = L("keyring|" + user)) }`.
  - The server stores only the sealed keyring.
- **Public bundle** for generation `g`:
  ```json
  {"v":1,"user":"asha","gen":1,"enc":"<b64u 1216>","ed":"<b64u 32>","pq":"<b64u 1952>","created":ms}
  ```
  Stored as `{bundle, self: hsign(gen g keys, "bundle", bundle), prev?: hsign(gen g-1 keys, "bundle-next", bundle)}`.
  - Generation 1 has no `prev`.
  - A generation without a valid `prev` signature from the one before is a **reset**. It is shown as a key-change warning (§4).
- **Identity:** generation 1's `{ed, pq}` is the person's lasting identity, used for safety numbers. Later generations chain to it through `prev`.

## 3. Unlock methods and devices
Each unlock method is an **X-Wing key pair derived from a secret the person holds**. Its public part is signed by the account (`sig`), so nobody, the server included, can slip in an unlock key of their own: rotation refuses an unlock without a valid `sig` (`unlock_unsigned`). The server stores only its public key and a wrap of the AMK. When the AMK changes, any device can re-wrap it for every method without knowing the secrets.
```
unlock = {"v":1,"kind":k,"id":id,"params":{…},"pub":"<b64u X-Wing pk>","wrap": wrap(pub, AMK, "amk|<user>|<k>|<id>"),
          "sig": hsign(current gen keys, "unlock", {v, user, kind, id, params, pub})}
seed   = hkdf(secretBytes, salt = "", info = L("unlock|" + k)) → XWing.keygen(seed)
```

| kind | id | secretBytes | params |
|---|---|---|---|
| `recovery` | `kit` (one per account) | the 32-byte recovery secret. It is shown as **24 words**: the BIP-39 English list, with 256 bits of entropy plus an 8-bit SHA-256 checksum. | `{"created":ms}` |
| `passphrase` | `pass` | `Argon2id(NFKC(passphrase), salt, m, t, p)` | `{"salt":b64u16,"m":65536,"t":3,"p":1}` |
| `passkey` | `b64u(credentialId)` | the WebAuthn PRF output `results.first`, evaluated with `eval.first = salt` | `{"salt":b64u32,"name":"iPhone passkey"}` |

The kit's text is: the site, the username, the 24 words and the kit date. Words are lower-case and separated by single spaces. Parsing accepts any whitespace and any case.

**A device** (a browser profile, or one install of the Android app):
- It has its own X-Wing key pair and Ed25519 key pair, made on the device. They never leave it.
- Its record:
  ```json
  {"v":1,"user":"asha","id":"<b64u 16 random>","enc":"<b64u pk>","ed":"<b64u pk>","name":"Chrome on Windows","platform":"web|android","created":ms}
  ```
- **cert** = `hsign(current account gen keys, "device", record)`, made by whoever approves it.
- **The device's AMK wrap** is `wrap(record.enc, AMK, "amk|<user>|device|<id>")`. The server holds it, so a device with its local keys can open the account after a restart.
- **Fingerprint** = `SHA-256(L("device-fp") || enc || ed)`.
  - The **QR code** reads `aird-approve:1:<user>:<deviceId>:<b64u(fingerprint[0..16])>`.
  - The **6-word code** is the first 66 bits of the fingerprint, as six 11-bit indexes into the same BIP-39 list.
  - The approving device recomputes the fingerprint from the record the server serves and refuses a mismatch. That way the server can't swap in its own device key.
- **Approving** means checking the fingerprint, then signing the cert, then sending the cert and the AMK wrap.
- **Approving yourself:** a device that unlocked with the kit, passphrase or a passkey signs its own cert in the same way.

### 3.0 Device-signed requests
A session cookie alone must never be enough to change keys. Every `POST`, `PUT`, `PATCH` and `DELETE` under `/api/keys/` (except the public vault routes) carries:
```
X-Aird-Device: <deviceId>
X-Aird-Device-Sig: <ts>.<b64u Ed25519 signature>
signed bytes = L("req|" + METHOD + "|" + pathAndQuery + "|" + ts + "|" + b64u(SHA-256(body bytes)))
```
- `ts` is in ms. The server refuses (`401 bad_device_sig`) a signature that:
  - is more than 5 minutes off;
  - doesn't verify with that device's `record.ed`;
  - has been seen before (replay cache keyed by device and signature, kept 10 minutes).
- For `POST /api/keys/devices`, `POST /api/keys/setup` and `POST /api/keys/reset`, the device's record is in the body, so the server checks against that record's `ed`.
- A pending device may sign only for its own device record, its own self-approve and reset.

### 3.1 Rotation (after a device is removed, or on request)
1. A remaining device makes generation `g+1` (new seeds) and a new AMK.
2. It seals the keyring again under the new AMK.
3. It re-wraps the AMK for every unlock method's `pub` and every remaining active device.
4. It sends everything in one request (`POST /api/keys/rotate`).
5. Then, in the background, it starts a new epoch in every space the person is in (§5.3).

### 3.2 Admin recovery (managed accounts)
Only when the operator turns it on (`AIRD_E2EE_ADMIN_RECOVERY`). The contract is `docs/e2ee-admin-recovery.md` §2; the code is `web/src/lib/e2ee/account/adminkey.ts`, `adminlock.ts` and `recover.ts`; the vector is `adminKey` in `vectors.json`.
- **The recovery key.** One per server, held by its admin as an offline **admin kit**: 32 random bytes as 24 BIP-39 words, the same code as a person's kit.
  - Key pair: `seed = hkdf(secret, salt = "", info = L("unlock|admin"))`, then `XWing.keygen(seed)`. Key id: `kid(pub)`.
  - Kit text: the lines `Aird admin recovery kit`, `Site: <host>`, `Key: <key id>`, `Made: <YYYY-MM-DD>`, then the 24 words.
  - Record: `{"v":1,"id":kid(pub),"pub":"<b64u 1216>","created":ms,"by":"<admin username>","gen":<by's gen when signed>}`, stored as `{record, sig: hsign(by's gen keys, "admin-key", record)}`.
  - Key log: an `admin-key` entry in **by's** chain, `subject = id`, `body = b64u(SHA-256(canon(record)))`.
- **The admin lock** is an unlock (§3) of kind `admin`, at most one per account:
  ```
  {"v":1,"kind":"admin","id":"<key id>","params":{"created":ms},"pub":"<the key's pub>",
   "wrap": wrap(pub, AMK, "amk|<user>|admin|<id>"), "sig": hsign(the person's current gen keys, "unlock", {v, user, kind, id, params, pub})}
  ```
  - `id == kid(pub)`. `params.created` is when the lock was made.
  - The person's own device makes it: when setting up a managed account, and silently after each `/api/keys/me` once it is on. It is wrapped to a public key, not derived from a secret the person holds.
  - Rotation re-wraps it like every other unlock and carries it over unchanged.
  - After a new recovery key, the device adds the lock for it, the server drops the old one, and the device rotates the account (§3.1), so the old kit opens nothing current.
- **Checking a key on the device.** A device accepts the served key only if all of these hold:
  1. `record.id == kid(record.pub)`, and `pub` is 1216 bytes.
  2. `sig` verifies, both halves (`hverify`), against by's bundle of generation `record.gen`, from by's checked key chain (§4).
  3. by's key log has the `admin-key` entry for `id` with that body.
  4. **Pinning**, in IndexedDB `aird-e2ee`, store `device`, key `adminPin|<signed-in user>`: `{id, pub, created}`.
     - No pin: accept, then pin. The same id (and pub): accept.
     - Another id: accept only if `record.created > pin.created` (and 1–3 pass), then pin it: a logged swap, never a silent one.
     - Anything else is refused: no lock is added, and only the console says so.
- **Recovering.** The admin's browser turns the kit into the key pair, unwraps the AMK from the person's admin lock (`"amk|<user>|admin|<id>"`), opens the sealed keyring with it, and checks it as a device checks its own: its newest generation is the one served, every served bundle is its own, and the newest is the one the person's key log names. It then approves a pending device as in §3: the fingerprint checked from the served record, the cert signed with the person's newest generation, and the AMK wrapped for the device. The kit never leaves the browser.

## 4. Key log, safety numbers, warnings
The server keeps an append-only log, chained separately for each person:
```json
{"seq":n,"user":"asha","kind":"account|rotate|reset|device-add|device-remove|unlock-set|unlock-remove","subject":"<gen or device id or unlock kind/id>","body":"<b64u SHA-256(canon(bundle|record|unlock))>","prev":"<previous entry hash for this user or ''>","at":ms}
hash = b64u(SHA-256(canon(entry)))
```
There is one optional field: `"why":"left"` on a `device-remove` entry when the device removed itself on sign-out, with no rotation. It is in the hashed entry only when present.
```
```
Every entry is returned with its `hash`. A client checks four things:
- the chain (`prev` links, hashes recomputed);
- each bundle's `self` and `prev` signatures;
- each active device's cert against the generation that was current when it was added;
- that the newest bundle and device list match the log.

It then remembers, in IndexedDB, the generation-1 identity of everyone it has talked to and the last log hash it saw for each. Anything that doesn't fit is a **key-change warning**: a changed generation-1 key, a broken chain, or a log that shrank. The warning is shown on the person's profile, in the chats you share with them, and before you share keys with them.

**Safety number** for people A and B:
- `id(X) = SHA-256(L("safety") || utf8(X.user) || X.gen1.ed || SHA-256(X.gen1.pq))`.
- `n = SHA-256(min(id(A),id(B)) || max(id(A),id(B)))`. Its first 30 bytes are six 5-byte chunks. Each chunk, read as a big-endian integer mod 10¹⁰, gives ten digits, written as two groups of five. That makes 60 digits in 12 groups.
- The QR form is `aird-safety:1:<b64u of both ids>`.

## 5. Spaces and epochs
A **space** is anything with its own members and key, named `kind:id`:
- `chat:<conversationId>`, `list:<listId>`, `poll:<pollId>`, `blink:<blinkId>`, `meet:<meetId>`;
- `vault:<owner>/<folderId>`, for an Encrypted storage folder shared with other people;
- `self:<user>`, the person's own space: their tags, private settings and sealed notifications to themselves.

Each **epoch** `e` (1, 2, …) has a random 32-byte key `K_e`. Epoch 0 is reserved for an imported legacy chat key (§6.4).
- **Epoch record** (signed by the member who made it):
  ```json
  {"v":1,"space":"list:abc","epoch":3,"by":"asha","dev":"<deviceId>","gen":2,"commit":"<b64u hkdf(K_e,'',L('commit|'+space+'|'+epoch))>","prevCt":{"iv":…,"ct":…}|null,"at":ms}
  ```
  It is stored as `{record, sig: hsign(by's gen keys, "epoch", record)}`.
- **`prevCt`** seals the previous key inside the new one: `aead(hkdf(K_e,"",L("chain|"+space+"|"+e)), iv, K_{e-1}, aad=L("chain|"+space+"|"+e))`.
  - Holding the newest key therefore opens every older one, and the server keeps **only the newest wrap for each member**.
  - The chain stops where `prevCt` is null. Membership history is then cut on purpose ("new members can't see older content"), which is a per-space option.
- **Member wrap:** `wrap(member's newest bundle.enc, K_e, "space|<space>|<e>|<member>|<gen>")`.
- **Checking a key:** after unwrapping `K_e`, a client recomputes `commit`. It checks `sig` against `by`'s bundle, and checks that `by` was a member (the server's member list). If either fails, it refuses the key.

### 5.1 Keys made from an epoch key
`sub(K_e, purpose) = hkdf(K_e, salt = utf8(space), info = L(purpose + "|" + space + "|" + e))`:
- `field`: sealed fields (§6.1)
- `file`: the container key for attachments in this space (§7)
- `push`: sealed push and notification text (§8)
- `call`: the base of the call media key (§10)
- `search`: not used across devices; reserved

### 5.2 When a space becomes end-to-end
A space is **ready** when every member has turned encryption on.
1. The server says so (`ready: true`).
2. Any member's online device makes epoch 1 (or epoch 0 + 1 for a legacy chat) and wraps it for everyone.
3. From then on the server refuses plain writes for that space.
4. Older plain content is encrypted by the members' devices (§11) and the plain copies are deleted.

**Public items are never end-to-end** (anyone in the organisation can open them). They are marked as such.

### 5.3 Membership changes
- **Someone added:** if they have turned encryption on, the server queues a **grant**, and any member device wraps the current `K_e` for them. If they haven't, the space stops being ready. It stays end-to-end for everyone else, but the newcomer sees "Turn on encryption to see this".
- **Someone removed, or a member's account rotated (§3.1):** the server deletes their wrap at once and marks the space `rotate`. Before sealing anything new, the next member device makes epoch `e+1` (with `prevCt`) for the remaining members.

## 6. Sealed values

### 6.1 Sealed field (text in an existing column)
`seal(space, e, field, text)`:
- `iv = random(12)`.
- `ct = aead(sub(K_e,"field"), iv, utf8(text), aad = L("field|" + space + "|" + e + "|" + field))`.
- The result is the string `e2e1.<e>.<b64u iv>.<b64u ct>`.
- The server recognises a sealed value with `^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$`.
- `field` names are fixed by each section and listed in `docs/e2ee-api.md` §5, for example `item:<itemId>:text`.
  - Use ids the client already knows (client-made ids) when possible.
  - Where the server assigns the id after the write, use the field name without an id. The section's doc says which.
- Structured values (labels, options) are sealed as `canon(json)` text.

### 6.2 Chat message (version 2)
The message meta (`e2e`) is:
```json
{"v":2,"e":epoch,"iv":"…","ct":"…","dev":"<deviceId>","sig":"<b64u Ed25519 by the device over L('msg|'+space+'|'+e+'|'+iv+'|'+ct)>"}
```
- The plaintext is `canon({"text":…, "mentions":[…], "card"?, "reply"?, "files"?:[{id,name,type,size,key,thumb?}], …})`, under `sub(K_e,"field")` with field `msg`.
- Readers check `sig` with the sending device's key from the key log. A mismatch shows "Couldn't confirm who sent this".

### 6.3 Reactions, titles and other small parts
These use sealed fields (§6.1) with names such as `reaction:<messageId>` and `title`.

### 6.4 Legacy chat (today's P-256 keys)
- The old 32-byte conversation key becomes epoch 0's key `K_0`. It is used **as the AES key directly** with the old format `{v:1,iv,ct}` and AAD = the conversation id, so old messages still open. `sub()` is never applied to it.
- Epoch 1 is new. It isn't known to the server, and its `prevCt` seals `K_0`.

## 7. Files (Encrypted storage, chat attachments, blink media)

### 7.1 Object format
```
offset size field
0      8    magic "AIRDE2E\x01"
8      4    segment size S, uint32 big-endian (65536)
12     16   file id (random)
28     7    nonce prefix (random)
35     12   key iv
47     48   wrapped file key: aead(containerKey, keyIv, fileKey32, aad = L("filekey|" + b64u(fileId)))
95     1    0x00 (reserved)
96     …    segments
```
- **Segments.** The plaintext is cut into segments of S bytes; the last may be shorter. An empty file has one empty segment.
  - Segment `i` is `aead(fileKey, nonce = prefix(7) || uint32be(i) || flag(1), seg, aad = header[0..96])`, where `flag = 0x01` on the last segment and `0x00` on the others.
  - Each segment is `len(seg) + 16` bytes.
  - Ciphertext offset of segment `i` = `96 + i·(S+16)`. Plaintext size `P` from ciphertext size `C`: `n = ceil((C−96)/(S+16))`, and `P = C − 96 − 16n`.
  - A reader requires `flag = 1` on the segment at the end of the file and `0` on every other, so a cut or reordered file fails.
- **Container key:**
  - for Encrypted storage, the folder key (§7.3);
  - for chat, blinks and meetings, `sub(K_e,"file")` of the space, with the epoch in the message or blink;
  - for a guest link, the key in the link (§7.4).
- **Thumbnails** are separate small objects in the same format, at most 320 px WebP (JPEG where the browser can't encode WebP).

### 7.2 Range reads
To read plaintext bytes `[a, b]`:
- Fetch ciphertext from `96 + floor(a/S)·(S+16)` to `96 + floor(b/S)·(S+16) + (S+16) − 1` (clamped to `C − 1`), plus the 96-byte header (cached).
- Decrypt the segments it covers and slice.

The service worker route `/__e2ee/…` does this for `<video>`, `<audio>` and `<img>` (see `docs/e2ee-api.md` §6.3).

### 7.3 Encrypted storage layout
- On disk, under the owner's home, everything is flat:
  - `~/.aird-vault/<folderId>/` holds `<objectId>.e2e` files and `manifest.e2e`.
  - The root folder's id is `root`. Ids are 22-character `b64u` random strings, except `root`.
- **Folder key:** 32 random bytes.
  - The root folder key is wrapped in the owner's `self:<user>` space as field `vault:root:key` (a sealed field holding the b64u key). It is stored with the vault API.
  - A subfolder's key is held in its parent's manifest entry.
  - A folder shared with other Aird people becomes the space `vault:<owner>/<folderId>`. Its folder key for new files is `sub(K_e,"file")`, while older files keep the folder keys recorded in the manifest's `keys` list.
- **Manifest** (sealed with `aead(folderKey, iv, canon(manifest), aad = L("manifest|" + owner + "|" + folderId))`, stored as `{"v":1,"iv","ct"}` JSON):
  ```json
  {"v":1,"folder":"<id>","parent":"<id>|null","name":"Taxes 2026","rev":12,
   "entries":{"<objectId>":{"kind":"file","name":"…","type":"application/pdf","size":P,"mtime":ms,"thumb":"<objectId>|null","text":true|false},
              "<folderId>":{"kind":"folder","name":"…","key":"<b64u folder key>"}},
   "keys":[{"epoch":1,"key":"<b64u>"}]}
  ```
  - `rev` goes up on every write. The server stores it beside the blob and refuses a write whose base `rev` is stale (409). The client reloads, merges and retries.

### 7.4 Sharing files
- **With Aird people:** wrap the file key (`file|<shareId>`) or the folder key for each person's newest bundle, or make the folder a space (§5).
- **Guest link:** `https://<host>/v/<shareId>#k=<b64u key>[&n=<b64u name sealed>]`.
  - The part after `#` never reaches the server.
  - With a password, the fragment is `#p=<b64u salt>.<b64u aead(Argon2id(password,salt), iv, key)>.<b64u iv>`, and the page asks for the password.
- The server's share record (`docs/e2ee-api.md` §6.4) holds only which ciphertext objects the link opens, expiry and revoke. It is ready for the later client-sharing limits (download count, email code, access log).

## 8. Sealed push and notification text
```json
{"v":1,"space":"list:abc","e":3,"iv":"…","ct":"<aead(sub(K_e,'push'), iv, canon({title,body,url?}), aad=L('push|'+space+'|'+e))>"}
```
- The device that makes the change sends this beside its write.
- For timed events (reminders), the device seals the text when the reminder is set and seals it again when the item changes.
- The server stores it in the notification row and puts it in the Web Push payload with a general fallback (`{"title":"Aird","body":"A list reminder is due"}`).
- Payloads stay under 3 KB; longer text is cut before sealing.
- The service worker opens it with the push key cached on the device (§9). It shows the fallback if it can't.

## 9. What the browser keeps (IndexedDB `aird-e2ee`, per origin)
| Store | Contents |
|---|---|
| `device` | `{user, id, wrapKey: CryptoKey (AES-GCM, non-extractable), sealed: {iv, ct}}`. `sealed` holds the device's X-Wing seed, Ed25519 seed and, once unlocked, the AMK. |
| `spaceKeys` | `space|epoch` → `{field, file, push: CryptoKey (non-extractable), keyCt}` (`keyCt` = `K_e` sealed under `device.wrapKey`) |
| `pins` | `user` → `{gen1: {ed, pqHash}, logHash, seenAt}` |
| `search` | the encrypted search index (`docs/e2ee-api.md` §7) |

The service worker reads `spaceKeys.push` to open push text. Signing out, or the device being removed, clears the whole database.

## 10. Calls
Settled by builder H (docs/build-notes/e2ee-built-H.md); web and Android do exactly this.
- `callKey_e = hkdf(sub(K_e,"call"), "", L("call|" + roomName))`, 32 bytes. `roomName` is the LiveKit room:
  `aird-call-<callId>` for a chat call (the token answer's `room`), `aird-meet-<meetId>` for a meeting.
  The space is `chat:<conversationId>` or `meet:<meetId>`, worked out by the device, not taken from the server.
- LiveKit gets the **string** `b64u(callKey_e)` (43 characters), never the bytes. Both SDKs turn a string into
  the frame key the same way: PBKDF2-SHA-256, 100 000 iterations, salt `"LKFrameEncryptionKey"` (LiveKit's
  default ratchet salt), AES-GCM 128. (Bytes would take HKDF on the web, which Android lacks.)
- Shared-key mode, LiveKit's default ring of 16 keys, **key index = epoch mod 16**. No automatic ratchet and no
  failure tolerance (web: a `BaseKeyProvider` with `sharedKey: true, ratchetWindowSize: 0, failureTolerance: -1,
  keyringSize: 16`; Android: `BaseKeyProvider(ratchetSalt = "LKFrameEncryptionKey", ratchetWindowSize = 0,
  failureTolerance = -1, keyRingSize = 16)` with `setSharedKey(b64u(callKey_e), epoch % 16)`).
- Everyone sends with the newest epoch they hold. When a newer epoch appears during a call, its key is set at its
  index and becomes the one to send with; the older key stays 30 s for frames still on their way, then its slot is
  overwritten with a random key. LiveKit's ratchet is not used.
- Data packets are encrypted too (the room's `encryption` option). Media from a participant who publishes anything
  unencrypted is not played, and the call screen says so.
- A link to a meeting with the call key carries `#ck=<b64u callKey_e>&ce=<epoch>` in the fragment (never sent to the
  server). It is out of date when `ce` is older than the space's epoch in the token answer.
- Token requests say the client encrypts with `"e2ee": true`; for an end-to-end space the server refuses others
  (`409 e2ee_required`) before ringing anyone, and answers `"e2ee": {"space", "epoch"}`. An answer without
  `e2ee` for a space the device knows is end-to-end (its keys say `e2e`, a sealed meeting title, a link with the
  call key) is a downgrade: the device doesn't join.
- Test vector: `K_e` = bytes `00 01 … 1f`, space `meet:m1`, epoch 3, room `aird-meet-m1` → key string
  `BmYjxMMox224v54GSHurv9ifrZcVwxQIB83crGvGU0M`, key index 3, AES-GCM frame key `7433ff813f15a83fc2018427beaf285d`.

## 11. Moving existing plain data
For each item the person owns or shares (sections list theirs in `docs/e2ee-api.md` §5), in batches of 50:
1. read the plain item;
2. seal its fields;
3. `PUT` the sealed version with `If-Match` on the item's version;
4. move on once the server confirms.

The server deletes the plain copies, including activity, op-log and search rows, in the same transaction. Progress is kept in `e2e_migrations`, so the move resumes after a reload. After the last batch, the server schedules a VACUUM for that night.
