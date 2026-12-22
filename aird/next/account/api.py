"""JSON endpoints behind Profile: ``/api/account/*``.

The old profile page did all of this with form posts that re-rendered the
page. Each endpoint here calls the same functions in ``aird/core``,
``aird/mail`` and ``aird/db`` and answers JSON in the shared formats
(``aird/next/contracts/wire.schema.json``: Account*, AppPassword*, ...).
Errors are ``ApiError`` bodies whose ``detail`` is a stable code from
:mod:`aird.next.account.errors`.

What changed on purpose (see docs/build-notes/cutover-ledger/account.md):

* Changing the password signs out every other session, as the forced change
  already did, and writes an audit entry. A wrong current password counts
  toward a limit (5 in 15 minutes), and checking it does not touch
  ``last_login``.
* Sessions are named by an opaque handle, never by their id: the id is the
  session's credential.
* The hidden "Aird" app password that Aird itself uses is never listed, so it
  can't be revoked by mistake.

Everything answers ``403 forbidden`` / ``token_session`` for access-token
sign-ins, which have no account to manage.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import re
import threading
import time
from typing import Any
from urllib.parse import urlparse

from aird.next.account.errors import refuse
from aird.next.core.http import ApiError, NextJsonHandler

logger = logging.getLogger(__name__)

#: Sign-ins with an access token, not an account.
TOKEN_USERNAMES = frozenset({"token_user", "admin_token", "token_authenticated", "admin_token_authenticated"})
#: Longest password accepted (as the sign-in form).
PASSWORD_MAX = 32768
#: Wrong current passwords allowed per person in WRONG_WINDOW_S.
WRONG_LIMIT = 5
WRONG_WINDOW_S = 15 * 60

_CONTROL = re.compile(r"[\x00-\x08\x0e-\x1f]")
_APP_PASSWORD_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_HANDLE = re.compile(r"^[0-9a-f]{32}$")


def form_text(value: Any) -> str:
    """A field cleaned the way Tornado cleans form fields (control characters, outer spaces).

    Passwords set here must match what the sign-in form sends, and that form's
    fields are cleaned like this.
    """
    return _CONTROL.sub(" ", value if isinstance(value, str) else "").strip()


class _WrongPasswords:
    """Wrong current passwords per person, in this process."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._seen: dict[str, list[float]] = {}

    def _recent(self, username: str, now: float) -> list[float]:
        return [t for t in self._seen.get(username, []) if now - t < WRONG_WINDOW_S]

    def wait_s(self, username: str) -> float:
        now = time.monotonic()
        with self._lock:
            recent = self._recent(username, now)
            self._seen[username] = recent
            if len(recent) < WRONG_LIMIT:
                return 0.0
            return max(1.0, WRONG_WINDOW_S - (now - recent[0]))

    def note(self, username: str) -> None:
        now = time.monotonic()
        with self._lock:
            self._seen[username] = [*self._recent(username, now), now]

    def clear(self, username: str) -> None:
        with self._lock:
            self._seen.pop(username, None)


wrong_passwords = _WrongPasswords()


def _iso(value: Any) -> str | None:
    text = str(value or "").strip()
    return text or None


class AccountHandler(NextJsonHandler):
    """Base for /api/account/*: a database and a real account."""

    max_body_bytes = 64 * 1024

    @property
    def conn(self):
        if self.db_conn is None:
            raise ApiError(503, "unavailable", "no_database")
        return self.db_conn

    def is_token_session(self) -> bool:
        return self.username in TOKEN_USERNAMES

    def account(self) -> dict[str, Any]:
        """The signed-in person's users row; 403 token_session for access tokens."""
        if self.is_token_session():
            raise ApiError(403, "forbidden", "token_session")
        from aird.db.users import get_user_by_username

        row = get_user_by_username(self.conn, self.username)
        if not row:
            raise ApiError(404, "not_found", "account")
        return dict(row)

    def mail_on(self) -> bool:
        from aird.utils.util import is_feature_enabled

        return bool(is_feature_enabled("aird_mail", True))

    def need_mail(self) -> None:
        if not self.mail_on():
            raise ApiError(404, "not_found", "mail_off")

    def audit(self, action: str, details: str = "") -> None:
        from aird.db.audit import log_audit

        try:
            log_audit(self.conn, action, username=self.username, details=details or None, ip=self.request.remote_ip)
        except Exception:
            logger.warning("audit entry %s was not written", action, exc_info=True)


