"""The staging kit: a full staging Aird for one checkout, behind a fake Authentik.

    up [<checkout>] [--seed|--reset|--no-seed]   start everything (seeds the first time)
    down [<checkout>] [--purge]                  stop it; --purge also deletes its data
    seed [<checkout>] [--reset]                  seed again (idempotent); --reset wipes first
    status [<checkout>]                          what runs where
    info [<checkout>]                            the non-secret facts as JSON (for tests)
    prove-no-outbound [<checkout>]               show remote mail goes nowhere (exit 0 = proven)
    record-jmap-fixtures [<checkout>] [--out D]  record web/tests/fixtures/jmap/ as ana

up.sh, down.sh and seed.sh call this. Per checkout it runs:

* the shared staging Stalwart (stalwart-up.sh), set up so remote mail goes
  nowhere, with an admin API key for Aird and a mail domain for this checkout;
* Aird from the checkout with ``$HOME/aird/.venv/bin/python`` (read-only),
  ``-mu --workers 4`` like production, ``AIRD_STAGING=1``, its own HOME, data
  and root under ``~/.cache/aird-next/staging/<checkout-name>/``;
* the fake Authentik outpost, and a Caddy container (``aird-staging-caddy-<name>``)
  in host network mode that fronts Aird like the live edge.

Every port is on 127.0.0.1. Each checkout has a fixed slot: ~/aird-next is slot 0
(edge 28600, the Playwright default); others get the next free slot, kept in
``~/.cache/aird-next/staging/slots.json``. Slot n uses 28600+10n (edge), +1 (Aird),
+2 (fake Authentik). Secrets live in mode-600 files and are never printed.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import stalwart_admin as sa

HOME = Path.home()
KIT_DIR = Path(__file__).resolve().parent
CACHE = Path(os.environ.get("AIRD_STAGING_CACHE", HOME / ".cache/aird-next/staging"))
PYTHON = os.environ.get("AIRD_STAGING_PYTHON", str(HOME / "aird/.venv/bin/python"))
PRODUCTION_CHECKOUT = (HOME / "aird").resolve()
INTEGRATION_CHECKOUT = (HOME / "aird-next").resolve()
CADDY_IMAGE = "caddy:2.10.2"
BASE_PORT = 28600
SLOT_SIZE = 10
MAX_SLOT = 39
WORKERS = 4
PARENT_DOMAIN = "staging.test"

# The seeded people. Passwords are random per checkout (users.json, mode 600).
PEOPLE = {
    "ana": {"name": "Ana Alvarez", "role": "user"},
    "ben": {"name": "Ben Brooks", "role": "user"},
    "cleo": {"name": "Cleo Chen", "role": "user"},
    "adam": {"name": "Adam Admin", "role": "admin"},
}
# Authentik-only people (no Aird account), for the denied path.
OUTSIDERS = {"eve": {"name": "Eve Outsider", "groups": []}}
# Paths the fake outpost lets through unsigned, like the "Unauthenticated Paths" of
# Authentik's proxy provider: one regexp per line, matched against the decoded
# path. They are the routes Aird serves without sign-in; the kit's own edge comes
# from Caddyfile.in. The live provider's list was not read, so check it before
# relying on guest paths.
# Authentik uses Go regexps (no lookahead), so keep these in that syntax: the same
# lines can then go into the live provider.
UNAUTHENTICATED_PATHS = [
    # Booking, as the live edge gets it at go-live: the guest pages and the public
    # API, but not the owner API under /api/book/my/ (every other continuation of
    # /api/book/ is spelled out).
    r"^/book/",
    r"^/api/book/(?:$|[^m]|m(?:$|[^y])|my(?:$|[^/]))",
    r"^/static/",
    r"^/shared/",
    r"^/help$",
    r"^/reset-password",
    r"^/calendar/feed/",
    r"^/p2p",
    r"^/health$",
    r"^/manifest\.webmanifest$",
    r"^/sw\.js$",
]
# AIRD_STAGING_FAKE_LIVEKIT=1 on up.sh gives Aird a fake LiveKit, so chat offers
# calls: Aird signs the call tokens itself and never contacts LiveKit. The URL is
# the slot's dead-end port, where nothing listens, so a browser that tries to join
# is refused on loopback.
FAKE_LIVEKIT_API_KEY = "staging"
# Staging only, not a secret: a fixed dummy in plain sight, valid nowhere else.
FAKE_LIVEKIT_API_SECRET = "staging-only-not-a-secret-fake-livekit-key"


def log(message: str) -> None:
    print(f"staging: {message}", flush=True)


def fail(message: str) -> None:
    print(f"staging: {message}", file=sys.stderr, flush=True)
    sys.exit(1)


def last_line(path: Path) -> str:
    """The last non-blank line of a log, such as why a process refused to start."""
    try:
        lines = [line for line in path.read_text(errors="replace").splitlines() if line.strip()]
    except OSError:
        return "?"
    return lines[-1].strip() if lines else "?"


def livekit_wanted() -> str:
    """The LiveKit that up.sh was asked for: "fake" (AIRD_STAGING_FAKE_LIVEKIT=1) or "off"."""
    value = os.environ.get("AIRD_STAGING_FAKE_LIVEKIT", "").strip()
    if value not in ("", "0", "1"):
        fail(f"AIRD_STAGING_FAKE_LIVEKIT must be 1 or 0, not {value!r}")
    return "fake" if value == "1" else "off"


# ---- checkouts, slots and state -------------------------------------------------------

def resolve_checkout(arg: str | None) -> Path:
    if arg:
        path = Path(arg).expanduser().resolve()
    else:
        try:
            top = subprocess.run(
                ["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=True
            ).stdout.strip()
        except (subprocess.CalledProcessError, FileNotFoundError):
            fail("not inside a git checkout; pass the checkout path")
        path = Path(top).resolve()
    if path == PRODUCTION_CHECKOUT:
        fail(f"{path} is production; the staging kit never runs it")
    if not (path / "aird" / "main.py").is_file():
        fail(f"{path} is not an Aird checkout")
    return path


@contextlib.contextmanager
def locked(name: str):
    CACHE.mkdir(parents=True, exist_ok=True)
    with open(CACHE / f"{name}.lock", "w") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def _load_slots() -> dict[str, int]:
    path = CACHE / "slots.json"
    if not path.is_file():
        return {}
    return {k: int(v) for k, v in json.loads(path.read_text()).get("slots", {}).items()}


def _save_slots(slots: dict[str, int]) -> None:
    path = CACHE / "slots.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"slots": slots}, indent=1, sort_keys=True) + "\n")
    os.replace(tmp, path)


def slot_for(checkout: Path, *, assign: bool = True) -> int | None:
    key = str(checkout)
    with locked("slots"):
        slots = _load_slots()
        if key in slots:
            return slots[key]
        if checkout == INTEGRATION_CHECKOUT:
            slot = 0
        elif not assign:
            return None
        else:
            used = set(slots.values()) | {0}
            free = [n for n in range(1, MAX_SLOT + 1) if n not in used]
            if not free:
                fail("no free staging slots; run down.sh --purge in a checkout you no longer use")
            slot = free[0]
        slots[key] = slot
        _save_slots(slots)
        return slot


def release_slot(checkout: Path) -> None:
    with locked("slots"):
        slots = _load_slots()
        if slots.pop(str(checkout), None) is not None:
            _save_slots(slots)


class Kit:
    def __init__(self, checkout: Path, slot: int):
        self.checkout = checkout
        self.slot = slot
        self.name = checkout.name
        self.state = CACHE / self.name
        self.edge_port = BASE_PORT + SLOT_SIZE * slot
        self.aird_port = self.edge_port + 1
        self.auth_port = self.edge_port + 2
        self.domain = PARENT_DOMAIN if slot == 0 else f"s{slot}.{PARENT_DOMAIN}"
        self.base_url = f"http://127.0.0.1:{self.edge_port}"
        self.edge_tls_port = self.edge_port + 3
        self.base_url_tls = f"https://127.0.0.1:{self.edge_tls_port}"
        safe = "".join(c if c.isalnum() or c in "-_." else "-" for c in self.name)
        self.caddy_name = f"aird-staging-caddy-{safe}"
        self.run = self.state / "run"
        self.dead_end_port = self.edge_port + 9
        self.livekit = self.saved_livekit()

    # -- files --
    def saved_livekit(self) -> str:
        """What the last up.sh chose, so seed.sh --reset starts Aird the same way."""
        try:
            saved = json.loads((self.state / "settings.json").read_text())
        except (OSError, ValueError):
            return "off"
        return "fake" if isinstance(saved, dict) and saved.get("livekit") == "fake" else "off"

    def save_livekit(self, livekit: str) -> None:
        self.livekit = livekit
        (self.state / "settings.json").write_text(json.dumps({"livekit": livekit}) + "\n")

    def prepare_state(self) -> None:
        for path in (self.state, self.run, self.state / "home", self.state / "data", self.state / "root",
                     self.state / "config", self.state / "cache", self.state / "tmp"):
            path.mkdir(parents=True, exist_ok=True)
            os.chmod(path, 0o700)
        owner = self.state / "checkout"
        if owner.is_file() and owner.read_text().strip() != str(self.checkout):
            fail(f"{self.state} belongs to {owner.read_text().strip()}; rename one of the checkouts")
        owner.write_text(str(self.checkout) + "\n")

    def secrets(self) -> dict[str, str]:
        path = self.state / "secrets.env"
        values = sa.read_env(path)
        changed = False
        for key in ("AIRD_AUTHENTIK_SECRET", "FAKE_AUTH_COOKIE_KEY", "AIRD_MAIL_SECRET"):
            if not values.get(key):
                values[key] = secrets.token_urlsafe(32)
                changed = True
        if changed:
            sa.write_private(path, "".join(f"{k}={v}\n" for k, v in values.items()))
        return values

    def users(self) -> dict[str, dict]:
        """Seeded people with their (random, staging-only) passwords. Mode 600."""
        path = self.state / "users.json"
        data = json.loads(path.read_text()) if path.is_file() else {}
        changed = False
        for username, person in PEOPLE.items():
            entry = data.get(username) or {}
            if not entry.get("password"):
                entry["password"] = "Stg-" + secrets.token_urlsafe(18) + "!9a"
                changed = True
            entry.update(
                name=person["name"],
                role=person["role"],
                address=f"{username}@{self.domain}",
                email=f"{username}@example.com",
                groups=["aird", "authentik Admins"] if person["role"] == "admin" else ["aird"],
            )
            data[username] = entry
        del changed  # always rewritten: names and addresses follow PEOPLE and the slot
        sa.write_private(path, json.dumps(data, indent=1, sort_keys=True) + "\n")
        return data

    def info(self) -> dict:
        return {
            "checkout": str(self.checkout),
            "slot": self.slot,
            "base_url": self.base_url,
            # The same edge over TLS and HTTP/2 (Caddy's internal CA: skip the certificate check).
            "base_url_tls": self.base_url_tls,
            # dead_end: never listened on; the seed points Aird's invite relay at it.
            # The slot owns its whole decade (edge to edge+9); edge+8 is Caddy's pinned, unused HTTP port.
            "ports": {"edge": self.edge_port, "aird": self.aird_port, "fake_authentik": self.auth_port,
                      "edge_tls": self.edge_tls_port, "dead_end": self.dead_end_port},
            # "fake" after up.sh with AIRD_STAGING_FAKE_LIVEKIT=1: calls ring, nobody can join. Else "off".
            "livekit": self.livekit,
            "mail_domain": self.domain,
            "shared_mailbox": f"team@{self.domain}",
            "stalwart": {"http": sa.STALWART_URL, "smtp": "127.0.0.1:28025", "submission_tls": "127.0.0.1:28465",
                         "imaps": "127.0.0.1:28993"},
            "users": {
                name: {"name": p["name"], "role": p["role"], "address": f"{name}@{self.domain}"}
                for name, p in PEOPLE.items()
            },
            "outsiders": sorted(OUTSIDERS),
            "state_dir": str(self.state),
            "secret_files": {
                "users": str(self.state / "users.json"),
                "secrets": str(self.state / "secrets.env"),
                "mail_env": str(self.state / "mail.env"),
                "stalwart_api": str(sa.API_ENV),
                "stalwart_admin": str(sa.ADMIN_ENV),
            },
            "caddy_container": self.caddy_name,
        }

    def write_configs(self, token: str) -> None:
        sec = self.secrets()
        users = self.users()
        sa.write_private(
            self.state / "mail.env",
            "# Staging mail settings for this checkout's Aird (fake domain, staging Stalwart).\n"
            f"AIRD_MAIL_DOMAIN={self.domain}\n"
            "AIRD_MAIL_PUBLIC_HOST=mail.staging.test\n"
            "AIRD_MAIL_SERVER_HOST=mail.staging.test\n"
            f"AIRD_STALWART_URL={sa.STALWART_URL}\n"
            f"AIRD_STALWART_TOKEN={token}\n"
            f"AIRD_MAIL_SECRET={sec['AIRD_MAIL_SECRET']}\n",
        )
        fake = {
            "listen": ["127.0.0.1", self.auth_port],
            "edge_origin": self.base_url,
            "edge_origins": [self.base_url, self.base_url_tls, f"http://localhost:{self.edge_port}"],
            "cookie_key": sec["FAKE_AUTH_COOKIE_KEY"],
            "proxy_cookie": "authentik_proxy_" + hashlib.sha256(self.name.encode()).hexdigest()[:8],
            "required_group": "aird",
            "users": {
                **{n: {"name": u["name"], "email": u["email"], "groups": u["groups"]} for n, u in users.items()},
                **{n: {"name": o["name"], "email": f"{n}@example.com", "groups": o["groups"]} for n, o in OUTSIDERS.items()},
            },
            "unauthenticated_paths": UNAUTHENTICATED_PATHS,
            "info": self.info(),
        }
        sa.write_private(self.state / "fakeauth.json", json.dumps(fake, indent=1) + "\n")
        caddy = (KIT_DIR / "Caddyfile.in").read_text()
        for key, value in {"EDGE_PORT": self.edge_port, "EDGE_TLS_PORT": self.edge_tls_port,
                           "CADDY_SPARE_PORT": self.edge_port + 8, "AIRD_PORT": self.aird_port,
                           "AUTH_PORT": self.auth_port}.items():
            caddy = caddy.replace(f"@@{key}@@", str(value))
        (self.state / "Caddyfile").write_text(caddy)
        os.chmod(self.state / "Caddyfile", 0o644)
        sa.write_private(self.state / "caddy.env", f"AIRD_AUTHENTIK_SECRET={sec['AIRD_AUTHENTIK_SECRET']}\n")
        (self.state / "info.json").write_text(json.dumps(self.info(), indent=1) + "\n")

    # -- environment for Aird and the seed --
    def aird_env(self, token: str) -> dict[str, str]:
        return {
            "HOME": str(self.state / "home"),
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "TMPDIR": str(self.state / "tmp"),
            "XDG_DATA_HOME": str(self.state / "data"),
            "XDG_CONFIG_HOME": str(self.state / "config"),
            "XDG_CACHE_HOME": str(self.state / "cache"),
            "PYTHONPATH": str(self.checkout),
            "AIRD_STAGING": "1",
            "AIRD_STAGING_CHECKOUT": str(self.checkout),
            # Loopback only; aird_launch.py refuses checkouts whose Aird ignores this.
            "AIRD_BIND_ADDRESS": "127.0.0.1",
            "AIRD_MAIL_ENV": str(self.state / "mail.env"),
            "AIRD_STALWART_URL": sa.STALWART_URL,
            "AIRD_STALWART_TOKEN": token,
            "AIRD_PUBLIC_BASE_URL": self.base_url,
            # aird_launch.py writes every try Aird makes to reach past loopback here.
            "AIRD_STAGING_OUTBOUND_LOG": str(self.run / "outbound.log"),
            # Outside services stay off in staging, whatever the caller's shell has.
            "AIRD_BREVO_API_KEY": "",
            **self.livekit_env(),
            "KLIPY_API_KEY": "",
            "AIRD_STAGING_FLAGS": os.environ.get("AIRD_STAGING_FLAGS", ""),
        }

    def livekit_env(self) -> dict[str, str]:
        if self.livekit != "fake":
            return {"LIVEKIT_URL": "", "LIVEKIT_API_KEY": "", "LIVEKIT_API_SECRET": ""}
        return {"LIVEKIT_URL": f"ws://127.0.0.1:{self.dead_end_port}",
                "LIVEKIT_API_KEY": FAKE_LIVEKIT_API_KEY, "LIVEKIT_API_SECRET": FAKE_LIVEKIT_API_SECRET}

    # -- processes --
    def _pid(self, name: str) -> int | None:
        path = self.run / f"{name}.pid"
        if not path.is_file():
            return None
        try:
            pid = int(path.read_text().strip())
            os.kill(pid, 0)
        except (ValueError, ProcessLookupError, PermissionError):
            return None
        return pid

    def _spawn(self, name: str, argv: list[str], env: dict[str, str]) -> int:
        out = open(self.run / f"{name}.log", "ab")
        proc = subprocess.Popen(
            ["nice", "-n", "10", "ionice", "-c3", *argv],
            cwd=str(self.checkout),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        (self.run / f"{name}.pid").write_text(f"{proc.pid}\n")
        return proc.pid

    def _stop(self, name: str) -> bool:
        pid = self._pid(name)
        if pid is None:
            (self.run / f"{name}.pid").unlink(missing_ok=True)
            return False
        with contextlib.suppress(ProcessLookupError):
            os.killpg(pid, signal.SIGTERM)
        for _ in range(100):
            time.sleep(0.1)
            try:
                os.killpg(pid, 0)
            except ProcessLookupError:
                break
        else:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(pid, signal.SIGKILL)
        (self.run / f"{name}.pid").unlink(missing_ok=True)
        return True

    def start_aird(self, token: str) -> None:
        env = self.aird_env(token)
        # Aird keeps the environment and launcher it started with, so a running one
        # whose environment or launcher differs (another LiveKit choice, a newer
        # kit) starts again. Only the seed reads AIRD_STAGING_FLAGS. A digest: the
        # environment holds secrets.
        launch = {k: v for k, v in env.items() if k != "AIRD_STAGING_FLAGS"}
        launch["launcher"] = hashlib.sha256((KIT_DIR / "aird_launch.py").read_bytes()).hexdigest()
        digest = hashlib.sha256(json.dumps(launch, sort_keys=True).encode()).hexdigest()
        started_with = self.run / "aird.env.sha256"
        if self._pid("aird"):
            if started_with.is_file() and started_with.read_text().strip() == digest:
                return
            log(f"restarting Aird: its launcher or environment changed (LiveKit: {self.livekit})")
            self._stop("aird")
        if port_open(self.aird_port):
            fail(f"port {self.aird_port} is taken by something else")
        argv = [
            PYTHON, str(KIT_DIR / "aird_launch.py"),
            "--root", str(self.state / "root"),
            "--port", str(self.aird_port),
            "--hostname", "127.0.0.1",
            "-mu", "--workers", str(WORKERS),
        ]
        (self.run / "outbound.log").unlink(missing_ok=True)  # it covers the running Aird only
        self._spawn("aird", argv, env)
        started_with.write_text(digest + "\n")
        log(f"Aird starting on 127.0.0.1:{self.aird_port} ({WORKERS} workers, LiveKit: {self.livekit})")

    def start_fake_auth(self) -> None:
        if self._pid("fakeauth"):
            self._stop("fakeauth")  # its config may have changed; it is cheap to restart
        argv = [PYTHON, "-I", str(KIT_DIR / "fake_authentik.py"), str(self.state / "fakeauth.json")]
        self._spawn("fakeauth", argv, {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})

    def start_caddy(self) -> None:
        digest = hashlib.sha256((self.state / "Caddyfile").read_bytes() + (self.state / "caddy.env").read_bytes()).hexdigest()
        current = docker_inspect(self.caddy_name)
        if current and current.get("State", {}).get("Running") and current.get("Config", {}).get("Labels", {}).get(
            "aird.staging.config"
        ) == digest:
            return
        docker("rm", "-f", self.caddy_name, check=False, quiet=True)
        docker(
            "run", "-d", "--name", self.caddy_name,
            "--label", "aird.staging=1",
            "--label", f"aird.staging.checkout={self.checkout}",
            "--label", f"aird.staging.config={digest}",
            "--network", "host",
            "--restart", "no",
            "--memory", "256m", "--cpus", "0.5", "--pids-limit", "256",
            "--env-file", str(self.state / "caddy.env"),
            "-v", f"{self.state / 'Caddyfile'}:/etc/caddy/Caddyfile:ro",
            CADDY_IMAGE, "caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile",
            quiet=True,
        )

    def stop_caddy(self) -> bool:
        if not docker_inspect(self.caddy_name):
            return False
        docker("rm", "-f", self.caddy_name, check=False, quiet=True)
        return True

    def wait_ready(self) -> None:
        deadline = time.time() + 90
        checks = {
            "Aird": f"http://127.0.0.1:{self.aird_port}/health",
            "fake Authentik": f"http://127.0.0.1:{self.auth_port}/__staging/health",
            "edge": f"{self.base_url}/__staging/health",
            "edge (TLS)": f"{self.base_url_tls}/__staging/health",
        }
        for label, url in checks.items():
            while True:
                if http_ok(url):
                    break
                if label == "Aird" and not self._pid("aird"):
                    fail(f"Aird exited: {last_line(self.run / 'aird.log')}\n         log: {self.run / 'aird.log'}")
                if time.time() > deadline:
                    fail(f"{label} did not answer at {url}; logs are in {self.run}")
                time.sleep(0.5)

    def running(self) -> dict[str, bool]:
        caddy = docker_inspect(self.caddy_name)
        return {
            "aird": self._pid("aird") is not None,
            "fake_authentik": self._pid("fakeauth") is not None,
            "caddy": bool(caddy and caddy.get("State", {}).get("Running")),
        }


# ---- small helpers -----------------------------------------------------------------------

def docker(*args: str, check: bool = True, quiet: bool = False) -> subprocess.CompletedProcess:
    name_args = [a for a in args if a.startswith("aird-staging-")]
    if args and args[0] in ("run", "rm", "stop", "start", "logs") and not name_args:
        fail("docker is only used on containers named aird-staging-*")
    result = subprocess.run(["sudo", "-n", "docker", *args], capture_output=True, text=True)
    if check and result.returncode != 0:
        fail(f"docker {args[0]} failed: {result.stderr.strip()[:400]}")
    if not quiet and result.stdout.strip():
        print(result.stdout.strip())
    return result


def docker_inspect(name: str) -> dict | None:
    result = subprocess.run(["sudo", "-n", "docker", "container", "inspect", name], capture_output=True, text=True)
    if result.returncode != 0:
        return None
    data = json.loads(result.stdout)
    return data[0] if data else None


def port_open(port: int) -> bool:
    with socket.socket() as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def http_ok(url: str) -> bool:
    # The TLS edge's certificate comes from Caddy's internal CA, made fresh with each container.
    context = ssl._create_unverified_context() if url.startswith("https://127.0.0.1:") else None
    try:
        with urllib.request.urlopen(url, timeout=3, context=context) as response:
            return response.status == 200
    except (urllib.error.URLError, OSError):
        return False


WEB_MANIFEST = Path("aird") / "static" / "app" / "manifest.json"


def ensure_bundles(kit: Kit) -> bool:
    """Build the checkout's web app when missing or stale.

    aird/static/app/ is a git-ignored build output (scripts/build_frontend.py,
    like `npm run web:build`). Production has it; a fresh worktree does not, and
    without it the app's pages do not load. True when something was built.
    """
    script = kit.checkout / "scripts" / "build_frontend.py"
    if not script.is_file():
        return False
    manifest = kit.checkout / WEB_MANIFEST
    def digest(path: Path) -> str | None:  # contents, not mtimes: esbuild output is deterministic
        return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None

    before = digest(manifest)
    result = subprocess.run(["nice", "-n", "10", sys.executable, "-I", str(script)], cwd=kit.checkout,
                            capture_output=True, text=True, timeout=300)
    after = digest(manifest)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        lines = [line.strip() for line in detail.splitlines()]
        reason = next((line for line in lines if ": ERROR: " in line), None) \
            or next((line for line in lines if "ERROR" in line or "missing" in line), lines[-1] if lines else "")
        if after is None:
            fail(f"could not build {kit.checkout}'s web app ({WEB_MANIFEST.parent}):\n{detail[-800:]}\n"
                 f"Run this in the checkout first: nice -n 10 npm ci --ignore-scripts --prefer-offline")
        log(f"WARNING: scripts/build_frontend.py failed: {reason}\n         "
            "serving the web app already there, which may be stale")
    built = after is not None and after != before
    if built:
        log(f"built the web app in {kit.checkout}")
    return built


def stalwart_up() -> None:
    result = subprocess.run([str(KIT_DIR / "stalwart-up.sh")], capture_output=True, text=True)
    if result.returncode != 0:
        fail(f"stalwart-up.sh failed: {result.stderr.strip()[:400]}")


def run_seed(kit: Kit, token: str) -> None:
    args = [PYTHON, str(KIT_DIR / "seed.py"), "--state", str(kit.state)]
    env = kit.aird_env(token)
    result = subprocess.run(["nice", "-n", "10", *args], cwd=str(kit.checkout), env=env)
    if result.returncode != 0:
        fail(f"seed failed; Aird's log is {kit.run / 'aird.log'}")
    (kit.state / "seeded").write_text(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + "\n")


def restart_after_fresh_seed(kit: Kit, token: str) -> None:
    """Start Aird again after seeding an empty data folder.

    Aird's workers started before the seed: each read the empty database's
    settings and could make its own cookie secret, so for a while sign-ins
    were refused at random (401, 403, XSRF mismatch). One restart gives every
    worker the seeded settings and the one secret.
    """
    kit._stop("aird")
    kit.start_aird(token)
    kit.wait_ready()
    log("Aird restarted after seeding a fresh data folder")


def kit_for(arg: str | None, *, assign: bool = True) -> Kit:
    checkout = resolve_checkout(arg)
    slot = slot_for(checkout, assign=assign)
    if slot is None:
        fail(f"{checkout} has no staging slot yet; run up.sh first")
    return Kit(checkout, slot)


# ---- commands ----------------------------------------------------------------------------

def cmd_up(args) -> None:
    livekit = livekit_wanted()
    kit = kit_for(args.checkout)
    with locked(f"kit-{kit.name}"):
        kit.prepare_state()
        kit.save_livekit(livekit)
        with locked("stalwart"):  # the Stalwart, its API key and its routing are shared by every checkout
            stalwart_up()
            token = sa.ensure_api_token()
            if sa.ensure_no_outbound():
                log("staging Stalwart: remote delivery now goes nowhere")
            sa.ensure_checkout_domain(kit.domain, str(kit.checkout))
        kit.write_configs(token)
        if args.reset:
            reset_checkout(kit)
        if ensure_bundles(kit) and kit._pid("aird"):
            kit._stop("aird")  # its pages were rendered without the bundles
        kit.start_aird(token)
        kit.start_fake_auth()
        kit.start_caddy()
        kit.wait_ready()
        fresh = args.reset or not (kit.state / "seeded").is_file()
        if args.reset or args.seed or (not args.no_seed and fresh):
            run_seed(kit, token)
            if fresh:
                restart_after_fresh_seed(kit, token)
    print_summary(kit)


def reset_checkout(kit: Kit) -> None:
    """Wipe this checkout's Aird data and its mailboxes; the shared Stalwart stays."""
    kit._stop("aird")
    removed = sa.destroy_domain_accounts(kit.domain)
    for sub in ("root", "data", "home", "config", "cache", "tmp"):
        shutil.rmtree(kit.state / sub, ignore_errors=True)
    (kit.state / "seeded").unlink(missing_ok=True)
    kit.prepare_state()
    log(f"reset: removed Aird data and {removed} mail accounts in {kit.domain}")


