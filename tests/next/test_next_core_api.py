"""/api/me and /api/settings."""

from __future__ import annotations

import json
import pathlib
import sqlite3
import tempfile
from unittest import mock

import tornado.testing
import tornado.web

from aird.db import init_db
from aird.db.users import create_user
from aird.next import contracts, flags, shell
from aird.next.core import me, settings

try:
    import fastjsonschema

    def checker(name):
        return fastjsonschema.compile(contracts.definition(name))
except ImportError:  # schema checks run where fastjsonschema is installed (CI, scripts/pytest-next.sh)

    def checker(name):
        return lambda data: data


XSRF = "0123456789abcdef0123456789abcdef"
SECTIONS = [
    {"id": "chat", "plugin": "direct_messages", "staging": False, "routes": ["/chat"], "nav": "/chat"},
    {"id": "mail", "plugin": "mail", "staging": False, "routes": ["/mail"], "nav": "/mail"},
]


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        if not name:
            return None
        return {
            "username": name,
            "role": self.request.headers.get("X-Test-Role", "user"),
            "display_name": "Ana Lima" if name == "ana" else "",
            "email": f"{name}@example.test",
            "must_change_password": False,
        }


def _auth(cls):
    return type(cls.__name__, (_TestAuth, cls), {})


class CoreApiTest(tornado.testing.AsyncHTTPTestCase):
    def get_app(self):
        self.conn = sqlite3.connect(":memory:")
        init_db(self.conn)
        settings.ensure_schema(self.conn)
        for name in ("ana", "bo"):
            create_user(self.conn, name, "pw-123456789")
        return tornado.web.Application(
            [
                (r"/api/me", _auth(me.MeHandler)),
                (r"/api/settings", _auth(settings.SettingsHandler)),
                (r"/api/settings/([A-Za-z0-9_.-]{1,140})", _auth(settings.SettingHandler)),
            ],
            cookie_secret="test-secret",
            xsrf_cookies=True,
            db_conn=self.conn,
        )

    def setUp(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        (tmp / "manifest.json").write_text(
            json.dumps({"build": "b9", "entries": {"app": {"js": "app.js"}}, "sections": SECTIONS})
        )
        shell.use_manifest(tmp / "manifest.json")
        super().setUp()
        self.flags_on = {flags.MAIL_CLIENT, "direct_messages", "mail"}
        for patcher in (
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.utils.util.is_feature_enabled", lambda name, default=False: name in self.flags_on),
            mock.patch("aird.utils.util.get_current_feature_flags", lambda: {"mail_client": True, "polls": False}),
            mock.patch("aird.plugins.access.chat_library_available", return_value=True),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self):
        super().tearDown()
        shell.use_manifest(None)
        self.conn.close()

    def call(self, path, method="GET", body=None, user="ana", role="user"):
        headers = {"Accept": "application/json", "X-Test-Role": role}
        if user:
            headers["X-Test-User"] = user
        if method != "GET":
            headers["Cookie"] = f"_xsrf={XSRF}"
            headers["X-XSRFToken"] = XSRF
        payload = None if body is None else json.dumps(body)
        response = self.fetch(path, method=method, body=payload, headers=headers, raise_error=False)
        data = json.loads(response.body) if response.body else None
        return response.code, data

    # ------------------------------------------------------------------ /api/me

    def test_me(self):
        code, data = self.call("/api/me")
        assert code == 200
        checker("Me")(data)
        assert data["user"] == {
            "username": "ana",
            "displayName": "Ana Lima",
            "email": "ana@example.test",
            "avatarUrl": "/api/avatar/ana",
            "isAdmin": False,
        }
        assert data["plugins"]["direct_messages"] is True and data["plugins"]["mail"] is True
        assert data["plugins"]["polls"] is False
        assert data["flags"] == {"mail_client": True, "polls": False}
        assert data["mail"] == {"primary": None, "shared": []}
        assert "uiNext" not in data
        assert data["build"] == "b9"

    def test_me_needs_a_session(self):
        assert self.call("/api/me", user=None)[0] == 401

    def test_me_lists_mail_addresses(self):
        from aird.mail.schema import ensure_mail_schema

        ensure_mail_schema(self.conn)
        self.conn.execute(
            "INSERT INTO mailboxes (username, address, stalwart_id, service_secret, quota_bytes, created_at) VALUES (?, ?, '', '', 0, '')",
            ("ana", "ana@example.test"),
        )
        self.conn.execute(
            "INSERT INTO shared_mailboxes (address, stalwart_id, name, created_by, created_at) VALUES (?, '', ?, 'admin', '')",
            ("team@example.test", "Team"),
        )
        self.conn.execute(
            "INSERT INTO shared_mailbox_members (address, username, added_at) VALUES (?, ?, '')", ("team@example.test", "ana")
        )
        self.conn.commit()
        data = self.call("/api/me")[1]
        assert data["mail"] == {"primary": "ana@example.test", "shared": [{"address": "team@example.test", "name": "Team"}]}

    # ------------------------------------------------------------ /api/settings

    def test_settings_round_trip_with_versions(self):
        put = checker("SettingItem")
        code, item = self.call("/api/settings/mail.density", "PUT", {"value": "compact", "version": 0})
        assert code == 200 and put(item)["version"] == 1 and item["value"] == "compact"
        code, item = self.call("/api/settings/mail.density", "PUT", {"value": {"rows": 2}, "version": 1})
        assert code == 200 and item["version"] == 2 and item["value"] == {"rows": 2}
        self.call("/api/settings/shell.rail", "PUT", {"value": False, "version": 0})
        code, listed = self.call("/api/settings?prefix=mail.")
        assert code == 200 and [i["key"] for i in checker("SettingsList")(listed)["items"]] == ["mail.density"]
        assert len(self.call("/api/settings")[1]["items"]) == 2
        assert self.call("/api/settings", user="bo")[1] == {"items": []}

    def test_stale_version_is_a_conflict_with_the_current_value(self):
        self.call("/api/settings/mail.density", "PUT", {"value": "a", "version": 0})
        code, body = self.call("/api/settings/mail.density", "PUT", {"value": "b", "version": 0})
        assert code == 409
        checker("SettingConflict")(body)
        assert body["current"]["value"] == "a" and body["current"]["version"] == 1
        code, body = self.call("/api/settings/mail.other", "PUT", {"value": "b", "version": 3})
        assert code == 409 and body == {"error": "conflict", "current": None}

    def test_settings_refuse_bad_input(self):
        assert self.call("/api/settings/nodot", "PUT", {"value": 1, "version": 0})[0] == 400
        assert self.call("/api/settings/mail.x", "PUT", {"version": 0})[0] == 400
        assert self.call("/api/settings/mail.x", "PUT", {"value": 1, "version": True})[0] == 400
        assert self.call("/api/settings/mail.x", "PUT", {"value": "x" * 70_000, "version": 0})[0] == 413
        assert self.call("/api/settings?prefix=%25")[0] == 400
