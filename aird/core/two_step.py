"""Two-step sign-in, run from the server through Authentik's own flows.

Authentik owns passwords and authenticators, and its login already asks for a
code from anyone who has an authenticator. Aird drives a few small Authentik
flows from the server, the same way Authentik's own pages do, so Profile can:

- check "is it you?" (``aird-confirm``): the authenticator code (or a backup
  code) when the person has one, otherwise their password;
- add an authenticator app (``aird-two-step-setup``): the same check, then the
  app's QR code and its first code, then backup codes;
- make new backup codes (``aird-backup-codes``).

The flows are made by ``deploy/authentik/two_step.py``. None of them has a
login stage, so running one never signs anybody in. Listing and removing
devices uses the admin API with Aird's Authentik token.

A setup takes two requests (show the QR code, then check the app's code), and
Aird runs many worker processes, so the Authentik flow cookie for a setup in
progress is kept in the ``two_step_runs`` table for ten minutes.
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from typing import Any

import requests

logger = logging.getLogger(__name__)

CONFIRM_FLOW = "aird-confirm"
SETUP_FLOW = "aird-two-step-setup"
BACKUP_FLOW = "aird-backup-codes"

RUN_TTL_S = 600
FAIL_WINDOW_S = 15 * 60
FAIL_LIMIT = 5

TOTP_TYPE = "authentik_stages_authenticator_totp.totpdevice"
STATIC_TYPE = "authentik_stages_authenticator_static.staticdevice"

APP_NAMES = {
    "google": "Google Authenticator",
    "microsoft": "Microsoft Authenticator",
    "other": "Authenticator app",
}


class TwoStepError(RuntimeError):
    """Something on the Authentik side failed. ``code`` is a stable error code."""

    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code


@dataclass
class Step:
    """Where a flow stands after an answer."""

    component: str
    data: dict[str, Any]

    @property
    def done(self) -> bool:
        return self.component == "xak-flow-redirect"

    @property
    def errors(self) -> dict[str, Any]:
        return self.data.get("response_errors") or {}


# ---------------------------------------------------------------------------
# Storage: wrong answers and setups in progress


def ensure_schema(conn) -> None:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS two_step_runs ("
        " username TEXT PRIMARY KEY, flow TEXT NOT NULL, cookies TEXT NOT NULL,"
        " app TEXT NOT NULL DEFAULT '', started REAL NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS two_step_failures (username TEXT NOT NULL, at REAL NOT NULL)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS two_step_failures_user ON two_step_failures (username, at)"
    )
    conn.commit()


def wait_s(conn, username: str, now: float | None = None) -> float:
    """Seconds until another try is allowed, or 0."""
    ensure_schema(conn)
    now = time.time() if now is None else now
    rows = [
        float(r[0])
        for r in conn.execute(
            "SELECT at FROM two_step_failures WHERE username = ? AND at > ? ORDER BY at",
            (username, now - FAIL_WINDOW_S),
        )
    ]
    if len(rows) < FAIL_LIMIT:
        return 0.0
    return max(1.0, rows[-FAIL_LIMIT] + FAIL_WINDOW_S - now)


def note_failure(conn, username: str) -> None:
    ensure_schema(conn)
    now = time.time()
    conn.execute("DELETE FROM two_step_failures WHERE at < ?", (now - FAIL_WINDOW_S,))
    conn.execute("INSERT INTO two_step_failures (username, at) VALUES (?, ?)", (username, now))
    conn.commit()


def clear_failures(conn, username: str) -> None:
    ensure_schema(conn)
    conn.execute("DELETE FROM two_step_failures WHERE username = ?", (username,))
    conn.commit()


def _save_run(conn, username: str, flow: str, cookies: dict[str, str], app: str) -> None:
    ensure_schema(conn)
    conn.execute(
        "INSERT OR REPLACE INTO two_step_runs (username, flow, cookies, app, started) VALUES (?, ?, ?, ?, ?)",
        (username, flow, json.dumps(cookies), app, time.time()),
    )
    conn.commit()


def _load_run(conn, username: str) -> tuple[str, dict[str, str], str] | None:
    ensure_schema(conn)
    row = conn.execute(
        "SELECT flow, cookies, app, started FROM two_step_runs WHERE username = ?", (username,)
    ).fetchone()
    if not row:
        return None
    if time.time() - float(row[3]) > RUN_TTL_S:
        drop_run(conn, username)
        return None
    return str(row[0]), json.loads(row[1] or "{}"), str(row[2] or "")


def drop_run(conn, username: str) -> None:
    ensure_schema(conn)
    conn.execute("DELETE FROM two_step_runs WHERE username = ?", (username,))
    conn.commit()


# ---------------------------------------------------------------------------
# Talking to Authentik


class FlowRun:
    """One conversation with an Authentik flow, as its own pages have it."""

    def __init__(self, base_url: str, slug: str, cookies: dict[str, str] | None = None, *, http=None):
        self.url = f"{base_url.rstrip('/')}/api/v3/flows/executor/{slug}/?query="
        self.http = http or requests.Session()
        if cookies:
            for name, value in cookies.items():
                self.http.cookies.set(name, value)

    def cookies(self) -> dict[str, str]:
        return dict(self.http.cookies.items())

    def _read(self, resp) -> Step:
        if resp.status_code >= 400:
            logger.warning("Authentik flow answered %s", resp.status_code)
            raise TwoStepError("authentik_down")
        try:
            data = resp.json()
        except ValueError as exc:
            raise TwoStepError("authentik_down") from exc
        component = str(data.get("component") or "")
        if component == "ak-stage-access-denied":
            raise TwoStepError("denied", str(data.get("error_message") or ""))
        return Step(component, data)

    def start(self) -> Step:
        try:
            return self._read(self.http.get(self.url, headers={"Accept": "application/json"}, timeout=15))
        except requests.RequestException as exc:
            raise TwoStepError("authentik_down") from exc

    def answer(self, body: dict[str, Any]) -> Step:
        headers = {"Accept": "application/json"}
        csrf = self.http.cookies.get("authentik_csrf")
        if csrf:
            headers["X-authentik-CSRF"] = csrf
        try:
            return self._read(self.http.post(self.url, json=body, headers=headers, timeout=15))
        except requests.RequestException as exc:
            raise TwoStepError("authentik_down") from exc


def _base_url(conn) -> str:
    from aird.core.authentik_directory import directory_enabled, load_directory

    if not directory_enabled(conn):
        raise TwoStepError("not_linked")
    return str(load_directory(conn).get("base_url") or "")


def _identify(run: FlowRun, linked: str) -> Step:
    step = run.start()
    if step.component != "ak-stage-identification":
        raise TwoStepError("authentik_down")
    step = run.answer({"component": "ak-stage-identification", "uid_field": linked})
    if step.component == "ak-stage-identification":
        raise TwoStepError("not_linked")
    return step


def _prove(conn, username: str, run: FlowRun, step: Step, secret: str) -> Step:
    """Answer "is it you?" with *secret*; a wrong answer raises ``secret_wrong``."""
    wait = wait_s(conn, username)
    if wait:
        raise TwoStepError("too_many_wrong", str(round(wait)))
    if step.component == "ak-stage-password":
        after = run.answer({"component": "ak-stage-password", "password": secret})
        wrong = after.component == "ak-stage-password"
    elif step.component == "ak-stage-authenticator-validate":
        code = "".join(secret.split())
        after = run.answer({"component": "ak-stage-authenticator-validate", "code": code})
        wrong = after.component == "ak-stage-authenticator-validate"
    else:
        raise TwoStepError("authentik_down")
    if wrong:
        note_failure(conn, username)
        raise TwoStepError("secret_wrong")
    clear_failures(conn, username)
    return after


def confirm_identity(conn, username: str, linked: str, secret: str, *, http=None) -> None:
    """Raise TwoStepError unless *secret* is this person's code (or password, without two-step)."""
    if not secret:
        raise TwoStepError("secret_missing")
    run = FlowRun(_base_url(conn), CONFIRM_FLOW, http=http)
    step = _prove(conn, username, run, _identify(run, linked), secret)
    if not step.done:
        raise TwoStepError("authentik_down")


