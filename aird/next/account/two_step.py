"""``/api/account/two-step*``: two-step sign-in with an authenticator app.

The work is in :mod:`aird.core.two_step`, which runs Authentik's own flows from
the server. Every change asks "is it you?" first: the authenticator code when
two-step sign-in is on, otherwise the password. Answers are ``TwoStepState``,
``TwoStepSetup`` and ``TwoStepCodes`` in the wire schema.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from aird.next.account.api import AccountHandler
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

SECRET_MAX = 1024

_STATUS = {
    "secret_wrong": 400,
    "secret_missing": 400,
    "code_wrong_app": 400,
    "setup_expired": 409,
    "not_found": 404,
    "not_linked": 409,
    "denied": 403,
    "too_many_wrong": 429,
    "authentik_down": 503,
}


def api_error(exc) -> ApiError:
    """The ApiError for a TwoStepError."""
    code = getattr(exc, "code", "failed")
    status = _STATUS.get(code, 400)
    if code == "too_many_wrong":
        try:
            wait = float(str(exc))
        except ValueError:
            wait = 60.0
        return ApiError(429, "rate_limited", "too_many_wrong", retry_after=round(wait))
    error = {403: "forbidden", 404: "not_found", 409: "conflict", 503: "unavailable"}.get(status, "bad_request")
    return ApiError(status, error, code)


def linked_name(account: dict[str, Any]) -> str:
    return str(account.get("authentik_username") or "").strip()


def state_for(conn, account: dict[str, Any]) -> dict[str, Any]:
    """TwoStepState. Blocking: run it in a thread."""
    from aird.core import two_step

    linked = linked_name(account)
    if not linked:
        return {"available": False, "on": False, "apps": [], "backupCodes": None, "confirmWith": "password"}
    user = two_step.remote_user(conn, linked)
    found = two_step.devices(conn, int(user["pk"]))
    on = bool(found["apps"]) or bool(found["backupCodes"])
    return {
        "available": True,
        "on": bool(found["apps"]),
        "apps": found["apps"],
        "backupCodes": found["backupCodes"],
        "confirmWith": "code" if on else "password",
    }


def confirm_with(conn, account: dict[str, Any]) -> str:
    """'code' or 'password': what "is it you?" asks this person for."""
    try:
        return str(state_for(conn, account)["confirmWith"])
    except Exception:
        return "password"


def check_identity(conn, account: dict[str, Any], secret: str) -> None:
    """Raise ApiError unless *secret* proves it's them. Blocking."""
    from aird.core import two_step

    if len(secret) > SECRET_MAX:
        raise ApiError(400, "bad_request", "too_long")
    linked = linked_name(account)
    if not linked:
        from aird.db.users import verify_password

        if not secret:
            raise ApiError(400, "bad_request", "secret_missing")
        wait = two_step.wait_s(conn, str(account["username"]))
        if wait:
            raise ApiError(429, "rate_limited", "too_many_wrong", retry_after=round(wait))
        if not verify_password(secret, str(account.get("password_hash") or "")):
            two_step.note_failure(conn, str(account["username"]))
            raise ApiError(400, "bad_request", "secret_wrong")
        two_step.clear_failures(conn, str(account["username"]))
        return
    try:
        two_step.confirm_identity(conn, str(account["username"]), linked, secret)
    except two_step.TwoStepError as exc:
        raise api_error(exc) from exc


def tell_owner(conn, account: dict[str, Any], subject: str, line: str) -> None:
    """Best effort: a note to the verified recovery email about a security change."""
    from aird.core import recovery_email

    try:
        state = recovery_email.current_state(conn, str(account["username"]))
        if not state.get("verified") or not state.get("email"):
            return
        text = (
            f"{line}\n\nIf this was you, you can ignore this email.\n"
            "If it wasn't, change your password and contact your Aird admin straight away.\n"
        )
        recovery_email.send_system(state["email"], subject, text)
    except Exception:
        logger.warning("Could not send the two-step notice", exc_info=True)


class TwoStepBase(AccountHandler):
    def linked_account(self) -> tuple[dict[str, Any], str]:
        account = self.account()
        linked = linked_name(account)
        if not linked:
            raise ApiError(409, "conflict", "not_linked")
        return account, linked

    async def blocking(self, fn, *args):
        from aird.core.two_step import TwoStepError

        try:
            return await asyncio.to_thread(fn, *args)
        except TwoStepError as exc:
            raise api_error(exc) from exc

    def secret(self, body: dict[str, Any], key: str = "secret") -> str:
        value = body.get(key)
        text = value.strip() if isinstance(value, str) else ""
        if len(text) > SECRET_MAX:
            raise ApiError(400, "bad_request", "too_long")
        return text


