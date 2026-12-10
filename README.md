# Aird

<p align="center">
  <img src="aird/static/img/logo.png" alt="Aird" width="320">
</p>

<p align="center">
  <a href="https://github.com/blinkerbit/aird/actions/workflows/ci.yml"><img src="https://github.com/blinkerbit/aird/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://pypi.org/project/aird/"><img src="https://img.shields.io/pypi/v/aird" alt="PyPI"></a>
  <a href="https://pypi.org/project/aird/"><img src="https://img.shields.io/pypi/pyversions/aird" alt="Python versions"></a>
  <a href="https://sonarcloud.io/summary/new_code?id=blinkerbit_aird"><img src="https://sonarcloud.io/api/project_badges/measure?project=blinkerbit_aird&metric=alert_status" alt="Quality gate"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BSL%201.1-blue" alt="License: BSL 1.1"></a>
</p>

![Aird demo](./demo.webp)

Aird is a self-hosted place for a group’s files and the conversations around them. One Python process serves the files, the shares, the chat, and the admin console. Mail, voice, and video sit beside it when you turn them on.

People sign in, keep their own files, and work with everyone else in the same host: browse and edit, send a file, start a chat, place a call, open mail, run a poll, keep a list, or meet.

---

## What you get

**Files.** Browse, upload, download, rename, move, copy, edit text, and download a folder as a zip. Large files move as parallel HTTP range requests, written in place on disk. Super Search looks through names and file contents, with live progress. Shares are token links, public or private, static or a live folder.

**Chat.** Direct messages and groups, with read receipts, replies, reactions, and pins. Attach a file, a voice note, or a GIF. GIF search uses KLIPY when `KLIPY_API_KEY` is set; a GIF from the device still uploads without it. Conversation text is encrypted on the device. Enhanced Secure Chat is stricter: it exists only while both people are in that browser tab, and closing the tab drops it.

**Calls.** Voice and video start from a chat. Aird checks membership and rings the other person. Audio and video go through a LiveKit server you run next to Aird, not through the Python process. See [docs/calls.md](docs/calls.md).

**Mail.** Each user can have a mailbox. Stalwart keeps the mail; people read and send it in Aird's Mail. Invites and sign-up mail go out through the same mail path when it is configured. See [deploy/stalwart/README.md](deploy/stalwart/README.md).

**Working together.** Polls, shared lists, and meetings are optional plugins. A chat can drop a poll, a list, or a meeting into the thread.

**Sign-in and admin.** Local accounts, optional LDAP, optional WebAuthn, and optional Authentik in front of the host. The admin console changes feature flags, upload limits, users, quotas, tags, and audit without a restart.

Cloud browse (Google Drive, OneDrive), P2P rooms, GitLab comments, SMB, and WebDAV are optional and off until an admin enables them.

---

## Install

Python 3.10 or newer. On Linux, a free-threaded build (`3.13t` or `3.14t`) is a good fit for parallel disk I/O.

```bash
pip install aird

pip install "aird[chat]"      # direct messages
pip install "aird[compress]"  # zstandard responses
pip install "aird[all]"
```

From a checkout:

```bash
git clone https://github.com/blinkerbit/aird.git
cd aird
pip install -e ".[chat]"
```

## Run

```bash
python -m aird
python -m aird --root /data --port 8080
python -m aird --root /data --multi-user
python -m aird --ssl-cert /path/cert.pem --ssl-key /path/key.pem --port 443
```

The first start creates access and admin tokens unless you pass `--token`, `--admin-token`, a `config.json`, or `AIRD_ACCESS_TOKEN`. People sign in with a username and password. The access token is for the API and `aird-cli`.

Open `http://localhost:8000/`. The root path redirects to `/files/`.

```bash
aird-cli config set server https://your-host
aird-cli login
aird-cli ls /
```

Put TLS on Caddy or nginx in front of Aird. Set the proxy body limit to at least the HTTP chunk size (Admin → Upload settings; the default chunk is 90 MB). WebSocket paths (`/ws/chat`, `/search/ws`, `/stream/`, `/features`) need upgrade headers.

---

## Turn on the rest

| Piece | What to set |
|---|---|
| Chat | `pip install "aird[chat]"`, then Admin → Direct messages |
| GIFs | `KLIPY_API_KEY` on the Aird process |
| Calls | LiveKit URL, API key, and secret. Admin → Voice & video. [docs/calls.md](docs/calls.md) |
| Mail | Stalwart next to Aird. [deploy/stalwart/README.md](deploy/stalwart/README.md) |
| Lists, polls, meetings | Admin feature flags |
| GitLab | Admin → Plugins (`aird/plugins/gitlab/`) |

`config.json` can set the port, root, tokens, `multi_user`, LDAP, and `feature_flags`. Admin writes the same flags to SQLite and they apply without a restart.

```bash
python -m aird --config /etc/aird/config.json
```

In production set `AIRD_COOKIE_SECRET` and serve HTTPS. LDAP binds should use `ldaps://`. Details are in [docs/admin-ldap.md](docs/admin-ldap.md).

---

## API and docs

The running server serves Swagger at `/api/docs` and the OpenAPI document at `/api/openapi.json`.

Cookie sessions send `X-XSRFToken` on changes. `POST /api/auth/login` with `{"username","password"}` returns a bearer token; later `Authorization: Bearer` calls do not use the CSRF cookie.

Page-by-page notes (browse, transfers, chat, shares, admin) are in [docs/README.md](docs/README.md).

---

## Development

```bash
python -m venv .venv && source .venv/bin/activate
pip install -e ".[chat]" && pip install -r requirements-test.txt
npm ci
npm run web:build
python -m pytest tests/
```

```
aird/handlers/     HTTP and WebSocket handlers
aird/plugins/      Chat, calls, mail hooks, lists, polls, meetings, GitLab
aird/mail/         Mailboxes on Stalwart
aird/static/js/    Engines the web app bundles (chat, calls, transfers, OneDrive), the service worker
aird/templates/    Pages
docs/              Per-page notes
```

Branch flow and test setup: [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Security

Path checks on every file operation, Argon2 for local passwords, CSRF on cookie requests, an upload allow-list, and optional quotas. Report vulnerabilities through [SECURITY.md](SECURITY.md).

## License

Business Source License 1.1. See [LICENSE](LICENSE). It converts to Apache 2.0 after the change date in that file.

A commercial File-Management-as-a-Service license is separate. Contact Viswanatha Srinivas P.

Repository: https://github.com/blinkerbit/aird · Package: https://pypi.org/project/aird/
