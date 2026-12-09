"""Invite queue, Authentik settings, and the enrollment webhook."""

from __future__ import annotations

import json
import logging

import tornado.web

from aird.core.authentik_directory import (
    AuthentikError,
    client_from_conn,
    directory_enabled,
    load_directory,
    public_directory,
    save_directory,
    webhook_allowed,
)
from aird.core.directory_users import create_linked_user
from aird.core.invite_provision import DONE_ERRORS, provision_enrolled, username_available
from aird.core.invite_send import dispatch_invite
from aird.db.audit import log_audit
from aird.db.invites import (
    claim_pending,
    get_invite,
    insert_direct,
    list_invites,
    nominate,
    prepare_resend,
    reject_pending,
)
from aird.email.budget import LIMIT_MESSAGE
from aird.handlers.base_handler import BaseHandler, require_admin

logger = logging.getLogger(__name__)

EMAIL_LOCK_NOTE = (
    "This email cannot be changed after it is set. Ask an admin to change it. "
    "Changing it yourself is planned for a later version of Aird."
)


class AdminInvitesHandler(BaseHandler):
    @tornado.web.authenticated
    @require_admin(deny_status=403, deny_body="Access denied")
    def get(self):
        conn = self.db_conn
        self.render(
            "admin_invites.html",
            invites=list_invites(conn) if conn is not None else [],
            settings=public_directory(conn),
            error=None,
            notice=None,
            email_note=EMAIL_LOCK_NOTE,
        )

    @tornado.web.authenticated
    @require_admin(deny_status=403, deny_body="Access denied")
    def post(self):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            self.write("Database not available")
            return
        action = self.get_argument("action", "")
        error = None
        notice = None
        if action == "settings":
            error = _save_settings(self, conn)
            notice = None if error else "Settings saved"
        elif action == "approve":
            error = _approve(self, conn)
        elif action == "reject":
            error = _reject(self, conn)
        elif action == "direct":
            error = _direct(self, conn)
        elif action == "resend":
            error = _resend(self, conn)
        elif action == "link":
            error = _link(self, conn)
        else:
            error = "Unknown action"
        self.render(
            "admin_invites.html",
            invites=list_invites(conn),
            settings=public_directory(conn),
            error=error,
            notice=notice,
            email_note=EMAIL_LOCK_NOTE,
        )


class AuthentikEnrollWebhook(BaseHandler):
    def check_xsrf_cookie(self):
        return

    def post(self):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            return
        cfg = load_directory(conn)
        if not webhook_allowed(
            str(self.request.remote_ip or ""),
            str(self.request.headers.get("Authorization") or ""),
            cfg.get("webhook_token") or "",
        ):
            self.set_status(403)
            return
        try:
            payload = json.loads(self.request.body.decode("utf-8") or "{}")
        except (UnicodeError, ValueError):
            payload = {}
        username = ""
        if isinstance(payload, dict):
            username = str(payload.get("username") or "").strip()
        if not username:
            self.set_status(400)
            self.write({"error": "username required"})
            return
        try:
            client = client_from_conn(conn)
        except AuthentikError:
            self.set_status(503)
            return
        error = provision_enrolled(conn, client, username)
        if error:
            done = error in DONE_ERRORS
            if not done:
                # Without this line a refused enrollment leaves no reason behind.
                logger.warning("Enrollment of %r was not linked: %s", username[:80], error)
            # 409 means "already done", which Authentik treats as success.
            # Anything else makes Authentik tell the person to contact an admin.
            self.set_status(409 if done else 422)
            self.write({"error": error})
            return
        log_audit(
            conn,
            "invite_enrolled",
            username=username,
            details="enrolled from Authentik",
            ip=self.request.remote_ip,
        )
        self.set_status(204)


class AuthentikUsernameCheck(BaseHandler):
    """POST /api/authentik/username: may an invitee take this username?

    Called by the Authentik enrollment prompt, with the webhook bearer token,
    before the Authentik account exists.
    """

    def check_xsrf_cookie(self):
        return

    def post(self):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            return
        cfg = load_directory(conn)
        if not webhook_allowed(
            str(self.request.remote_ip or ""),
            str(self.request.headers.get("Authorization") or ""),
            cfg.get("webhook_token") or "",
        ):
            self.set_status(403)
            return
        try:
            payload = json.loads(self.request.body.decode("utf-8") or "{}")
        except (UnicodeError, ValueError):
            payload = {}
        username = ""
        if isinstance(payload, dict):
            username = str(payload.get("username") or "").strip()
        try:
            available = username_available(conn, username)
        except Exception:
            logger.warning("Username check failed", exc_info=True)
            self.set_status(503)
            self.write({"error": "Could not check that username"})
            return
        self.write({"available": bool(available)})


