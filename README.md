# Aird

<p align="center">
  <img src="aird/static/img/logo.png" alt="Aird" width="320">
</p>

<p align="center">
  <a href="https://github.com/blinkerbit/aird/actions/workflows/ci.yml"><img src="https://github.com/blinkerbit/aird/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/blinkerbit/aird"><img src="https://codecov.io/gh/blinkerbit/aird/graph/badge.svg" alt="Coverage"></a>
  <a href="https://sonarcloud.io/summary/new_code?id=blinkerbit_aird"><img src="https://sonarcloud.io/api/project_badges/measure?project=blinkerbit_aird&metric=alert_status" alt="Quality gate"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/blinkerbit/aird"><img src="https://api.scorecard.dev/projects/github.com/blinkerbit/aird/badge" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-source--available-blue" alt="License: Aird Source-Available"></a>
</p>

<p align="center">
  <b>Files, chat, calls, lists and more for your group, on one server you run.</b><br>
  One Python process and SQLite. Calls, mail and end-to-end encryption are there when you want them.
</p>

<p align="center">
  <a href="#run-it">Run it</a> ·
  <a href="#whats-in-it">Features</a> ·
  <a href="#end-to-end-encryption">Encryption</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://github.com/blinkerbit/aird/discussions">Discussions</a> ·
  <a href="https://github.com/blinkerbit/aird/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22">Good first issues</a>
</p>

![Aird in the Glass theme: a shared list, a group chat, a video call with reactions and chat beside it, then the call floating over a poll](demo.webp)

## Why Aird

