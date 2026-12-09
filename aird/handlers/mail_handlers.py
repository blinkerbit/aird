"""Help, password reset, mailbox library, and calendar feed."""

from __future__ import annotations

import sqlite3
from urllib.parse import urlencode

import tornado.web

from aird.db.sync import ThreadSafeConnection

from aird.handlers.auth_handlers import _profile_render
from aird.handlers.base_handler import BaseHandler

from aird.mail.actions import (
    add_calendar_copy,
    apply_library_tag,
    confirm_reset,
    library_for,
    remove_calendar_copy,
    request_reset,
)
from aird.core.recovery_email import cancel_change, finish_change, start_change
from aird.mail import app_passwords
from aird.mail.calendar import feed_ics
from aird.mail.profile import profile_context
from aird.mail.settings import support_address
from aird.mail import store
from aird.utils.util import is_feature_enabled


def _mail_on() -> bool:
    return is_feature_enabled("aird_mail", True)


def _as_db(conn):
    if isinstance(conn, (sqlite3.Connection, ThreadSafeConnection)):
        return conn
    return None


def _username(handler) -> str:
    user = handler.current_user
    if isinstance(user, dict):
        return str(user.get("username") or "")
    return str(user or "")


class HelpHandler(BaseHandler):
    def get(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        self.render("help.html", mail=profile_context(None, ""), support=support_address())


class ResetPasswordHandler(BaseHandler):
    def _authentik_owns_passwords(self) -> bool:
        """When Authentik is the only way in, send people to its password page."""
        from aird.core.authentik_sso import authentik_only, password_change_url

        if not authentik_only(self.db_conn):
            return False
        self.redirect(password_change_url(self.db_conn) or "/login")
        return True

    def get(self):
        if self._authentik_owns_passwords():
            return
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        self.render("reset_password.html", notice="", error="")

    def post(self):
        if self._authentik_owns_passwords():
            return
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        conn = _as_db(self.db_conn)
        if conn is None:
            self.render("reset_password.html", notice="", error="Password reset is unavailable.")
            return
        action = self.get_argument("action", "send")
        username = self.get_argument("username", "")
        if action == "confirm":
            error = confirm_reset(
                conn,
                username,
                self.get_argument("code", ""),
                self.get_argument("password", ""),
            )
            if error:
                self.render("reset_password.html", notice="", error=error)
                return
            self.render("reset_password.html", notice="Password updated. You can sign in.", error="")
            return
        self.render(
            "reset_password.html",
            notice=request_reset(conn, username),
            error="",
        )


def _library_owner(handler) -> tuple[str, str]:
    viewer = _username(handler)
    owner = viewer
    if handler.is_admin_user():
        requested = handler.get_argument("user", "").strip()
        if requested:
            owner = requested
    return viewer, owner


def _library_target(owner: str, viewer: str, error: str = "") -> str:
    query = {}
    if owner != viewer:
        query["user"] = owner
    if error:
        query["error"] = error
    return "/share" + (("?" + urlencode(query)) if query else "")


def _library_people(handler, conn) -> list[str]:
    if not handler.is_admin_user() or conn is None:
        return []
    try:
        return [
            str(row[0])
            for row in conn.execute(
                "SELECT username FROM users WHERE active = 1 ORDER BY username"
            ).fetchall()
            if row and row[0]
        ]
    except Exception:
        return []


class LibraryHandler(BaseHandler):
    def _library_page(self, error: str = ""):
        viewer, owner = _library_owner(self)
        conn = _as_db(self.db_conn)
        self.render(
            "library.html",
            library=library_for(conn, owner, viewer, self.is_admin_user()),
            people=_library_people(self, conn),
            viewer=viewer,
            error=error,
        )

    @tornado.web.authenticated
    def get(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        self.redirect("/share")

    @tornado.web.authenticated
    def post(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        viewer, owner = _library_owner(self)
        conn = _as_db(self.db_conn)
        error = apply_library_tag(
            conn,
            owner,
            self.get_argument("item", ""),
            self.get_argument("tag", ""),
            remove=self.get_argument("op", "add") == "remove",
            color=self.get_argument("color", ""),
        )
        if self.request.headers.get("X-Library-Tag") == "1":
            self.set_header("Content-Type", "application/json")
            if error:
                self.set_status(400)
            self.write({"ok": not error, "error": error or ""})
            return
        self.redirect(_library_target(owner, viewer, error or ""))


class CalendarFeedHandler(BaseHandler):
    def get(self, token: str):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        conn = _as_db(self.db_conn)
        if conn is None:
            self.set_status(404)
            self.finish("Not found")
            return
        username = store.username_for_feed(conn, token)
        if not username:
            self.set_status(404)
            self.finish("Not found")
            return
        body = feed_ics(conn, username)
        self.set_header("Content-Type", "text/calendar; charset=utf-8")
        self.set_header("Content-Disposition", "inline; filename=\"calendar.ics\"")
        self.finish(body)


RECOVERY_CODE_SENT = "Code sent. Enter it below to confirm the new recovery email."
RECOVERY_CHANGED = "Recovery email changed. Forgot password? now sends its link there."


def _profile_user_and_db(handler):
    user = handler.current_user if isinstance(handler.current_user, dict) else None
    conn = _as_db(handler.db_conn)
    if user is None or conn is None:
        handler.redirect("/profile")
        return None, None
    return user, conn


class ProfileRecoveryEmailHandler(BaseHandler):
    """POST /profile/recovery-email: send a code, confirm it, or cancel."""

    @tornado.web.authenticated
    def post(self):
        user, conn = _profile_user_and_db(self)
        if user is None:
            return
        username = str(user.get("username") or "")
        action = self.get_argument("action", "")
        error = None
        success = None
        if action == "send":
            error = start_change(conn, username, self.get_argument("email", ""))
            success = None if error else RECOVERY_CODE_SENT
        elif action == "confirm":
            error = finish_change(conn, username, self.get_argument("code", ""))
            success = None if error else RECOVERY_CHANGED
        elif action == "cancel":
            cancel_change(conn, username)
            success = "Change cancelled. Your recovery email is the same as before."
        else:
            error = "Unknown request."
        if error:
            self.set_status(400)
        _profile_render(self, user, error=error, success=success)


class ProfileAppPasswordHandler(BaseHandler):
    """POST /profile/app-passwords: make one for a mail app, or revoke one."""

    @tornado.web.authenticated
    def post(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        user, conn = _profile_user_and_db(self)
        if user is None:
            return
        username = str(user.get("username") or "")
        action = self.get_argument("action", "")
        if action == "create":
            label = app_passwords.clean_label(self.get_argument("label", ""))
            secret, error = app_passwords.create_for(conn, username, label)
            if error:
                self.set_status(400)
                _profile_render(self, user, error=error)
                return
            # The secret is in this page only; keep it out of every cache.
            self.set_header("Cache-Control", "no-store")
            _profile_render(
                self,
                user,
                success=f"App password made for {label}.",
                app_password_plain=secret,
                app_password_label=label,
            )
            return
        if action == "revoke":
            error = app_passwords.revoke_for(conn, username, self.get_argument("id", ""))
            if error:
                self.set_status(400)
            _profile_render(
                self,
                user,
                error=error,
                success=None if error else "App password revoked. That app is signed out of mail.",
            )
            return
        self.set_status(400)
        _profile_render(self, user, error="Unknown request.")


class ProfileMailHandler(BaseHandler):
    @tornado.web.authenticated
    def post(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        user = self.current_user if isinstance(self.current_user, dict) else None
        conn = _as_db(self.db_conn)
        if user is None or conn is None:
            self.redirect("/profile")
            return
        username = str(user.get("username") or "")
        action = self.get_argument("action", "")
        error = None
        success = None
        if action == "backup_email":
            # The backup email is the recovery email now; one flow for both.
            error = start_change(conn, username, self.get_argument("backup_email", ""))
            success = None if error else RECOVERY_CODE_SENT
        elif action == "backup_verify":
            error = finish_change(conn, username, self.get_argument("code", ""))
            success = None if error else RECOVERY_CHANGED
        elif action == "calendar_copy":
            error = add_calendar_copy(
                conn,
                username,
                self.get_argument("label", ""),
                self.get_argument("url", ""),
                self.get_argument("auth_user", ""),
                self.get_argument("auth_secret", ""),
            )
            success = None if error else "Calendar copy added."
        elif action == "calendar_remove":
            try:
                connection_id = int(self.get_argument("id", "0"))
            except ValueError:
                connection_id = 0
            remove_calendar_copy(conn, username, connection_id)
            success = "Calendar copy removed."
        else:
            error = "Unknown request."
        _profile_render(self, user, error=error, success=success)
