# Aird

<p align="center">
  <img src="aird/static/img/logo.png" alt="Aird" width="320">
</p>

<p align="center">
  <a href="https://github.com/blinkerbit/aird/actions/workflows/ci.yml"><img src="https://github.com/blinkerbit/aird/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://codecov.io/gh/blinkerbit/aird"><img src="https://codecov.io/gh/blinkerbit/aird/graph/badge.svg" alt="Coverage"></a>
  <a href="https://sonarcloud.io/summary/new_code?id=blinkerbit_aird"><img src="https://sonarcloud.io/api/project_badges/measure?project=blinkerbit_aird&metric=alert_status" alt="Quality gate"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/blinkerbit/aird"><img src="https://api.scorecard.dev/projects/github.com/blinkerbit/aird/badge" alt="OpenSSF Scorecard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BSL%201.1-blue" alt="License: BSL 1.1"></a>
</p>

Aird is a small office you run on your own machine. A group signs in and finds what an office has: shelves for its files, a table to talk at, a phone, a mailbox, and a calendar on the wall. Chat is encrypted on the device. The office is one Python process; calls and mail run beside it when you want them.

On Android: [airchat-android](https://github.com/blinkerbit/airchat-android).

## Run it

Linux or macOS (on Windows, use WSL2), Python 3.10+, Node.js 22.

```bash
git clone https://github.com/blinkerbit/aird.git
cd aird
python -m venv .venv && . .venv/bin/activate
npm ci                      # tools for the web app
pip install -e ".[chat]"    # also builds the web app
python -m aird --root ~/aird-data --port 8000
```

The first start saves an admin token to `<root>/.aird/secrets/admin_token`. Sign in with it at `http://localhost:8000/admin/login` and add people under Users. They sign in with a username and password.

In production, put TLS on Caddy or nginx in front, set `AIRD_COOKIE_SECRET`, and pass WebSocket upgrades through. [docs/README.md](docs/README.md) has notes for each page and setting.

## Optional pieces

| Piece | What it needs |
|---|---|
| Calls | A [LiveKit](https://livekit.io) server beside Aird. [docs/calls.md](docs/calls.md) |
| Mail | [Stalwart](https://stalw.art) beside Aird. [deploy/stalwart/README.md](deploy/stalwart/README.md) |
| GIF search in chat | `KLIPY_API_KEY` |
| LDAP, passkeys | [docs/admin-ldap.md](docs/admin-ldap.md), [docs/admin-settings.md](docs/admin-settings.md) |
| Cloud drives, WebDAV, SMB, GitLab | Admin → feature flags |

The running server serves its API reference at `/api/docs`.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers setup and tests. [AGENTS.md](AGENTS.md) is the same for AI coding tools. Issues labelled [good first issue](https://github.com/blinkerbit/aird/labels/good%20first%20issue) are a place to start.

Report vulnerabilities through [SECURITY.md](SECURITY.md), not a public issue.

## License

Business Source License 1.1. See [LICENSE](LICENSE). It converts to Apache 2.0 after the change date in that file.

A commercial File-Management-as-a-Service license is separate. Contact Viswanatha Srinivas P.