- **One place instead of five.** Files, chat, voice and video, lists, polls and meeting links share one sign-in. A call keeps floating while you work in another section.
- **Small to run.** One Python process (Tornado) with SQLite: no Redis, no Postgres. Calls (LiveKit) and mail with calendar and contacts (Stalwart) are optional, and run beside it.
- **Private when you want it.** People can turn on [end-to-end encryption](#end-to-end-encryption), with post-quantum key exchange, for their own chats, files, lists and calls.
- **Yours to look at.** 16 themes, from Glass (above) to true black, on computers, tablets and phones.

The web app is Preact, Signals and TypeScript, built with esbuild. It installs as a PWA and has push notifications. There is an Android app too: [airchat-android](https://github.com/blinkerbit/airchat-android).

| A group call | The call floats while you work |
|---|---|
| ![A three-person video call in Aird with a glass control bar](docs/media/call.webp) | ![A poll in Aird with the call minimised in the corner](docs/media/workspace.webp) |

## Run it

You need Linux or macOS (on Windows, use WSL2), Python 3.10 or newer (CI uses 3.12) and Node.js 22.

```bash
git clone https://github.com/blinkerbit/aird.git
cd aird
python -m venv .venv && . .venv/bin/activate
npm ci                      # first: installing aird builds the web app
pip install -e ".[chat]"
python -m aird --root ~/aird-data --port 8000 -mu
```

- **Container:** `docker build -f Containerfile -t aird .`, then `docker run -d --name aird -p 8000:8000 -v aird-data:/data aird`. Everything is kept in `/data`; the [Containerfile](Containerfile) header has the details.
- The first start saves an admin token to `<root>/.aird/secrets/admin_token`. Sign in with it at `/admin/login`, then add people under Users.
- `-mu` gives each person a private home folder. Without it, everyone shares `--root`.
- Other options: `--config <json>`, `--workers N`, `--ssl-cert`/`--ssl-key`, `--ldap …`, `--hostname`. Run `python -m aird --help` for the list.
- **Production:**
  - put TLS on Caddy or nginx in front, and pass WebSocket upgrades through;
  - set `AIRD_COOKIE_SECRET`;
  - single sign-on works through Authentik `forward_auth`. [scripts/staging/Caddyfile.in](scripts/staging/Caddyfile.in) and [deploy/edge-caddy-aird-websockets.caddy](deploy/edge-caddy-aird-websockets.caddy) show the setup.
- **Staging:** `scripts/staging/up.sh` runs a private, all-fake copy with seeded people, mail and files, behind a fake Authentik. See [scripts/staging/README.md](scripts/staging/README.md).
- The running server serves its API reference at `/api/docs`.

## What's in it

The web app has 21 sections. Each one is listed, item by item, with the test that proves it, in [`web/features/*.yml`](web/features). The "Switch" column gives the switch under Admin → Feature switches; a dash means the section is always on.

| Section | What it does | Switch |
|---|---|---|
| Files | Browse, view, edit, stream logs, play images, PDF, audio and video. Upload and download with resume, zip, trash with undo, favourites, thumbnails, folder sizes, tags. | always on (each action has its own switch) |
| Share | Links with access codes, expiry, file patterns, live folders and editors. Received files. P2P transfer over WebRTC, also with people who have no account. | `file_share`, `p2p_transfer` |
| Super Search | Searches file contents and names across the server, with results streamed as they're found. | `super_search` |
| Chat | DMs and groups, requests, replies, reactions, pins, forwarding, voice messages, GIFs, files and folders, @mentions, a floating dock. Messages are encrypted on the device. Enhanced Secure Chat: peer-to-peer rooms where nothing is stored. | `direct_messages` |
| Calls | LiveKit voice and video, group calls, screen share, noise filter, backgrounds. They ring on every page and on Android. | `voice_video` |
| Meet | Meeting links: start now, schedule on the calendar, or book through a booking page. Call limits apply. | `meet` |
| Mail | A JMAP client for Stalwart: conversations, rules (Sieve), snooze, send later, undo send, templates, shared and team mailboxes, delegates, import from Gmail or Outlook.com, OpenPGP. | `mail_client` |
| Calendar | Day to year views, invitations and RSVP, free/busy, ICS feeds, rooms and equipment, time zones, reminders. Tasks come from Lists. | `calendar` |
| Contacts | Address books, groups, a directory, duplicates, import and export. | `contacts` |
| Booking | Calendly-style meeting types, open slots, approve-first, teams, no double booking, scheduling polls. | `booking` |
| Lists | Checklists and outlines, groups, sharing, live co-editing, offline edits, due dates, change tracking. | `lists` |
| Polls | Single or multiple choice, anonymous votes, cards in chat. | `polls` |
| Blinks | Posts that last 24 hours. | `blinks` (on) |
| Notifications | A bell, settings for each kind, quiet hours, push. | — |
| References | Tokens (`@`, `@@`, `#`, `$$`, `%%`, `//`, `>>`, `!!`, `~/`) become chips with peeks, `/r/<word>/<name>` links, shared copies and access requests. Automatic tags for attachments and files. | `references`, `auto_tags` (both on) |
| Tags | Personal tags on files, lists, polls and meetings. ABAC tags and policies. | `abac_engine` for policies |
| GitLab | Link folders to projects and see their tickets, merge requests and pipelines. | `gitlab_integration` |
| Profile | Password, TOTP, passkeys, app passwords, sessions, theme, keyboard shortcuts, storage. | `webauthn` for passkeys |
| Admin | Users and invites, LDAP sync, Authentik, mailboxes, who can use each plugin, quotas, upload limits, audit log with CSV export, ABAC, WebDAV and SMB network shares, OneDrive host backup. | — |
| Help | Help topics, and this server's mail settings. | — |
| Shell | One layout for every app. Tabs with split panes, a command palette, shortcuts you can change, offline use, phone and tablet layouts. | — |

Cloud drives (OneDrive, Google Drive), the WebDAV and SMB servers, email notifications and reminders each have their own switch. The default for every switch is in [`aird/constants/__init__.py`](aird/constants/__init__.py), and [`aird/next/flags.py`](aird/next/flags.py) says what each new-app switch controls.

The text in the app is in English only for now. The catalogs are `web/src/**/i18n/en.json`.

## End-to-end encryption

- **Opt-in for each person,** under the `e2ee` switch, which is off by default. It covers chats, lists, polls, blinks, Encrypted storage (files), mail (OpenPGP, a separate switch) and calls (LiveKit E2EE). Search and previews are rebuilt on the device.
- **Crypto:**
  - X-Wing (ML-KEM-768 + X25519) for encrypting keys to people and devices;
  - Ed25519 + ML-DSA-65 signatures;
  - AES-256-GCM, HKDF and Argon2id;
  - unlock with a 24-word recovery kit, a passphrase or a passkey.
- **Devices:** an existing device approves each new one by QR code or 6 words. Every key change is signed into a key log that devices check.
- **No back door.** The one exception is admin recovery for *managed* accounts, picked by domain, account or pattern. The admin holds an offline kit. It's off unless the operator sets `AIRD_E2EE_ADMIN_RECOVERY=1`.
- **Specs:**
  - format: [docs/e2ee-format.md](docs/e2ee-format.md);
  - API: [docs/e2ee-api.md](docs/e2ee-api.md);
  - Android brief: [docs/e2ee-android.md](docs/e2ee-android.md);
  - admin recovery: [docs/e2ee-admin-recovery.md](docs/e2ee-admin-recovery.md).
  - The test vectors are in `web/src/lib/e2ee/vectors.json`.

## Settings (environment)

| Variable | What it sets |
|---|---|
| `AIRD_COOKIE_SECRET` | Cookie signing key. It's also the encryption key for stored secrets, unless `AIRD_SECRETS_KEY` is set. |
| `AIRD_PUBLIC_BASE_URL` | The public address used in links, emails and shared meeting links. Its domain is also the default mail domain. |
| `AIRD_SITE_NAME` | The name emails call the site ("You are invited to …"). Default `Aird`. |
| `AIRD_BIND_ADDRESS`, `AIRD_WORKERS` | Where the server listens, and how many worker processes it runs. |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Calls. See [docs/calls.md](docs/calls.md). |
| `AIRD_STALWART_URL`, `AIRD_STALWART_TOKEN`, `AIRD_MAIL_DOMAIN`, `AIRD_MAIL_*` | Mail. Read from `<root>/mail.env` too. See [deploy/stalwart/README.md](deploy/stalwart/README.md). |
| `AIRD_SMTP_DETAILS`, `AIRD_BREVO_*` | Outgoing system email: invites, alerts, reminders. |
| `AIRD_WEBAUTHN_RP_ID`, `AIRD_WEBAUTHN_ORIGIN` | Passkeys. |
| `AIRD_E2EE_ADMIN_RECOVERY` | `1` turns on admin recovery for managed accounts. Off by default. |
| `AIRD_TRANSFER_PROFILE`, `AIRD_BULK_PORT` | The upload and download tuning profile, and an optional raw TCP bulk port. |
| `AIRD_CORPORATE_IP_CIDRS` | The networks ABAC treats as corporate. |
| `AIRD_ANDROID_PACKAGE`, `AIRD_ANDROID_CERT_SHA256`, `AIRD_ANDROID_RELEASES_DIR` | App links for the Android app, and its update feed. |
| `KLIPY_API_KEY` | GIF search in chat. |

## Code

| Path | What |
|---|---|
| `aird/` | The server. `aird/next/` holds the newer APIs (keys, mail, calendar, booking, blinks, refs and more), `aird/plugins/` holds chat, calls, lists, polls and meet, and `aird/next/contracts/wire.schema.json` is the source of the wire types. |
| `aird/static/js/` | The chat, calls and transfer engines that the web app bundles. |
| `web/` | The web app: one folder per section in `web/src/apps/`, with shared code in `web/src/kit/` and `web/src/lib/`. See [web/README.md](web/README.md). |
| `tests/`, `tests/js/`, `e2e/` | pytest, Vitest for the engines, Playwright against staging. |
| `deploy/` | LiveKit, Stalwart, Authentik and Caddy pieces. |
| `native/aird_transfer/` | An optional Rust extension for uploads. |
| `docs/` | Notes for each page, API specs for each feature (`*-api.md`), and Android briefs (`*-android.md`). |

## Contributing

Pull requests are welcome, and small ones get merged fastest. Good places to start:

- [good first issues](https://github.com/blinkerbit/aird/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22): small, with the files to change and how to know you're done;
- [help wanted](https://github.com/blinkerbit/aird/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22): bigger pieces, such as [translations](https://github.com/blinkerbit/aird/issues/190) and [native Windows](https://github.com/blinkerbit/aird/issues/191);
- [Discussions](https://github.com/blinkerbit/aird/discussions): questions and ideas.

If Aird is useful to you, a star helps other people find it.

- [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, tests and the Windows limits. [AGENTS.md](AGENTS.md) says the same for AI coding tools.
- CI runs on every pull request: pytest, Vitest, ESLint, TypeScript, a web build with size budgets, CodeQL, Sonar and Codecov. To run all of it locally: `nox -s js quality web tests`.
- Report vulnerabilities through [SECURITY.md](SECURITY.md), not a public issue.

## License

Copyright © 2025-2026 Viswanatha Srinivas Pothukuchi. All rights reserved.

Aird is published under the [Aird Source-Available License](LICENSE). It is source-available, not open source. It's free for personal and home use (homelabs included), study, teaching and academic research. Every commercial use, including hosting it as a service, needs a paid licence from Viswanatha Srinivas Pothukuchi (psviswanatha@gmail.com). Trusts, charities and other organisations are welcome to write and ask for permission. It may not be used to train AI. It comes with no warranty of any kind.

Versions released before 26 December 2026 stay under the terms they were released with (from 16 March 2026, the Business Source License 1.1). Contributions are accepted only under the [CLA](CLA.md).
