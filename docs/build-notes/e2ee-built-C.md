# Builder C: key screens (built 2026-12-20)

Turning end-to-end encryption on, approving devices, the recovery kit, the Devices list, safety numbers, the badges and banners other sections use, and Admin → Security. Read with `docs/e2ee-plan.md` §2–3, `docs/e2ee-api.md` §2, §3, §7, and `docs/build-notes/e2ee-built-A.md` / `docs/build-notes/e2ee-built-B.md`.

Everything is behind the `e2ee` flag. With it off, nothing anyone sees changes, and no code under `apps/keys`, `kit/e2ee` or `lib/e2ee` loads. The one exception is the keys section's string catalog; see "Bundle impact" below.

## Files
| Where | What |
|---|---|
| `web/src/apps/keys/` (new section `keys`, flag `e2ee`, no nav item) | `manifest.ts`, `source.ts` (an empty source for live topic `keys`), `AlwaysOn.tsx` (on every page), `KeysScreen.tsx` (route dispatcher), `setup/` (the guide), `approve/` (approve this device, kit words, start over), `NewKitPage.tsx`, `kit.tsx` (kit step: PDF, print, locked email), `pdf.ts` (PDF writer), `code.ts` (email code), `workers/keys.worker.ts` (the e2ee worker entry), `frame.tsx` (screen frame, step dots, confirm-a-word), `keys.css` (every E2EE style, print included), `i18n/en.json` (every E2EE string), tests |
| `web/src/kit/e2ee/` (new) | `badge.tsx`, `banner.tsx`, `locked.tsx`, `key-change.tsx` (the four components for sections), `index.ts` (exports those four and the error words), plus `host.tsx`, `lib.ts`, `errors.ts`, `qr.tsx`, `scan.tsx`, `words.ts`, `strength.tsx`, `word-grid.tsx`, `icons.ts`, `return.ts`, `testing.ts` (a fake `@lib/e2ee` for tests), tests |
| `web/src/apps/profile/pages/e2ee/` (new) | The Profile → Security card: `index.tsx`, `devices.tsx`, `approve-device.tsx`, `unlock.tsx`, `safety.tsx`, `api.ts`, test |
| `web/src/apps/profile/pages/security.tsx` | Added: one header-comment line, `import type { ComponentType }`, one line in `SecurityPage`, and a 13-line lazy `E2EEGroup`. Nothing else was touched. |
| `web/src/apps/admin/pages/security.tsx` (new) + test | Admin → Security |
| `web/src/apps/admin/AdminScreen.tsx` | One import and one `ADMIN_PAGES` entry: `{ id: 'security', icon: 'shield', Page: SecurityPage, when: (data) => data.flags.some((flag) => flag.name === 'e2ee' && flag.on) }` |
| `web/src/apps/admin/i18n/en.json` | One line: `"page.security": "Security"` |
| `web/src/shell/sign-out.ts` | `import { me } from './state';` and, after `clearCachedPages()`: `if (me.value?.flags['e2ee'] === true) await import('@lib/e2ee').then((e2ee) => e2ee.signOutClear()).catch(() => undefined);` |
| `web/src/shell/main.tsx` | **No lines** (see Deviations) |

`npm run web:gen` was run, so the git-ignored registries now include `keys`. `web:build` was not run.

