"""aird/next/shell.py: which URLs get the web app's page, for whom, and the page."""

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
from aird.next.core import staging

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
        assert shell.routes() == []
    finally:
        shell.use_manifest(None)


def test_staging_only_sections_exist_on_staging_servers(build):
    with mock.patch.object(staging, "is_staging", return_value=False):
        assert build.section_for("/dev/kit") is None
    with mock.patch.object(staging, "is_staging", return_value=True):
        assert build.section_for("/dev/kit").id == "devkit"


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        if not name:
            return None
        return {"username": name, "role": self.request.headers.get("X-Test-Role", "user"), "must_change_password": False}


class ChatHandler(_TestAuth, BaseHandler):
    """Stands in for a URL's own handler: it answers whatever the page gate leaves it."""

    def get(self):
        self.write("chat handler")


class FilesHandler(_TestAuth, BaseHandler):
    def shell_eligible(self):
        return self.get_query_argument("download", None) is None

    def get(self, path):
        self.write(f"files handler {path}")


class AdminStandIn(_TestAuth, BaseHandler):
    def get(self, rest):
        self.write(f"admin handler {rest}")


class AdminForm(_TestAuth, BaseHandler):
    """A form handler under a section's URLs: posts only (as POST /edit)."""

    def post(self):
        self.write("saved")


class ServesPage(_TestAuth, BaseHandler):
    """A handler that answers with the app's page itself (as /chat does for the Android app)."""

    def get(self):
        shell.serve_page(self)


NAV = {"Sec-Fetch-Dest": "document", "Accept": "text/html"}


