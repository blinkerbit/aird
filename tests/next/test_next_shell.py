"""aird/next/shell.py: which URLs get the new web app's page, for whom, and the page."""

from __future__ import annotations

import json
import os
import sqlite3
from unittest import mock

import pytest
import tornado.testing
import tornado.web

from aird.db import init_db
from aird.db.users import create_user
from aird.handlers.base_handler import BaseHandler
from aird.next import flags, shell

TEMPLATES = os.path.join(os.path.dirname(shell.__file__), "..", "templates")


@pytest.mark.parametrize(
    ("pattern", "path", "expected"),
    [
        ("/chat", "/chat", True),
        ("/chat", "/chat/", True),
        ("/chat", "/chat/x", False),
        ("/mail/:id", "/mail/abc", True),
        ("/mail/:id", "/mail", False),
        ("/mail/:id?", "/mail", True),
        ("/mail/:id?", "/mail/a/b", False),
        ("/files/:rest*", "/files", True),
        ("/files/:rest*", "/files/a/b/c", True),
        ("/files/:rest+", "/files", False),
        ("/files/:rest+", "/files/a", True),
        ("/files/*", "/files", False),
        ("/files/*", "/files/a/b", True),
        ("/dev/kit", "/dev/kit", True),
        ("/dev/kit", "/dev", False),
        ("/lists/:id", "/lists/7/preview", False),
    ],
)
def test_route_matches_like_preact_iso(pattern, path, expected):
    assert shell.route_matches(pattern, path) is expected


def write_manifest(tmp_path, sections):
    manifest = {
        "build": "b123",
        "entries": {
            "app": {"js": "app-X.js", "preload": ["chunks/c-1.js"], "css": "app-1.css"},
            "worker": {"js": "worker-Y.js", "preload": []},
            "worker-mail-io": {"js": "worker-mail-io-Z.js", "preload": ["chunks/c-1.js"]},
            "worker-Not a name": {"js": "worker-x.js", "preload": []},
            "worker-calendar-ics": {"preload": []},
        },
        "sections": sections,
        "files": [],
    }
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(manifest))
    shell.use_manifest(path)
    return path


SECTIONS = [
    {"id": "chat", "plugin": "direct_messages", "staging": False, "routes": ["/chat"], "nav": "/chat"},
    {"id": "files", "plugin": None, "staging": False, "routes": ["/files/*"], "nav": "/files/"},
    {
        "id": "mail",
        "plugin": "mail",
        "staging": False,
        "routes": ["/mail", "/mail/:id*"],
        "nav": "/mail",
        # The build lists each screen's chunks beyond the app's; patterns it doesn't answer are ignored.
        "preload": {"/mail": ["chunks/MailScreen-1.js", "chunks/c-9.js"], "/elsewhere": ["chunks/x.js"]},
    },
    {"id": "devkit", "plugin": None, "staging": True, "routes": ["/dev/kit"], "nav": None},
    {"id": "account", "plugin": None, "staging": False, "routes": ["/admin/*"], "nav": "/admin"},
]


@pytest.fixture
def build(tmp_path):
    write_manifest(tmp_path, SECTIONS)
    yield shell.current_build()
    shell.use_manifest(None)


def test_build_is_read_from_the_manifest(build):
    assert build.id == "b123"
    assert build.app_js == "app-X.js" and build.worker_js == "worker-Y.js"
    # Section workers: well-formed names with a file only.
    assert build.workers == (("mail-io", "worker-mail-io-Z.js"),)
    assert build.section_for("/mail/abc").id == "mail"
    assert build.section_for("/files/docs/a.txt").id == "files"
    assert build.section_for("/nothing") is None
    assert build.prefixes() == ["chat", "files", "mail", "dev", "admin"]
    assert build.section("mail").preload_for("/mail") == ("chunks/MailScreen-1.js", "chunks/c-9.js")
    assert build.section("mail").preload_for("/mail/abc") == ()
    assert build.section("chat").preload_for("/chat") == ()


def test_missing_manifest_means_no_build(tmp_path):
    shell.use_manifest(tmp_path / "nope.json")
    try:
        assert shell.current_build() is None
        assert [r[0] for r in shell.routes()] == [r"/next(?:/.*)?"]
    finally:
        shell.use_manifest(None)