# ---------------------------------------------------------------------------
# Overview


def password_kind(handler: AccountHandler) -> tuple[str, str | None]:
    """How this person changes their password: local, authentik (with its URL) or ldap."""
    if handler.settings.get("ldap_server") is not None:
        return "ldap", None
    from aird.core.authentik_sso import password_change_url

    try:
        url = password_change_url(handler.conn)
    except Exception:
        logger.warning("Authentik settings could not be read", exc_info=True)
        url = ""
    if url:
        return "authentik", url
    return "local", None


def passkeys_on(handler: AccountHandler) -> bool:
    from aird.handlers.webauthn_handlers import _webauthn_enabled

    try:
        return bool(_webauthn_enabled(handler))
    except Exception:
        return False


def avatar_state(handler: AccountHandler, username: str) -> dict[str, Any]:
    from aird.constants import ROOT_DIR
    from aird.core.avatar import AVATAR_COLORS, avatar_path, color_index

    try:
        has_photo = avatar_path(ROOT_DIR, username).is_file()
        index = int(color_index(handler.conn, username))
    except Exception:
        has_photo, index = False, 0
    return {
        "url": f"/api/avatar/{username}",
        "hasPhoto": bool(has_photo),
        "color": index,
        "colors": list(AVATAR_COLORS),
    }


def recovery_state(handler: AccountHandler, username: str, *, with_confirm: bool = True) -> dict[str, Any]:
    """RecoveryEmailState: the address "Forgot password?" uses, whether it was proved, and a change waiting for its code."""
    from aird.core.recovery_email import current_state, pending_change
    from aird.mail.settings import mail_domain

    try:
        current = current_state(handler.conn, username)
    except Exception:
        logger.warning("recovery email state could not be read", exc_info=True)
        current = {"email": "", "verified": None}
    try:
        pending = pending_change(handler.conn, username)
    except Exception:
        pending = ""
    confirm = "password"
    if with_confirm:
        from aird.next.account.two_step import confirm_with

        try:
            confirm = confirm_with(handler.conn, handler.account())
        except ApiError:
            confirm = "password"
    return {
        "email": current.get("email") or None,
        "verified": current.get("verified"),
        "pending": pending or None,
        "domain": mail_domain() or "",
        "confirmWith": confirm,
    }


class OverviewHandler(AccountHandler):
    """GET /api/account: who you are and what Profile can change for you."""

    async def get(self) -> None:
        import asyncio

        username = self.username
        if self.is_token_session():
            self.send_json(
                {
                    "username": username,
                    "displayName": "",
                    "role": "admin" if username.startswith("admin") else "user",
                    "token": True,
                    "createdAt": None,
                    "lastLogin": None,
                    "password": {"kind": "none", "url": None},
                    "recovery": None,
                    "storage": None,
                    "avatar": None,
                    "passkeys": False,
                    "mail": self.mail_on(),
                }
            )
            return
        row = self.account()
        kind, url = password_kind(self)
        from aird.db.quota import get_user_quota

        quota = get_user_quota(self.conn, username)
        storage = None
        if quota.get("quota_bytes") is not None:
            storage = {"usedBytes": int(quota.get("used_bytes") or 0), "quotaBytes": int(quota["quota_bytes"])}
        self.send_json(
            {
                "username": username,
                "displayName": str(row.get("display_name") or ""),
                "role": "admin" if row.get("role") == "admin" else "user",
                "token": False,
                "createdAt": _iso(row.get("created_at")),
                "lastLogin": _iso(row.get("last_login")),
                "password": {"kind": kind, "url": url},
                "recovery": await asyncio.to_thread(recovery_state, self, username),
                "storage": storage,
                "avatar": avatar_state(self, username),
                "passkeys": passkeys_on(self),
                "mail": self.mail_on(),
            }
        )


