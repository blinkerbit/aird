# AGENTS.md

Aird is a self-hosted server (Python, Tornado) with a web app (Preact, TypeScript) in `web/`. Human-oriented setup is in [CONTRIBUTING.md](CONTRIBUTING.md); this file is the short version for coding agents.

## Commands

```bash
npm ci                                   # first: installing aird runs the Node build
python -m pip install -e ".[chat]"
python -m pip install -r requirements-test.txt

python -m aird --root <dir> --port 8000  # admin token: <dir>/.aird/secrets/admin_token, sign in at /admin/login

python -m pytest                         # all Python tests, parallel (-n 18 in pytest.ini)
python -m pytest -n0 <file> -k <name>    # one test, one process
npm run test:js                          # Vitest for aird/static/js (tests/js/)
npm run web:check                        # web app: types, lint, ownership, unit tests
npm run web:build                        # web app build, with size budgets
npm run lint:js                          # ESLint for aird/static/js
nox -s js quality web tests              # what CI runs
```

## Platform

- The server does not start on native Windows: `aird/plugins/chat/db.py` imports `fcntl`. Use WSL2, Linux or macOS.
- On Windows these test files can't import, for the same reason: `tests/test_calls_plugin.py`, `tests/test_chat_enhanced_hold.py`, `tests/test_chat_upload_stream.py`, `tests/test_collab_reminders.py`, `tests/test_meet_by_slug.py`. Skip them with `--ignore`. About 80 more tests then fail on Windows: most reach `fcntl` (`tests/test_chat_plugin.py`, parts of `tests/test_main.py`, lists, polls, collab), and `tests/test_chat_hub_bus.py` needs Unix sockets. Those are known Windows failures. Judge a change by a Linux or WSL2 run.
- Windows needs `tzdata` for `zoneinfo`; `requirements-test.txt` installs it there.

## Rules

- Open pull requests against `main`. Keep each one to a single change.
- Tests that depend on the current date or time pin the clock (pass `now=`, or patch it). Otherwise they pass today and fail next week.
- Web app conventions (sections, ownership, generated files) are in [web/README.md](web/README.md). Never edit `*.generated.ts` or `*.generated.css`.
- `aird/next/contracts/wire.schema.json` is the source of the wire types; the web app's types are generated from it.
- Leave vendored code alone: `aird/static/js/vendor/`, `aird/static/vendor/`.
- `requirements-ci.txt` is a hashed lockfile. Edit `requirements-ci.in` and regenerate it with `uv pip compile --generate-hashes -o requirements-ci.txt requirements-ci.in`.
- Never commit build output or local state: `aird/static/app/`, `.aird*/`, databases, tokens, logs, `*.bin`.
- A maintainer's checkout may contain `aird-android/` or `airchat-android/`. Those are separate repositories: never add their files here.
- Point tests and scripts at a local or staging server, never at a production one.
- Report security problems through [SECURITY.md](SECURITY.md), not in issues or pull requests.
