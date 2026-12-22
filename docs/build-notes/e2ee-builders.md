# End-to-end encryption: who builds what, and what they actually built

Read with `docs/e2ee-plan.md` (the product), `docs/e2ee-format.md` (the bytes) and `docs/e2ee-api.md` (the contract). Each builder adds a section below saying what it built and anything that differs from `e2ee-api.md`. Where the two differ, this file is right.

## Rules for every builder
- **Where you work.** You work in `/home/vis/aird`, the **live production checkout** on branch `main`. It has hundreds of other people's uncommitted changes.
- **Git and the live server:**
  - Never run `git stash`, `checkout`, `reset`, `restore`, `clean` or `commit`.
  - Never run `npm run web:build`: it publishes to production at once.
  - Never restart `aird` and never run `./stop.sh`.
- **Your files only.** Only edit the files you own (below). If you need a change in someone else's file, write it under "Requests" in your section and work around it.
- **The `e2ee` flag.** Everything goes behind it (`aird/next/flags.py`, off by default). With the flag off, nothing anyone sees may change.
- **Tests:**
  - Python: `.venv/bin/python -m pytest tests/next/keys -q` (or your own folder).
  - Web: `npx vitest run --config web/vitest.config.mjs <your paths>`, `npx tsc -p web --noEmit`, and `npx eslint <your files>`.
  - Run the full `npm run web:check` once at the end (about 5 minutes). A failure in a file you don't own isn't yours; say so.
- **Secrets.** Don't read `/opt/edge/.env`, `credentials.txt`, TLS keys, `mail.env` values, `deploy/*/secrets.env` or `.aird/secrets`, and never print secrets.
- **No real people.** Don't email or notify real people; tests use fakes.
- **Code style.** Follow the house style you see around you:
  - small modules;
  - docstrings that say what and why;
  - `t()` strings in the section's `i18n/en.json`;
  - kit components, signals, and visible hover, press and focus states on everything.
  - Words in the UI are short and plain, for non-technical people.

## Waves
**Wave 1 (in parallel).**
- **A, server.** Owns `aird/next/keys/**`, `tests/next/keys/**`, and the `E2EE` constant in `aird/next/flags.py`. Builds everything in `e2ee-api.md` §1, including the vault and vault-share routes, but not the file-path guard, which is F's.
- **B, web crypto library.** Owns `web/src/lib/e2ee/**`. Builds `e2ee-api.md` §2: primitives, account, devices, spaces, files, search, the grants worker, and test vectors. It does not touch the service worker, which is F's (streams) and G's (push).
- **C, key screens.** Owns `web/src/apps/keys/**` and `web/src/kit/e2ee/**`. Also, for this change only:
  - the E2EE card in `web/src/apps/profile/pages/security.tsx`;
  - an Admin → Security page under `web/src/apps/admin/`;
  - the two hook lines in `web/src/shell/` (start after sign-in; clear on sign-out).
  It builds `e2ee-api.md` §3 against B's API in §2, using fakes until B lands.

**Wave 2** starts once wave 1 is in and checked. Each builder reads the wave-1 sections below first.
- **D, chat.** Owns `aird/plugins/chat/**`, `web/src/apps/chat/**` (except Blinks files), `web/src/lib/legacy/chat/**`, `aird/static/js/chat-e2e.js`, `aird/static/js/chat-secret.js` and `aird/static/js/chat-key-backup.js`.
- **E, lists and polls.** Owns `aird/next/lists/**`, `aird/next/polls/**`, `aird/plugins/collab/{lists_db,polls_db,list_sync,list_activity,reminders}.py`, `web/src/apps/lists/**`, `web/src/apps/polls/**` and `web/src/apps/search/**`.
- **F, Encrypted storage.** Owns `aird/core/user_storage.py` (the vault prefix), the vault guard calls in `aird/handlers/*` and `aird/next/files/**`, `web/src/apps/files/**` (the 🔒 Encrypted storage area), `web/src/public/vault/**`, and the streams part of `aird/static/js/sw.js`.
- **G, the rest.**
  - Owns `aird/next/notifications/**`, `aird/next/refs/**`, `aird/next/tags/**`, `aird/next/blinks/**`, `aird/plugins/meet/**` and `aird/plugins/collab/meet_db.py`.
  - Owns `web/src/apps/{notifications,refs,tags,blinks,meet}/**`, `web/src/kit/ref/**` and the push part of `sw.js`.
  - Blinks are coordinated with the "Grafana monitoring setup" session, which was editing them.
- **H, calls.** Owns `aird/plugins/calls/**` and the LiveKit setup in `web/src/apps/meet/**` and `apps/chat/ui/call*`, coordinating with G and D.
- **I, mail switch.** Owns `aird/next/mail/**` (the switch only), `aird/mail/stalwart.py` (the at-rest setting), and the reader and compose pieces in `web/src/apps/mail/**`.
- **J, Android brief.** Owns `docs/e2ee-android.md`.

