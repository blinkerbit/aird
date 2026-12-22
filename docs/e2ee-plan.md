# End-to-end encryption for everything, plus Encrypted storage (post-quantum)

## Context
The user wants Aird "as secure as possible": end-to-end encryption for all things, an "Encrypted storage" for files, and sign-in from as many devices as people like.

This replaces the earlier on-hold plan, which covered only end-to-end chat and opt-in mail.

**Decisions (2026-12-20):**
- **Everyone gets it.**
  - **Now:** people turn it on themselves.
  - **Later:** it becomes automatic once the updated Android app ships. The app, and the web once an admin switch is on, turns it on and tells the person it happened.
- **No back door.** If someone forgets their passphrase, loses their recovery kit and has no signed-in device left, their encrypted data is gone. The admin can't recover it either.
  - **Exception, decided 2026-12-21: admin recovery for managed accounts.** A server's operator may turn on `AIRD_E2EE_ADMIN_RECOVERY=1`. Its admin then holds one offline recovery kit for the server and marks managed accounts (company-owned data) by domain, account or pattern. Those accounts' devices add an admin lock, and the admin can approve a new device for them. Unmarked accounts keep no back door. Off on example.net unless the user turns it on.
    - Design: `docs/e2ee-admin-recovery-plan.md`. Contract: `docs/e2ee-admin-recovery.md`.
    - **Limits:**
      - One key per server: whoever holds the kit can recover every managed account on it.
      - Who counts as an admin is the server's word; devices pin the first key they see.
      - An account whose devices never open Aird again never gets the lock.
- **Files:** a separate **Encrypted storage** area. Ordinary Files keep thumbnails, search, previews, WebDAV/aird-cli and guest links.
- **Devices:** no fixed limit. Each new device is approved. There is a device list, an email for each new device, and Remove cuts a device off.
- **Mail:** a per-person switch, "Encrypt my stored mail". Outlook, phone mail apps and IMAP stop working for that person.
- **Blinks:** encrypted, like the chats they're posted in. The device shrinks the photo, turns it upright and strips its location before locking it.
- **Features keep their value (rebuilt on the device, 2026-12-20).** People chat, call and use every section as now. Where encryption takes a server feature away, it is rebuilt on the device:
  - **Search** inside encrypted chats, lists, polls, blinks and Encrypted storage (names, and the text of text and PDF files) runs on an encrypted index on each device. It fills as data arrives, catches up on old chat history in the background, and is merged with the server's results.
  - **Lock-screen text** stays detailed. Push payloads are sealed with the space key, and the service worker opens them with keys kept on the device. Only a device without the key shows general text ("New message from Asha").
  - **Encrypted storage** gets name and content search, text editing, thumbnails and folder zip, all on the device. WebDAV can't work (the server can't read the files), and the app says so. aird-cli support is noted for later.
- **Ordinary Files work exactly as today:** thumbnails, search, previews, text editing, share links, WebDAV/aird-cli, OneDrive and auto tags.
- **Sharing an Encrypted storage file with outsiders keeps it encrypted.** The key travels after `#` in the link and the guest's browser unlocks the file. To get the server's features back, the owner uses "Move out" (with a warning).

**What research found today** (three read-only searches):
- **Chat isn't end-to-end.**
  - The server makes, stores in plain form and hands out every conversation key: `mint_conv_key`, `adopt_conv_key` and `recover_conv_key` in `aird/plugins/chat/e2e.py`, and `conv_key` in `GET/PUT /api/chat/conversations/<id>/e2e` (`handlers.py:2117`).
  - There is one P-256 key per user, not per device. Old identity backups on the server still hold private keys.
  - Attachments, mentions, reactions, cards and titles are plain.
  - The native Android app (`~/airchat-android-signin`, v2.0.1) decrypts with the key the server hands out. The live 3.x source isn't on this server.
- **Everything else is plain:**
  - lists (plus their op log, 30-day activity log and calendar copies), polls, blinks, meetings, tags, reference names and snapshots;
  - notification bodies and push payloads;
  - files, and Stalwart mail, calendar and contacts.
