# End-to-end encryption: production steps

Production runs straight from `/home/vis/aird`. The Python changes are already on
disk, so a restart makes them live. `npm run web:build` publishes the web app at
once, writing its files before it checks sizes. The `e2ee` flag is off by default.

## Before (all on staging, from a copy of the checkout)
- [x] `npm run web:check`, run once on a quiet machine (2026-12-20 21:10: 3,043 tests, 0 lint errors).
- [x] The whole Python suite (2026-12-20 21:21: 4,484 passed; the 2 failures from this work are fixed; `-m 'not slow'`, without `calendar/test_freebusy.py`, which needs `fastjsonschema`). Known failures that predate this work:
  - `mail/test_files.py` ×3: an old quota stand-in without `enforce` (stand-in updated 2026-12-20; they pass now);
  - `blinks/test_api.py::test_quota_is_checked`: the quota change in progress;
  - `test_next_timers.py::test_kinds_without_a_handler_wait`: pinned to 2026-12-09.
- [x] Playwright `npm run web:e2e` on a staging slot with **`e2ee` off** (slot 2, 2026-12-20 21:30): 159 passed, 10 failed, none from end-to-end encryption.
  - **Fixed here:** calendar and lists a11y (`aria-allowed-attr`). `kit/ref/input.tsx` (the references work, already live) set `aria-expanded` on `<textarea>`s; it now sets it only on comboboxes. The tests pass again.
  - **From the references work (already live; not fixed here):**
    - On phones, a tap in the middle of a file row lands on the ✦ automatic-tag chip and opens its dialog instead of the file (`files.spec` ×2, phone).
    - On phones, the last sign on the sign bar is partly covered by the bar's sticky end (axe `target-size`, `lists.spec` phone).
  - **Out-of-date test:** `meet.spec` ×2 looks for "The join link stays live for 48 hours.", which the meetings redesign (2026-12-19) reworded.
  - **Load:** `mail.spec` "cached inbox within 300 ms" took 0.5–1.8 s on the busy machine. Production's 11:08 build measured 1.6–3.5 s on the same server, so this isn't a regression.
  - **Flaky:** `calendar.spec` weekly event (phone) passed when re-run.
- [x] The staging run-through with `e2ee` on (`docs/e2ee-staging.md`): round 2 (all wave-4 items and part B pass after 4 fixes) and round 2b (quick cards, live counts, blanking after a late move, smoke check), 2026-12-20 22:00–23:10.
- [x] Final checks after the last fixes (2026-12-20 23:17): `web:check` 3,052 passed, 0 lint errors; Python 4,492 passed, 2 known failures (blinks quota, timers); throwaway build sizes all within budget (initial 71.0 of 72 KB, Mail 168.0 of 170 KB).

## Deploy
1. **Backups:** `python3 scripts/e2ee-deploy-backup.py` (`--dry-run` lists the 15 databases first). It writes to `~/backups/<date>-e2ee/`:
   - `sqlite3 .backup` of every live SQLite DB (the main `~/.local/share/aird/aird.sqlite3`, `enhanced-secure.sqlite3`, and those under `/opt/aird-home`);
   - `cp -a aird/static/app app-before`;
   - a tarball of the source tree as deployed (`aird/`, `web/`, `scripts/`; no `node_modules`);
   - `ROLLBACK.sh`, which restores `aird/static/app`. Python rolls forward; the `e2ee` flag is the off switch.
2. **Tell the Grafana monitoring session** (`local_3072bbfc-…`) before the build.
3. **Restart:** `sudo -n systemctl restart aird`. Wait for `/health`. `/api/me` must still report `e2ee: false`.
4. **Build:** `npm run web:build`. Check the size lines: the initial bundle was 72,704 B against a limit of 73,728 (72 KB, raised from 71 KB for the E2EE loaders; see `web/budgets.json`). The build writes its files before it checks, so a size failure still publishes.
5. **Fingerprint:** `node scripts/verify-build.mjs https://example.net`. Record the fingerprint and the time in `docs/e2ee-releases.md`. Source maps sit behind sign-in on example.net; the checker skips and counts them (they never run).
6. **Watch:** `sudo journalctl -u aird -f` for 15 minutes. No new 5xx.

## Turning it on (the user's call)
- **The rollout list.** Server config `e2ee_preview` = `{"people": ["<name>", …]}`: while it names people, only they (and anyone already on) see end-to-end encryption in `/api/me`. With the list missing or empty, everyone sees it. Set it with `aird.db.config.save_json_server_config(conn, "e2ee_preview", {...})`.
- **Order:**
  1. set the list to the user's own account;
  2. turn the `e2ee` flag on;
  3. the user tries it signed in;
  4. empty the list, so everyone sees it (opt-in).
