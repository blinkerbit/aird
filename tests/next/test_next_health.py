"""aird/next/core/health.py: package health on the old admin page."""

from __future__ import annotations

import types
from unittest import mock

import pytest
import tornado.template
import tornado.testing
import tornado.web

from aird.handlers import admin_handlers
from aird.next import contracts, register
from aird.next.core import health

fastjsonschema = pytest.importorskip("fastjsonschema")

AT = 1_765_270_800.0  # 2025-12-09 09:00:00 UTC


def mail_report(events: int = 2) -> dict:
    return {
        "at": AT,
        "flags": {"mail_gateway": True, "mail_live": False},
        "stalwart": {"configured": True, "url": "http://127.0.0.1:28080", "allowed": True, "staging": False},
        "gateway": {
            "since": AT - 60,
            "requests": {"Email/get": 12},
            "refusals": {},
            "upstreamErrors": {},
            "lastError": None,
        },
        "live": {"snapshot": {"streams": {"open": 3}}, "updatedAt": AT},
        "flaggedAccounts": [
            {"username": "ana<script>", "reason": "401 from Stalwart", "source": "bridge", "flaggedAt": AT, "recoveredAt": None},
            {"username": "ben", "reason": "401", "source": "gateway", "flaggedAt": AT, "recoveredAt": AT + 5},
        ],
        "recentEvents": [
            {"at": AT + i, "source": "bridge", "username": "ana", "kind": "stream_open", "detail": f"#{i}"} for i in range(events)
        ],
    }


def fake_packages(monkeypatch, *modules):
    monkeypatch.setattr(register, "discover", lambda **_: list(modules))
    monkeypatch.setattr(register, "package_name", lambda module: module.__name__.rsplit(".", 1)[-1])


def module(name: str, **hooks) -> types.ModuleType:
    found = types.ModuleType(f"aird.next.{name}")
    for hook, fn in hooks.items():
        setattr(found, hook, fn)
    return found


def test_the_sample_is_a_mail_health_report():
    fastjsonschema.compile(contracts.definition("MailHealth"))(mail_report())


def test_reports_collect_every_package_and_isolate_failures(monkeypatch):
    def broken(conn):
        raise RuntimeError("boom")

    fake_packages(
        monkeypatch,
        # core's health is a submodule (aird/next/core/health.py), not a hook.
        module("core", health=types.ModuleType("aird.next.core.health")),
        module("mail", health=lambda conn: mail_report()),
        module("booking", health=broken),
    )
    found = health.reports(None)
    assert [name for name, _ in found] == ["mail", "booking"]
    assert found[1][1] == {"error": "health() failed; see the server log"}


def test_render_shows_times_switches_tables_and_repair_buttons():
    page = health.render([("mail", mail_report())])
    assert 'id="next-health"' in page and ">Mail<" in page
    assert "2025-12-09 09:00:00 UTC" in page
    assert '<span class="badge badge-success badge-sm">on</span>' in page
    assert '<span class="badge badge-ghost badge-sm">off</span>' in page
    assert "<th>username</th>" in page and "<th>recoveredAt</th>" in page
    # Escaped everywhere, including the button's attributes.
    assert "<script>" not in page
    assert 'data-username="ana&lt;script&gt;"' in page
    # Only the account that has not recovered can be repaired.
    assert page.count("data-next-repair=") == 1
    assert 'data-next-repair="/api/mail/health/repair"' in page


def test_render_caps_long_lists_and_is_empty_without_reports():
    page = health.render([("mail", mail_report(events=health.MAX_ROWS + 7))])
    assert "and 7 more" in page
    assert page.count("stream_open") == health.MAX_ROWS
    assert health.render([]) == ""


def test_admin_panel_never_breaks_the_admin_page(monkeypatch):
    def broken(**_):
        raise RuntimeError("discover failed")

    monkeypatch.setattr(register, "discover", broken)
    assert health.admin_panel(types.SimpleNamespace(db_conn=None)) == ""


def test_the_admin_page_includes_the_panel():
    loader = tornado.template.Loader(str(admin_handlers.__file__).rsplit("/handlers/", 1)[0] + "/templates")
    code = loader.load("admin.html").code
    assert "from aird.next.core.health import admin_panel" in code
    assert "data-next-repair" in code


class _Admin:
    def get_current_user(self):
        return {"username": "adam", "role": "admin", "must_change_password": False}


class AdminPageRender(tornado.testing.AsyncHTTPTestCase):
    """The real admin.html, rendered with a mail health report."""

    def get_app(self):
        import os
        import sqlite3

        from aird.db import init_db
        from aird.handlers.base_handler import BaseHandler

        self.conn = sqlite3.connect(":memory:")
        init_db(self.conn)

        class Page(_Admin, BaseHandler):
            def get(self):
                self.render(
                    "admin.html",
                    features={},
                    websocket_config={},
                    upload_config={"max_file_size_mb": 512},
                    runtime_config={},
                    transfer_profile_names=(),
                    ldap_enabled=False,
                    authentik_sso={"enabled": False},
                    available_extensions=[],
                    allowed_extensions_current=[],
                    smb_library_available=False,
                    webdav_library_available=False,
                    chat_library_available=False,
                    calls_library_available=False,
                    gitlab_library_available=False,
                    admin_notice="",
                )

        root = os.path.join(os.path.dirname(admin_handlers.__file__), "..")
        return tornado.web.Application(
            [(r"/admin", Page)],
            cookie_secret="test-secret",
            xsrf_cookies=True,
            template_path=os.path.join(root, "templates"),
            static_path=os.path.join(root, "static"),
            db_conn=self.conn,
        )

    def tearDown(self):
        super().tearDown()
        self.conn.close()

    def test_the_admin_page_shows_package_health(self):
        with mock.patch.object(health, "reports", lambda conn: [("mail", mail_report())]):
            response = self.fetch("/admin", raise_error=False)
        body = response.body.decode()
        assert response.code == 200, body[:2000]
        assert 'id="next-health"' in body and 'data-next-repair="/api/mail/health/repair"' in body
        assert "New web app health" in body