- **Names leak titles:** slugs and reference names are made from titles (`plugins/collab/slugs.py`, `refs/registry.py`).
- **Sessions exist, devices don't.** There is a list with revoke (`aird/next/account/api.py:620`), but no device keys. Android sessions never expire.
- **The web app has no crypto libraries.** The server has `cryptography`, `argon2-cffi` and `webauthn`.
- **Hook points for Encrypted storage:**
  - every upload ends in `finalize_upload_to_disk` (`file_op_handlers.py:235`);
  - ranged upload accepts any offsets;
  - downloads honour Range;
  - meta folders map through `user_storage.py` (`is_meta_rel`);
  - there is a service worker (`aird/static/js/sw.js`).

## What the server can still see (said plainly in the app)
- **Who** is in each chat, list, poll, file share and group.
- **When:** times of messages and edits, list due and remind times, and event start and end times (needed for reminders, free/busy and booking).
- **Sizes and counts.**
- **Exceptions that stay readable**, each marked in the app:
  - ordinary Files;
  - booking pages and bookings (public by design);
  - anything emailed to people outside Aird;
  - mail, calendar and contacts unless the person turns on the switch;
  - items set to **Public** (anyone in the organisation). These are marked "Public — not end-to-end", with one tap to "Make private and encrypt".

## Downsides and costs (asked 2026-12-20)
**Server load goes down, not up.** The server stops doing work on content: thumbnails, search, Pillow re-encoding for blinks, building notification text. It only stores and forwards blobs. Today's size: main DB 1.7 MB (`~/.local/share/aird/aird.sqlite3`), 3.3 GB of user files, 4 CPUs, 16 GB RAM.

**Small server costs, and how they're kept small:**
- **Bigger keys.**
  - A post-quantum key wrap is about 1.2 KB, against about 0.1 KB today.
  - Wraps are stored per person, not per device.
  - Each new epoch carries the previous epoch's key encrypted under the new one, so only the newest wrap per member is kept. A 200-person group is about 240 KB.
- **Signatures.**
  - ML-DSA signatures are 3.3 KB, so they're used only for identity keys, the key log and space-key wraps.
  - Each message is signed with the device's Ed25519 key (64 bytes).
  - Forging a past signature with a future quantum computer doesn't expose any content. That threat is "store now, decrypt later", and the hybrid KEM covers it.
- **Turning it on rewrites a person's data once.** SQLite has a single writer, so the browser sends batches of 50 items, a few per second, and the server caps the migration endpoints. That way other people's saves don't lag if many turn it on at once.
- **VACUUM.** At today's size it takes milliseconds. It runs at night.
- **Field overhead.** Each encrypted field is about 40% larger (base64, nonce and tag). Files grow by 0.02%.

**Costs on devices:**
- **Download size.** Crypto code is about 50 KB gz, and openpgp.js about 120 KB gz, used only for the mail switch. Both are loaded on demand in a worker, never in the initial bundle (today 70.1 of 71 KB).
- **Passphrase unlock** takes 1–3 seconds on a cheap phone (Argon2id). Passkey unlock is instant.
- **Removing a device** re-keys every space the person is in, in the background. For someone in 100 spaces that's a few seconds of work on one device.
- **Video seeking in Encrypted storage** goes through the service worker. Safari's service-worker Range handling needs testing.

**Things people lose:**
- Forgotten passphrase + lost kit + no device means the data is gone for good (chosen).
- Admins can't look at content to help or to check a report. Reports must include the decrypted content from the reporter's device.
- **"Waiting for keys" delays.** When the server adds someone (a tag or org group change), they wait until a member next opens Aird. Browsers don't allow silent background wake-ups. When a person adds someone themselves, it's immediate.
- **The old Android app** can't open encrypted items until it's updated.
- **Outlook and IMAP** stop for anyone who turns on the mail switch.
- **Server-side extras for encrypted items:** list preview pages for guests and server-side copies. Search, lock-screen text and zip are rebuilt on the device. WebDAV can't reach Encrypted storage.
- **Search on a new device** covers only what that device has indexed. Old chat history fills in over the background catch-up.

## 1. Keys
- **Per person, made on the device:**
  - **Encryption:** X25519 + ML-KEM-768, a hybrid.
  - **Signing:** Ed25519 + ML-DSA-65.
  - **Libraries:** `@noble/post-quantum`, `@noble/curves` and `@noble/hashes`.
  - **WebCrypto:** AES-256-GCM, HKDF, and non-extractable storage.
  - **Argon2id:** `hash-wasm`, in a worker.
