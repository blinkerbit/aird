# Admin recovery for managed accounts (end-to-end encryption)

## Context
End-to-end encryption went live on 2026-12-21 with no back door: if someone loses every device, their recovery kit and their passphrase, their data is gone, and the admin can't help. The user asked (2026-12-21) for a way for the admin to recover accounts whose data belongs to the company rather than the person:
- **The deployer decides** whether admin recovery exists at all. With it off, things stay exactly as now.
- **There is no separate organisation:** the deployment itself is the unit. That covers example.net as it runs today, or a company's own server. Each server has one recovery key, held by its admin. The admin marks which accounts on the server are **managed** (recoverable).
- **The admin picks the managed accounts** by email domain and by account, with easy multi-select of many accounts, and with patterns (regex).
- **The recovery key is the admin's kit, kept offline.** It is made in the admin's browser. The server keeps only the public half.
- **Managed accounts see no "no back door / nobody can recover" wording anywhere.** For legal reasons the terms live in the company's own documents. The app adds no notice of its own either.
- **It also covers accounts that already have encryption on.**

Accounts that aren't marked stay personal, exactly as now. Today no production account has turned encryption on (0 rows in `e2e_accounts`), so nothing needs catching up yet.

The E2EE plan itself is kept in `docs/e2ee-plan.md`.

## How it works (one more lock on the account key)
Each person's data already sits behind one account master key (AMK). That key is locked separately by each unlock method (recovery kit, passphrase, passkey) and by each device. Every rotation re-locks all of them (`web/src/lib/e2ee/account/rotate.ts`, server `accounts.rotate`). The admin lock is one more unlock method, kind `admin`:

- **The server's recovery key**
  - An X-Wing key pair. Its seed is `hkdf(secret32, "", L("unlock|admin"))`, where `secret32` is the admin's kit (24 BIP-39 words, the same format as a person's kit).
  - **Record:** `{v:1, id: kid(pub), pub, created, by: <admin user>, gen: <admin gen>}`.
  - **Signature:** `hsign(admin account keys, "admin-key", record)`.
  - **Key log:** an `admin-key` entry in that admin's key log chain.
  - The server stores it in `e2e_admin_keys`, with only one key current at a time.
- **The admin lock on a managed account**
  - It is an `unlock` with `kind:"admin"`, `id:<key id>`, `params:{created}`, `pub:<key pub>`, `wrap: wrap(pub, AMK, "amk|<user>|admin|<id>")`.
  - It is signed by the person's own account keys, exactly like the other unlocks.
  - So the server can't add one itself, and rotation carries it over without any change (`_check_rotated_unlock`, `unlockSigOk`).
