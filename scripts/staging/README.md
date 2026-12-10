# Staging kit

A private, all-fake copy of Aird for one checkout: Aird from that checkout, behind
an edge that works like the live one (Caddy plus Authentik `forward_auth`), with
seeded people, mail, calendars, contacts, lists, chats and files. Each worktree
gets its own ports, so several can run at once. Nothing reaches production, and
no mail leaves the server.

```bash
scripts/staging/up.sh
```

That starts the kit for the checkout the script lives in and prints its URL. To
start it for another worktree:

```bash
scripts/staging/up.sh /path/to/other-worktree
```

Sign in as a seeded person by opening
`http://127.0.0.1:<edge>/__staging/login?user=ana&rd=/files/`.

## What `up.sh` does

1. **Shared Stalwart.** Starts the staging Stalwart (`stalwart-up.sh`,
   container `aird-staging-stalwart`, shared by all worktrees). It makes sure Aird's
   admin API key exists, routes outbound mail nowhere, and creates this checkout's
   mail domain `s<slot>.staging.test`. All of this runs under a lock, because
   checkouts share the server.
2. **Frontend bundles.** Builds the checkout's generated bundles
   (`aird-core.js`, `core/shim.js`, `share/app.js`) with `scripts/build_frontend.py`.
   These are git-ignored, so a fresh worktree has none.
   - It needs `node_modules`. When they are missing, `up` stops and prints
     `nice -n 10 npm ci --ignore-scripts --prefer-offline`.
   - `share/app.js` cannot be built on `main` today: `create-users.js:71` redeclares
     `label`. That only breaks `/share`, so `up` just warns about it.