- **Account master key (AMK):** 256 random bits.
  - It encrypts the private key set. The server keeps only that encrypted set.
  - The AMK is wrapped separately by:
    - each approved device's key;
    - the recovery key (24 words);
    - a passkey (WebAuthn PRF, where the browser supports it);
    - optionally a passphrase (Argon2id, 64 MiB, 3 passes).
- **Content keys:** one AES-256 key per space: a conversation, list, poll, blink, meeting, Encrypted storage folder, and each file.
  - Each is wrapped for each member's encryption key (HPKE-style hybrid: both shared secrets, then HKDF, then AES-GCM).
  - It is signed by whoever made it.
  - Each key is used with associated data (space id, epoch, field) so ciphertexts can't be swapped.
- **Epochs:** removing a member or device makes a new epoch. New content uses the new key.
  - Each new epoch carries the previous epoch's key, encrypted under the new key.
  - So only the newest wrap per member is stored, and current members can still read old content.
- **Message signatures:** each message is signed with the sending device's Ed25519 key, which is itself certified by the hybrid identity key.
- **Crypto code:** lazy-loaded in a worker (`web/src/lib/e2ee/worker.ts`), never in the initial bundle.
- **Key authenticity:**
  - Public keys are signed by their owner.
  - There is an append-only **key log** (hash-chained). Clients check it and remember the keys they have seen.
  - A contact's key changing shows a warning.
  - Each pair of people has safety numbers, on their profiles.
- **Key grants queue (for membership the server changes):**
  - When the server adds someone (a tag or org group change, chat follow, a share), it queues a grant.
  - Any online member device that holds the key checks the new member's key in the log, wraps the key for them and clears the grant.
  - Until then, the new member sees "Waiting for keys from someone here".
  - Removing someone cuts their access on the server at once. The next device that writes starts a new epoch.

## 2. Devices (no limit, approve each)
- **Signing in is unchanged** (Authentik, passkeys and so on). It proves who you are, but gives a new device no keys.
- **A new device** makes its own key pair:
  - **Browser:** wrapped by a non-extractable WebCrypto key in IndexedDB.
  - **Android:** kept in the Keystore.
  - Until approved, it shows **"Approve this device"** with a QR code and a 6-word code.
- **Ways to approve:**
  - from a device you already use: scan the QR code or type the code;
  - your passkey;
  - your passphrase;
  - your recovery kit.
- **On approval**, the approving device wraps the AMK to the new device's key.
- **Profile → Security → Devices:**
  - Shows name, browser or app, when approved and by which device, last seen, and approximate place.
  - **Remove** revokes that device's sessions and deletes its wrapped AMK. A remaining device then rotates the account keys and starts new epochs in the background.
- **Rules:**
  - an email and a Notifications entry for every new device;
  - devices not seen for 180 days drop off (an admin can change this);
  - sessions are tied to their device, so an Android session ends when its device is removed.
- **Existing sessions list:** extended with the device registry, not duplicated: `aird/next/account/api.py`, `aird/db/sessions.py`.

## 3. Turning it on
- **Now: Profile → Security → "Turn on end-to-end encryption"**, plus a gentle banner. The guide (new `web/src/apps/keys/`) runs:
  1. why, and what changes;
  2. passkey unlock (recommended), or a passphrase (strength meter);
  3. **the recovery kit:**
     - download a PDF, or print it;
     - or email it locked with a code shown on screen, through `aird/core/recovery_email.py`'s address;
  4. confirm one word from the kit;
  5. done.
  - The guide warns: "The Android app can't open encrypted items until its next update; use the browser meanwhile."
- **Later: automatic.**
  - **The updated Android app:** at first open, it sets up keys on the phone. It then shows **"End-to-end encryption is now on"** and a required, unskippable step to save the recovery kit.
  - **Admin → Security → "Require end-to-end encryption"** does the same on the web at each person's next sign-in. It stays off until the app is out.
- **Then the person's data moves, in the browser, with progress shown** (resumable):
  - chat keys (re-wrapping the old P-256 keys so history still opens);
  - their own lists, polls, blinks and tags.
  - The server deletes each plain copy only after it confirms the encrypted one.
- **Shared spaces** become end-to-end once everyone in them has turned it on. Until then they show "Not end-to-end yet — waiting for Ana, Ben". When the last member turns it on, any member's online device encrypts the space.
- **Encrypted storage** is available as soon as you've turned it on.

