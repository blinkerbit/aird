"""Password reset and the calendar feed."""

from __future__ import annotations

import sqlite3

from aird.db.sync import ThreadSafeConnection
from aird.handlers.base_handler import BaseHandler
from aird.mail.actions import confirm_reset, request_reset
from aird.mail.calendar import feed_ics
from aird.mail import store
from aird.utils.util import is_feature_enabled


def _mail_on() -> bool:
    return is_feature_enabled("aird_mail", True)


def _as_db(conn):
    if isinstance(conn, (sqlite3.Connection, ThreadSafeConnection)):
        return conn
    return None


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
