"""The Overview page: flags, hosting profile, upload and socket limits, Authentik sign-in, health."""

from __future__ import annotations

from unittest import mock

import aird.constants as constants
from tests.next.admin.support import AdminApiTest


class SettingsTest(AdminApiTest):
    def test_overview(self):
        code, data = self.admin("/api/admin/settings")
        self.assertEqual(code, 200)
        self.check("AdminSettings", data)
        names = [row["name"] for row in data["flags"]]
        self.assertEqual(len(names), len(set(names)))
        for name in ("file_upload", "abac_engine", "direct_messages", "mail_client"):
            self.assertIn(name, names)
        self.assertNotIn("next_shell", names)
        groups = {row["name"]: row["group"] for row in data["flags"]}
        self.assertEqual((groups["file_upload"], groups["polls"], groups["mail_client"]), ("instance", "plugin", "next"))
        self.assertEqual(data["hosting"]["profiles"], ["cloudflare", "wireguard", "open"])
        self.assertFalse(data["hosting"]["locked"])
        self.assertIn(".pdf", data["extensions"]["known"])
        self.assertFalse(data["authentik"]["secretSet"])
        self.assertFalse(data["ldap"])

    def test_turning_a_flag_off_and_on(self):
        code, data = self.admin("/api/admin/flags/file_upload", "PUT", {"on": False})
        self.assertEqual((code, data), (200, {"name": "file_upload", "on": False, "notice": None}))
        self.check("AdminFlagSaved", data)
        stored = dict(self.conn.execute("SELECT key, value FROM feature_flags").fetchall())
        self.assertEqual(stored.get("file_upload"), 0)
        _code, overview = self.admin("/api/admin/settings")
        self.assertFalse(next(row["on"] for row in overview["flags"] if row["name"] == "file_upload"))
        code, data = self.admin("/api/admin/flags/file_upload", "PUT", {"on": True})
        self.assertEqual((code, data["on"]), (200, True))
        self.assertEqual(self.audits("feature_flag"), [("adam", "file_upload=off"), ("adam", "file_upload=on")])

    def test_a_flag_whose_library_is_missing_stays_off_with_a_notice(self):
        with mock.patch("aird.plugins.chat.chat_library_available", return_value=False):
            code, data = self.admin("/api/admin/flags/direct_messages", "PUT", {"on": True})
        self.assertEqual((code, data["on"], data["notice"]), (200, False, "chat_package_required"))

    def test_unknown_flags_and_bad_values(self):
        code, data = self.admin("/api/admin/flags/no_such_flag", "PUT", {"on": True})
        self.assertEqual((code, data["detail"]), (404, "unknown_flag"))
        code, data = self.admin("/api/admin/flags/file_upload", "PUT", {"on": "yes"})
        self.assertEqual((code, data["detail"]), (400, "on_missing"))

    def test_a_failed_save_puts_this_workers_flag_back(self):
        before = constants.FEATURE_FLAGS.get("file_upload")
        with mock.patch("aird.services.config_service.ConfigService.save_feature_flags", side_effect=RuntimeError("disk")):
            code, data = self.admin("/api/admin/flags/file_upload", "PUT", {"on": not before})
        self.assertEqual((code, data["detail"]), (503, "not_saved"))
        self.assertEqual(constants.FEATURE_FLAGS.get("file_upload"), before)

    def test_hosting_profile_resets_upload_tuning(self):
        code, data = self.admin("/api/admin/settings/hosting", "PUT", {"profile": "cloudflare"})
        self.assertEqual(code, 200)
        self.check("AdminHostingSaved", data)
        self.assertEqual((data["hosting"]["profile"], data["hosting"]["effective"]), ("cloudflare", "cloudflare"))
        self.assertEqual((data["upload"]["singleRequestMaxMb"], data["upload"]["rangeChunkMb"], data["upload"]["rangeUploadConcurrency"]), (90, 90, 8))
        stored = dict(self.conn.execute("SELECT key, value FROM upload_config").fetchall())
        self.assertEqual(int(stored["range_upload_concurrency"]), 8)
        self.assertEqual(self.audits("hosting_profile"), [("adam", "profile=cloudflare")])

    def test_hosting_profile_checks(self):
        code, data = self.admin("/api/admin/settings/hosting", "PUT", {"profile": "fast"})
        self.assertEqual((code, data["detail"]), (400, "profile_invalid"))
        with mock.patch.dict("os.environ", {"AIRD_TRANSFER_PROFILE": "wireguard"}):
            code, data = self.admin("/api/admin/settings/hosting", "PUT", {"profile": "open"})
        self.assertEqual((code, data["detail"]), (409, "profile_locked"))

    def test_upload_limits_and_file_types(self):
        body = {"maxFileSizeMb": 2048, "singleRequestMaxMb": 4096, "rangeChunkMb": 32, "rangeUploadConcurrency": 4, "wsChunkMb": 16, "extensions": ["pdf", ".TXT"]}
        code, data = self.admin("/api/admin/settings/upload", "PUT", body)
        self.assertEqual(code, 200)
        self.check("AdminUploadSaved", data)
        upload = data["upload"]
        self.assertEqual((upload["maxFileSizeMb"], upload["singleRequestMaxMb"], upload["rangeChunkMb"]), (2048, 2048, 32))
        self.assertEqual(data["extensions"]["allowed"], [".pdf", ".txt"])
        self.assertEqual(constants.UPLOAD_ALLOWED_EXTENSIONS, {".pdf", ".txt"})
        self.assertEqual(len(self.audits("upload_settings")), 1)

    def test_upload_checks(self):
        cases = (
            ({"rangeChunkMb": 2}, "number_range:rangeChunkMb"),
            ({"rangeUploadConcurrency": "many"}, "number_invalid:rangeUploadConcurrency"),
            ({"extensions": ["p d f"]}, "extension_invalid"),
            ({"extensions": "pdf"}, "extension_invalid"),
            ({"extensions": []}, "extensions_empty"),
        )
        for body, detail in cases:
            code, data = self.admin("/api/admin/settings/upload", "PUT", body)
            self.assertEqual((code, data["detail"]), (400, detail), body)
        code, _data = self.admin("/api/admin/settings/upload", "PUT", {"extensions": [], "allowAllFileTypes": True})
        self.assertEqual(code, 200)

    def test_socket_limits(self):
        code, data = self.admin("/api/admin/settings/websocket", "PUT", {"searchMaxConnections": 7, "searchIdleTimeout": 60})
        self.assertEqual(code, 200)
        self.check("AdminSocketsSaved", data)
        self.assertEqual((data["sockets"]["searchMaxConnections"], data["sockets"]["searchIdleTimeout"]), (7, 60))
        self.assertEqual(data["sockets"]["fileStreamingMaxConnections"], 200)
        code, data = self.admin("/api/admin/settings/websocket", "PUT", {"searchIdleTimeout": 5})
        self.assertEqual((code, data["detail"]), (400, "number_range:searchIdleTimeout"))
        self.assertEqual(self.audits("websocket_settings"), [("adam", "searchMaxConnections=7, searchIdleTimeout=60")])

    def test_authentik_sign_in(self):
        body = {"enabled": True, "usernameHeader": "X-Authentik-Username", "secret": "s3cret-value", "logoutUrl": "/outpost.goauthentik.io/sign_out"}
        code, data = self.admin("/api/admin/authentik-sso", "PUT", body)
        self.assertEqual(code, 200)
        self.check("AdminAuthentikSso", data)
        self.assertTrue(data["enabled"] and data["secretSet"])
        self.assertNotIn("s3cret-value", str(data))
        code, data = self.admin("/api/admin/authentik-sso", "PUT", {"secret": ""})
        self.assertTrue(data["secretSet"], "a blank secret keeps the old one")
        code, data = self.admin("/api/admin/authentik-sso", "PUT", {"clearSecret": True})
        self.assertFalse(data["secretSet"])
        code, data = self.admin("/api/admin/authentik-sso", "PUT", {"usernameHeader": "Authorization"})
        self.assertEqual((code, data["detail"]), (400, "header_invalid"))
        details = [row[1] for row in self.audits("authentik_sso")]
        self.assertEqual(details[0], "enabled=on local_login=on secret=changed")
        self.assertIn("secret=cleared", details[2])

    def test_health(self):
        with mock.patch("aird.next.core.health.reports", return_value=[("mail", {"ok": True})]):
            code, data = self.admin("/api/admin/health")
        self.assertEqual((code, data), (200, {"reports": [{"name": "mail", "data": {"ok": True}}]}))
        self.check("AdminHealth", data)
