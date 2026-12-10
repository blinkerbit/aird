"""A Tornado app with the account and admin JSON routes, for tests.

People are named in the ``X-Test-User`` header (``X-Test-Role: admin`` for
admins); writes carry a matching XSRF cookie and header, as the web app sends
them. Flags: ``flags_on`` holds the ones that are on, ``flags_off`` the ones
that default to on but are turned off.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any
from unittest import mock

import tornado.testing
import tornado.web

from aird.db import init_db
from aird.db.users import create_user, get_user_by_username
from aird.next import flags

XSRF = "0123456789abcdef0123456789abcdef"


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        if not name:
            return None
        conn = self.settings.get("db_conn")
        row = get_user_by_username(conn, name) if conn is not None else None
        user = dict(row or {"username": name, "role": "user", "active": True})
        user.setdefault("display_name", "")
        user.setdefault("must_change_password", False)
        role = self.request.headers.get("X-Test-Role")
        if role:
            user["role"] = role
        return user


def with_test_auth(cls: type) -> type:
    return type(cls.__name__, (_TestAuth, cls), {})


def checker(name: str):
    """Validate *name* from the account/admin wire definitions (no-op without fastjsonschema)."""
    try:
        import fastjsonschema
    except ImportError:  # schema checks run where fastjsonschema is installed (scripts/pytest-next.sh)
        return lambda data: data
    from aird.next.account import wire

    return fastjsonschema.compile(wire.definition(name))


class AccountApiTest(tornado.testing.AsyncHTTPTestCase):
    #: Extra people made before each test: (username, password, role).
    people: tuple[tuple[str, str, str], ...] = (("ana", "Old-password-1!", "user"), ("adam", "Admin-password-1!", "admin"))

    def routes(self) -> list:
        from aird.next.account import routes as account_routes
        from aird.next.admin import routes as admin_routes

        return [(pattern, with_test_auth(handler), *rest) for pattern, handler, *rest in (*account_routes(), *admin_routes())]

    def make_db(self) -> sqlite3.Connection:
        conn = sqlite3.connect(":memory:", check_same_thread=False)
        init_db(conn)
        from aird.mail.schema import ensure_mail_schema

        ensure_mail_schema(conn)
        from aird.next import account, admin

        for module in (account, admin):
            if hasattr(module, "ensure_schema"):
                module.ensure_schema(conn)
        for name, password, role in self.people:
            create_user(conn, name, password, role=role)
        return conn

    def get_app(self):
        self.conn = self.make_db()
        return tornado.web.Application(
            self.routes(),
            cookie_secret="test-secret",
            xsrf_cookies=True,
            db_conn=self.conn,
            login_url="/login",
        )

    def setUp(self):
        super().setUp()
        self.flags_on: set[str] = {flags.NEXT_SHELL}
        self.flags_off: set[str] = set()

        def is_on(name: str, default: bool = False) -> bool:
            if name in self.flags_on:
                return True
            return bool(default) and name not in self.flags_off

        for patcher in (
            mock.patch.object(flags, "enabled", lambda name: is_on(name)),
            mock.patch("aird.utils.util.is_feature_enabled", is_on),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.env = mock.patch.dict(
            "os.environ",
            {"AIRD_MAIL_DOMAIN": "example.test", "AIRD_MAIL_PUBLIC_HOST": "mail.example.test", "AIRD_STALWART_URL": "", "AIRD_STALWART_TOKEN": ""},
        )
        self.env.start()
        self.addCleanup(self.env.stop)

    def tearDown(self):
        super().tearDown()
        self.conn.close()

    def call(self, path: str, method: str = "GET", body: Any = None, user: str | None = "ana", role: str | None = None, xsrf: bool = True):
        headers = {"Accept": "application/json"}
        if user:
            headers["X-Test-User"] = user
        if role:
            headers["X-Test-Role"] = role
        if method != "GET" and xsrf:
            headers["Cookie"] = f"_xsrf={XSRF}"
            headers["X-XSRFToken"] = XSRF
        payload = None if body is None else json.dumps(body)
        if payload is None and method in ("POST", "PUT", "PATCH"):
            payload = "{}"
        response = self.fetch(path, method=method, body=payload, headers=headers, raise_error=False, follow_redirects=False)
        try:
            data = json.loads(response.body) if response.body else None
        except ValueError:
            data = response.body
        return response.code, data

    def check(self, name: str, data: Any) -> Any:
        return checker(name)(data)