def cmd_seed(args) -> None:
    kit = kit_for(args.checkout, assign=False)
    with locked(f"kit-{kit.name}"):
        with locked("stalwart"):
            token = sa.ensure_api_token()
        kit.write_configs(token)
        if args.reset:
            reset_checkout(kit)
            kit.start_aird(token)
            kit.wait_ready()
        elif not kit.running()["aird"]:
            fail("Aird is not running; use up.sh")
        run_seed(kit, token)
        if args.reset:
            restart_after_fresh_seed(kit, token)
    log("seeded")


def cmd_down(args) -> None:
    kit = kit_for(args.checkout, assign=False)
    with locked(f"kit-{kit.name}"):
        stopped = [name for name, done in (
            ("caddy", kit.stop_caddy()), ("fake Authentik", kit._stop("fakeauth")), ("Aird", kit._stop("aird"))
        ) if done]
        log(f"stopped {', '.join(stopped) if stopped else 'nothing (it was not running)'} for {kit.checkout}")
        if args.purge:
            removed = 0
            with contextlib.suppress(sa.StalwartAdminError, OSError):
                removed = sa.destroy_domain_accounts(kit.domain)
                sa.destroy_domain(kit.domain)
            shutil.rmtree(kit.state, ignore_errors=True)
            release_slot(kit.checkout)
            log(f"purged {kit.state}, {removed} mail accounts and the domain {kit.domain}; slot {kit.slot} is free")