# ---------------------------------------------------------------------------
# Password


class PasswordHandler(AccountHandler):
    """POST /api/account/password {current, new}: change the Aird password."""

    def post(self) -> None:
        row = self.account()
        body = self.json_body()
        current = form_text(body.get("current"))
        new = form_text(body.get("new"))
        kind, _url = password_kind(self)
        if kind != "local":
            raise ApiError(409, "conflict", f"managed_by_{kind}")
        if len(current) > PASSWORD_MAX or len(new) > PASSWORD_MAX:
            raise ApiError(400, "bad_request", "too_long")
        if not new:
            raise ApiError(400, "bad_request", "password_missing")
        username = self.username
        wait = wrong_passwords.wait_s(username)
        if wait:
            raise ApiError(429, "rate_limited", "too_many_wrong", retry_after=round(wait))
        from aird.db.users import verify_password

        if not verify_password(current, str(row.get("password_hash") or "")):
            wrong_passwords.note(username)
            self.audit("password_change_refused", "wrong current password")
            raise ApiError(400, "bad_request", "password_wrong")
        if new == current:
            raise ApiError(400, "bad_request", "password_same")
        from aird.core.security import validate_password

        valid, message = validate_password(new)
        if not valid:
            raise refuse(message)
        service = self.get_service("user_service")
        if service is None:
            from aird.services.user_service import UserService

            service = UserService()
        try:
            ok = service.update_user(self.conn, int(row["id"]), password=new, must_change_password=False)
        except Exception:
            logger.exception("password change failed for %s", username)
            ok = False
        if not ok:
            raise ApiError(503, "unavailable", "not_saved")
        wrong_passwords.clear(username)
        from aird.db.sessions import revoke_other_sessions

        keep = str(self.get_session_id() or "")
        signed_out = revoke_other_sessions(self.conn, username, keep) if keep else 0
        self.audit("password_change", f"signed out {signed_out} other session(s)")
        self.send_json({"signedOutOthers": int(signed_out)})


# ---------------------------------------------------------------------------
# Recovery email


def _send_system():
    """The mail sender, looked up when used (tests replace it)."""
    from aird.core import recovery_email

    return recovery_email.send_system


class RecoveryEmailHandler(AccountHandler):
    """GET the recovery email; POST {email} sends a code to a new one."""

    def get(self) -> None:
        self.account()
        self.send_json(recovery_state(self, self.username))

    async def post(self) -> None:
        """POST {email, confirm}: a new address needs "is it you?" first (the
        authenticator code when two-step sign-in is on, otherwise the password).
        Sending a code to the current, unproved address needs nothing more."""
        import asyncio

        from aird.core.recovery_email import current_state, start_change
        from aird.db.invites import normalize_email
        from aird.next.account.two_step import check_identity

        account = self.account()
        body = self.json_body()
        email = form_text(body.get("email"))
        if len(email) > 320:
            raise ApiError(400, "bad_request", "email_invalid")
        confirm = body.get("confirm")
        secret = confirm.strip() if isinstance(confirm, str) else ""
        current = await asyncio.to_thread(current_state, self.conn, self.username)
        if current.get("verified") is None:
            raise ApiError(503, "unavailable", "authentik_down")
        changing = normalize_email(email) != normalize_email(current.get("email") or "")
        if changing:
            if not secret:
                raise ApiError(400, "bad_request", "secret_missing")
            await asyncio.to_thread(check_identity, self.conn, account, secret)
        error = start_change(self.conn, self.username, email, send=_send_system(), current=current)
        if error:
            raise refuse(error)
        self.audit("recovery_email_code_sent", "new address" if changing else "verify current address")
        self.send_json(await asyncio.to_thread(recovery_state, self, self.username))


class RecoveryConfirmHandler(AccountHandler):
    """POST {code}: the code from the email makes the new address the recovery email."""

    def post(self) -> None:
        self.account()
        code = form_text(self.json_body().get("code"))
        if len(code) > 12:
            raise ApiError(400, "bad_request", "code_wrong")
        from aird.core.recovery_email import finish_change

        error = finish_change(self.conn, self.username, code, send=_send_system())
        if error:
            status = 503 if error.startswith("Could not update your sign-in account") else 400
            raise refuse(error, status)
        self.audit("recovery_email_change")
        self.send_json(recovery_state(self, self.username))


