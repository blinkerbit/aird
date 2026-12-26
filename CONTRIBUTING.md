# Contributing to Aird

Pull requests are welcome. Small ones get merged fastest. If you use an AI coding tool, point it at [AGENTS.md](AGENTS.md); it says the same things in fewer words.

## Find something to do

- [Good first issues](https://github.com/blinkerbit/aird/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) say which files to change and when you're done. Comment on one before you start, so two people don't do the same work.
- [Help wanted](https://github.com/blinkerbit/aird/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) issues are bigger.
- For a new feature, open a [discussion](https://github.com/blinkerbit/aird/discussions) or a feature request first. A typo or a small bug needs neither.

## Licence and the CLA: read this first

Aird is owned by Viswanatha Srinivas Pothukuchi and published under the [Aird Source-Available License](LICENSE). It is not open source: it is free for personal and home use, study, teaching and academic research, and any use by an organisation or for money needs his written permission or a paid licence from him.

Before any pull request can be merged, you must sign the [Contributor License and Copyright Assignment Agreement](CLA.md). By signing it you:

- **assign the copyright** in all your contributions, past and future, to Viswanatha Srinivas Pothukuchi;
- **receive no payment**, royalty, revenue share or other benefit for them; and
- get **no extra rights** in Aird beyond the public licence everyone has.

A bot comments on your first pull request and tells you how to sign. If you don't want to agree to that, please don't open a pull request. If your employer or a client could own what you write, email [psviswanatha@gmail.com](mailto:psviswanatha@gmail.com) before you contribute.

## Set up

You need Python 3.10 or newer (CI uses 3.12) and Node.js 22. The server runs on Linux and macOS. On Windows, use WSL2: see [Windows](#windows) for why.

```bash
git clone https://github.com/<you>/aird.git
cd aird
python -m venv .venv
. .venv/bin/activate                     # PowerShell: .\.venv\Scripts\Activate.ps1
npm ci                                   # before pip: installing aird builds the web app
python -m pip install -e ".[chat]"
python -m pip install -r requirements-test.txt
```

## Run it

```bash
python -m aird --root ~/aird-data --port 8000
npm run web:watch                        # in a second terminal, while you edit web/
```

The first start saves an admin token to `~/aird-data/.aird/secrets/admin_token`. Sign in with it at `http://localhost:8000/admin/login` and add a user under Users. Without a web build the app's pages answer 503: run `npm run web:build` once.

The server writes `.aird/`, `.aird-chats/` and `.aird-shares/` under the root. Never commit them, or any token, database or bench file.

## Where things are

| Path | What |
|---|---|
| `aird/` | The Tornado server. `aird/next/` holds the newer APIs the web app uses; `aird/plugins/` holds chat, calls, lists, polls and meetings. |
| `aird/static/js/` | Engines the web app bundles (chat, calls, transfers). Tested by `tests/js/`. |
| `web/` | The web app: Preact and TypeScript. See [web/README.md](web/README.md). |
| `src/themes.css` | The themes. |
| `tests/` | pytest. `tests/js/` is Vitest; `e2e/` is Playwright against a staging server. |
| `deploy/` | Optional examples: LiveKit (calls), Stalwart (mail), Authentik and Caddy. See [deploy/README.md](deploy/README.md). |
| `native/aird_transfer/` | An optional Rust extension for uploads. The server works without it. |
| `docs/` | Each feature's plan, contract and Android brief, plus notes for each page and admin setting. [docs/README.md](docs/README.md) is the index; `docs/build-notes/` records how features were built. |

## Test

| What | Command |
|---|---|
| Python | `python -m pytest` |
| One file, one process | `python -m pytest -n0 tests/test_super_search_handler.py -k scanning` |
| JS engines | `npm run test:js` |
| Web app: types, lint, unit tests | `npm run web:check` |
| Web app build (size limits) | `npm run web:build` |
| Lint for `aird/static/js` | `npm run lint:js` |
| Everything CI runs | `python -m pip install nox` then `nox -s js quality web tests` |

`pytest.ini` runs tests in parallel (`-n 18`); pass `-n0` to use a debugger. Tests that depend on today's date pin the clock, and new ones should too.

Add a test when it pins down a bug or a rule that's easy to break. There is no coverage target.

## The README demo

`npm run demo:record` records `demo.webp` and the pictures in `docs/media/` again, in the Glass theme, with fake people in a temporary folder. Run it when a change makes them look out of date. It needs a web build, Aird's Python packages in `.venv` (or `AIRD_PYTHON`), Playwright's Chromium (`npx playwright install chromium`, or `AIRD_CHROMIUM`) and a [LiveKit server](https://github.com/livekit/livekit) binary on `PATH` (or `LIVEKIT_BIN`).

## Windows

The server does not start natively on Windows. `aird/plugins/chat/db.py` imports `fcntl`, which only exists on Linux and macOS, and chat, calls, lists, polls, meetings and mail all load it. Use WSL2.

Most of the Python tests still run on Windows: about 3,300 pass. Five files can't even be imported there, for the same reason:

- `tests/test_calls_plugin.py`
- `tests/test_chat_enhanced_hold.py`
- `tests/test_chat_upload_stream.py`
- `tests/test_collab_reminders.py`
- `tests/test_meet_by_slug.py`

Skip those, and the rest runs:

```powershell
python -m pytest --ignore=tests/test_calls_plugin.py --ignore=tests/test_chat_enhanced_hold.py --ignore=tests/test_chat_upload_stream.py --ignore=tests/test_collab_reminders.py --ignore=tests/test_meet_by_slug.py
```

About 80 more tests then fail on Windows. Most reach the chat storage (`fcntl`): `tests/test_chat_plugin.py`, and parts of `tests/test_main.py` and the lists, polls and collab tests. `tests/test_chat_hub_bus.py` needs Unix sockets. These are known Windows failures, not your change. CI runs on Linux, and WSL2 runs the whole suite.

`requirements-test.txt` installs `tzdata` on Windows, which has no time zone database of its own. Without it, `import aird.main` fails, and so does every test that loads it.

## Pull requests

- Branch from `main` and open the pull request against `main`.
- Say what changed and how you checked it. For UI changes, a screenshot helps, and [docs/developer-ui-quality.md](docs/developer-ui-quality.md) applies.
- CI runs the frontend checks, the Python tests and CodeQL. Codecov comments with the coverage change; it doesn't block. SonarCloud shows its quality gate when the maintainers' token is set.
- Dependabot keeps dependencies current. `requirements-ci.txt` is a hashed lockfile: change `requirements-ci.in` and regenerate with `uv pip compile --generate-hashes -o requirements-ci.txt requirements-ci.in`.

Security problems go through [SECURITY.md](SECURITY.md), not a public issue.