## 4. Chat
- **Removed:** server-made keys (`mint_conv_key`, `adopt_conv_key`, `recover_conv_key`), plain `e2e-conv.json`, `conv_key` in GET/PUT, server-held identity backups, and the passphrase-less key file export (`KeyBackupDialog.tsx`).
- **Keys:** the creator's device makes the conversation key and wraps it for each member's devices (§1). Membership changes rotate it.
- **Encrypted:**
  - text, edits, reactions, captions, cards, polls and lists in chat, conversation titles and avatars;
  - attachments: in 64 KiB AES-GCM segments over the existing ranged upload, with thumbnails made and encrypted on the device;
  - mentions: the server gets only the list of usernames to notify.
- **The server refuses plain bodies** in end-to-end conversations.
- **Old history:** the old P-256 conversation keys are kept, wrapped for members, so it still opens.
- **Secure Chat rooms:** keep their ephemeral keys, signed by the new signing key and checked against the key log.
- **Badge:** "🔒 End-to-end" when every member is on. Otherwise "Not end-to-end yet — waiting for X".

## 5. Lists, polls, blinks, meetings, tags
- **Per-field encryption:**
  - **Lists:** title, notes, line text, notes and labels.
  - **Polls:** question and options.
  - **Blinks:** body, caption and media. Photos are re-encoded to WebP on the device before encrypting.
  - **Meetings:** title.
  - **Tags:** names.
  - The existing newest-edit-wins merge (`list_sync.apply_op`) keeps working on opaque fields. Order keys, depth, done, due and remind times stay plain.
- **The op log and activity log** store ciphertext. Change alerts are written by the device that made the change.
- **Names:** new random reference names and slugs (`$$k7f3qz`); titles are shown decrypted.
- **Moving to the device:**
  - search (the encrypted on-device index, `web/src/lib/e2ee/search/`);
  - mention detection and auto-adding people (as chat already does, `docs/references-plan.md:208`);
  - `#tag` parsing;
  - the list preview page;
  - copying a list;
  - the hub;
  - chat cards.
- **Reminders** still fire on time. The push carries ciphertext (§7).
- **Email invites to people outside Aird** from an encrypted list or meeting say plainly that the title goes out readable, or send only "You're invited — open Aird".
- **Calls:** LiveKit end-to-end media (`livekit-client` `ExternalE2EEKeyProvider` and its worker), with keys from the conversation or meeting key. Guests joining by link get the key in the link's `#fragment`.

## 6. Encrypted storage (files)
- **Where:** a hidden folder `~/.aird-vault` next to `data/` (`user_storage.py` `_META_PREFIXES`, with a new `is_vault_rel`). In Files it appears as **🔒 Encrypted storage**.
  - Listing, mkdir, rename, delete, ranged upload and Range download all work on ciphertext unchanged.
- **Format** (`docs/e2ee-format.md`):
  - a header holding the wrapped file key and a nonce prefix;
  - then 64 KiB segments, each AES-GCM with the segment index as counter and in the associated data;
  - the last segment is flagged, so truncation or reordering fails.
  - So any plaintext range maps to a fixed ciphertext range.
- **Names:** filenames are encrypted in a per-folder manifest. The server sees random ids.
- **Folder keys:** each folder has a key, which wraps its files' keys.
- **Client side:**
  - **Upload:** encrypt per slice in `static/js/file-transfer-http.js` (`sendRangeUploadChunk`, `smallUpload`), exposed as `uploadEncrypted` in `web/src/apps/files/data/transfers.ts`.
  - **Download:** decrypt per part in `downloadRangeChunk`.
  - **Viewing:** `sw.js` gets a `/__vault/…` route that turns a plaintext Range into a ciphertext Range and decrypts. That gives `<video>`, `<audio>` and `<img>` seeking. PDF and text decrypt in the page.
  - **Thumbnails** are made on the device and stored as small encrypted sidecars.
  - **Zip** of a folder is built on the device (`fflate`, streamed).
  - **Text editing** decrypts, edits and re-encrypts on the device.
- **Sharing:**
  - With Aird people, by wrapping the folder or file key for them.
  - Guest links carry the key in the `#fragment`, plus an optional password. The server never sees the key.
  - Each guest link is still a server-side share record (id, expiry, revoked), serving only ciphertext. This leaves room for the later client-sharing gates (email code, download limits, access log) without changing the format.
- **Moving files:**
  - "Move to Encrypted storage" encrypts in the browser, then deletes the plain original.
  - "Move out" does the reverse, after a warning.