class RecoveryPendingHandler(AccountHandler):
    """DELETE: forget a change that waits for its code."""

    def delete(self) -> None:
        self.account()
        from aird.core.recovery_email import cancel_change

        cancel_change(self.conn, self.username)
        self.send_json(recovery_state(self, self.username))


# ---------------------------------------------------------------------------
# App passwords (mail apps)


def _shared_mailboxes(conn: Any, username: str, shared_for_user: Any) -> list[dict[str, str]]:
    # The feed link must answer even when the mail tables can't be read (the
    # contract probes take the feed token from this reply).
    try:
        rows = shared_for_user(conn, username)
    except Exception:
        logger.warning("shared mailboxes for %s could not be read", username, exc_info=True)
        return []
    return [{"address": str(row["address"]), "name": str(row.get("name") or "")} for row in rows]


def _mail_login(handler: AccountHandler, username: str) -> str | None:
    try:
        from aird.mail.identity import own_address

        return own_address(handler.conn, username) or None
    except Exception:
        return None


class AppPasswordsHandler(AccountHandler):
    """GET the app passwords; POST {label} makes one (its secret is shown once)."""

    def get(self) -> None:
        self.account()
        self.need_mail()
        from aird.mail import app_passwords
        from aird.mail.stalwart import SERVICE_PASSWORD_LABEL

        username = self.username
        has_mailbox = app_passwords.has_mailbox(self.conn, username)
        items: list[dict[str, Any]] = []
        reachable = True
        if has_mailbox:
            account = str((self._mailbox() or {}).get("stalwart_id") or "")
            client = app_passwords._client(timeout=5)
            if client is None:
                reachable = False
            else:
                try:
                    found = client.list_app_passwords(account)
                except Exception:
                    logger.warning("app passwords were not listed for %s", username, exc_info=True)
                    found, reachable = [], False
                for item in found:
                    label = str(item.get("description") or "")
                    if label == SERVICE_PASSWORD_LABEL:
                        continue
                    items.append(
                        {"id": str(item.get("id") or ""), "label": label, "createdAt": _iso(item.get("created"))}
                    )
        self.send_json({"hasMailbox": has_mailbox, "reachable": reachable, "login": _mail_login(self, username), "items": items})

    def _mailbox(self) -> dict[str, Any] | None:
        from aird.mail import store

        try:
            return store.mailbox_row(self.conn, self.username)
        except Exception:
            return None

    def post(self) -> None:
        self.account()
        self.need_mail()
        from aird.mail import app_passwords
        from aird.mail.stalwart import SERVICE_PASSWORD_LABEL

        label = app_passwords.clean_label(form_text(self.json_body().get("label")))
        if label == SERVICE_PASSWORD_LABEL:
            raise ApiError(400, "bad_request", "label_reserved")
        secret, error = app_passwords.create_for(self.conn, self.username, label)
        if error:
            raise refuse(error, 503 if error == app_passwords.MAIL_DOWN else 400)
        self.audit("app_password_create", label)
        self.send_json({"label": label, "secret": secret, "login": _mail_login(self, self.username)}, status=201)


class AppPasswordHandler(AccountHandler):
    """DELETE /api/account/app-passwords/<id>: sign that app out of mail."""

    def delete(self, password_id: str) -> None:
        self.account()
        self.need_mail()
        if not _APP_PASSWORD_ID.match(password_id or ""):
            raise ApiError(404, "not_found")
        from aird.mail import app_passwords
        from aird.mail.stalwart import SERVICE_PASSWORD_LABEL

        username = self.username
        client = app_passwords._client(timeout=10) if app_passwords.has_mailbox(self.conn, username) else None
        if client is not None:
            # Never the password Aird itself uses to reach this mailbox.
            from aird.mail import store

            account = str((store.mailbox_row(self.conn, username) or {}).get("stalwart_id") or "")
            try:
                found = client.list_app_passwords(account)
            except Exception:
                found = []
            for item in found:
                if str(item.get("id")) == password_id and str(item.get("description") or "") == SERVICE_PASSWORD_LABEL:
                    raise ApiError(404, "not_found")
        error = app_passwords.revoke_for(self.conn, username, password_id)
        if error:
            raise refuse(error, 503 if error == app_passwords.MAIL_DOWN else 400)
        self.audit("app_password_revoke", password_id)
        self.set_status(204)
        self.finish()