- **When the person's device adds it**
  - The device sees `adminRecovery` in `GET /api/keys/me`: the key record, and whether this account still lacks the lock.
  - It checks the record's signature against the signer's bundle, through the usual key-log check (`lib/e2ee/people/log.ts`, `account/check.ts`).
  - It checks that the signer is an admin (the server's word).
  - It checks that the key matches the one it pinned before (pinned on first sight in IndexedDB; a different key is accepted only with a signed `admin-key` log entry from an admin).
  - It then adds the lock silently with `POST /api/keys/unlocks`.
  - **This covers existing accounts:** each device does it the next time it opens Aird, after unlocking.
- **Server enforcement** (`aird/next/keys/accounts.py`)
  - For managed accounts, once a recovery key exists:
    - `setup` must include the current admin lock (422 `admin_unlock_missing`);
    - `remove_unlock` refuses `admin` (409 `admin_required`);
    - `rotate` already requires every stored unlock.
  - Unmanaged accounts, or the deploy setting off: `/me` sends no `adminRecovery`, and the routes return 404.
- **A new recovery key** (the kit was lost or leaked)
  - The admin makes a new one.
  - Each device swaps its lock to the new key and rotates the account key, so the old kit opens nothing current.
  - The old key is kept as `retired` for the history.
- **Unmarking an account** (a deliberate admin save)
  - The server deletes its admin lock and marks it `rotate_needed`, so its next device rotates and the old wrap becomes useless.
- **The deploy setting turned off**
  - The server stops serving and adding locks (the routes return 404, and `/me` sends nothing). It deletes nothing by itself, so a restart that loses the setting by mistake doesn't destroy recovery.
  - To really remove them, the operator runs `python -m aird.next.keys.adminrecovery sweep`: it deletes every admin lock and marks those accounts `rotate_needed`.
- **"Start over" on managed accounts**
  - Start over makes a brand-new account key and deletes the old wraps, which would destroy data the admin could otherwise recover.
  - So while an account has an admin lock, the server refuses `reset` (409 `managed`) and the app hides Start over. Recovery goes through the admin instead.

## Recovering an account (Admin → Security → Admin recovery → Recover)
1. The person (or the admin, for someone who left, after resetting their sign-in) signs in on a new device. It shows the usual "Approve this device" QR code and 6 words. No new words are added to the person's screens.
2. The admin picks the account and types or scans the recovery kit in their own browser.
3. The browser (in the keys worker) does the rest:
   - It derives the recovery secret key and unwraps the person's AMK from their admin lock.
   - It opens their sealed keyring.
   - It checks the pending device's fingerprint against the QR code or words, as `devices/approve.ts` `findPending` does.
   - It signs the device cert with the person's current keys and wraps the AMK for the device.
   - It then wipes the AMK and the keys from memory.
4. **Server, `POST /api/keys/admin/recover/<user>/approve`**
   - The request is device-signed by the admin's own device and needs admin rights.
   - It reuses `devices.approve` with `approved_by = "admin:<admin>"`. The cert must verify against the person's current bundle, which only the kit makes possible.
   - It writes a key-log `device-add` entry and an admin audit entry.
   - The person's normal new-device alert still goes out. It doesn't mention the admin.
5. **What the approved device gets:** everything the person had: chats, lists, polls, blinks, Encrypted storage, and stored mail if the mail switch is on (its OpenPGP key is locked by the AMK). Live calls are never stored, so there's nothing to recover from them.

The kit never reaches the server. `GET /api/keys/admin/recover/<user>` returns only sealed material: the admin lock, the sealed keyring, bundles and pending devices.

## Deploy setting and admin settings
- **Deploy setting** (only the server operator can change it): the environment variable `AIRD_E2EE_ADMIN_RECOVERY=1`.
  - It goes in the systemd unit or a drop-in, like the existing operator-only `AIRD_TRANSFER_PROFILE` (`aird/constants/__init__.py:154`). Admins can't change it from the app.
  - It is read in a new `aird/next/keys/adminrecovery.py` `enabled()`.
  - It is off unless set. On example.net it stays off until the user says to turn it on.
- **Admin → Security → Admin recovery** is shown only with the deploy setting on and the `e2ee` flag on.
  - **Recovery key:**
    - "Create recovery key" opens a guide: make the kit; download or print it (reuse `apps/keys/kit.tsx`, `pdf.ts`, titled "Admin recovery kit — <site>"); confirm one word; sign and save.
    - The admin's own encryption must be on and unlocked.
    - It shows the current key's fingerprint and creation date, "Make a new key", and the history.
  - **Managed accounts:** three kinds of rule, saved through `schema.set_value` in `e2e_config` key `managed = {domains:[], people:[], patterns:[]}`. Nothing in Aird matches accounts by domain or regex today, so this is new in `adminrecovery.py`.
    - **Domains:** chips, matched on the account's email domain (`get_user_email`, `aird/db/invites.py`) and on its Aird mailbox, exact or as a subdomain.
    - **Accounts:** the checkbox list from Admin → Plugins (`fieldset.admin-checks-scroll`, `pages/plugins.tsx:129`, with names from `admin/common.py` `usernames`). It adds a filter box, "Select all shown" and "Clear".
    - **Patterns:** regex on username or email, `re.fullmatch`, at most 20 patterns of 200 characters each, refused when they don't compile.
    - **Preview:** a live list of who matches (`POST /api/admin/keys/managed/preview`), with counts, before saving.
  - **Template:** Admin → Security (`web/src/apps/admin/pages/security.tsx`, `SettingsGroup`, `confirmDialog`, `admin-table` with `SearchField`). Strings go in the lazy keys catalog.
  - **Status per managed account:** "Encryption off" / "Protected" (the lock is there) / "Waiting for their device".
  - **Audit:** every rule change, key creation and recovery is audited (`aird/next/admin/audit.py`).

## Wording for managed accounts
`GET /api/keys/me` carries `managed: true` for managed accounts when the deploy setting is on. With it, each claim below shows neutral words or nothing. No sentence about admin recovery is added anywhere the person sees. Almost all of these strings are in `web/src/apps/keys/i18n/en.json`. Each gets a `…Managed` variant, chosen by `managed`.

**Dropped for managed accounts:**
- `setup.why.noBackDoor`: the red warning in the setup guide and on Profile → Security.
- `pdf.how4` on the kit PDF and printout ("…not even the admin").
- `reset.adminTitle`/`reset.adminBody` ("Ask the admin? They can't help").
- The last sentence of the "Encryption is on" email (`aird/next/keys/alerts.py:114`).

**Hidden with Start over:** `approve.startOver`, `reset.lose`.

**Made neutral** (no "only you"; "the server can't read them" stays, because it's still true):
- `setup.why.lead`
- `card.offHint`, `card.offWhat`
- `card.unlock.passphraseLead`
- `badge.onDetail`
- the "only you" one-liners in the chat, files, profile, mail and meet catalogs

**Left as they are:**
- `kit.lead` and `pdf.subtitle` say what the kit does, which is still true.
- The call pill: calls are never stored, and the server never holds the recovery key.

**Admin-facing** (`admin.hint`, `admin.peopleHint`): with the deploy setting on, they say that managed accounts can be recovered with the admin recovery kit and other accounts can't.

The admin lock is hidden from the person's list of unlock methods in Profile → Security.

## Android
`docs/e2ee-android.md` gets a section on:
- adding the admin lock;
- hiding the `admin` kind;
- the `managed` wording variants (the brief copies the strings word for word: `:428`, `:433`, `:273`);
- the same pinning rule;
- the vector.

The Android app needs it before its next release, so phones add the lock too.

## Limits (said plainly in `docs/e2ee-plan.md` and on the admin page)
- **One key per server.** Whoever holds the kit can recover every managed account on that server. On example.net that means every marked account, whichever company it belongs to.
- **Who counts as an admin is the server's word.** A server that's been taken over could make an account "admin" and publish its own key. Devices that already pinned the real key refuse it, and the swap shows in the key log. The first time a device sees a key is the weak moment, the same trust level as the server sending the web app's code.
- **An account whose devices never open Aird again can't get the lock.** It stays unrecoverable.
- **Losing the kit means managed accounts lose recovery,** until the admin makes a new key and the devices swap. Data is never lost because of this.

## Files
- **Server**
  - `aird/next/keys/verify.py`: `UNLOCK_KINDS` gains `admin`, plus the id format and key record checks.
  - `aird/next/keys/accounts.py`: setup, reset, remove and `me` rules.
  - New `aird/next/keys/adminrecovery.py`: `enabled()`, managed-account matching, keys, the unmark sweep and the `sweep` command.
  - `aird/next/keys/schema.py`: table `e2e_admin_keys`.
  - `aird/next/keys/keylog.py`: the `admin-key` kind.
  - `aird/next/keys/admin_handlers.py`, plus a new device-signed `recovery_handlers.py`: key create, rules get/put/preview, status, recover read/approve.
  - `aird/next/keys/alerts.py`: the email wording.
- **Web**
  - `web/src/lib/e2ee/account/adminlock.ts` (new): verify, pin, add, swap; called from `account/start.ts` after unlock.
  - `account/unlocks.ts`: the `admin` kind.
  - `devices/approve.ts`: approve for another account given an AMK and keyring.
  - `worker.ts` / `heavy.ts`: kit → recovery key, recovery.
  - Admin → Security: an "Admin recovery" section (`web/src/apps/admin/pages/…`), lazy-loaded.
- **Wording:**
  - `web/src/apps/keys/i18n/en.json`;
  - `setup/SetupGuide.tsx`, `kit.tsx`, `approve/start-over.tsx`, `approve/ApprovePage.tsx`;
  - `web/src/apps/profile/pages/e2ee/index.tsx` and `unlock.tsx`;
  - `web/src/kit/e2ee/badge.tsx`;
  - `web/src/apps/admin/pages/security.tsx`;
  - the one-liners in the chat, files, profile, mail and meet catalogs.
- **Docs:**
  - `docs/e2ee-format.md` §3 (the `admin` kind, the key record, pinning);
  - `docs/e2ee-api.md` (routes);
  - `docs/e2ee-android.md`;
  - `docs/e2ee-plan.md` (the "no back door" decision now has the operator exception).

## How it's built
One release, like the E2EE build:
1. The format and API docs first: the `admin` kind, the record, the routes and the test vector.
2. Then three builders in parallel, with no shared files:
   - **(a) Server:** `aird/next/keys/*`, tests.
   - **(b) Web crypto and recovery:** `web/src/lib/e2ee/*`.
   - **(c) The Admin section and the wording:** `web/src/apps/admin/*`, the i18n catalogs and the keys and profile screens, the Android brief.
3. Then a staging run and production with the deploy setting off.

## Verification
- **Unit tests**
  - Python, `tests/next/keys/`:
    - matching (domains, people, regex, bad regex refused);
    - key record verification;
    - setup refused without the admin lock for a managed account;
    - `remove_unlock` refuses `admin`;
    - rotate carries it;
    - recover approve needs a cert from the person's keys, and needs admin rights and the admin's device signature;
    - `reset` refused for managed accounts;
    - deploy setting off gives 404 and keeps the locks, while `sweep` removes them;
    - unmarking drops the lock and marks a rotation.
  - Web, vitest:
    - kit → recovery key test vector, added to `vectors.json` for Android;
    - pinning refuses a swapped key;
    - the device adds the lock silently;
    - rotation re-wraps it;
    - recovery unwraps the AMK, opens the keyring and approves;
    - wording switches on `managed`;
    - the Admin section: multi-select, preview and patterns.
- **Staging (slot 1, `~/staging-e2ee/aird`, deploy setting on)**
  1. An admin with encryption on creates the kit.
  2. Domain + account + pattern rules; the preview shows the right people.
  3. An account that already had encryption on gets "Protected" after its device opens Aird.
  4. A new managed account sets up with the lock.
  5. An unmarked account doesn't get it.
  6. The person loses everything; the admin recovers onto a new device; chats, lists, Encrypted storage files and mail open.
  7. A new key makes devices swap and rotate; the old kit fails.
  8. Start over is hidden and refused for a managed account, and still works for an unmarked one.
  9. Deploy setting off: the section is gone and the locks are kept. After `sweep`, they're gone and the accounts rotate.
  10. Wording check on managed and unmarked accounts: every listed string, the kit PDF and the "Encryption is on" email.
- **Full checks:** `npm run web:check`, pytest, bundle sizes.
- **Production:** backups (`scripts/e2ee-deploy-backup.py`), restart, `web:build` (message the Grafana session first), `verify-build.mjs`, journal watch. The deploy setting stays off until the user turns it on.