def start_setup(conn, username: str, linked: str, secret: str, app: str, *, http=None) -> str:
    """Prove it's them, then return the otpauth:// address for the authenticator app."""
    if not secret:
        raise TwoStepError("secret_missing")
    run = FlowRun(_base_url(conn), SETUP_FLOW, http=http)
    step = _prove(conn, username, run, _identify(run, linked), secret)
    if step.component != "ak-stage-authenticator-totp" or not step.data.get("config_url"):
        raise TwoStepError("authentik_down")
    _save_run(conn, username, SETUP_FLOW, run.cookies(), app if app in APP_NAMES else "other")
    return str(step.data["config_url"])


def finish_setup(conn, username: str, code: str, *, http=None) -> tuple[list[str], str]:
    """Check the app's first code. Return the new backup codes and the app's key."""
    saved = _load_run(conn, username)
    if not saved or saved[0] != SETUP_FLOW:
        raise TwoStepError("setup_expired")
    _flow, cookies, app = saved
    run = FlowRun(_base_url(conn), SETUP_FLOW, cookies, http=http)
    step = run.answer({"component": "ak-stage-authenticator-totp", "code": "".join(code.split())})
    if step.component == "ak-stage-authenticator-totp":
        _save_run(conn, username, SETUP_FLOW, run.cookies(), app)
        raise TwoStepError("code_wrong_app")
    drop_run(conn, username)
    codes = _take_codes(run, step)
    return codes, app