- **The admin "Require end-to-end encryption" switch** stays off until the updated Android app ships.

## Edge (needs the user's OK)
- **Guest links to Encrypted storage without sign-in.** In `/opt/edge/caddy/Caddyfile`, the `aird_guest_booking` matcher on example.net gets `/v/*` and `/api/public/vault/*`:
  `path /book/* /api/book/* /static/app/* /static/fonts/* /v/* /api/public/vault/*`
  - Test it first in a throwaway `caddy:2.10.2 --network none`.
  - Then `sudo docker restart edge-caddy-1` (about a 2 s blip).
  - Back up the old Caddyfile first and add `ROLLBACK-edge.sh`.
- **A removed device's browser is signed straight back in by SSO.** Its keys are wiped on the device, and it comes back as a new device waiting for approval. Making it sign in again (Authentik `prompt=login` for that browser) is a separate choice.

## After
- Old backups in `~/backups/*` hold readable data from before. List them for the user, and delete them only with the user's go-ahead.

## Done: 2026-12-21 (the user's go-ahead, "Yes, with edge change")
- 04:22 **Backups:** `~/backups/2026-12-21-0422-e2ee` (15 databases, all `quick_check` ok; `app-before`; `source.tar.gz`; `ROLLBACK.sh`).
- 04:23 **Grafana session told**; **Aird restarted** at 04:23:29, `/health` 200 after 2 s, no errors. The flag was stored off and the `e2e_*` tables were created at start.
- 04:24 **Web build** `b7e8e66888cf` published (initial 71.0 of 72 KB). **Fingerprint** `8dd907e7…c421`: 464 public files match; 456 source maps are behind sign-in, so `verify-build.mjs` now skips and counts them (`docs/e2ee-releases.md`).
- 04:26 **Edge:** `/v/*` and `/api/public/vault/*` were added to the `aird_guest_booking` matcher.
  - The file was written in place (single-file bind mount, same inode), after `caddy adapt` and `validate` passed in a throwaway `caddy:2.10.2 --network none`. The compiled config differs only by those two paths.
  - `edge-caddy-1` was restarted. Backups: `…/edge/Caddyfile.before`, `Caddyfile.after`, `ROLLBACK-edge.sh`.
  - After the restart, the guest page answers without sign-in ("This link doesn't work" for an unknown id). `.map` files, `/api/me`, `/api/keys/*`, `/files/`, `/api/book/my` and `/v/../` tricks still go to sign-in.
- 04:28 **Turned on for `test` only:** server config `e2ee_preview` = `{"people": ["test"]}`, then `feature_flags.e2ee = 1` (written to the database; every worker picks it up within 5 s, as with an admin save).
  - `/api/me` shows it to `test` only.
  - The live server answers `not_found` (not `disabled`) on the guest vault API.
- **Next (the user's call):** `test` tries it signed in; then empty `e2ee_preview` so everyone can opt in. **Require** stays off.
- **Turning it off again:** set `feature_flags.e2ee = 0` (Admin → Features). Anyone who already turned it on keeps their keys; their encrypted items wait until it's back on.

## Done: 2026-12-21, admin recovery for managed accounts (setting off)
- **Checks before:**
  - `web:check`: 3,101 passed, 0 lint errors.
  - `tests/next/keys`: 214 passed.
  - Staging slot 1 run-through with the setting on: 9 of 10 steps pass in a real browser, step 4 covered by unit tests. Fixes: the Recover box's wording, and Back/Cancel from `/keys/admin-key` in the tiled layout.
- **17:32 Backups:** `~/backups/2026-12-21-1732-e2ee` (15 databases, `app-before`, `source.tar.gz`, `ROLLBACK.sh`).
- **17:33:01 Aird restarted.** Only the admin-recovery Python had changed since 04:23. `/health` 200 after 3 s. Table `e2e_admin_keys` created. The live process has no `AIRD_E2EE_ADMIN_RECOVERY`, so the Admin routes answer 404 and nobody is managed.
- **17:34 Web build** `38f1bb2b2c71` (initial 71.0 of 72 KB). Fingerprint `7cd34305…4231`, every public file matches. No errors or 5xx in the journal after the restart.
- **Turning it on (the operator's call):**
  1. Add `Environment=AIRD_E2EE_ADMIN_RECOVERY=1` in a systemd drop-in for `aird` and restart.
  2. An admin with encryption on makes the kit in Admin → Security → Admin recovery.
  3. Mark the managed accounts.
- **Turning it off:** remove the variable and restart. Locks are kept until `python -m aird.next.keys.adminrecovery sweep --yes` (dry run without `--yes`).