# ---------------------------------------------------------------------------
# Mail settings: calendar feed and copies, shared mailboxes


def _host_of(url: str) -> str:
    try:
        return urlparse(url).hostname or ""
    except ValueError:
        return ""


class MailSettingsHandler(AccountHandler):
    """GET /api/account/mail: the mailbox, shared mailboxes, calendar feed and copies."""

    def get(self) -> None:
        self.account()
        self.need_mail()
        from aird.mail import app_passwords, store
        from aird.mail.settings import MAIL_QUOTA_BYTES, OUTBOUND_PER_DAY
        from aird.mail.shared import shared_for_user
        from aird.services.email_service import public_base_url

        username = self.username
        token = store.ensure_feed_token(self.conn, username)
        feed = f"{public_base_url()}/calendar/feed/{token}.ics"
        webcal = feed.replace("https://", "webcal://", 1).replace("http://", "webcal://", 1)
        copies = [
            {"id": int(item["id"]), "label": str(item.get("label") or ""), "host": _host_of(str(item.get("url") or ""))}
            for item in store.list_connections(self.conn, username)
        ]
        self.send_json(
            {
                "address": _mail_login(self, username),
                "hasMailbox": app_passwords.has_mailbox(self.conn, username),
                "quotaBytes": MAIL_QUOTA_BYTES,
                "sendPerDay": OUTBOUND_PER_DAY,
                "shared": _shared_mailboxes(self.conn, username, shared_for_user),
                "feedUrl": feed,
                "webcalUrl": webcal,
                "calendarCopies": copies,
            }
        )


class CalendarCopiesHandler(AccountHandler):
    """POST {label, url, username, password}: copy events to another CalDAV calendar."""

    def post(self) -> None:
        self.account()
        self.need_mail()
        body = self.json_body()
        label = form_text(body.get("label"))[:80]
        url = form_text(body.get("url"))
        login = form_text(body.get("username"))
        secret = form_text(body.get("password"))
        from aird.mail import store
        from aird.mail.actions import add_calendar_copy

        before = {int(item["id"]) for item in store.list_connections(self.conn, self.username)}
        error = add_calendar_copy(self.conn, self.username, label, url, login, secret)
        if error:
            raise refuse(error, 503 if error.startswith("The server is not ready") else 400)
        added = [item for item in store.list_connections(self.conn, self.username) if int(item["id"]) not in before]
        if not added:
            raise ApiError(503, "unavailable", "not_saved")
        item = added[-1]
        self.audit("calendar_copy_add", _host_of(str(item.get("url") or "")))
        self.send_json(
            {"id": int(item["id"]), "label": str(item.get("label") or ""), "host": _host_of(str(item.get("url") or ""))},
            status=201,
        )


class CalendarCopyHandler(AccountHandler):
    """DELETE /api/account/calendar-copies/<id>."""

    def delete(self, copy_id: str) -> None:
        self.account()
        self.need_mail()
        from aird.mail import store

        if not store.delete_connection(self.conn, self.username, int(copy_id)):
            raise ApiError(404, "not_found")
        self.audit("calendar_copy_remove", copy_id)
        self.set_status(204)
        self.finish()


# ---------------------------------------------------------------------------
# Sessions


def session_handle(handler: AccountHandler, session_id: str) -> str:
    """An opaque name for a session that can't be used to sign in."""
    secret = handler.settings.get("cookie_secret") or ""
    key = secret.encode() if isinstance(secret, str) else bytes(secret)
    return hmac.new(key or b"aird", f"session:{session_id}".encode(), hashlib.sha256).hexdigest()[:32]