**Wave 3 (the lead):** integration, CSP review, staging run-through, deploy.

---

## What was built
(Each builder adds its section here.)

Wave 1 is done: `docs/build-notes/e2ee-built-A.md` (server), `docs/build-notes/e2ee-built-B.md` (library) and `docs/build-notes/e2ee-built-C.md` (screens). Read all three before wave 2. The lead added:
- `web/src/lib/e2ee/migrate.ts`, the migration runner;
- lazy string catalogs (`loadStrings` in `web/src/lib/i18n`; `keys` is lazy);
- engine 401 handling for `bad_device_sig` and `device_removed` (now `forbidden`, with `EngineError.reason` holding the server's own `error` code).

## Wave 2: where the builders' work meets (fixed; don't change without the lead)
1. **Migrations.**
   - Each section writes `web/src/apps/<id>/e2ee/migrate.ts`, whose default export is a `Migration` (`@lib/e2ee`).
   - It adds **one line** to `SECTIONS` in `web/src/lib/e2ee/migrate.ts`, for example `lists: () => import('../../apps/lists/e2ee/migrate'),`. Re-read the file just before that edit, because others add lines too.
   - Move only what the person owns, or shares in a space that is now end-to-end. Batches of 50; resumable; safe to run again.
2. **Sealed notifications (G, which does this FIRST and announces it in `docs/build-notes/e2ee-built-G.md`):**
   - `aird.next.notifications.store.put(...)` and `put_new(...)` take `sealed: dict | None = None`, a sealed push (format §8, checked with `keys.sealed_push`).
   - It is stored in a new column `sealed_json`, and the Web Push payload gets `"e2e": sealed`, with `title`/`body` kept as the general fallback.
   - D and E pass `sealed=` for end-to-end items, with fallback words such as "New message from Asha" or "A list reminder is due".
   - Code that calls `aird.notifications.engine` directly (chat pushes) adds `"e2e": sealed` to its own payload.
3. **Service worker.** `aird/static/js/sw.js` is shared, so keep its edits minimal and re-read it before each one.
   - G writes `aird/static/js/sw-e2ee-push.js` (opening sealed push text).
   - F writes `aird/static/js/sw-e2ee-stream.js` (the `/__e2ee/` streams).
   - Each adds one `importScripts(...)` line and one call into `sw.js`.
   - Check how `sw.js` is served (`aird/handlers/pwa_handlers.py`, `aird/assets.py`) so the imported files are served without hashed names and with the right cache headers.
4. **Search.**
   - Each section feeds `search.put/remove` from `@lib/e2ee` for its end-to-end items, with `kind` set to the section id and `url` set to where the item opens.
   - E owns `web/src/apps/search/**` and merges `search.query` results with the server's results there.
   - The server's own search skips sealed values.
5. **Space kinds and membership.** Each server section calls `keys.register_space_kind(...)` from its package's `ensure_schema` (or import), and `keys.members_changed(conn, space)` wherever it changes membership. Public items return `public=True`.
6. **What the browser sends instead of what the server used to work out.** For writes with sealed text:
   - `mentions:[usernames]`, `refs:[tokens]` and `tags:[ids]`.
   - The server records uses, mentions and tags from those lists, and never parses sealed text.
   - G changes `aird/next/refs` so that:
     - titles may be sealed strings (stored as given; chips and peeks open them with the place's space);
     - `mint()` makes a random name when the title is sealed;
     - `plain_text()` gives the fallback words for sealed values;
     - `mentions.on_text` takes explicit `mentions` lists.
7. **Chat cards** (lists and polls posted in chat, `aird/plugins/collab/chat_cards.py`, owned by D):
   - In an end-to-end chat, the card's title and snapshot go inside the sealed message (format §6.2 `card`), not in the server's card row.
   - The live `{done,total}` counts may stay plain.
8. **Legacy chat key.** D registers `setLegacyKeySource('chat', …)`.
9. **Old Android app** (User-Agent `AirdAndroid` without `e2ee/1`): end-to-end items get `"e2e":"required-app-update"`.
10. **Kit components.** Use C's `@kit/e2ee`: `E2EEBadge` beside titles of end-to-end spaces, `LockedNotice` where keys are missing, and `e2eeErrorText` for errors.
11. **Everything is behind the `e2ee` flag.** With it off, every section behaves exactly as before, and its tests show that.

**Formatting rule (added 2026-12-20):** never run `npx prettier --write`, or any other formatter, on a whole file. The repo has no prettier config, so it rewrites every line in the default style and buries everyone's uncommitted changes. Format only the lines you change, by hand.

**Migrations, changed in wave 3:** a section no longer adds a line to `SECTIONS` in `lib/e2ee/migrate.ts`. Its manifest names the migration instead: `e2eeMigrate: () => import('./e2ee/migrate')`. The types are in `contracts/e2ee-migrate.ts`, and the shell registers them.