- **Server guard:** `is_vault_rel` paths are refused or skipped by:
  - thumbnails, RAW preview, compression, Super Search, and auto-tag hooks (only "large" is kept);
  - server zip, `/edit`, `/stream`;
  - plain share links and reference file shares;
  - mail attach, chat `source_path` and OneDrive;
  - aird-cli and old Android (until they support the format);
  - admin WebDAV/SMB (`network_share_manager.py`).
- **Quota** counts ciphertext.

## 7. Notifications, push, search, references
- **Notifications:** for end-to-end items the server stores ciphertext (title and body, plus the key id). The Notifications screen decrypts on the device.
- **Push:**
  - For encrypted items, the payload carries the text sealed with the space key, plus general fallback text. `sw.js` opens it with the space keys kept on the device (non-extractable keys in IndexedDB).
  - Only a device without the key shows the fallback: "New message from Asha", "A list reminder is due".
  - Applies to: `aird/next/notifications/feeders.py`, `plugins/chat/notify.py`, `plugins/collab/reminders.py`, `list_activity.py`.
- **References** (`aird/next/refs`):
  - Resolve returns access and live state plus an encrypted title. The chip and peek decrypt on the device.
  - `ref_shares` snapshots are encrypted to the place's key.
  - `plain_text`, `mentions.on_text` and the hub stop reading content for end-to-end items. The browser sends who to notify.
- **Search:**
  - Encrypted items are searched on the device (an encrypted index in IndexedDB, filled as data arrives, with a background catch-up for old chat history). Results are merged with the server's.
  - The server keeps searching ordinary Files, and mail (unless the person turned on encrypted mail).

## 8. Mail, calendar and contacts: a per-person switch
- **Profile → Mail: "Encrypt my stored mail"**, off by default.
  - It warns clearly that Outlook, the Outlook proxy, phone mail apps and IMAP stop showing new mail.
  - The browser makes a post-quantum OpenPGP key (`openpgp.js` v6, ML-KEM-768 + X25519). Its private key is wrapped by the person's AMK.
  - `aird/mail/stalwart.py` sets that account's `encryptionAtRest` to the public key. If Stalwart refuses post-quantum keys, fall back to Curve25519 OpenPGP and say so.
  - Aird Mail decrypts bodies in the reader. Body search, previews and new-mail push show "Encrypted".
  - An option, "also encrypt existing mail", re-encrypts through JMAP in the browser.
- **Mail between two Aird people who both turned it on** is encrypted to the recipient's key before sending.
- **Calendar and contacts:** stay as they are (Stalwart). Free/busy and booking need event times, and outside calendar apps need the rest. This is noted as an exception.
- **Shared mailboxes** can't use the switch; this is noted.

## 9. Android
- **Brief:** `docs/e2ee-android.md`, like `docs/references-android.md`. It covers:
  - a native port with BouncyCastle (ML-KEM, ML-DSA, X25519, Ed25519, Argon2) and the Keystore;
  - device approval: scan a QR code, or show one;
  - automatic setup at first open, with the "now on" notice and the required recovery-kit step;
  - decrypting chat, lists, push, attachments, calls and Encrypted storage.
- **Old app:** gets `{"e2e":"required-app-update"}` for end-to-end spaces, and shows "Open in browser".

## 10. Plain data left behind, and the code itself
- **After a person's data moves:**
  - `VACUUM` the sqlite databases and empty their write-ahead logs;
  - delete old chat key files and identity backups.
- **Old backups** in `~/backups/*` still hold plain data. They are listed for the user, and deleted only with the user's go-ahead.
- **Code integrity:** a taken-over server could send key-stealing JavaScript. Mitigations:
  - a strict CSP (no inline scripts, no eval; `wasm-unsafe-eval` only for Argon2);
  - Subresource Integrity on every chunk;
  - a signed build manifest with its hash published for each release;
  - safety numbers and the key log;
  - the Android app's signed code.
  - Profile → Security says this plainly.

## 11. Server pieces (new package `aird/next/keys/`)
- **Tables:**
  - `e2e_accounts`: status, wrapped AMK set, encrypted keyring, public keys.
  - `e2e_devices`: device id, keys, wrapped AMK, approval, last seen; linked to `user_sessions`.
  - `e2e_key_log`: hash chain.
  - `e2e_space_keys`: space, epoch, member, wrapped key, signer.
  - `e2e_grants`: pending wraps.
  - `e2e_migrations`: per-person progress.
