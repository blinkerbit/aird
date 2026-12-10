"""Password reset, the library's tag posts, and the calendar feed."""

from __future__ import annotations

import sqlite3
from urllib.parse import urlencode

import tornado.web

from aird.db.sync import ThreadSafeConnection
from aird.handlers.base_handler import BaseHandler
from aird.mail.actions import apply_library_tag, confirm_reset, request_reset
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


def _username(handler) -> str:
    user = handler.current_user
    if isinstance(user, dict):
        return str(user.get("username") or "")
    return str(user or "")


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


class LibraryHandler(BaseHandler):
    """``/library``: the old library is Share's Received list. Tag posts still work."""

    @tornado.web.authenticated
    def get(self):
        if not _mail_on():
            self.set_status(404)
            self.finish("Not found")
            return
        self.redirect("/share?view=received")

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