class SessionsHandler(AccountHandler):
    """GET /api/account/sessions: where you are signed in."""

    def get(self) -> None:
        self.account()
        from aird.core.security import public_session_ip
        from aird.db.sessions import list_sessions_for_user

        current = self.get_session_id()
        items = []
        for row in list_sessions_for_user(self.conn, self.username):
            items.append(
                {
                    "handle": session_handle(self, str(row["id"])),
                    "client": "android" if row.get("client") == "android" else "web",
                    "device": str(row.get("user_agent") or "")[:512],
                    "ip": public_session_ip(row.get("ip_address")),
                    "createdAt": _iso(row.get("created_at")),
                    "lastActiveAt": _iso(row.get("last_active_at")),
                    "expiresAt": _iso(row.get("expires_at")),
                    "current": bool(current) and str(row["id"]) == str(current),
                }
            )
        items.sort(key=lambda item: not item["current"])
        self.send_json({"items": items})


class SessionHandler(AccountHandler):
    """DELETE /api/account/sessions/<handle>: sign that device out."""

    def delete(self, handle: str) -> None:
        self.account()
        if not _HANDLE.match(handle or ""):
            raise ApiError(404, "not_found")
        from aird.db.sessions import list_sessions_for_user, revoke_session_for_user

        username = self.username
        current = str(self.get_session_id() or "")
        for row in list_sessions_for_user(self.conn, username):
            session_id = str(row["id"])
            if not hmac.compare_digest(session_handle(self, session_id), handle):
                continue
            revoke_session_for_user(self.conn, session_id, username)
            this_one = session_id == current
            if this_one:
                from aird.handlers.auth_handlers import terminate_server_session

                terminate_server_session(self)
            self.audit("session_revoke", "this device" if this_one else row.get("client") or "web")
            self.send_json({"signedOut": this_one})
            return
        raise ApiError(404, "not_found")


class OtherSessionsHandler(AccountHandler):
    """POST /api/account/sessions/sign-out-others: keep only this one."""

    def post(self) -> None:
        self.account()
        current = str(self.get_session_id() or "")
        if not current:
            raise ApiError(409, "conflict", "no_session")
        from aird.db.sessions import revoke_other_sessions

        count = revoke_other_sessions(self.conn, self.username, current)
        self.audit("session_revoke_others", f"{count} session(s)")
        self.send_json({"signedOut": int(count)})


# ---------------------------------------------------------------------------
# Nominations


class NominationsHandler(AccountHandler):
    """POST {email}: suggest someone for an invite; an admin decides."""

    def post(self) -> None:
        self.account()
        email = form_text(self.json_body().get("email"))
        if len(email) > 320:
            raise ApiError(400, "bad_request", "email_invalid")
        from aird.db.invites import nominate

        error = nominate(self.conn, email, self.username)
        if error:
            raise refuse(error, 409 if "already" in error else 400)
        self.audit("invite_nominate", email.lower())
        self.send_json({"email": email.lower()}, status=201)


def routes() -> list[tuple[str, type]]:
    from aird.next.account.help import HelpHandler
    from aird.next.account.two_step import routes as two_step_routes

    return [
        (r"/api/account", OverviewHandler),
        (r"/api/account/help", HelpHandler),
        (r"/api/account/password", PasswordHandler),
        (r"/api/account/recovery-email", RecoveryEmailHandler),
        (r"/api/account/recovery-email/confirm", RecoveryConfirmHandler),
        (r"/api/account/recovery-email/pending", RecoveryPendingHandler),
        (r"/api/account/app-passwords", AppPasswordsHandler),
        (r"/api/account/app-passwords/([A-Za-z0-9_-]{1,64})", AppPasswordHandler),
        (r"/api/account/mail", MailSettingsHandler),
        (r"/api/account/calendar-copies", CalendarCopiesHandler),
        (r"/api/account/calendar-copies/([0-9]{1,12})", CalendarCopyHandler),
        (r"/api/account/sessions", SessionsHandler),
        (r"/api/account/sessions/sign-out-others", OtherSessionsHandler),
        (r"/api/account/sessions/([0-9a-f]{32})", SessionHandler),
        (r"/api/account/nominations", NominationsHandler),
        *two_step_routes(),
    ]