def cmd_status(args) -> None:
    kit = kit_for(args.checkout, assign=False)
    state = kit.running()
    print(json.dumps({"checkout": str(kit.checkout), "base_url": kit.base_url, "running": state,
                      "seeded": (kit.state / "seeded").read_text().strip() if (kit.state / "seeded").is_file() else None},
                     indent=1))


def cmd_info(args) -> None:
    kit = kit_for(args.checkout, assign=False)
    print(json.dumps(kit.info(), indent=1))


def cmd_prove_no_outbound(args) -> None:
    import prove_no_outbound

    kit = kit_for(args.checkout, assign=False)
    with locked("stalwart"):
        sa.ensure_no_outbound()
    sys.exit(prove_no_outbound.main(kit))


def cmd_record_jmap_fixtures(args) -> None:
    import record_jmap_fixtures

    kit = kit_for(args.checkout, assign=False)
    out = Path(args.out).resolve() if args.out else KIT_DIR.parent.parent / "web/tests/fixtures/jmap"
    with locked(f"kit-{kit.name}"):
        try:
            index = record_jmap_fixtures.record(kit, out)
        except record_jmap_fixtures.RecordError as exc:
            fail(f"recording failed: {exc}")
    log(f"recorded {len(index['fixtures'])} fixtures via {index['recordedVia']} "
        f"(checkout {index['checkoutCommit']}) into {out}")