@pytest.fixture
def db():
    conn = sqlite3.connect(":memory:")
    init_db(conn)
    shell.ensure_schema(conn)
    yield conn
    conn.close()


def test_switches_follow_default_then_own_choice(db):
    with mock.patch.object(flags, "enabled", lambda name: True):
        assert shell.switches_for(db, "ana", ["mail", "chat"]) == {"mail": 0, "chat": 0}
        shell.set_policy(db, "mail", default=1, opt_in=False, by="admin")
        assert shell.switches_for(db, "ana", ["mail"]) == {"mail": 1}
        shell.set_own_choice(db, "ana", "mail", 0, by="ana")
        assert shell.switches_for(db, "ana", ["mail"]) == {"mail": 0}
        shell.set_own_choice(db, "ana", "mail", None, by="ana")
        assert shell.switches_for(db, "ana", ["mail"]) == {"mail": 1}
        assert shell.may_switch(db, "mail", is_admin=False) is False
        assert shell.may_switch(db, "mail", is_admin=True) is True
    with mock.patch.object(flags, "enabled", lambda name: False):
        assert shell.switches_for(db, "ana", ["mail"]) == {"mail": 0}


def test_bad_switch_values_are_refused(db):
    with pytest.raises(ValueError):
        shell.set_own_choice(db, "ana", "Mail!", 1, by="ana")
    with pytest.raises(ValueError):
        shell.set_own_choice(db, "ana", "mail", 2, by="ana")
    with pytest.raises(ValueError):
        shell.set_policy(db, "mail", default=True, opt_in=True, by="x")  # bool is not a mode


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        if not name:
            return None
        return {"username": name, "role": self.request.headers.get("X-Test-Role", "user"), "must_change_password": False}


class OldChat(_TestAuth, BaseHandler):
    def get(self):
        self.write("old chat")


class OldFiles(_TestAuth, BaseHandler):
    def shell_eligible(self):
        return self.get_query_argument("download", None) is None

    def get(self, path):
        self.write(f"old files {path}")


class OldAdmin(_TestAuth, BaseHandler):
    def get(self, rest):
        self.write(f"old admin {rest}")


class OldAdminForm(_TestAuth, BaseHandler):
    """An old form handler under a section's URLs: posts only (as /profile/app-passwords)."""

    def post(self):
        self.write("saved")


class NavProbe(_TestAuth, BaseHandler):
    """What the old pages' nav (_app_nav_header.html) is told."""

    def get(self):
        namespace = self.get_template_namespace()
        self.write({"mail": namespace["next_mail_in_app"](), "offered": namespace["next_new_look_offered"]()})


NAV = {"Sec-Fetch-Dest": "document", "Accept": "text/html"}