class TwoStepHandler(TwoStepBase):
    """GET /api/account/two-step: on or off, the apps, backup codes left."""

    async def get(self) -> None:
        account = self.account()
        self.send_json(await self.blocking(state_for, self.conn, account))


class TwoStepSetupHandler(TwoStepBase):
    """POST {secret, app}: prove it's you; answers the QR code's address. DELETE: give up."""

    async def post(self) -> None:
        from aird.core import two_step

        account, linked = self.linked_account()
        body = self.json_body()
        secret = self.secret(body)
        app = str(body.get("app") or "other")
        if app not in two_step.APP_NAMES:
            app = "other"
        if not secret:
            raise ApiError(400, "bad_request", "secret_missing")
        url = await self.blocking(two_step.start_setup, self.conn, self.username, linked, secret, app)
        from urllib.parse import parse_qs, urlparse

        key = (parse_qs(urlparse(url).query).get("secret") or [""])[0]
        self.send_json({"otpauth": url, "key": key, "account": linked})

    def delete(self) -> None:
        from aird.core import two_step

        self.account()
        two_step.drop_run(self.conn, self.username)
        self.send_json({"ok": True})


class TwoStepVerifyHandler(TwoStepBase):
    """POST {code}: the app's first code. Turns two-step on and answers the backup codes."""

    async def post(self) -> None:
        from aird.core import two_step

        account, linked = self.linked_account()
        code = self.secret(self.json_body(), "code")
        if not code:
            raise ApiError(400, "bad_request", "code_wrong_app")

        def work():
            user = two_step.remote_user(self.conn, linked)
            before = {item["id"] for item in two_step.devices(self.conn, int(user["pk"]))["apps"]}
            codes, app = two_step.finish_setup(self.conn, self.username, code)
            two_step.name_newest_app(self.conn, int(user["pk"]), app, before)
            two_step.keep_newest_codes(self.conn, int(user["pk"]))
            tell_owner(
                self.conn,
                account,
                "Two-step sign-in was turned on",
                f"An authenticator app ({two_step.APP_NAMES.get(app, 'Authenticator app')}) was added to your Aird account.",
            )
            return codes

        codes = await self.blocking(work)
        self.audit("two_step_app_added")
        state = await self.blocking(state_for, self.conn, account)
        self.send_json({"codes": codes, "state": state})


class TwoStepBackupCodesHandler(TwoStepBase):
    """POST {secret}: new backup codes; the old ones stop working."""

    async def post(self) -> None:
        from aird.core import two_step

        account, linked = self.linked_account()
        secret = self.secret(self.json_body())
        if not secret:
            raise ApiError(400, "bad_request", "secret_missing")

        def work():
            codes = two_step.new_backup_codes(self.conn, self.username, linked, secret)
            user = two_step.remote_user(self.conn, linked)
            two_step.keep_newest_codes(self.conn, int(user["pk"]))
            return codes

        codes = await self.blocking(work)
        self.audit("two_step_backup_codes")
        state = await self.blocking(state_for, self.conn, account)
        self.send_json({"codes": codes, "state": state})


class TwoStepRemoveHandler(TwoStepBase):
    """POST {secret}: remove one authenticator app (the last one turns two-step off)."""

    async def post(self, device_id: str) -> None:
        from aird.core import two_step

        account, linked = self.linked_account()
        secret = self.secret(self.json_body())
        await self.blocking(check_identity, self.conn, account, secret)

        def work():
            user = two_step.remote_user(self.conn, linked)
            two_step.remove_app(self.conn, int(user["pk"]), device_id)
            state = state_for(self.conn, account)
            if not state["on"]:
                tell_owner(self.conn, account, "Two-step sign-in was turned off", "Two-step sign-in was turned off for your Aird account.")
            return state

        state = await self.blocking(work)
        self.audit("two_step_app_removed", "" if state["on"] else "two-step is off")
        self.send_json(state)


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/account/two-step", TwoStepHandler),
        (r"/api/account/two-step/setup", TwoStepSetupHandler),
        (r"/api/account/two-step/setup/verify", TwoStepVerifyHandler),
        (r"/api/account/two-step/backup-codes", TwoStepBackupCodesHandler),
        (r"/api/account/two-step/apps/([0-9]{1,12})/remove", TwoStepRemoveHandler),
    ]