def print_summary(kit: Kit) -> None:
    state = kit.running()
    log(f"{kit.checkout} -> {kit.base_url}  (slot {kit.slot})")
    log(f"  edge {kit.edge_port} (TLS, HTTP/2: {kit.edge_tls_port})  Aird {kit.aird_port}  fake Authentik {kit.auth_port}  "
        f"running: {', '.join(k for k, v in state.items() if v)}")
    log(f"  mail domain {kit.domain}; people: {', '.join(PEOPLE)} (admin: adam); shared mailbox team@{kit.domain}")
    if kit.livekit == "fake":
        log(f"  LiveKit: fake. Calls ring; joining one is refused at 127.0.0.1:{kit.dead_end_port}")
    log(f"  sign in: {kit.base_url}/__staging/login?user=ana&rd=/files/   state: {kit.state}")


def main() -> None:
    parser = argparse.ArgumentParser(prog="staging", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    up = sub.add_parser("up")
    up.add_argument("checkout", nargs="?")
    group = up.add_mutually_exclusive_group()
    group.add_argument("--seed", action="store_true", help="seed again even if seeded before")
    group.add_argument("--reset", action="store_true", help="wipe this checkout's Aird data and mail, then seed")
    group.add_argument("--no-seed", action="store_true", help="do not seed")
    up.set_defaults(func=cmd_up)
    down = sub.add_parser("down")
    down.add_argument("checkout", nargs="?")
    down.add_argument("--purge", action="store_true", help="also delete its data, mailboxes, domain and slot")
    down.set_defaults(func=cmd_down)
    seed = sub.add_parser("seed")
    seed.add_argument("checkout", nargs="?")
    seed.add_argument("--reset", action="store_true")
    seed.set_defaults(func=cmd_seed)
    for name, func in (("status", cmd_status), ("info", cmd_info), ("prove-no-outbound", cmd_prove_no_outbound)):
        cmd = sub.add_parser(name)
        cmd.add_argument("checkout", nargs="?")
        cmd.set_defaults(func=func)
    record = sub.add_parser("record-jmap-fixtures")
    record.add_argument("checkout", nargs="?")
    record.add_argument("--out", help="default: web/tests/fixtures/jmap in the kit's own checkout")
    record.set_defaults(func=cmd_record_jmap_fixtures)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
