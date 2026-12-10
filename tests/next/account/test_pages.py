"""The kept server-rendered pages: same fields and posts, the new look, no old-UI files."""

from __future__ import annotations

import re
import types
import unittest
from pathlib import Path
from unittest import mock

import tornado.template

import aird

TEMPLATES = Path(aird.__file__).resolve().parent / "templates"
XSRF_FIELD = '<input type="hidden" name="_xsrf" value="2|ab12|cd34|1700000000"/>'
#: aird-cli finds the XSRF token on GET /login with this (aird/cli/session.py).
CLI_XSRF = re.compile(r'name="_xsrf"\s+value="([^"]+)"')
OLD_UI = ("css/app.css", "js/theme.js", "js/login-ui.js", "js/webauthn.js", "js/pwa.js", "_bg_canvas", "bg-canvas.js")


class FakeHandler:
    def get_csp_nonce(self):
        return "n0nce"

    def static_url(self, path):
        return f"/static/{path}"


def render(name: str, **values) -> str:
    loader = tornado.template.Loader(str(TEMPLATES))
    namespace = {
        "handler": FakeHandler(),
        "static_url": FakeHandler().static_url,
        "xsrf_form_html": lambda: XSRF_FIELD,
        "csp_nonce": "n0nce",
        "asset_build_id": "b1",
        "asset_import_map_json": "{}",
        "asset_worker_json": "{}",
        "is_feature_enabled": lambda name, default=False: default,
        "settings": {},
        "sso_only": False,
        "error": None,
    }
    namespace.update(values)
    build = types.SimpleNamespace(app_css="app-123.css")
    with mock.patch("aird.next.shell.current_build", return_value=build):
        return loader.load(name).generate(**namespace).decode("utf-8")


class KeptPagesTests(unittest.TestCase):
    def assert_new_look(self, page: str) -> None:
        self.assertIn('href="/static/app/app-123.css"', page)
        self.assertIn('class="auth-page"', page)
        for old in OLD_UI:
            self.assertNotIn(old, page)
        for tag in re.findall(r"<script(?![^>]*type=\"importmap\")[^>]*>", page):
            self.assertIn('nonce="n0nce"', tag)

    def test_login_keeps_the_cli_contract(self):
        page = render("login.html", next_url="/files/docs?x=1")
        self.assert_new_look(page)
        self.assertEqual(CLI_XSRF.search(page).group(1), "2|ab12|cd34|1700000000")
        for field in ('name="username"', 'name="password"', 'name="token"', 'name="next" value="/files/docs?x=1"'):
            self.assertIn(field, page)
        self.assertIn('data-tabs="aird-tab"', page)
        self.assertIn("/api/webauthn/auth/options", page)

    def test_login_variants(self):
        page = render("login.html", settings={"ldap_server": "ldap://x"})
        self.assertIn('id="ldap-username"', page)
        self.assertNotIn('<input type="hidden" name="next"', page)
        self.assertNotIn('name="token"', page)
        self.assertIn('<input type="hidden" name="next" value="/x"', render("login.html", settings={"ldap_server": "ldap://x"}, next_url="/x"))
        sso = render("login.html", sso_only=True, next_url="")
        self.assertIn('action="/logout"', sso)
        self.assertNotIn('name="password"', sso)
        self.assertIn("Invalid &lt;b&gt;", render("login.html", error="Invalid <b>", next_url=""))

    def test_admin_login(self):
        page = render("admin_login.html")
        self.assert_new_look(page)
        for field in ('name="username"', 'name="password"', 'name="token"', 'data-tabs="aird-adm-tab"'):
            self.assertIn(field, page)
        self.assertNotIn('name="password"', render("admin_login.html", sso_only=True))

    def test_mandatory_password(self):
        page = render("mandatory_password.html", username="ana", next_url="/mail", error="Passwords do not match.")
        self.assert_new_look(page)
        for field in ('name="current_password"', 'name="new_password"', 'name="confirm_password"', 'name="next" value="/mail"'):
            self.assertIn(field, page)
        self.assertIn("Passwords do not match.", page)
        self.assertIn("Can&#x27;t", render("mandatory_password.html", username="ana", next_url="/", error="Can't"))

    def test_reset_password(self):
        page = render("reset_password.html", notice="If that account has a verified backup email, we sent a code.", error=None)
        self.assert_new_look(page)
        self.assertIn('name="action" value="send"', page)
        self.assertIn('name="action" value="confirm"', page)
        for field in ('name="username"', 'name="code"', 'name="password"'):
            self.assertIn(field, page)
        self.assertIn("we sent a code", page)

    def test_token_verification(self):
        page = render("token_verification.html", share_id="abc")
        self.assert_new_look(page)
        self.assertIn("'share_token_' + shareId", page)
        self.assertIn("'/verify'", page)

    def test_error(self):
        page = render("error.html", status_code=404, error_message="Page <not> found")
        self.assert_new_look(page)
        self.assertIn(">404<", page)
        self.assertIn("Page &lt;not&gt; found", page)
        self.assertIn("That page isn", page)