class GateTest(tornado.testing.AsyncHTTPTestCase):
    def get_app(self):
        self.conn = sqlite3.connect(":memory:")
        init_db(self.conn)
        shell.ensure_schema(self.conn)
        create_user(self.conn, "ana", "pw-123456789")
        page = type("TestShellPage", (_TestAuth, shell.page_handler()), {})
        return tornado.web.Application(
            [
                (r"/chat", OldChat),
                (r"/files/(.*)", OldFiles),
                (r"/admin/invite-send", OldAdminForm),
                (r"/admin/(.*)", OldAdmin),
                (r"/probe", NavProbe),
                *[(pattern, page) for pattern, _ in shell.routes()],
            ],
            cookie_secret="test-secret",
            xsrf_cookies=True,
            login_url="/login",
            template_path=TEMPLATES,
            db_conn=self.conn,
        )

    def setUp(self):
        self.tmp = __import__("tempfile").mkdtemp()
        write_manifest(__import__("pathlib").Path(self.tmp), SECTIONS)
        super().setUp()
        self.flags_on = {flags.NEXT_SHELL, flags.MAIL_CLIENT}
        self.plugin_flags = {"direct_messages", "mail"}
        for patcher in (
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.utils.util.is_feature_enabled", lambda name, default=False: name in self.plugin_flags or name in self.flags_on),
            mock.patch("aird.plugins.access.chat_library_available", return_value=True),
            mock.patch("aird.core.authentik_sso.password_change_url", return_value=""),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self):
        super().tearDown()
        shell.use_manifest(None)
        self.conn.close()

    def get(self, path, user="ana", headers=None):
        all_headers = {**(headers if headers is not None else NAV)}
        if user:
            all_headers["X-Test-User"] = user
        return self.fetch(path, headers=all_headers, follow_redirects=False, raise_error=False)

    def switch(self, section, mode):
        shell.set_own_choice(self.conn, "ana", section, mode, by="test")

    def test_old_page_until_switched_on(self):
        assert self.get("/chat").body == b"old chat"
        self.switch("chat", 1)
        response = self.get("/chat")
        body = response.body.decode()
        assert 'id="app"' in body and 'data-user="ana"' in body
        assert 'data-worker="/static/app/worker-Y.js"' in body and 'data-build="b123"' in body
        # workerUrl() in '@shell' reads the section workers from here (JSON, escaped for the attribute).
        assert 'data-workers="{&quot;mail-io&quot;:&quot;/static/app/worker-mail-io-Z.js&quot;}"' in body
        assert 'window.__AIRD_CHAT_USER__ = "ana";' in body  # the Android app reads this line
        assert 'data-aird-live="1"' in body
        assert response.headers["X-Aird-Shell"] == "1" and response.headers["X-Aird-Shell-Scope"] == "next,chat"
        # The app reads the same from the page, for until /api/me loads.
        assert 'data-scope="next,chat"' in body
        # On Android the keyboard shrinks the page instead of pushing it around.
        assert "interactive-widget=resizes-content" in body
        assert "_xsrf=" in response.headers.get("Set-Cookie", "")
        assert "no-store" in response.headers["Cache-Control"]
        assert "nonce-" in response.headers["Content-Security-Policy"]

    def test_only_browser_page_loads_get_the_new_page(self):
        self.switch("chat", 1)
        assert self.get("/chat", headers={"Sec-Fetch-Dest": "empty"}).body == b"old chat"
        assert self.get("/chat", headers={"Accept": "application/json"}).body == b"old chat"
        assert self.get("/chat", headers={"Sec-Fetch-Dest": "iframe"}).body == b"old chat"
        assert self.get("/chat?ui=old").body == b"old chat"
        assert b'id="app"' in self.get("/chat", headers={"Accept": "text/html"}).body

    def test_page_loads_through_the_service_worker_count(self):
        # sw.js loads pages with fetch(), which browsers send as Sec-Fetch-Dest: empty;
        # it marks them, so a reload or a notification click still gets the new app.
        marked = {"Sec-Fetch-Dest": "empty", "X-Aird-Navigation": "1", "Accept": "text/html"}
        self.switch("chat", 1)
        response = self.get("/chat", headers=marked)
        assert b'id="app"' in response.body
        assert "X-Aird-Navigation" in response.headers["Vary"]
        assert b'id="app"' in self.get("/chat", headers={"X-Aird-Navigation": "1"}).body  # no Fetch Metadata
        assert self.get("/chat", headers={**marked, "Sec-Fetch-Dest": "iframe"}).body == b"old chat"
        assert self.get("/chat", headers={**marked, "X-Aird-Navigation": "0"}).body == b"old chat"
        self.switch("mail", 1)
        assert b'id="app"' in self.get("/mail", headers=marked).body
        assert self.get("/mail", headers={"Sec-Fetch-Dest": "empty"}).code == 404

    def test_flag_plugin_and_handler_all_have_a_say(self):
        self.switch("chat", 1)
        self.switch("files", 1)
        assert b'id="app"' in self.get("/files/docs").body
        assert self.get("/files/a.pdf?download=1").body == b"old files a.pdf"
        self.plugin_flags.discard("direct_messages")
        assert self.get("/chat").body == b"old chat"
        self.flags_on.discard(flags.NEXT_SHELL)
        assert self.get("/files/docs").body == b"old files docs"

    def test_api_urls_stay_data_but_a_folder_named_api_is_a_folder(self):
        self.switch("account", 1)
        self.switch("files", 1)
        assert b'id="app"' in self.get("/admin/users").body
        assert self.get("/admin/api/feature-flags").body == b"old admin api/feature-flags"
        assert b'id="app"' in self.get("/files/api/notes").body

    def test_the_page_preloads_the_screen_it_opens_on(self):
        self.switch("mail", 1)
        self.switch("chat", 1)
        body = self.get("/mail").body.decode()
        assert '<link rel="modulepreload" href="/static/app/chunks/MailScreen-1.js" />' in body
        assert '<link rel="modulepreload" href="/static/app/chunks/c-9.js" />' in body
        assert "chunks/x.js" not in body
        assert "MailScreen-1.js" not in self.get("/chat").body.decode()
        assert "MailScreen-1.js" not in self.get("/mail/abc").body.decode()  # another screen

    def test_signed_out_people_get_the_old_page(self):
        self.switch("chat", 1)
        assert self.get("/chat", user=None).body == b"old chat"

    def test_old_nav_follows_the_switches(self):
        def probe(role="user"):
            return json.loads(self.get("/probe", headers={**NAV, "X-Test-Role": role}).body)

        assert probe() == {"mail": False, "offered": False}
        assert probe(role="admin")["offered"] is True
        shell.set_policy(self.conn, "chat", default=0, opt_in=True, by="test")
        assert probe()["offered"] is True
        self.switch("mail", 1)
        assert probe()["mail"] is True
        self.flags_on.discard(flags.MAIL_CLIENT)  # the mail plugin's flag
        assert probe()["mail"] is False
        self.flags_on.discard(flags.NEXT_SHELL)
        assert probe() == {"mail": False, "offered": False}

    def test_new_only_urls(self):
        response = self.get("/mail")
        assert response.code == 302 and response.headers["Location"] == "/webmail"
        self.switch("mail", 1)
        assert b'id="app"' in self.get("/mail/thread-1").body
        assert self.get("/mail", headers={"Sec-Fetch-Dest": "empty"}).code == 404
        signed_out = self.get("/mail", user=None)
        assert signed_out.code == 302 and signed_out.headers["Location"].startswith("/login?next=")
        assert b'id="app"' in self.get("/next").body
        assert self.get("/dev/kit").code == 404  # staging-only section, not a staging server


    def test_a_page_load_of_a_url_only_an_old_form_takes(self):
        # No Aird session yet (Authentik let them in; /login's header sign-in hasn't
        # run): sign in and come back, as @authenticated does, not Tornado's 405.
        signed_out = self.get("/admin/invite-send", user=None)
        assert signed_out.code == 302
        assert signed_out.headers["Location"] == "/login?next=%2Fadmin%2Finvite-send"
        self.switch("account", 1)
        assert b'id="app"' in self.get("/admin/invite-send").body
        # With the section off: its old page when it has one, else the 405 as before.
        self.switch("account", 0)
        assert self.get("/admin/invite-send").code == 405
        with mock.patch.dict(shell.OFF_URLS, {"account": "/admin"}):
            off = self.get("/admin/invite-send")
            assert off.code == 302 and off.headers["Location"] == "/admin"
        # Not a page load, or the new app off: unchanged.
        assert self.get("/admin/invite-send", user=None, headers={"Sec-Fetch-Dest": "empty"}).code == 405
        self.flags_on.discard(flags.NEXT_SHELL)
        assert self.get("/admin/invite-send", user=None).code == 405

    def test_an_off_url_never_sends_a_page_to_itself(self):
        with mock.patch.dict(shell.OFF_URLS, {"mail": "/mail"}):
            assert self.get("/mail").code == 404
        assert shell.OFF_URLS["profile"] == "/profile" and shell.OFF_URLS["admin"] == "/admin"


def test_old_pages_that_send_files_data_or_sign_in_forms_keep_them():
    """Their URLs may fall under a section's pattern; the old response must win."""
    from aird.handlers.admin_handlers import AdminAuditHandler, WebSocketStatsHandler
    from aird.handlers.api_handlers import ShareListAPIHandler
    from aird.handlers.auth_handlers import AdminLoginHandler
    from aird.handlers.share_handlers import SharedFileHandler
    from aird.plugins.onedrive_browser.handlers import OneDriveBrowserCallbackHandler

    for cls in (SharedFileHandler, ShareListAPIHandler, AdminLoginHandler, WebSocketStatsHandler, OneDriveBrowserCallbackHandler):
        assert cls.shell_eligible(mock.Mock()) is False, cls.__name__
    audit = mock.Mock()
    audit.get_query_argument = lambda name, default=None: "csv" if name == "format" else default
    assert AdminAuditHandler.shell_eligible(audit) is False
    audit.get_query_argument = lambda name, default=None: default
    assert AdminAuditHandler.shell_eligible(audit) is True