def _save_settings(handler, conn) -> str | None:
    try:
        save_directory(
            conn,
            {
                "enabled": handler.get_argument("enabled", "off") == "on",
                "base_url": handler.get_argument("base_url", ""),
                "token": handler.get_argument("token", ""),
                "flow_id": handler.get_argument("flow_id", ""),
                "from_address": handler.get_argument("from_address", ""),
                "public_base": handler.get_argument("public_base", ""),
                "relay_port": handler.get_argument("relay_port", "2525"),
            },
        )
    except ValueError as exc:
        return str(exc)
    return None


def _approve(handler, conn) -> str | None:
    try:
        invite_id = int(handler.get_argument("invite_id", "0"))
    except ValueError:
        return "Invite not found"
    # One mailbox per person by default: a nomination gets the full account
    # unless the admin unticks it, like an invite sent from Admin > Users.
    estate = handler.get_argument("estate", "off") == "on"
    invite = claim_pending(conn, invite_id, estate=estate)
    if invite is None:
        return "That nomination is no longer pending"
    return _dispatch(handler, conn, invite, "invite_sent")


def _direct(handler, conn) -> str | None:
    email = handler.get_argument("email", "")
    invite = insert_direct(conn, email, _actor(handler), estate=True)
    if invite is None:
        return "That email is already invited or already has an account"
    return _dispatch(handler, conn, invite, "invite_sent")


def _resend(handler, conn) -> str | None:
    try:
        invite_id = int(handler.get_argument("invite_id", "0"))
    except ValueError:
        return "Invite not found"
    current = get_invite(conn, invite_id)
    invite = prepare_resend(conn, invite_id)
    if invite is None:
        return "That invite cannot be sent again"
    if current and current.get("authentik_invite_id"):
        invite["authentik_invite_id"] = current["authentik_invite_id"]
    return _dispatch(handler, conn, invite, "invite_resent")


def _reject(handler, conn) -> str | None:
    try:
        invite_id = int(handler.get_argument("invite_id", "0"))
    except ValueError:
        return "Invite not found"
    if not reject_pending(conn, invite_id):
        return "That nomination is no longer pending"
    log_audit(conn, "invite_rejected", username=_actor(handler), details=f"id={invite_id}")
    return None


def _link(handler, conn) -> str | None:
    username = handler.get_argument("username", "").strip()
    try:
        client = client_from_conn(conn)
    except AuthentikError as exc:
        return str(exc)
    error = provision_enrolled(conn, client, username)
    if error:
        return error
    log_audit(conn, "invite_enrolled", username=username, details="linked by admin")
    return None


def _dispatch(handler, conn, invite: dict, action: str) -> str | None:
    if not directory_enabled(conn):
        from aird.db.invites import mark_pending

        mark_pending(conn, int(invite["id"]))
        return "Configure Authentik before sending invites"
    try:
        client = client_from_conn(conn)
    except AuthentikError as exc:
        from aird.db.invites import mark_pending

        mark_pending(conn, int(invite["id"]))
        return str(exc)
    error = dispatch_invite(conn, client, invite)
    if error:
        return error
    log_audit(
        conn,
        action,
        username=_actor(handler),
        details=f"email={invite['email']}",
        ip=handler.request.remote_ip,
    )
    return None


def _actor(handler) -> str:
    user = handler.current_user if isinstance(handler.current_user, dict) else {}
    return str(user.get("username") or "")


def nominate_email(conn, email: str, username: str) -> str | None:
    if not username:
        return "Sign in before nominating an email"
    return nominate(conn, email, username)


def linked_create_context(conn) -> dict:
    """Groups and roles for the create-user form. Empty when Authentik is off."""
    info = public_directory(conn)
    groups: list[dict] = []
    roles: list[dict] = []
    error = None
    if directory_enabled(conn):
        try:
            client = client_from_conn(conn)
            groups = client.list_groups()
            roles = client.list_roles()
        except AuthentikError as exc:
            error = str(exc)
    return {
        "authentik": info,
        "groups": groups,
        "roles": roles,
        "authentik_error": error,
        "email_note": EMAIL_LOCK_NOTE,
        "limit_message": LIMIT_MESSAGE,
    }


def create_user_in_directory(conn, client, form: dict, known_groups, known_roles):
    user, token = create_linked_user(
        conn,
        client,
        username=form["username"],
        password=form["password"],
        role=form["role"],
        name=form.get("ak_name") or "",
        email=form.get("ak_email") or "",
        is_active=form.get("ak_active") == "on",
        path=form.get("ak_path") or "users",
        user_type=form.get("ak_type") or "internal",
        groups=form.get("groups") or [],
        roles=form.get("roles") or [],
        attributes_raw=form.get("ak_attributes") or "{}",
        confirm_superuser=form.get("confirm_superuser") == "on",
        known_groups=known_groups,
        known_roles=known_roles,
    )
    log_audit(
        conn,
        "admin_create_user",
        username=form.get("actor") or "",
        details=(
            f"user={form['username']} type={form.get('ak_type') or 'internal'} "
            f"email={form.get('ak_email') or ''}"
        ),
    )
    return user, token