- **Routes:**
  - `/api/keys/*`: setup, unlock blobs, devices, approve, remove, log, grants, recovery-kit email.
  - Admin → Security: the require switch and inactive-device days.
- **Jobs:**
  - drop inactive devices;
  - VACUUM after migrations;
  - "ready to encrypt" signals for shared spaces.
- **Each section's server code** stores and serves ciphertext fields unchanged, and refuses plain writes in end-to-end spaces.

## Later, after this ships: client file sharing (not in this build)
The user's idea (2026-12-20), for people running a consultancy and similar. This is noted so the end-to-end design leaves room for it.

**Gates for a share link** (work for ordinary and encrypted files):
- read-only (view-only) links;
- a download limit (for example 3 or 5);
- only a named person can open it: they confirm their email with a one-time code first;
- expiry, revoke at any time, a cap per link and per address, and an alert to the owner on unusual opening.

**View-only:**
- no download button;
- the viewer's email is watermarked on the pages (drawn in the viewer's browser for encrypted files).
- Screenshots can't be stopped, and the app says so.

**Access log, shown to the owner:**
- who (the confirmed email), when, how many times, which files, viewed or downloaded, device and approximate place;
- optionally the pages read in a PDF.
- For encrypted files the server logs file ids. Names are shown unlocked on the owner's device.

**Who gets it:** only some accounts. A per-person admin switch (`aird/next/admin/features.py` pattern), or part of the paid plan.

**Bookings:**
- attach a folder to a booking type, sent in the confirmation email (the guest's email is already confirmed);
- an upload-only link for the client's documents before the meeting. Into Encrypted storage, the client's browser encrypts them to the host's key.

**Today's shares already have:** Aird-user lists, a secret link, expiry and file filters (`aird/handlers/share_handlers.py`).

**Missing:** outside-email checks, download limits, view-only and the access log.

## How it's built (one release, builders in parallel, like references)
- **Docs first:**
  - `docs/e2ee-plan.md`: this plan, in full.
  - `docs/e2ee-format.md`: every wire format and test vectors.
  - `docs/e2ee-builders.md`: who owns which files.
- **Wave 1:**
  - **A** server `aird/next/keys/`.
  - **B** web crypto `web/src/lib/e2ee/`: primitives, keyring, device storage, grants worker, segment cipher, test vectors.
  - **C** `web/src/apps/keys/`: setup, unlock, approve with QR/code, recovery kit, Devices page, admin switch.
- **Wave 2:**
  - **D** chat.
  - **E** lists and polls.
  - **F** Encrypted storage, with the server guard and the service worker.
  - **G** notifications, push, references, tags, blinks and meetings.
  - **H** calls.
  - **I** mail switch.
  - **J** Android brief.
- **Wave 3:** integration, CSP/SRI, and the staging run-through.
- **Coordination:** the Blinks session in `/home/vis/aird` builds too. Message it before each `web:build`; agree ownership of `apps/blinks` changes.
- **Memory:** save the client-sharing idea as a project memory once plan mode ends.
- **Deploy:** staging first (opt-in only, so people who don't turn it on are unaffected). Then production with backups. The admin "require" switch stays off.

## Verification
- **Unit tests:**
  - crypto test vectors: hybrid wrap and unwrap, signatures, segment cipher (including truncation and reorder failing), Argon2 and PRF unlock;
  - key-log checks;
  - grants;
  - epoch rotation;
  - the server refusing plain writes;
  - the vault path guard;
  - migration resume.
- **Staging, two people on desktop and phone browsers:**
  - turn it on;
  - approve a second device by QR, by code, by passkey and by passphrase;
  - recover from the kit, including the emailed kit;
  - remove a device, then confirm it can't read new messages or items;
  - a mixed chat shows "waiting for X", then flips to 🔒 when X turns it on;
  - lists and polls with mentions and reminders (push text opened on the device);
  - Encrypted storage: upload a large video with resume, seek in it, share by guest link;
  - references and peeks;
  - an end-to-end call;
  - the mail switch with an external message.
- **On disk after migration:**
  - `grep` the database (after VACUUM), `.aird-chats` and `.aird-vault` for known plain strings; nothing is found;
  - no `e2e-conv.json`;
  - no `privateJwk`.
- **Production:** backups and `ROLLBACK.sh`, health check, journal watch. The user tries it signed in.
