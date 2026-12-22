# Builder I: "Encrypt my stored mail" (built 2026-12-20)

A per-person switch in Profile → Mail, only with the `e2ee` flag on. When a
person turns it on, Stalwart stores their new mail encrypted to a key only
their devices hold, and Aird Mail opens it in the browser. Mail between two
Aird people who both have it on is encrypted in the sender's browser before it
leaves. With the flag off nothing changes: the routes answer 404 `disabled`,
no Stalwart call is made, and every web hook returns before loading anything.

Nothing was tried against a real Stalwart. No real mailbox was changed, no
mail was sent, nothing was built or restarted.

## What Stalwart supports (the version Aird runs)

Aird runs **Stalwart 1.2.2** (`deploy/stalwart/README.md`: "staging Stalwart
1.2.2, same image as production"; compose uses the floating `stalwartlabs/stalwart:v1` tag).
Sources:
- https://stalw.art/docs/encryption/ and https://stalw.art/docs/encryption/at-rest/ (how it works)
- https://stalw.art/docs/encryption/pgp/ (accepted keys)
- https://stalw.art/docs/ref/object/account/ (`encryptionAtRest`)
- https://stalw.art/docs/ref/object/public-key/ (`PublicKey`)
- https://raw.githubusercontent.com/stalwartlabs/stalwart/main/CHANGELOG.md (1.0.2: post-quantum keys)

What they say:
- **Per account.** `Account.encryptionAtRest` is `{"@type":"Disabled"}` or
  `{"@type":"Enabled", publicKey, headerProtection, encryptOnAppend, allowSpamTraining}`.
  `publicKey` is the id of a **`PublicKey` object owned by that account**. An admin
  sets it with `x:Account/set` (permission `sysAccountUpdate`), and a key is
  registered with `x:PublicKey/set` (permissions `sysPublicKeyCreate/Get/Destroy`).
  The server-wide switch `Encryption.atRestEnable` is on by default. There are at most
  5 keys per account.
- **Keys:** OpenPGP (RFC 9580; PGP/MIME, RFC 3156) or S/MIME, detected from
  the armored or binary key. Private material is refused. Accepted OpenPGP
  keys are v4 and v6 with RSA 2048–8192, NIST ECDH, Curve25519 (legacy v4
  cv25519 and native X25519), X448, and, **since 1.0.2, ML-KEM-768+X25519 (v4/v6)
  and ML-KEM-1024+X448 (v6), RFC 9980**. ElGamal, Brainpool and LibrePGP Kyber are
  refused, and the primary key must be able to sign. Stalwart fills in `keyType`,
  `fingerprints`, `capabilities` (aead, postQuantum) and `warnings`
  (expiresSoon, weakRsa, addressMismatch, postQuantumOnly, noKnownDecryptor, unusable).
- **What gets encrypted:** only mail stored *after* the change. It is not
  retroactive in either direction, so turning it off leaves encrypted mail encrypted.
  SMTP/LMTP delivery (Sieve-filed too) is always encrypted. With
  `encryptOnAppend`, so is IMAP APPEND and JMAP `Email/import`/`Email/set`.
  It never encrypts JMAP drafts (`$draft`). Copies and moves keep the form a
  message already has. Mail that is already `multipart/encrypted` is stored unchanged.
- **What stays readable:** body and attachments are encrypted. From, To, Cc,
  Subject, Date, Message-ID and Received stay readable. `headerProtection`:
  `noConfidentiality` is the default, `none` is also allowed, and `baseline`
  is refused at rest. Full-text search covers readable headers only. The spam
  filter, Sieve and calendar processing run before encryption.

## Key type: Curve25519, not post-quantum (deviation)

Stalwart 1.2.2 would take ML-KEM-768+X25519, but **openpgp.js 6.3.3 (installed)
can't make those keys**. Its types list an experimental `pqc_mlkem_x25519`
code point, but no shipped bundle (`dist/node`, `dist/openpgp.mjs`, `dist/lightweight`)
contains ML-KEM code. So the browser makes an **RFC 9580 v6 Curve25519 key**
(Ed25519 primary, X25519 subkey; `type: 'curve25519'`, `config.v6Keys`). If
Stalwart refuses it (`key_rejected`), it tries once with the **v4 legacy form**
(EdDSA + cv25519). The UI says so ("It isn't post-quantum yet…"). The server
already accepts `algo: 'mlkem768-x25519'` for when the library can make such keys.

## Files

Server (Python):
- `aird/mail/stalwart.py`: `encryption_at_rest_body()`, `PublicKeyRejected`, and client methods
  `create_public_key`, `public_key`, `destroy_public_key`, `set_encryption_at_rest`
  and `encryption_at_rest`. New accounts are still created `Disabled` (unchanged).
- `aird/next/mail/e2ee/`: the switch.
  - `__init__.py`: the routes.
  - `store.py`: the tables `mail_e2ee` (switch per person: state, fp, the Stalwart PublicKey id and
    account, keyType, warnings, `existing`, times) and `mail_e2ee_keys`. The second holds every
    key: fp, algo, public key, the private key **sealed** in `self:<user>`, the attestation,
    and `used_at`.
  - `checks.py`: what a key upload must look like.
  - `atrest.py`: the Stalwart calls through `aird.next.mail.creds._admin_client()`, which is
    Aird's admin path and refuses a staging Aird pointed at a non-staging Stalwart. They run in a thread.
  - `handlers.py`: the routes (subclasses of A's `KeysHandler`).
  - `push.py`: "🔒 Encrypted" in new-mail pushes.
- `aird/next/mail/__init__.py`: one line, `*e2ee.routes()`.
- `aird/next/mail/live.py`: one import and one line in `_notify_email` (the preview through `e2ee_push.preview_for`).

Web, Mail (`web/src/apps/mail/e2ee/`):
- First-load parts (tiny; each does nothing with the flag off):
  - `hooks.ts`: `isEncryptedMail`, `encryptedBody`, `encryptedFiles`, `sealForSend`, `encryptSentCopy`.
  - `ui.tsx`: `EncryptLock`, `EncryptedSearchNote`, `EncryptedReaderPart`, all lazy.
  - `rows.tsx`: "🔒 Encrypted" previews.
  - Helpers: `lib.ts`, `format.ts`, `status.ts`, `api.ts`, `mykey.ts`, `pgp.ts`. `pgp.ts` loads openpgp with `import()`.
- Loaded when needed:
  - `open.ts`: reader decrypt.
  - `mime.ts`: PGP/MIME build and parse, with postal-mime loaded by `import()`.
  - `Extras.tsx`: the reader's part.
  - `send.ts`, `recipients.ts`, `ComposeLock.tsx`: Aird to Aird, and the Bcc note.
  - `reattach.ts`.
  - `reseal.ts`: encrypt one stored message in place, and move its follow-up reminder.
  - `aftersend.ts`: Sent copies after a plain send.
  - `migrate.ts`: existing mail, and Sent copies the tab didn't get to.
  - `chiptitles.ts`: reopens end-to-end chip titles when a draft is loaded.
- Compose only (static there, not on Mail's first load): `draftchips.ts`, which saves drafts
  without the opened titles of end-to-end chips.
- Tests: `pgp.test.ts`, `open.test.ts`, `send.test.ts`, `rows.test.tsx`, `migrate.test.ts`,
  `aftersend.test.ts`, `ComposeLock.test.tsx` and `draftchips.test.ts`, with fixtures in
  `fixtures.testdata.ts`.
- Hooks in existing Mail files:
  - `data/bodies.ts`: 3 lines in `fetchBody`.
  - `reader/Reader.tsx`: encrypted mail shows `EncryptedReaderPart` instead of `Attachments`.
  - `compose/Composer.tsx`: `sealForSend` between saving and sending, `encryptSentCopy` after
    `announceSent`, `EncryptLock` in the footer, and `draftHtml` on a draft's HTML in `buildDraft`
    (drafts only, not sends).
  - `compose/prepare.ts`: `filesFor` gives an encrypted message's decrypted files when
    continuing, editing or forwarding it. `continueDraft` runs its HTML through `openedChipTitles`.
  - `list/MailRow.tsx`: `EncryptedPreview` in both shapes.
  - `query/SearchBox.tsx`: `EncryptedSearchNote`.
  - `mail.css`: the `mail-e2ee-*` block.
  - `i18n/en.json`: `e2ee.*`.
- `web/src/lib/e2ee/migrate.ts`: one line in `SECTIONS`, `mail: () => import('../../apps/mail/e2ee/migrate')`.

Web, Profile:
- `web/src/apps/profile/pages/mail-e2ee/`: `setup.ts` (make, seal, attest, register, on/off and existing), `index.tsx` (`MailE2EECard`) and `mail-e2ee.test.tsx`.
- `pages/mail.tsx`: `MailE2EEGroup`, loaded lazily only when `flags.e2ee`.
- `i18n/en.json`: `mail.e2ee.*`.
- `web/tests/mail-e2ee.test.ts`: the cross-section test, with the real lib/e2ee against `FakeKeysServer`.

## Routes (flag `e2ee`, plugin `mail`; writes device-signed like `/api/keys`)

| Route | Body → answer |
|---|---|
| `GET /api/mail/e2ee` | → `{state, ready, available, mailbox, address, fp, keyType, warnings, existing, onAt, offAt, keys:[{fp, algo, publicKey, sealed, created, used}], shared:"not_supported"}` |
| `POST /api/mail/e2ee/keys` | `{fp, algo, publicKey, sealed, attest:{record, sig}}` → `{fp, created}` |
| `POST /api/mail/e2ee/on` | `{fp, confirm:"ENCRYPT", existing?}` → the switch. 422 `key_rejected` (and the unused key is forgotten), 503 `unavailable`, 502 `upstream_failed` |
| `POST /api/mail/e2ee/off` | `{}` → the switch. Stalwart goes back to `Disabled`; keys and the PublicKey object are kept |
| `POST /api/mail/e2ee/existing` | `{want}` → the switch (409 `not_on` unless on) |
| `GET /api/mail/e2ee/lookup?a=…` (≤50) | → `{keys:[{address, user, fp, algo, publicKey, attest}]}`: only personal Aird mailboxes whose owner has the switch on and encryption on. It is capped by A's `public` limit (300 a minute per person) |

Checks on `POST keys`:
- fp is 40 or 64 lower-case hex; algo is one of the three.
- The public key is an armored PUBLIC block (no "PRIVATE KEY") of at most 16 KB.
- `sealed` matches A's `e2e1.` format.
- The attestation `record = {v:1, user, address, fp, keyHash, gen, at}` has exactly these fields
  and names this person, their mailbox address (lower case) and this fp, with
  `keyHash = b64u(SHA-256(utf8(publicKey)))`.
- `sig` is `hsign(gen keys, "mail-pgp", record)`; the server checks it through A's `verify.check_hybrid`
  against the stored bundle of `gen`.
- A key Stalwart encrypted to can't be swapped for another public key with the same fp.
- At most 20 keys per person.

Writes need the person's account keys on (409 `not_on`) and a mailbox (409 `no_mailbox`).

On the Stalwart side, `on` does:
1. Reuse the account's registered PublicKey if it is the same fp; otherwise run `x:PublicKey/set`
   create `{accountId, create:{k1:{description, key}}}`.
2. Run `x:PublicKey/get` and refuse when Stalwart reads a different fingerprint or warns `unusable`
   (the key is then destroyed).
3. Destroy the old PublicKey (one key per person).
4. Run `x:Account/set {update:{<account>:{encryptionAtRest:{@type:Enabled, publicKey, headerProtection:"noConfidentiality", encryptOnAppend:true, allowSpamTraining:false}}}}`.

## What was built

- **Turning it on** (Profile → Mail → "Encrypt my stored mail"):
  - The card shows:
    - the warning, in full: "Outlook, the Outlook proxy, phone mail apps and IMAP stop showing new mail…";
    - notes: subjects, people and dates stay readable, and search covers only those; sent mail is
      encrypted in Sent once Undo is over, and before it leaves when it goes to Aird people with
      the switch on, unless it has Bcc; shared mailboxes aren't encrypted; Curve25519, not
      post-quantum yet;
    - "Also encrypt the mail I already have";
    - right by the button: "Drafts aren't encrypted while you write them: the server can read a
      draft until it's sent." (also shown when on, by Turn off);
    - Turn on, which asks for `ENCRYPT` to be typed.
  - The browser makes the key (or reuses an earlier key it can open), seals the private key with
    `space('self:<user>').sealJSON('mail:pgp', {v:1, fp, armored})`, signs the attestation with the
    newest account generation (lib/e2ee's `signAsMe('mail-pgp', (gen) => record)`), and sends
    both. Then it calls `on`.
  - It needs the person's end-to-end encryption on and this device unlocked; otherwise the card
    links to Profile → Security.
  - When on, the card shows since when, the key's fingerprint, the existing-mail option with
    progress, and Turn off (after a confirm). Off keeps every key, so encrypted mail still opens.
- **Reading:**
  - `data/bodies` hands PGP/MIME messages (an `application/pgp-encrypted` part) to `e2ee/open`.
    That module downloads the encrypted part, opens the person's sealed keys (all of them, newest
    first), decrypts and reads the MIME with postal-mime. The body comes back as the usual `Body`,
    with cid: pictures turned into data: URLs.
  - The reader shows "Encrypted. Opened on this device." and the files that were inside, which
    download from memory.
  - A locked device sees the kit's `LockedNotice`. "None of your mail keys opens it" comes with
    the raw parts to download.
  - Replies, forwards and continuing a draft go through `loadBody`, so they quote the decrypted
    text. Their files come from the decrypted message too (`prepare.filesFor`).
- **Previews, search and push:**
  - The list shows "🔒 Encrypted" for rows with no preview and with files, checked in batches
    (`Email/get` of part types, once per row per visit).
  - The search bar says "Encrypted mail is found by subject and people only." to anyone with the
    switch on or keys from before.
  - New-mail pushes say "🔒 Encrypted" instead of the preview.
- **Sent copies** (the lead's decision, 2026-12-20): a plain send leaves a readable copy in Sent
  (Stalwart never encrypts drafts, and the move to Sent keeps the form). For people with the switch
  on, from their own primary mailbox:
  - Right after the send, `aftersend` makes sure the `mail` migration runs at the next start. It
    PUTs `/api/keys/migrations/mail {state:'todo'}` with the saved progress, only when the
    migration is `done`. If a migration round is going in this tab, it does so again once that
    round ends, because the round read the states before and may end by marking Mail done.
  - Once Undo is over (Undo's time, at least 5 s, plus 15 s), it reads the copy again. If it is
    still sent (not a draft again after Undo), it is encrypted to the sender's key in place
    (`reseal`: download, PGP/MIME, `Email/import` with the same folders, flags and date, then
    delete the readable one).
  - A pending follow-up reminder (`mail.follow_up` timer) is moved to the new id: re-created
    with the same due time and payload, and the old one deleted.
  - Sent later (scheduled): only queued; the next start's Sent pass encrypts it once it's out.
  - If the tab closes first, the next start's run of the `mail` migration does it (below).
  - B's `runMigrations(…, {again})` landed while I built this, but I don't use it. It runs the
    section now, inside the undo window where the copy is left alone, so it would end by marking
    Mail done with the copy still readable. It also runs from the start with no saved progress,
    which would redo "existing mail" from scratch. The server-side `todo` plus the next start
    covers the closed-tab case.
- **The `mail` Migration** has two parts, for the person's own primary mailbox only:
  - *Existing mail*, only when `existing` is true. It works oldest first, 50 at a time, and
    resumes from `{pass, position, done}`. Each readable message is encrypted as above. It makes up
    to 3 passes, then notes `full: true` and isn't run again (until the person opts in again,
    which resets the progress).
  - *Sent copies*, for everyone with the switch on: Sent mail received since the switch went on,
    or since the last run (`sentSince`). Copies received in the last 10 minutes, or that this tab
    is waiting to encrypt itself, are left for the next run (they may still be undone, here or in
    another tab), and `sentSince` stays before the oldest of them.
  - Both skip encrypted mail, drafts, `$snoozed` mail (its timer knows the old id) and anything
    over 35 MB, and move follow-up reminders with the message.
  - Opting in later marks the migration `todo` and runs it.
- **Aird to Aird:**
  - When the sender's switch is on, every To/Cc address is an Aird mailbox whose owner has it on,
    there is no Bcc, and it is the sender's own primary mailbox, the composer shows 🔒 Encrypted.
    Its tooltip names the people.
  - With any Bcc, the composer says "Not encrypted: Bcc" instead, with a tooltip saying why
    (encrypting it would show everyone who was copied) and that the Sent copy is still encrypted
    once Undo is over.
  - On send, the saved draft is downloaded, encrypted to everyone's key plus the sender's own (for
    the Sent copy), uploaded and imported into Drafts as `$draft $seen`. The readable draft is
    destroyed and the encrypted copy is what gets submitted.
  - Keys come from `lookup` and are used only when the record matches the address, owner, fp and
    keyHash, and lib/e2ee's `checkSignedBy(user, gen, 'mail-pgp', record, sig)` says yes (the owner
    is trusted on this device and both signature halves verify with the generation named), and the
    key reads with that fp.
  - If encrypting fails after it was decided, the send stops with "Couldn't encrypt this message,
    so it wasn't sent." If keys can't be looked up and none are known, it goes as today (no lock
    was shown).
- **Chips in drafts** (G's request, 2026-12-20): a draft saved to the server must not hold the
  opened title of an end-to-end item.
  - When saving (`buildDraft` without `sending`), each non-person chip whose item this tab knows to
    have a readable title keeps it. Every other chip — sealed, gone, or not looked up yet — is
    saved as `<span data-aird-ref="list:name" data-title=""><a href="…/r/list/name">$$name</a></span>`:
    its token and link only, like G's send path for a title it can't open. Unknown ones are
    looked up then (`ensureResolved`), so the next autosave knows.
  - The text part never had titles (chips are their tokens there).
  - When the draft is loaded again (`continueDraft`, which Undo send uses too), chips without a
    title are looked up, sealed titles are opened on the device (`openTitle`, at most 3 s), and
    the chip reads as before. One this device can't open, or offline, stays `$$name`. The editor
    reads the saved form back as the same chip.
  - Drafts saved before this change still hold titles until their next save.
  - The flag off changes nothing.
- **Shared mailboxes:** not supported. Only the person's own mailbox is changed, Aird-to-Aird
  encryption is only from the personal account, and the card says so.

## Tests

- Python, 28 tests: `tests/next/mail/test_e2ee_stalwart.py` (9) and `tests/next/mail/test_e2ee_routes.py` (19).
  - The JMAP each client method sends, with Stalwart faked at `requests.post`, and how fingerprints of any shape are read.
  - Every route against the real `Stalwart` client with `call` answered by a fake admin server.
  - Flag off: every route is 404 `disabled` and no Stalwart call is made.
  - On/off/reuse, a refused key and a key read differently, replacing the registration, no admin path (503),
    unsigned writes, no mailbox, malformed and forged keys, swapping a used key, the lookup's
    visibility, and push previews.
  - Run with `.venv/bin/python -m pytest tests/next/mail/test_e2ee_*.py -q -o addopts="-m 'not slow'" -p no:cacheprovider`.
    The whole `tests/next/mail` run: 319 passed, 5 skipped, 3 failed. The 3 are in `test_files.py`,
    not mine: its fake `Quota.reserve_bytes` lacks the `enforce=` argument that
    `aird/handlers/file_op_handlers.py` now passes.
- Vitest, 47 tests:
  - `pgp.test.ts` (9): v6 and v4 keys, several recipients, PGP/MIME build and read, and the
    fixtures: v6 and v4 messages made by openpgp.js directly, shaped like Stalwart's, open with body,
    inline picture and file; someone else's key fails.
  - `open.test.ts` (5): the reader path through `loadBody`; locked, no key, a key from before,
    and flag off.
  - `send.test.ts` (5).
  - `rows.test.tsx` (2).
  - `migrate.test.ts` (6): existing mail (skips, switch off, re-import and delete, resuming, not
    again once done); Sent copies since the switch went on, leaving recent and waiting ones, the
    follow-up moved to the new id, and resuming from `sentSince`.
  - `aftersend.test.ts` (4): queued, then nothing until Undo plus the margin is over, then encrypted;
    an undone send left alone; a scheduled send only queued; nothing for an encrypted send, a shared
    mailbox or the switch off; the queue left alone when it will run anyway, and waiting for a run
    going now.
  - `ComposeLock.test.tsx` (2): the lock only when it will be encrypted, and "Not encrypted: Bcc".
  - `draftchips.test.ts` (6):
    - a sealed chip is saved as its token and link only, while a readable chip and a person keep
      their titles;
    - an unknown chip is saved without its title and looked up;
    - the flag off changes nothing;
    - the saved form reads back in the editor as the same chip;
    - loading opens the title again; a locked device, offline, or the flag off keep the token.
  - Profile `mail-e2ee.test.tsx` (5): shown only with the flag, keys first, the warning, the drafts
    note (off and on), the Sent note, the typed word, unavailable, on and off.
  - `web/tests/mail-e2ee.test.ts` (3): the real lib/e2ee with `FakeKeysServer`.
    - A key is made, sealed in `self:asha`, opened by Mail, and decrypts. Ben verifies Asha's
      attestation; a moved record and a swapped key fail. Ben can't open Asha's sealed key.
    - The v4 fallback, and reuse on turning on again.
    - Old attestations still check: one is signed with Profile's signer from before `signAsMe`
      (kept in the test as it was: `requireSession().keyring.newest()` plus `hsign` under
      `mail-pgp`). It passes the new `checkSignedBy` check and the old check (`person` plus
      `hverify(signPub(bundle))`). A new `signAsMe` attestation passes the old check, and the old
      signature over a changed record fails.
  - The existing Mail tests around the hooks still pass: 28 files, 196 tests, i18n keys included.
- `npx tsc -p web --noEmit` passes for the whole tree, and eslint is clean on all my files and on the
  Mail and Profile files I hooked into. `check-ownership` passes.
- The full `npm run web:check` was not finished. One run got through gen, both tsc passes and into
  the whole-tree eslint, which ran for 60 minutes on the overloaded machine without output. The lead then asked
  builders not to run it, so I stopped my runs; it is left for integration.

## Deviations

- **Curve25519, not ML-KEM** (above).
- **The routes live under `/api/mail/e2ee`, not `/api/keys`.** They reuse A's `KeysHandler` (flag,
  device header, signed writes, write cap), so they behave like keys routes. The published key is
  "self-signed data": the attestation is signed with the owner's account keys and checked by both
  server and senders.
- **Drafts are readable on the server while being written.** Stalwart never encrypts `$draft`,
  and Aird autosaves drafts. Mail to other Aird people with the switch on is encrypted only at send.
  The card says so by the switch.
- **Sent copies of plain sends are readable for a short while**: from the send until Undo is over
  (plus 15 s), or until the next start if the tab closes first. Two gaps remain:
  - a `mail` migration run that finishes in *another* tab after this tab queued it marks it done.
    The copy then waits for the next plain send's queueing; the Sent pass still finds it then,
    since it looks from `sentSince`;
  - scheduled sends are encrypted only by a run after they went out.
- **The Sent copy gets a new id** when encrypted. A follow-up reminder moves with it. A reference
  usage record (refs `after`) that names the old id doesn't.
- **Anyone signed in with keys on can learn whether an Aird address has the switch on** (that is
  how senders find keys). Only Aird's own personal mailboxes are answered.
- **No Bcc encryption.** A message with Bcc goes as today, so Bcc recipients are never revealed by
  the key list. The composer says so ("Not encrypted: Bcc"); its Sent copy is still encrypted afterwards.
- **Email ids change** when existing mail is re-encrypted (import plus destroy). Aird refs that
  point at an old id stop finding it. Follow-up reminders are moved; snoozed mail is skipped, since
  its timer knows the old id.
- **Losses for encrypted mail:**
  - the invite card and travel cards don't show;
  - "Save to Files" and preview tiles for the decrypted files are replaced by a plain download list;
  - a forwarded or continued encrypted message whose pictures were inline keeps them as data: URLs in the HTML;
  - the list's "🔒 Encrypted" relies on `preview` being empty and `hasAttachment` true for PGP/MIME (to be checked on staging).
- A send undone after encrypting reopens the encrypted draft. It decrypts (the sender is a
  recipient) and its files are uploaded again from the decrypted message.

## Try on staging, with a test mailbox

These are not proven: no real Stalwart was used. Use a staging test account only.
1. As admin through Aird's path, does `x:PublicKey/set` with `"accountId": <user's account>`
   create a key on that account, or must it run as the user? What do `PublicKey/get`'s
   `fingerprints` look like? (`atrest._mismatch` ignores shapes it doesn't understand.)
2. Is a **v6** Curve25519 key from openpgp.js 6.3 accepted, or only the v4 fallback? What
   `keyType` and `warnings` come back?
3. With it on, deliver a mail from outside to the test mailbox. Check that it is stored
   `multipart/encrypted`, how JMAP lists its `attachments` (an `application/pgp-encrypted` part plus
   the encrypted one), that `preview` is empty and `hasAttachment` true, that Aird Mail opens it, and
   what the push says.
4. Send Aird to Aird between two test accounts with the switch on. Check the 🔒, that the
   recipient opens it, that the sender's Sent copy opens, and that Undo works. Also check that the
   gateway allows `Email/import` of the uploaded blob into Drafts and that the submission sends
   the imported copy.
5. "Also encrypt existing mail": run it on a mailbox with a few messages (flags, folders, date
   kept; originals gone) and reload halfway to check it resumes.
6. Sent copies: send to an outside test address with the switch on.
   - About 25 s after Send (Undo at 10 s), the Sent copy should be encrypted and still open.
   - The recipient should still get the mail: Stalwart's queue must hold its own copy while
     HOLDFOR runs, not the Email we replace.
   - Undo within the window should still bring the draft back.
   - With "Remind me" on, the follow-up timer should point at the new id.
   - Send another and close the tab at once: the next start should encrypt it (the
     `Mailbox/query` `role: sent` filter and `Email/query` `after` must work as used).
7. Turn off: `encryptionAtRest` is `Disabled` again, new mail is readable, old encrypted mail still opens.
8. Check that Outlook, IMAP and the phone app really show encrypted mail as the warning says.

## Requests

**To the lead.**
- Sent copies: done as decided (encrypted after sending; the next start picks up the rest).
- Rebuild and restart are needed for this to reach anyone (`web:build`; Aird restart for the
  routes). I ran neither.
- Bundle: the first-load additions to Mail are about 3 KB gzipped (estimated; the build's budget
  check will say). openpgp (≈130 KB gz) and postal-mime load only with `import()`.

**To B (lib/e2ee).**
- Done (Wave 3): Profile signs with `signAsMe` and Mail checks with `checkSignedBy`. Mail's and
  Profile's code no longer imports `account/session`, `crypto/sign`, `people` or `people/verify`.
  Only the cross test still does, to keep the old signer and check as a fixture.
- Thanks for the queued runs: an opt-in during a run now runs right after it. `{again}` isn't a
  fit for Sent copies (see "Sent copies"). An option to run a section "at the next start, keeping
  its progress" would let `aftersend` drop its own `todo` PUT.

**To C (kit).**
- `@kit/e2ee/testing`'s fake module has no `migrationStatus`. My Profile test adds one; please add it to the fake.

**To A (server).**
- Nothing is required. The routes use `KeysHandler`, `verify.check_hybrid`, `verify.hybrid_sig`,
  `verify.is_sealed`, `store.bundle` and `spaces.is_on` as they are.

**To the mail-server owner.**
- `deploy/stalwart/sync_authentik_mailboxes.py` is retired, but it still writes
  `encryptionAtRest: Disabled` on create. That is harmless (create only). Any future account sync
  must not overwrite `encryptionAtRest` on existing accounts.