def new_backup_codes(conn, username: str, linked: str, secret: str, *, http=None) -> list[str]:
    run = FlowRun(_base_url(conn), BACKUP_FLOW, http=http)
    step = _prove(conn, username, run, _identify(run, linked), secret)
    return _take_codes(run, step)


def _take_codes(run: FlowRun, step: Step) -> list[str]:
    if step.component != "ak-stage-authenticator-static":
        raise TwoStepError("authentik_down")
    codes = [str(c) for c in step.data.get("codes") or []]
    done = run.answer({"component": "ak-stage-authenticator-static"})
    if not done.done or not codes:
        raise TwoStepError("authentik_down")
    return codes


# ---------------------------------------------------------------------------
# Devices (admin API)


def _client(conn):
    from aird.core.authentik_directory import AuthentikError, client_from_conn

    try:
        return client_from_conn(conn)
    except AuthentikError as exc:
        raise TwoStepError("authentik_down") from exc


def remote_user(conn, linked: str, client=None) -> dict[str, Any]:
    from aird.core.authentik_directory import AuthentikError

    client = client or _client(conn)
    try:
        user = client.get_user(linked)
    except AuthentikError as exc:
        raise TwoStepError("authentik_down") from exc
    if not isinstance(user, dict) or user.get("pk") is None:
        raise TwoStepError("not_linked")
    return user


def devices(conn, user_pk: int, client=None) -> dict[str, Any]:
    """The person's authenticator apps and how many backup codes are left."""
    from aird.core.authentik_directory import AuthentikError

    client = client or _client(conn)
    try:
        listed = client._request("GET", f"/authenticators/admin/all/?user={int(user_pk)}")
        static = client._request("GET", "/authenticators/admin/static/?page_size=200")
    except AuthentikError as exc:
        raise TwoStepError("authentik_down") from exc
    apps = []
    for item in listed if isinstance(listed, list) else []:
        if item.get("meta_model_name") == TOTP_TYPE and item.get("confirmed"):
            apps.append(
                {
                    "id": str(item.get("pk")),
                    "name": str(item.get("name") or ""),
                    "createdAt": item.get("created"),
                    "lastUsedAt": item.get("last_used"),
                }
            )
    rows = static.get("results", []) if isinstance(static, dict) else static or []
    left: int | None = None
    static_ids = []
    for item in rows:
        if int((item.get("user") or {}).get("pk") or -1) != int(user_pk):
            continue
        static_ids.append(int(item["pk"]))
        left = (left or 0) + len(item.get("token_set") or [])
    return {"apps": apps, "backupCodes": left, "staticIds": static_ids}


def name_newest_app(conn, user_pk: int, app: str, before: set[str], client=None) -> None:
    """Give the app just added a name people recognise ("Google Authenticator")."""
    from aird.core.authentik_directory import AuthentikError

    client = client or _client(conn)
    try:
        now = devices(conn, user_pk, client)
        for item in now["apps"]:
            if item["id"] not in before:
                client._request(
                    "PATCH", f"/authenticators/admin/totp/{int(item['id'])}/", {"name": APP_NAMES.get(app, APP_NAMES["other"])}
                )
    except (AuthentikError, TwoStepError, ValueError):
        logger.warning("The new authenticator was not renamed", exc_info=True)


def keep_newest_codes(conn, user_pk: int, client=None) -> None:
    """After new backup codes are made, the old ones stop working."""
    client = client or _client(conn)
    ids = sorted(devices(conn, user_pk, client)["staticIds"])
    for pk in ids[:-1]:
        _delete(client, f"/authenticators/admin/static/{pk}/")


def remove_app(conn, user_pk: int, device_id: str, client=None) -> dict[str, Any]:
    """Remove one authenticator app. Removing the last one also removes the backup codes."""
    client = client or _client(conn)
    state = devices(conn, user_pk, client)
    if device_id not in {item["id"] for item in state["apps"]}:
        raise TwoStepError("not_found")
    _delete(client, f"/authenticators/admin/totp/{int(device_id)}/")
    if len(state["apps"]) == 1:
        for pk in state["staticIds"]:
            _delete(client, f"/authenticators/admin/static/{pk}/")
    return devices(conn, user_pk, client)


def _delete(client, path: str) -> None:
    from aird.core.authentik_directory import AuthentikError

    try:
        client._request("DELETE", path)
    except AuthentikError as exc:
        raise TwoStepError("authentik_down") from exc