class GateTest(tornado.testing.AsyncHTTPTestCase):
    def get_app(self):
        self.conn = sqlite3.connect(":memory:")
        init_db(self.conn)
        create_user(self.conn, "ana", "pw-123456789")
        page = type("TestShellPage", (_TestAuth, shell.page_handler()), {})
        return tornado.web.Application(
            [
                (r"/chat", ChatHandler),
                (r"/files/(.*)", FilesHandler),
                (r"/admin/invite-send", AdminForm),
                (r"/admin/(.*)", AdminStandIn),
                (r"/served", ServesPage),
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
        self.flags_on = {flags.MAIL_CLIENT}
        self.plugin_flags = {"direct_messages", "mail"}
        for patcher in (
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.utils.util.is_feature_enabled", lambda name, default=False: name in self.plugin_flags or name in self.flags_on),
            mock.patch("aird.plugins.access.chat_library_available", return_value=True),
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

    def no_build(self):
        shell.use_manifest(__import__("pathlib").Path(self.tmp) / "gone.json")

    def test_the_page_carries_the_public_address(self):
        # siteOrigin() in @lib/site hands this out for links people share.
        with mock.patch("aird.config.PUBLIC_BASE_URL", "https://Aird.Example.com/base/"):
            body = self.get("/chat").body.decode()
        assert 'data-site="https://aird.example.com"' in body
        with mock.patch("aird.config.PUBLIC_BASE_URL", None):
            assert "data-site" not in self.get("/chat").body.decode()

    def test_a_page_load_gets_the_page(self):
        response = self.get("/chat")
        body = response.body.decode()
        assert response.code == 200
        assert 'id="app"' in body and 'data-user="ana"' in body
        assert 'data-worker="/static/app/worker-Y.js"' in body and 'data-build="b123"' in body
        # workerUrl() in '@shell' reads the section workers from here (JSON, escaped for the attribute).
        assert 'data-workers="{&quot;mail-io&quot;:&quot;/static/app/worker-mail-io-Z.js&quot;}"' in body
        assert 'window.__AIRD_CHAT_USER__ = "ana";' in body  # the Android app reads this line
        assert 'data-aird-live="1"' in body
        # sw.js keeps a copy of the page for these first segments: the sections ana may use.
        assert response.headers["X-Aird-Shell"] == "1"
        assert response.headers["X-Aird-Shell-Scope"] == "chat,files,mail,admin"
        assert "data-scope" not in body and "ui=old" not in body
        # On Android the keyboard shrinks the page instead of pushing it around.
        assert "interactive-widget=resizes-content" in body
        assert "_xsrf=" in response.headers.get("Set-Cookie", "")
        assert "no-store" in response.headers["Cache-Control"]
        assert "nonce-" in response.headers["Content-Security-Policy"]

    def test_only_browser_page_loads_get_the_page(self):
        assert self.get("/chat", headers={"Sec-Fetch-Dest": "empty"}).body == b"chat handler"
        assert self.get("/chat", headers={"Accept": "application/json"}).body == b"chat handler"
        assert self.get("/chat", headers={"Sec-Fetch-Dest": "iframe"}).body == b"chat handler"
        assert b'id="app"' in self.get("/chat", headers={"Accept": "text/html"}).body
        # ?ui=old means nothing any more.
        assert b'id="app"' in self.get("/chat?ui=old").body

    def test_page_loads_through_the_service_worker_count(self):
        # sw.js loads pages with fetch(), which browsers send as Sec-Fetch-Dest: empty;
        # it marks them, so a reload or a notification click still gets the app.
        marked = {"Sec-Fetch-Dest": "empty", "X-Aird-Navigation": "1", "Accept": "text/html"}
        response = self.get("/chat", headers=marked)
        assert b'id="app"' in response.body
        assert "X-Aird-Navigation" in response.headers["Vary"]
        assert b'id="app"' in self.get("/chat", headers={"X-Aird-Navigation": "1"}).body  # no Fetch Metadata
        assert self.get("/chat", headers={**marked, "Sec-Fetch-Dest": "iframe"}).body == b"chat handler"
        assert self.get("/chat", headers={**marked, "X-Aird-Navigation": "0"}).body == b"chat handler"
        assert b'id="app"' in self.get("/mail", headers=marked).body
        assert self.get("/mail", headers={"Sec-Fetch-Dest": "empty"}).code == 404

    def test_the_handler_keeps_what_is_its_own(self):
        assert b'id="app"' in self.get("/files/docs").body
        assert self.get("/files/a.pdf?download=1").body == b"files handler a.pdf"

    def test_a_section_whose_plugin_is_off_gets_the_page_with_403(self):
        self.plugin_flags.discard("direct_messages")
        response = self.get("/chat")
        assert response.code == 403
        body = response.body.decode()
        # The app shows that the section isn't theirs; chat's own globals stay out.
        assert 'id="app"' in body and "__AIRD_CHAT_USER__" not in body
        assert response.headers["X-Aird-Shell-Scope"] == "files,mail,admin"
        self.flags_on.discard(flags.MAIL_CLIENT)  # the mail plugin's flag
        assert self.get("/mail").code == 403
        assert self.get("/files/docs").code == 200

    def test_files_follows_the_persons_switch_not_a_plugin(self):
        shell.use_manifest(None)
        sections = [{**s, "plugin": "files"} if s["id"] == "files" else s for s in SECTIONS]
        write_manifest(__import__("pathlib").Path(self.tmp), sections)
        response = self.get("/files/docs")
        assert response.code == 200
        assert "files" in response.headers["X-Aird-Shell-Scope"].split(",")
        assert shell.home_path("ana", self.conn) == "/files/"
        self.conn.execute("INSERT INTO user_features VALUES ('ana', 'files', 0)")
        self.conn.commit()
        response = self.get("/files/docs")
        assert response.code == 403
        assert "files" not in response.headers["X-Aird-Shell-Scope"].split(",")
        assert shell.home_path("ana", self.conn) == "/mail"

    def test_api_urls_stay_data_but_a_folder_named_api_is_a_folder(self):
        assert b'id="app"' in self.get("/admin/users").body
        assert self.get("/admin/api/feature-flags").body == b"admin handler api/feature-flags"
        assert b'id="app"' in self.get("/files/api/notes").body

    def test_the_page_preloads_the_screen_it_opens_on(self):
        body = self.get("/mail").body.decode()
        assert '<link rel="modulepreload" href="/static/app/chunks/MailScreen-1.js" />' in body
        assert '<link rel="modulepreload" href="/static/app/chunks/c-9.js" />' in body
        assert "chunks/x.js" not in body
        assert "MailScreen-1.js" not in self.get("/chat").body.decode()
        assert "MailScreen-1.js" not in self.get("/mail/abc").body.decode()  # another screen

    def test_signed_out_people_get_the_handler(self):
        assert self.get("/chat", user=None).body == b"chat handler"

    def test_urls_only_the_app_serves(self):
        assert b'id="app"' in self.get("/mail").body
        assert b'id="app"' in self.get("/mail/thread-1").body
        assert self.get("/mail", headers={"Sec-Fetch-Dest": "empty"}).code == 404
        signed_out = self.get("/mail", user=None)
        assert signed_out.code == 302 and signed_out.headers["Location"].startswith("/login?next=")
        assert self.get("/next").code == 404  # the old new-look switches are gone
        assert self.get("/dev/kit").code == 404  # staging-only section, not a staging server

    def test_a_handler_can_answer_with_the_page(self):
        # As /chat does for the Android app: not a page load, still the page.
        response = self.get("/served", headers={"Accept": "application/json"})
        assert response.code == 200
        assert 'window.__AIRD_CHAT_USER__ = "ana";' in response.body.decode()

    def test_without_a_build_the_pages_answer_503(self):
        self.no_build()
        for path in ("/mail", "/served"):
            response = self.get(path)
            assert response.code == 503, path
            assert shell.NO_BUILD.encode() in response.body.replace(b"&#x27;", b"'"), path
        # Its handler still answers what is its own; not a page load of a new-only URL is a 404.
        assert self.get("/chat").body == b"chat handler"
        assert self.get("/mail", headers={"Sec-Fetch-Dest": "empty"}).code == 404

    def test_a_page_load_of_a_url_only_a_form_takes(self):
        # No Aird session yet (Authentik let them in; /login's header sign-in hasn't
        # run): sign in and come back, as @authenticated does, not Tornado's 405.
        signed_out = self.get("/admin/invite-send", user=None)
        assert signed_out.code == 302
        assert signed_out.headers["Location"] == "/login?next=%2Fadmin%2Finvite-send"
        assert b'id="app"' in self.get("/admin/invite-send").body
        # Not a page load: unchanged.
        assert self.get("/admin/invite-send", user=None, headers={"Sec-Fetch-Dest": "empty"}).code == 405


def test_handlers_that_send_files_data_or_sign_in_forms_keep_them():
    """Their URLs may fall under a section's pattern; their own response must win."""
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