## Screens and routes
- **On every page** (`apps/keys/AlwaysOn.tsx` → `kit/e2ee/host.tsx`, through the manifest's `alwaysOn`). This loads only when `/api/me` doesn't report `e2ee: false`, and renders nothing unless `flags.e2ee === true`.
  - It calls `configureE2EE({ http: getEngine().http, user, flags, followTopic })` and then `startE2EE()`. `followTopic` is the empty watch on `{source:'keys', account:'me', type:'Key'}`.
  - **`pending` or `locked`:** opens `/keys/approve` once per tab. "Later" there goes back.
  - **`off`:** shows the floating banner (bottom right, or above the bottom bar on phones). "Not now" hides it for 14 days. It never shows on `/keys/*` or `/profile/security*`.
  - **`off` with the admin's `require` on (`me.require`):** opens `/keys/setup?required=1` once per tab, and the banner can't be hidden.
  - **After "Sign in again"** (start over, below): opens that key screen once more.
- **`/keys/setup`.** Full screen on phones, a centred card on desktop, five progress dots.
  1. **Why.** What changes, the Android line, and the "nobody can get your encrypted things back, not even the admin" warning. "Not now" is hidden when required.
  2. **Unlock.** Passkey (recommended) if `passkeyPrfSupported()`; otherwise only a passphrase. The passphrase has a strength meter, must be typed twice, and is refused under 10 characters or if too plain. "Turn on" calls `setUp()`.
  3. **Recovery kit.** 24 numbered words, with three ways to keep them:
     - **Download PDF.**
     - **Print** (a print-only sheet).
     - **Email it to me locked.** Shows a 10-character code (alphabet `23456789ABCDEFGHJKMNPQRSTUVWXYZ`) big, with "Write this code down", then calls `kitBlob(words, code)`, POSTs `/api/keys/kit-email` and shows "Sent to a***@…". The email is sent only after `setUp()` has resolved, so the device is already active.

     "I wrote the 24 words down" also counts. Next stays disabled until one of these is done. Reloads are held and leaving asks first.
  4. **Confirm.** Type back word #n, chosen at random. Checked with `confirmKitWord(words, n-1, answer)`.
  5. **Done.** "Your things are moving to end-to-end. Keep this tab open."

  If the guide is opened while encryption is already on (or this device waits), it says so and links to Security or to approving.
- **`/keys/approve`.**
  - Shows the QR code and six words from `requestApproval()`, with "Waiting for approval…". Turns into "This device is approved" when the state becomes `on`.
  - Buttons "Use my passkey", "Use my passphrase" and "Use my recovery kit", shown only for the unlock kinds in `me.unlocks`; the kit is always there.
  - Recovery kit: paste or type the 24 words. They're checked as you type: count, unknown word by position, and the BIP-39 checksum. You can also scan the kit's QR code, or open the emailed kit (blob + code → `openKitBlob`).
  - "Lost everything? Start over (your old encrypted things can't be opened)" opens a dialog that needs `RESET` typed. Then `resetAccount()`, the new kit, confirm a word, done.
  - **`fresh_sign_in`** (the coordinator's note): the dialog says "For your safety, sign in again to start over". Its button stores `/keys/approve` for this tab (`kit/e2ee/return.ts`) and calls the shell's `signOut()`. After the next sign-in, the host opens `/keys/approve` again.
- **`/keys/kit` (extra route).** Make a new recovery kit: `newRecoveryKit()`, then the kit step, confirm and done. Needs state `on`.
- **Other `/keys/*` paths** redirect to `/profile/security`. With the flag off, the screen says "End-to-end encryption isn't available yet". If the library gives no first state within 10 s, it offers "Try again".
- **Profile → Security → End-to-end encryption** (loaded only with the flag).
  - **Off:** what it is, plus "Turn on".
  - **Pending:** "Approve this device".
  - **On:**
    - **Devices.** `GET /api/keys/devices`, with this device marked. Each row shows the platform, how it was approved (`approvedBy`: another device's name, or `self:setup|recovery|passphrase|passkey|…`), last seen and place. Rename uses `PATCH /api/keys/devices/<id>`. Remove asks first and says what happens; removing this device also signs out.
    - **"Approve a device".** A dialog with a camera scanner (BarcodeDetector, else jsqr on video frames) or the six words. Then `findPending()`, then it shows the device's name and platform, then `approve()`.
    - **Ways to unlock.** Add a passkey (only if PRF works), set or change the passphrase (with the meter), and "Make a new recovery kit" (opens `/keys/kit`).
    - **Keys that changed.** From `keyChanges()`, each with "Check safety number" and "I checked" (`acceptKeyChange`). Shown only when the list isn't empty.
    - **Safety numbers.** Look someone up with the people picker; `?safety=<user>` deep-links. Shows the 60 digits in 12 groups and a QR code.
    - **What the server can still see.** The plan's list in plain words.
- **Admin → Security** (listed only while the `e2ee` flag is on):
  - the "Require it for everyone" switch, which asks first and warns "Only turn this on once the updated Android app is out";
  - "Remove devices not seen for N days" (7–3650, saved on blur or Enter);
  - the people list (username, on/off, devices, last seen), with a filter.
  - It uses `GET/PUT /api/admin/keys/settings` and `GET /api/admin/keys/people`.

## Components for other sections (`@kit/e2ee`)
- `E2EEBadge({ status, public?, nameOf?, onMakePrivate?, compact?, class? })`. `status` is a `SpaceHandle.status` signal (or a value, or null).
  - Tones: `on` "End-to-end"; `waiting` "Not end-to-end yet: waiting for Ana, Ben, Cy and 2 more"; `off`; `public` "Public: not end-to-end" (plus a "Make private and encrypt" button when `onMakePrivate` is given); `problem` for `key_change` and `not_member`.
  - It's focusable, and the tooltip explains the tone.
  - Also exported: `describeStatus()` and `waitingNames()`.
- `E2EEBanner({ onTurnOn, onDismiss?, required?, floating?, class? })`, plus `bannerHidden()`, `hideBanner()` and `BANNER_HIDE_DAYS = 14`.
- `LockedNotice({ reason?: 'locked'|'no_key'|'not_member'|'off'|'required-app-update', onAction?, compact?, class? })`. It links to `/keys/approve` (`APPROVE_HREF`) or `/keys/setup` (`SETUP_HREF`).
- `KeyChangeWarning({ user, name?, onCheck?, onDismiss?, hideCheck?, compact?, class? })`. "Check safety number" goes to `safetyHref(user)` = `/profile/security?safety=<user>`; "I checked" calls `onDismiss`.
- `e2eeErrorText(error)` / `e2eeErrorCode(error)` turn lib codes (`E2EEError.code`), server codes (the engine error's message) and the engine's generic codes into one plain line each (`keys.error.*`).
- For screens that need them: `QrCode`/`qrModules`/`qrRuns` (`kit/e2ee/qr`), `QrScanner` (`kit/e2ee/scan`), `checkWords`/`splitWords` (`kit/e2ee/words`), `StrengthMeter`/`PassphraseFields`/`passphraseProblem` (`kit/e2ee/strength`), `WordGrid`/`DeviceWords`, `loadE2EE()` (`kit/e2ee/lib`).
- Tests: `vi.mock('@lib/e2ee', () => import('@kit/e2ee/testing').then((m) => m.fakeE2EEModule));` then `resetFakeE2EE(state)` and set `fakeE2EE.impl.<fn>`.
- Guest pages that render these components must load the `keys` catalog space.

## Strings
- 342 strings in `web/src/apps/keys/i18n/en.json`, namespace `keys`. The kit components use them too, as kit already uses `files.*`.
- Groups: `error.*`, `badge.*`, `banner.*`, `locked.*`, `keyChange.*`, `strength.*`, `words.*`, `scan.*`, `setup.*`, `unlock.*`, `kit.*`, `pdf.*`, `confirm.*`, `approve.*`, `kitWords.*`, `reset.*`, `newKit.*`, `card.*` (Profile), `admin.*` (Admin page).
- The one exception is `admin.page.security`, which has to sit in admin's catalog.

## Bundle impact
Measured with an esbuild build like `scripts/build-web.mjs` (same options), written to the session scratchpad. Nothing was published.

| | gz |
|---|---|
| Initial app JS, now | 70 871 B (69.2 KB of 71 KB) |
| Initial without C's lines (same tree, C's lines stripped by a plugin) | 70 738 B |
| **Initial delta** | **+133 B**: the `keys` manifest (with its route and `alwaysOn` loaders), the `keys` catalog and source loaders in the generated registries (≈ +64 B), and the sign-out hook (≈ +59 B). |
| `apps/keys/AlwaysOn` chunk: host + banner + loaders (flag on only) | 3.7 KB with its kit imports, of which the host chunk itself is 0.9 KB |
| `KeysScreen` (all /keys screens, PDF writer, kit/e2ee helpers) | 23.4 KB beyond the initial (section budget 170 KB) |
| Profile card (`profile/pages/e2ee`) | 29.4 KB beyond the initial; its own code is 4.8 KB |
| Admin → Security | inside AdminScreen (3.4 KB raw of it) |
| `keys` string catalog (JSON) | 9.4 KB, **fetched at start by everyone** |

Notes:
- **The first version** mounted the host from `main.tsx`. That cost **+801 B**. The new lazy entry split two of the first load's shared chunks: kit/button + tooltip away from field + dialog, and `jsx-runtime` / i18n / motion out of the big chunk. Moving the host to the section's `alwaysOn`, and using plain kit-class buttons in the banner, brought it down to +133 B.
- **The catalog cost:** the shell loads every section's catalog at start (`setLanguage` → `catalogs.generated.ts`), so the `keys` strings come down even with the flag off. JSON isn't counted in the initial budget, but it is 9.4 KB more on first load for everyone. See Requests.

## Tests
- **Count:** 111 tests in 9 files, all passing:
  - `kit/e2ee/badge.test.tsx`: 12
  - `kit/e2ee/notices.test.tsx`: 12
  - `kit/e2ee/codes.test.tsx`: 19
  - `kit/e2ee/host.test.tsx`: 8
  - `apps/keys/keys.test.tsx`: 24
  - `apps/keys/pdf.test.ts`: 12
  - `apps/keys/sign-out.test.ts`: 3
  - `apps/profile/pages/e2ee/e2ee.test.tsx`: 16
  - `apps/admin/pages/security.test.tsx`: 5
- **What they cover:**
  - every screen and component, and the AlwaysOn flag gate;
  - the setup, approve, start-over, `fresh_sign_in` and new-kit flows against the fake lib;
  - the kit email request (body and `X-Aird-Device`);
  - the PDF, parsed: header, every xref offset, startxref, `/Length`, one A4 page, three fonts, the 24 words in order in two columns of 12, and QR rectangles equal to the QR's dark runs;
  - jsqr reading back a QR code drawn from `qrModules`;
  - the BIP-39 checksum;
  - the scanner's states;
  - the host's once-per-tab rules and the return after signing in again;
  - the sign-out order: wipe → keys → logout.
- **Checks on my files:** `tsc -p web` is clean for them, `eslint` is clean for them, and `check-ownership` passes.
- **`npm run web:check`:** it stops at its first step, on a type error in B's `web/src/lib/e2ee/spaces/spaces.test.ts:137` (a `Uint8Array<ArrayBufferLike>` passed as a `BlobPart`). So I ran the remaining steps one by one:
  - `tsc -p e2e` is clean.
  - `eslint web e2e` gives 19 errors, all in B's `lib/e2ee` (tests and `testing/`). Its 22 warnings are in other sections' tests.
  - `check-ownership` passes.
  - Full vitest: 2616 passed, 2 skipped, in 288 files. It still exits 1, because of one unhandled error in calendar's `description.test.tsx` (`cancelAnimationFrame is not defined`).

  None of these failures is in a file C owns.

## Deviations
1. **`main.tsx` has no E2EE lines.** The host is the keys section's `alwaysOn` part (`apps/keys/AlwaysOn.tsx`) instead of a lazy component in `main.tsx`. That gives the same behaviour for about 300 B less in the first load. It relies on `/api/me` reporting `e2ee: false` while off, which A added (`FEATURE_FLAGS.setdefault(E2EE, False)`). If the flag were missing, only the 0.9 KB AlwaysOn chunk would load, and it renders nothing and never loads lib/e2ee.
2. **The Profile card lives in its own folder,** `apps/profile/pages/e2ee/`. `security.tsx` only lazy-loads it, so the card's code stays out of the Profile chunk and loads only with the flag on.
3. **An extra route,** `/keys/kit` (new recovery kit). The section's route is `/keys/:page?`.
4. **All E2EE strings are in the `keys` catalog,** including the Profile card's and the Admin page's, except `admin.page.security`.
5. **The banner uses plain `<button class="btn kit-btn …">`** rather than `kit/button`, because of the chunk split described above. It looks the same and has the same hover, press and focus states.
6. **The emailed-kit code** is 10 characters from 31 symbols (about 50 bits). It's shown as two groups of five and never sent.
7. **Print fallback:** the print sheet waits for `afterprint`, and is removed after at most 60 s. That covers browsers whose `print()` returns at once.

## Requests
**To B (lib/e2ee).**

Already provided:
- `newRecoveryKit`, `keyChanges`, `acceptKeyChange` and `openKitBlob`;
- `confirmKitWord(words, index0, answer)`, with a 0-based index.

Please keep:
- `me.unlocks[].kind`, which decides the approve page's buttons;
- `me.require`, which drives the required guide;
- `PendingDevice.name/platform/created`.

Errors:
- The screens map `E2EEError` codes `wrong_secret`, `bad_kit`, `bad_code`, `passkey_cancelled`, `passkey_unsupported`, `fingerprint_mismatch`, `not_yours`, `no_unlock`, `device_unknown` and `locked`.
- `resetAccount()` should let the server's `fresh_sign_in` through, either as an `E2EEError` code or as the `EngineError` message; both are handled.
- Please fix the type error in `lib/e2ee/spaces/spaces.test.ts:137`, which stops `web:check`, and the 19 lint errors under `lib/e2ee`.

**To A (server).**
- **Kit email:** the screens read `{sentTo}`. They show `no_address`, `not_sent` and 429 in plain words.
- **Devices:** `GET /api/keys/devices` may add `place` (a rough place from the address); the card shows it when present. `approvedBy` values `self:<kind>` are shown for `setup`, `recovery`, `passphrase` and `passkey`; any other value reads as "by unlocking it there".
- **Admin people:** the list expects `lastSeen` in ms, `state` `on|off` and `devices` (active count).

**To the foundation (lib/i18n).**
- A way to load a catalog space later, for example `loadSpaces(['keys'])` that merges into the active language. Then the 9.4 KB `keys` catalog could load with the E2EE chunks instead of at every start for everyone. Without it, every person downloads the E2EE strings at start.

**To the lead.**
- `/keys/*` and the card ship with the next `web:build`, which C did not run.
- The `alwaysOn` host depends on A's flag default being live: the server must be restarted with A's `flags.py` before the web build goes out. If it isn't, `/api/me` lacks `e2ee` and the tiny AlwaysOn chunk would load for everyone (it would still do nothing).

## Risks / not proven live
- **Not run against the real server.** No real crypto, server or camera was used: every flow ran against the fake `@lib/e2ee` and the fake server.
- **Camera:** the real camera path (BarcodeDetector on Chrome/Android, jsqr on Firefox/Safari) still needs a phone check.
- **PDF output:** it checks out structurally, but hasn't been opened in Acrobat, Preview or Chrome's viewer. It uses only the standard fonts, with WinAnsi text; non-Latin names print as `?`.
- **Print on iOS Safari:** the `afterprint` behaviour needs a real check.
- **Signing in again:** "Sign in again" relies on sessionStorage surviving the Authentik sign-out and sign-in in the same tab.

## Round 3: wired to builder B's library (2026-12-20)
What changed after B finished (`docs/build-notes/e2ee-built-B.md`).

**Worker (Argon2 off the page).**
- New `web/src/apps/keys/workers/keys.worker.ts`: `import { startE2EEWorker } from '@lib/e2ee/worker'; startE2EEWorker();`.
- `apps/keys/AlwaysOn.tsx` has a new `keysWorker()`. It turns `workerUrl('keys')` from `@shell` into `() => new Worker(url, { type: 'module', name: 'keys' })`, or gives null when the build serves no keys worker.
- `kit/e2ee/host.tsx` takes a new `worker` prop and passes it to `configureE2EE({ …, worker })`. Kit may not import `@shell`, so AlwaysOn hands the worker in.
- Without a worker, B's client runs the work on the page, as it does in tests.
- The build picks it up, reasoned from `scripts/build-web.mjs` (`web:build` not run):
  - `sectionWorkers()` finds `apps/keys/workers/keys.worker.ts`. The name `keys` equals the section id, so the entry is `worker-keys`.
  - The manifest's `entries` lists it, `aird/next/shell.py` `_parse_build` turns `worker-<id>` into the page's `data-workers`, and `readBoot` gives it to `workerUrl()`.
  - It is measured against the worker budget (100 KB).
  - The worker imports only `@lib`, which the section-worker lint rule allows.
- **Measured in the scratchpad** with every entry of the build and its exact esbuild options:
  - The worker is 38.8 KB gz.
  - It reuses the comlink chunk the engine already puts in the initial bundle. The initial size moved by −4 B, which is noise: 72,324 B without the worker and 72,320 B with it, against a 72,704 B budget.

**Signed writes.**
- `apps/keys/api.ts` is deleted. The kit step now sends the email with `lib.emailKit(blob)`, which signs it, still only after `setUp()` / `resetAccount()` / `newRecoveryKit()` has resolved. `KitStep` lost its `deviceId` prop.
- `profile/pages/e2ee/api.ts`: `loadDevices(lib)` and `renameDevice(lib, id, name)` now go through `lib.keysRequest`.
  - Renaming is a PATCH, so it is signed.
  - The list GET carries `X-Aird-Device` from the library, so the server can mark this device.
- The admin calls (`/api/admin/keys/*`) are not `/api/keys/*` writes, so they stay on the engine's http.

**B's functions as built.** These match B's signatures, and tsc agrees:
- `newRecoveryKit()` gives `{words}`;
- `keyChanges()` gives `KeyChange[]`;
- `acceptKeyChange(user)`;
- `openKitBlob(blob, code)` gives `string[]`;
- `resetAccount()` rejects with `E2EEError('fresh_sign_in')`, which the start-over dialog turns into "sign in again", coming back to `/keys/approve`.
- The kit PDF's QR still holds just the 24 words. B's `unlockWithKit` finds the words in that, and in the full kit text too.

**Lazy `keys` catalog (the lead's change).** These are kept as the lead wrote them:
- the route load (`manifest.ts`);
- AlwaysOn, which waits for `loadStrings('keys')` before mounting the host;
- the Profile card (`security.tsx` `E2EEGroup`);
- the Admin page;
- `tests/setup.ts`.

**Fake (`kit/e2ee/testing.ts`).**
- It adds `emailKit`, `keysRequest`, `deviceHeaders` and `kitTextFor`.
- `keysRequest` and `emailKit` go to `fakeE2EE.http`, which `configureE2EE` sets, or a test sets with `fakeE2EE.http = engine.http`. They add `X-Aird-Device` and, on writes, `X-Aird-Device-Sig: fake-sig`, so test-engine routes still see the request.

**Tests.**
- The kit-email and rename tests now also check the signature header.
- A new AlwaysOn test checks that the worker URL reaches `configureE2EE`, and that there is no worker without a URL.
- `vitest` on `src/apps/keys src/kit/e2ee src/apps/profile src/apps/admin tests/shell tests/lib/i18n.test.ts`: 23 files, 236 tests, all pass.
- `tsc -p web` is clean (the whole project).
- eslint is clean on my files.
- check-ownership passes.


## Wave 4 (after staging)
Builder M.

**1. `/keys/setup` no longer stays open saying "already on".**
- When setup finishes, Done moves the guide's tile to Profile → Security (`AFTER_SETUP = '/profile/security'`, `navigate(…, { tile: useTile(), replace: true })`).
- If the guide is opened (or restored with the workspace) while this device is already on, it moves there at once and draws nothing.
- The "this device waits for approval" card stays for pending or locked devices.
- Files: `apps/keys/setup/SetupGuide.tsx`, `keys.test.tsx`.
- Not done: closing the tile. Sections can't close tiles, because `closeTile` isn't exported from `@shell`. If a Profile tile is already open and the guide's tile is focused, the shell's `followInTile` sends Security to that Profile tile and the guide's tile stays (showing the done card, or after a reload moving itself to Profile). **Request (shell owner):** export a `closeTile()` (or `closeThisTile`) from `@shell` so the guide can close itself.

**2. A removed device keeps nothing and says so.**
- When the server says this device was removed (`401 device_removed` on any keys call, `/me` saying the device is gone, removing this device in Profile, or sign-out that told the server it left), lib/e2ee wipes:
  - the IndexedDB `aird-e2ee` database: the device record, every space's keys including the push keys the service worker reads, pins and the on-device search index;
  - the in-memory session (AMK and device seed zeroed);
  - cached space and people keys, search keys, signing key pairs and the streams' file keys in the service worker;
  - migration and grant runs, and the heavy worker.
- It also keeps a per-tab note: `e2ee.removed`, `{user, how: 'elsewhere' | 'here', at}`, in sessionStorage `aird.next.e2ee.removed`.
- `apps/keys/AlwaysOn.tsx` opens `/keys/approve` once per removal (sessionStorage `keys.removedShown`). If a key screen is already open, it doesn't.
- There the page shows "This device was removed from your account", with what happened, "Nothing was lost", **Set this device up again** (`forgetRemoved()`, then the normal approve flow as a new device) and **Later**. No approval request is made until the person chooses.
- The note is cleared when the account opens on this device again (`onOpened`), and a note for another person in the tab is dropped. If SSO signs straight back in as a pending device, it holds none of the old keys.
- Files:
  - `lib/e2ee/account/removed.ts` (new);
  - `account/start.ts` (`forgetThisDevice(how)`);
  - `devices/approve.ts`;
  - `index.ts` (`signOutClear`, `dropKeys`, `forgetRemoved`, `e2ee.removed`);
  - `apps/keys/AlwaysOn.tsx`;
  - `approve/ApprovePage.tsx`;
  - `i18n/en.json` (`removed.*`).
- Tests:
  - `lib/e2ee/devices/devices.test.ts`, three new tests:
    - removed elsewhere wipes the database, keys and search, zeroes the AMK and seed, signs nothing more, and gives state `locked` with the note;
    - the note survives a reload and is cleared by approving again with the kit (a new device id), and `forgetRemoved` clears it;
    - another person's note is dropped.
  - Sign-out now checks the note is `here` only when the server was told, and none offline.
  - `keys.test.tsx`: the screen, both wordings, "Set this device up again" asking for approval only then, Later, and AlwaysOn opening it once per removal.
- Not done (other owners):
  - `kit/e2ee/testing.ts`'s `fakeE2EEModule` has no `e2ee.removed` or `forgetRemoved` (`keys.test.tsx` adds them in its own mock). The kit owner should add them.
  - Chat's "walked" search state (`apps/chat/e2ee/search.ts`, localStorage) isn't cleared on removal. It holds no keys.
  - Mail's opened-PGP-key cache (`apps/mail/e2ee/mykey.ts`) lasts up to 5 minutes in memory, but it is only used while `keysOn()`.

**3. Mail list rows no longer show `encrypted.asc`.**
- For PGP/MIME messages (with the e2ee flag on), the row's file chips leave out the PGP parts: the `application/pgp-encrypted` control part and the `application/octet-stream` `.asc`/`.pgp`/`.gpg` (or unnamed) payload. The row's existing "🔒 Encrypted" shows instead.
- In the reader, a message that didn't open still offers to download the encrypted payload, but no longer lists the control part.
- Files:
  - `apps/mail/e2ee/chips.ts` (new: `isPgpPart`, `withoutPgpParts`, `pgpPayload`);
  - one line in `apps/mail/list/MailRow.tsx` (`files: withoutPgpParts(email, attachmentChips(email))`, plus its import);
  - `apps/mail/e2ee/Extras.tsx`.
- Tests: `apps/mail/e2ee/chips.test.tsx` renders `MailRow` with PGP parts: no chips and "🔒 Encrypted" in both row shapes; other mail and flag off keep their chips; plus the helpers. Mail's e2ee, list and reader tests all pass (40 files, 219 tests).
- On staging (ana), the "Plum report" PGP row shows "🔒 Encrypted" and no chip.
- Not done: the row's paperclip indicator (`email.hasAttachment` in Mail's Indicators) is outside my area and still shows for PGP/MIME messages.

**Checks:**
- vitest: `src/lib/e2ee` (130 tests), `src/apps/keys` (30), `src/kit/e2ee`, `src/apps/profile/pages/e2ee`, `tests/shell`, `tests/mail-e2ee.test.ts` (166 together) and the mail files above all pass;
- eslint is clean on every changed file;
- `tsc -p web --noEmit` shows only two errors, both in `apps/polls` (not mine).
