"""The Plugins page: who may use each plugin, OneDrive and GitLab settings. Microsoft is stood in for."""

from __future__ import annotations

from unittest import mock

from tests.next.admin.support import AdminApiTest

CLIENT = "0f0e0d0c-0b0a-0908-0706-050403020100"


class PluginsTest(AdminApiTest):
    def test_list(self):
        code, data = self.admin("/api/admin/plugins")
        self.assertEqual(code, 200)
        self.check("AdminPlugins", data)
        ids = [plugin["id"] for plugin in data["plugins"]]
        self.assertIn("polls", ids)
        self.assertEqual(data["usernames"], ["adam", "ana"])
        self.assertEqual(data["gitlab"]["boards"], [])

    def test_access(self):
        code, data = self.admin("/api/admin/plugins/polls/access", "PUT", {"scope": "users", "usernames": ["ana", "ana", "zed"]})
        self.assertEqual(code, 200)
        self.check("AdminPluginAccessSaved", data)
        self.assertEqual((data["plugin"]["scope"], data["plugin"]["usernames"], data["unknown"]), ("users", ["ana", "zed"], ["zed"]))
        code, data = self.admin("/api/admin/plugins/polls/access", "PUT", {"scope": "all"})
        self.assertEqual((code, data["plugin"]["scope"], data["unknown"]), (200, "all", []))
        self.assertEqual(self.audits("plugin_access"), [("adam", "polls scope=users users=2"), ("adam", "polls scope=all")])

    def test_access_checks(self):
        cases = (
            ("polls", {"scope": "some"}, 400, "scope_invalid"),
            ("polls", {"scope": "users", "usernames": []}, 400, "usernames_missing"),
            ("polls", {"scope": "users", "usernames": "ana"}, 400, "usernames_invalid"),
            ("polls", {"scope": "users", "usernames": ["x" * 129]}, 400, "usernames_invalid"),
            ("polls", {"scope": "users", "usernames": [f"u{i}" for i in range(501)]}, 400, "too_many_names"),
            ("nothing", {"scope": "all"}, 404, "plugin"),
        )
        for plugin, body, status, detail in cases:
            code, data = self.admin(f"/api/admin/plugins/{plugin}/access", "PUT", body)
            self.assertEqual((code, data["detail"]), (status, detail), body)

    def test_onedrive(self):
        body = {"authSource": "stored", "rootPath": "Backups/Aird", "syncIntervalMinutes": 30, "clientId": CLIENT, "tenant": "Organizations", "token": "abc-token"}
        code, data = self.admin("/api/admin/plugins/onedrive", "PUT", body)
        self.assertEqual(code, 200, data)
        self.check("AdminOneDrive", data)
        self.assertEqual((data["rootPath"], data["syncIntervalMinutes"], data["tenant"], data["storedTokenSet"]), ("Backups/Aird", 30, "organizations", True))
        self.assertNotIn("abc-token", str(data))
        code, data = self.admin("/api/admin/plugins/onedrive", "PUT", {"authSource": "stored", "clearToken": True})
        self.assertFalse(data["storedTokenSet"])
        self.assertEqual([row[1] for row in self.audits("plugin_settings")], ["onedrive token saved", "onedrive token cleared"])

    def test_onedrive_checks(self):
        cases = (
            ({"authSource": "magic"}, "value_invalid:authSource"),
            ({"syncIntervalMinutes": 1}, "number_range:syncIntervalMinutes"),
            ({"clientId": "not a guid"}, "value_invalid:clientId"),
            ({"tenant": "contoso.example"}, "value_invalid:tenant"),
            ({"tokenEnvVar": "1BAD"}, "value_invalid:tokenEnvVar"),
            ({"token": "x" * 20000}, "token_long"),
        )
        for body, detail in cases:
            code, data = self.admin("/api/admin/plugins/onedrive", "PUT", body)
            self.assertEqual((code, data["detail"]), (400, detail), body)

    def test_onedrive_device_sign_in(self):
        self.admin("/api/admin/plugins/onedrive", "PUT", {"authSource": "device", "clientId": CLIENT})
        started = {"device_code": "dev-1", "user_code": "ABCD-EFGH", "verification_uri": "https://microsoft.com/devicelogin", "interval": 5, "expires_in": 900}
        with mock.patch("aird.plugins.onedrive.auth.start_device_flow", return_value=started):
            code, data = self.admin("/api/admin/plugins/onedrive/device", "POST", {})
        self.assertEqual((code, data["state"], data["userCode"]), (200, "pending", "ABCD-EFGH"))
        self.check("AdminDeviceLogin", data)
        from aird.plugins.onedrive.auth import OneDriveAuthError

        with mock.patch("aird.plugins.onedrive.auth.poll_device_flow", side_effect=OneDriveAuthError("wait", pending=True)):
            code, data = self.admin("/api/admin/plugins/onedrive/device/poll", "POST", {})
        self.assertEqual((code, data), (200, {"state": "pending"}))
        tokens = {"access_token": "at", "refresh_token": "rt", "expires_in": 3600}
        with (
            mock.patch("aird.plugins.onedrive.auth.poll_device_flow", return_value=tokens),
            mock.patch("aird.plugins.onedrive_host.token_store.save_file_token") as save_file,
            mock.patch("aird.plugins.onedrive_host.watcher.reload_watchers") as reload,
        ):
            code, data = self.admin("/api/admin/plugins/onedrive/device/poll", "POST", {})
        self.assertEqual((code, data), (200, {"state": "done"}))
        save_file.assert_called_once()
        reload.assert_called_once()

    def test_onedrive_device_poll_without_a_sign_in(self):
        code, data = self.admin("/api/admin/plugins/onedrive/device/poll", "POST", {})
        self.assertEqual((code, data["detail"]), (409, "no_device_login"))

    def test_onedrive_browser(self):
        code, data = self.admin("/api/admin/plugins/onedrive-browser", "PUT", {"clientId": CLIENT, "tenant": ""})
        self.assertEqual((code, data), (200, {"clientId": CLIENT, "tenant": "common"}))
        self.check("AdminOneDriveBrowser", data)

    def test_gitlab(self):
        boards = [{"label": "Team", "host": "gitlab.example.org", "issuesProject": "team/issues", "codeProject": "team/code", "boardId": "3"}]
        code, data = self.admin("/api/admin/plugins/gitlab", "PUT", {"defaultHost": "gitlab.example.org", "boards": boards, "tokenSource": "stored", "token": "glpat-1"})
        self.assertEqual(code, 200, data)
        self.check("AdminGitLab", data)
        self.assertEqual(data["boards"], [{"label": "Team", "host": "https://gitlab.example.org", "issuesProject": "team/issues", "codeProject": "team/code", "boardId": 3}])
        self.assertTrue(data["storedTokenSet"])
        self.assertNotIn("glpat-1", str(data))

    def test_gitlab_refuses_a_bad_board_instead_of_dropping_it(self):
        good = {"label": "Team", "issuesProject": "team/issues"}
        self.admin("/api/admin/plugins/gitlab", "PUT", {"boards": [good]})
        bad = {"label": "Broken", "issuesProject": "", "codeProject": ""}
        code, data = self.admin("/api/admin/plugins/gitlab", "PUT", {"boards": [good, bad]})
        self.assertEqual((code, data["detail"]), (400, "board_invalid:2"))
        code, data = self.admin("/api/admin/plugins/gitlab", "PUT", {"boards": [{**good, "boardId": "x"}]})
        self.assertEqual((code, data["detail"]), (400, "board_invalid:1"))
        _code, listing = self.admin("/api/admin/plugins")
        self.assertEqual([board["label"] for board in listing["gitlab"]["boards"]], ["Team"])
