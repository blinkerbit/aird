"""The Authentik enrollment webhook and username check, and creating linked users."""

from __future__ import annotations

import json
import logging

from aird.core.authentik_directory import (
    AuthentikError,
    client_from_conn,
    directory_enabled,
    load_directory,
    public_directory,
    webhook_allowed,
)
from aird.core.directory_users import create_linked_user
from aird.core.invite_provision import DONE_ERRORS, provision_enrolled, username_available
from aird.db.audit import log_audit
from aird.email.budget import LIMIT_MESSAGE
from aird.handlers.base_handler import BaseHandler

logger = logging.getLogger(__name__)

EMAIL_LOCK_NOTE = (
    "This email cannot be changed after it is set. Ask an admin to change it. "
    "Changing it yourself is planned for a later version of Aird."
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
