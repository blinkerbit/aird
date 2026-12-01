"""Help, password reset, mailbox library, and calendar feed."""

from __future__ import annotations

import sqlite3

import tornado.web

from aird.handlers.auth_handlers import _profile_render
from aird.handlers.base_handler import BaseHandler
from aird.mail.actions import (
    add_calendar_copy,
    begin_backup,
    confirm_reset,
    library_for,
    remove_calendar_copy,
    request_reset,
    verify_backup,
)
from aird.mail.calendar import feed_ics
from aird.mail.profile import profile_context
from aird.mail.settings import support_address
from aird.mail import store
from aird.utils.util import is_feature_enabled


def _mail_on() -> bool:
    return is_feature_enabled("aird_mail", True)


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
    def get(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        self.render("reset_password.html", notice="", error="")

    def post(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        conn = self.db_conn
        if not isinstance(conn, sqlite3.Connection):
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


class LibraryHandler(BaseHandler):
    @tornado.web.authenticated
    def get(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        viewer = _username(self)
        owner = viewer
        if self.is_admin_user():
            requested = self.get_argument("user", "").strip()
            if requested:
                owner = requested
        conn = self.db_conn if isinstance(self.db_conn, sqlite3.Connection) else None
        people = []
        if self.is_admin_user() and conn is not None:
            try:
                people = [
                    str(row[0])
                    for row in conn.execute(
                        "SELECT username FROM users WHERE active = 1 ORDER BY username"
                    ).fetchall()
                    if row and row[0]
                ]
            except Exception:
                people = []
        self.render(
            "library.html",
            library=library_for(conn, owner, viewer, self.is_admin_user()),
            people=people,
            viewer=viewer,
        )


class CalendarFeedHandler(BaseHandler):
    def get(self, token: str):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        conn = self.db_conn
        if not isinstance(conn, sqlite3.Connection):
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


class ProfileMailHandler(BaseHandler):
    @tornado.web.authenticated
    def post(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        user = self.current_user if isinstance(self.current_user, dict) else None
        conn = self.db_conn
        if user is None or not isinstance(conn, sqlite3.Connection):
            self.redirect("/profile")
            return
        username = str(user.get("username") or "")
        action = self.get_argument("action", "")
        error = None
        success = None
        if action == "backup_email":
            error = begin_backup(conn, username, self.get_argument("backup_email", ""))
            success = None if error else "Code sent. Enter it to verify this backup email."
        elif action == "backup_verify":
            error = verify_backup(conn, username, self.get_argument("code", ""))
            success = None if error else "Backup email verified."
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