3. **Aird from the checkout.**
   - It runs `~/aird/.venv/bin/python -m aird` with that venv read-only.
     The working directory and `PYTHONPATH` are the checkout, so the checkout's code wins.
   - Settings: `-mu`, 4 workers, `AIRD_STAGING=1` and `AIRD_BIND_ADDRESS=127.0.0.1`.
   - The launcher, `aird_launch.py`, refuses a checkout whose Aird ignores
     `AIRD_BIND_ADDRESS`, because it would listen on every interface. That covers
     `main` today and branches cut before aird-next `60e5053`: merge aird-next first.
   - The launcher and the seed also refuse to start unless `AIRD_MAIL_ENV` names
     the kit's own `mail.env`, and the seed unless `aird` comes from the checkout.
     Without that, Aird's mail settings fall back to the server's
     `/opt/aird-home/mail.env`: production's, with the live Stalwart admin token.
     Aird stops that fallback in staging since aird-next `9c104a4`; the kit does
     not rely on it.
   - It has its own HOME, data and root under the state folder.
   - Klipy and Brevo keys are blank. So is LiveKit, which makes calls answer 503,
     unless `up.sh` ran with `AIRD_STAGING_FAKE_LIVEKIT=1` (see **Calls** below).
   - The launcher logs every try Aird makes to reach past loopback (see
     [No outbound mail or connections](#no-outbound-mail-or-connections)).
   - A running Aird is restarted when its launcher or environment changed, such
     as another LiveKit choice.
4. **Fake Authentik outpost** on edge+2. It signs in any seeded person and
   refuses `eve`, who is not in the `aird` group. Like the live provider's
   "Unauthenticated Paths", it lets anyone through on public paths, with no
   identity headers, so Aird sees a guest. The list is `UNAUTHENTICATED_PATHS` in
   `kit.py`: today's public routes, plus booking's guest pages (`^/book/`) and
   public API (`^/api/book/`). Booking's owner API, `/api/book/my/`, still needs
   sign-in.
5. **Edge.** A Caddy container named `aird-staging-caddy-<checkout>`, in host
   network mode, bound to loopback. It mirrors the live edge:
   - `forward_auth` to the fake outpost on every Aird route;
   - `X-authentik-*` headers a client sends are dropped;
   - the shared secret is added on the way to Aird;
   - the WebSocket paths skip `forward_auth`.

   It listens on two ports: plain HTTP on the edge port, and TLS with HTTP/2 on edge+3.
6. **Seed.** On the first `up` only, or with `--seed` or `--reset`, it seeds the
   checkout. The seed is idempotent and creates mailboxes the Aird way.

## Commands

All of them take an optional checkout path (default: this checkout).

| Command | What it does |
| --- | --- |
| `up.sh [<checkout>]` | Start or refresh everything; seed on the first run. |
| `up.sh … --seed` | Run the seed again (idempotent). |
| `up.sh … --reset` | Wipe this checkout's Aird data and its mail accounts, then seed from scratch. Takes about 7 s. |
| `up.sh … --no-seed` | Start without seeding. |
| `down.sh [<checkout>]` | Stop Aird, the fake outpost and the edge. Data stays. |
| `down.sh … --purge` | Also delete the state folder, the mail accounts, the domain and the slot. |
| `seed.sh [<checkout>] [--reset]` | Seed a running kit. With `--reset`, it stops Aird, wipes its data and mail accounts, starts it again and seeds. |
| `kit.sh status [<checkout>]` | Show what is running, as JSON. |
| `kit.sh info [<checkout>]` | Show ports, people, URLs and the LiveKit choice (`"livekit": "fake"` or `"off"`), as JSON. This is the same as `info.json`, with no secrets. |
| `kit.sh prove-no-outbound` | Send test mail and show it cannot leave, then show Aird reached nothing past loopback (see below). |
| `kit.sh record-jmap-fixtures <checkout> [--out DIR]` | Record `web/tests/fixtures/jmap/` (see below). |
| `stalwart-up.sh [--recreate]` | Start the shared Stalwart. `--recreate` rebuilds the container with this script's ports and keeps the data. It causes a 10 s outage for every worktree, so coordinate first. |
| `stalwart-down.sh [--purge]` | Stop the shared Stalwart. **`--purge` deletes everyone's staging mail;** ask before using it. |

Run them under `nice -n 10 ionice -c3`. The server also runs production.

**Feature flags.** The seed turns on what production has on (`PRODUCTION_LIKE_FLAGS` in
`seed.py`), the new web app and its sections included. Set
`AIRD_STAGING_FLAGS="booking=0,other=1"` on `up.sh --seed` or on `seed.sh` to change
that: the seed writes the flags into the checkout's Aird database on top of the
defaults, and the variable is also passed to Aird's environment. A plain `up.sh`
after the first seed keeps whatever flags the database already has. With booking
off, booking answers 404 `{"error":"disabled"}`.

**Calls.** `AIRD_STAGING_FAKE_LIVEKIT=1 scripts/staging/up.sh` gives Aird a fake
LiveKit, so chat calls ring and their `call_*` signals flow:

- Aird signs call tokens itself, with key `staging` and the fixed dummy secret
  `FAKE_LIVEKIT_API_SECRET` in `kit.py` (staging only, not a secret). It never
  contacts LiveKit.
- The LiveKit URL is the slot's dead-end port, `ws://127.0.0.1:<edge+9>`. A
  browser that tries to join is refused there, so no media flows.
- The choice lasts until the next `up.sh`, which restarts Aird when it changes.
  `seed.sh --reset` keeps it.
- Meet's join then gets a token too, instead of 503 "LiveKit not configured".
- With calls on, Aird's CSP lets pages fetch Krisp's noise-filter models from
  `https://integrations.livekit.io`. The kit cannot stop a browser from going
  there; a spec that starts calls can block it with `page.route`.

## Ports

Slot *n* owns the ten ports from 28600+10n. The checkout `~/aird-next` gets slot 0
(28600, Playwright's default). Other checkouts get the next free slot, which is
recorded in `~/.cache/aird-next/staging/slots.json` and kept until `down.sh --purge`.

| Port | Use |
| --- | --- |
| edge (28600+10n) | Plain HTTP edge: the kit's `base_url`. |
| edge+1 | Aird itself. Use the edge instead; Aird trusts the edge's headers. |
| edge+2 | Fake Authentik outpost. |
| edge+3 | TLS edge with HTTP/2 (`base_url_tls`). It uses Caddy's internal CA, made fresh with each container, so clients must skip the certificate check. |
| edge+7 | DevTools port of the speed bench while it runs. |
| edge+8 | Caddy's pinned default HTTP port. Nothing listens on it; it is pinned so Caddy can never fall back to :80 or :443 next to the live edge. |
| edge+9 | Dead end. Nothing listens; Aird's invite relay and the fake LiveKit point here. |

The shared Stalwart answers on `127.0.0.1`:

| Port | Use |
| --- | --- |
| 28080 | HTTP: JMAP and admin. |
| 28025 | SMTP (port 25, inbound only; it refuses to relay). |
| 28465 | Submissions. Only published after `stalwart-up.sh --recreate`. |
| 28993 | IMAPS. |

The running container may still publish 28143 and 28587 from an older script.

## People and data

- **People.** These are Aird users with real staging mailboxes:
  - `ana` (Ana Alvarez)
  - `ben` (Ben Brooks)
  - `cleo` (Cleo Chen)
  - `adam` (Adam Admin, the admin)

  Their addresses are `<name>@s<slot>.staging.test`. `team@…` is a shared mailbox.
- **Outsider.** `eve` can sign in to the fake Authentik but is not in the `aird` group, so the edge refuses her. On public paths she is a guest.
- **Mail.**
  - a Q3 planning thread with PDF and Word attachments;
  - an invitation with RSVP;
  - newsletters with `List-Id` and `List-Unsubscribe(-Post)`;
  - an invoice from an unverified outside sender, delivered over SMTP on 28025, which lands in Junk.
- **Everything else.**
  - repeating calendar events;
  - contacts;
  - lists: ana's Groceries, Lisbon trip (shared with ben) and Reading list (public), and ben's Q3 tasks (shared with ana and cleo);
  - chats: DMs ana–ben and ana–cleo, the group "Q3 planning", and adam's pending request to ana;
  - files: ana's `Documents/` (a PDF, a Word file, Markdown), `Photos/` and `todo.txt`, plus a few files for ben and cleo.

`kit.sh info` lists the exact names.

## Signing in, and tests

- `GET /__staging/login?user=<name>&rd=<path>` signs in as a seeded person. It sets
  the outpost cookie and redirects; Aird then makes its own session through SSO.
- `GET /__staging/logout` signs out of the fake Authentik.

Playwright helpers live in `e2e/staging/`:

- **`kit.ts`:** this checkout's kit. `kitInfo()` returns ports, people and URLs,
  and `stagingBaseURL()` returns the base URL (`AIRD_E2E_BASE_URL` wins).
- **`auth.ts`:** `signIn(page, 'ana', '/files/')`, `signInRequest`, `signOut` and `xsrfToken`.
- **`reseed.ts`:** `reseed({ reset })` runs `seed.sh` for this checkout.
- **`smoke.spec.ts`:** checks that `/files/` and `/chat` load, mail can be read
  through Aird (when the gateway flag is on), forged identity headers are
  ignored, outsiders are refused, guests reach booking's pages and public
  API but not its owner API, and calls are on only with the fake LiveKit.

```bash
nice -n 10 ionice -c3 npx playwright test -c e2e/playwright.config.ts staging/smoke.spec.ts
```

The shared config (`e2e/playwright.config.ts`) runs against this checkout's kit:
its `baseURL` is `stagingBaseURL()`, and `AIRD_E2E_BASE_URL` overrides it. One
Playwright run at a time: the global setup holds a lock.

**Use full Chromium (`channel: 'chromium'`), not Playwright's default headless shell.**
The shared config does. The shell stops a page's service worker about 100 ms
after each start. The fetches the worker was handling then fail with
`net::ERR_FAILED`, and today's `/chat` list stays empty in about 5 of 6 loads.
Full Chromium keeps the worker for 30 s idle, like Chrome.

**On the TLS edge,** launch Chromium with `--ignore-certificate-errors`. Without
that switch Chrome will not register a service worker over an unverified
certificate; `ignoreHTTPSErrors` alone is not enough.

## Credentials

Nothing here prints a secret. They live in files with mode 600:

- `~/.config/aird-next/staging/admin.env`: the staging Stalwart's recovery admin.
- `~/.config/aird-next/staging/aird-api.env`: the Stalwart API key that staging
  Airds use. The kit makes it once.
- `~/.cache/aird-next/staging/<checkout>/` (the state folder):
  - `secrets.env`: `AIRD_AUTHENTIK_SECRET`, `FAKE_AUTH_COOKIE_KEY` and `AIRD_MAIL_SECRET`.
  - `mail.env`: the `AIRD_MAIL_ENV` for this Aird. It holds `AIRD_STALWART_URL` and `AIRD_STALWART_TOKEN`, plus the mail domain and hosts for `s<slot>.staging.test`.
  - `users.json`: each seeded person's name, address, groups, role and mailbox password.
  - `fakeauth.json`, `caddy.env`: the fake outpost's cookie key, and the shared secret for the edge.
  - `info.json`: no secrets.

The production Stalwart's token (`/opt/aird-home/mail.env`) is never used. Only
Aird and the seed run Aird's code, and both refuse to start without the kit's own
`AIRD_MAIL_ENV` (see step 3 of [What `up.sh` does](#what-upsh-does)).

## No outbound mail or connections

Mail can't leave the server, for these reasons:

- **Stalwart.** Its outbound route sends every non-local recipient to a relay
  named `nowhere` at `127.0.0.1:9`. Nothing listens there, so delivery only queues
  and fails.
- **Aird.** Its invite relay points at the slot's dead-end port, its SMTP settings
  are unset, and the Brevo key is blank. LiveKit is blank, or fake at the dead end.

**Aird's own connections are logged.** The launcher (`aird_launch.py`) adds a
Python audit hook to Aird:

- It sees every socket connect, send-to and name lookup that Aird's Python code
  makes, in every worker, whichever library makes it.
- Those that reach past loopback go to `<state>/run/outbound.log`, one JSON line
  each, with the Aird file and line that asked. Names in `/etc/hosts` count as local.
- The log starts empty with each Aird start. Programs that Aird starts are not seen.

To check all of it, run `kit.sh prove-no-outbound`.

- **Mail.** It sends probes through JMAP (`EmailSubmission`) and through submission
  when 28465 is published. It also tries to relay through port 25. This part passes
  only if each probe fails with `connection refused` at `127.0.0.1` and the
  port-25 relay is refused. It cleans up its probes afterwards.
- **Aird.** With the fake LiveKit, it first places a call through the edge: ana
  calls ben in their chat and ben declines, which leaves no missed-call note.
  Aird must send ana's browser to the dead end and sign the token with the dummy
  key. This part passes only if Aird's outbound log is empty.
- **Last result:** proven. The JMAP probes failed with `Connection refused`, port
  25 answered `550 5.7.1 Relay not allowed`, and Aird logged nothing past loopback,
  a call included.

## JMAP fixtures

`web/tests/fixtures/jmap/` holds recorded traffic of the mail gateway (see its
`README.md`). To record it again, use a checkout that has `aird/next/mail`:

```bash
scripts/staging/up.sh <it> --seed
scripts/staging/kit.sh record-jmap-fixtures <it>
```

Tokens and cookies are scrubbed, and ids are replaced by stable names. A
re-record changes only `recordedAt`.

## Speed baseline

`e2e/staging/baseline.json` holds today's UI on a phone profile: first load and
section switch for `/files/`, `/chat` and `/lists`, with JS and CSS sizes. The
method is in the file. Results for `main` at `714a43c`, measured 2026-12-09:

| Section | First load: content on screen | First load: FCP | Switch: content on screen | JS on first load | CSS on first load |
| --- | --- | --- | --- | --- | --- |
| `/files/` | 2.75 s | 2.50 s | 1.10 s | 154 KB, 61 requests | 52 KB |
| `/chat` | 7.04 s | 2.92 s | 2.14 s | 214 KB, 44 requests | 74 KB |
| `/lists` | 5.88 s | 2.38 s | 1.74 s | 121 KB, 40 requests | 62 KB |

How to read the table:

- **Conditions.** Each figure is the median of 5 runs on a Pixel 7 profile with 4× CPU
  slowdown and Slow 4G, over HTTP/2.
- **Columns.**
  - "Content on screen" counts from navigation start until ana's seeded content is visible.
  - Sizes are gzip as sent, headers included, with KB = 1024 bytes.
- **Switches** downloaded no JS or CSS: Chrome's memory cache served all of it.

To measure again, use a clean worktree of `main`. **The kit refuses `main` at
`714a43c`:** that Aird ignores `AIRD_BIND_ADDRESS` and would listen on every
interface. So these steps work again once `main` has it (aird-next `60e5053`):

```bash
git -C /home/vis/aird-next worktree add --detach /home/vis/aird-next-baseline main
mkdir -p /home/vis/aird-next-baseline/node_modules
cp -a node_modules/esbuild node_modules/@esbuild /home/vis/aird-next-baseline/node_modules/
scripts/staging/up.sh /home/vis/aird-next-baseline
AIRD_BASELINE_CHECKOUT=/home/vis/aird-next-baseline nice -n 10 ionice -c3 npx playwright test -c e2e/staging/baseline.config.ts
```

Only esbuild is copied, because `npm ci` fails on `main` today: its
`package.json` and lockfile are out of sync.

## Known differences from production

- **Protocol.** Production's TLS ends at Cloudflare, so Aird always sees
  `X-Forwarded-Proto: https`. Here it is whatever the browser used.
- **Compression.** gzip stands in for Cloudflare's compression.
- **Not staged.** `/livekit` and `/webmail` (Bulwark) answer 404. Calls answer
  503 unless LiveKit is fake, and even then nobody can join.
- **Fake outpost.** It has no Authentik flows, MFA or enrollment. It signs in seeded people only.
- **Unauthenticated paths.** The kit's list comes from the repo and the booking
  plan, not from the live provider, which was never read.
- **Shared Stalwart.** Other sessions use the same Stalwart. The mail-server
  session owns `mailserver.test`; never wipe the shared Stalwart without asking.

## Logs and cleanup

- **Logs.**
  - `<state>/run/aird.log` and `<state>/run/fakeauth.log`;
  - `<state>/run/outbound.log`: Aird's tries to reach past loopback (empty is good);
  - `sudo -n docker logs aird-staging-caddy-<checkout>`.
- **Clean up a worktree:** run `down.sh <checkout> --purge`, then `git worktree remove <checkout>`.
- **Docker.** Only `sudo -n docker`, and only on containers named `aird-staging-*`.

## Findings from building the kit

Notes for the foundation session. None of these files belong to the staging kit.

### Open

1. **Guest paths on the live edge, at go-live.** The live Authentik provider's
   "Unauthenticated Paths" need booking's two lines from `UNAUTHENTICATED_PATHS`
   in `kit.py`:

   ```text
   ^/book/
   ^/api/book/(?:$|[^m]|m(?:$|[^y])|my(?:$|[^/]))
   ```

   - **Why the second line looks like that.** Authentik matches Go regexps, which
     have no lookahead, against the percent-decoded path. So the line spells out
     every continuation of `/api/book/` except `my/`.
   - **Check `/static/` there.** Booking's guest page loads its scripts and styles
     from `/static/app/`. The kit's own list lets `^/static/` through (its edge
     comes from `Caddyfile.in`), but nobody has read the live provider's list. If
     `/static/` is not on it, guests get the page without its scripts and styles.
   - **Aird stays the guard.** The edge only decides whom it sends to sign-in.
     What these lines let through reaches Aird with no identity, so Aird must
     keep refusing guests on `/api/book/my/*` itself, as it does today.
2. **The bulk TCP port ignores `AIRD_BIND_ADDRESS`.** With `AIRD_BULK_PORT` set,
   `aird/core/bulk/tcp_server.py` listens on every interface. The kit never sets it.
3. **Frontend build on `main`.** `share/app.js` cannot be built
   (`create-users.js:71` redeclares `label`, since `837f8d5`), so production still
   serves one built on 2026-10-14. `npm ci` fails because `package.json` and the
   lockfile are out of sync. Both are fixed on `fix-share-bundle` (`0dd4074`),
   which waits for the user.
4. **Generated bundles in worktrees.** `aird-core.js`, `core/shim.js` and
   `share/app.js` are git-ignored build outputs, so a fresh worktree has none.
   Without `aird-core.js`, today's pages half-load: chat's
   `createReconnectingSocket` is undefined. `up.sh` builds them. Anything else
   that serves a worktree needs to do the same.
5. **`.gitignore` drops every `*.pdf`, `*.bin` and `*.md`,** except `README.md` and a
   few folders. So the JMAP download fixture keeps its body inline as base64, and
   these notes live in this README.
6. **Reseed (optional).** The global setup could call `reseed()` from
   `e2e/staging/reseed.ts`.

### Done on aird-next

- Playwright takes `baseURL` from `stagingBaseURL()` and runs full Chromium
  (`60e5053`, `417ed4c`).
- Aird reads `AIRD_BIND_ADDRESS` (`60e5053`). The kit sets it and has dropped its bind patch.
- Aird prepares the database before its workers fork (`60e5053`). The kit has
  dropped its own pre-init; two fresh starts on aird-next logged no race.
- The JMAP client waits out Stalwart's `maxConcurrentRequests` error (`af40644`).
- Aird's mail settings read the server's `mail.env` only in a production install
  (`9c104a4`). The kit also refuses to start Aird or the seed without its own
  `AIRD_MAIL_ENV`.

### Facts other sessions should know

- **Outbound mail.** The shared staging Stalwart now routes every non-local
  recipient to a relay named `nowhere` at `127.0.0.1:9`. That covers every domain
  on it, including the mail-server session's `mailserver.test`. Mail between local
  accounts still works. `kit.sh prove-no-outbound` shows that nothing leaves.
- **Submission port.** 28465 (submissions) is not published until someone runs
  `scripts/staging/stalwart-up.sh --recreate`. That causes a 10-second outage for
  every worktree, so it needs a time everyone agrees on. The container still
  publishes 28143 and 28587 from an older setup.
- **The JMAP fixtures** in `web/tests/fixtures/jmap/` were recorded through the
  gateway on `next/mail-server` at `4da33b3`. They include:
  - the gateway's own 429, with `Retry-After`;
  - Stalwart's `maxConcurrentRequests` error, which the gateway passes through
    unchanged as HTTP 400 with no `Retry-After` (the JMAP client waits it out since `af40644`);
  - `cannotCalculateChanges`, which needs a state from the future, `szzzzzzz`.
    A malformed state gives `invalidArguments` instead.
  - Stalwart also ignores unknown properties in `Email/get` instead of failing.
- **The service worker and switches.** Today's service worker fetches hashed
  scripts and styles with `cache: 'reload'`. In the baseline runs, section
  switches still got every script and stylesheet from Chrome's memory cache, so
  they never reached the worker. A switch that lands in a new renderer process
  would download them all again.
