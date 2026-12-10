"""Who may reach /api/admin/*: admins only, signed in, with the new app switched on."""

from __future__ import annotations

from tests.next.admin.support import AdminApiTest

READS = (
    "/api/admin/settings",
    "/api/admin/health",
    "/api/admin/users",
    "/api/admin/users/create-options",
    "/api/admin/users/1",
    "/api/admin/invites",
    "/api/admin/invites/secrets",
    "/api/admin/mailboxes",
    "/api/admin/plugins",
    "/api/admin/audit",
    "/api/admin/decisions",
    "/api/admin/network-shares",
    "/api/admin/paths",
    "/api/admin/ldap",
)
WRITES = (
    ("PUT", "/api/admin/flags/file_upload", {"on": False}),
    ("PUT", "/api/admin/settings/hosting", {"profile": "open"}),
    ("PUT", "/api/admin/settings/upload", {"maxFileSizeMb": 5}),
    ("PUT", "/api/admin/settings/websocket", {"searchMaxConnections": 5}),
    ("PUT", "/api/admin/authentik-sso", {"enabled": True}),
    ("POST", "/api/admin/users", {"username": "eve", "password": "Some-password-1!"}),
    ("PATCH", "/api/admin/users/1", {"role": "admin"}),
    ("DELETE", "/api/admin/users/2", None),
    ("POST", "/api/admin/users/1/reset-password", {}),
    ("POST", "/api/admin/invites", {"email": "x@example.org"}),
    ("POST", "/api/admin/invites/1/withdraw", {}),
    ("POST", "/api/admin/invites/link", {"username": "x"}),
    ("PUT", "/api/admin/invites/settings", {"enabled": False}),
    ("POST", "/api/admin/mailboxes", {"local": "support"}),
    ("DELETE", "/api/admin/mailboxes/support%40example.test?confirm=x", None),
    ("PUT", "/api/admin/plugins/polls/access", {"scope": "all"}),
    ("PUT", "/api/admin/plugins/gitlab", {}),
    ("POST", "/api/admin/network-shares", {}),
    ("POST", "/api/admin/paths", {}),
    ("DELETE", "/api/admin/paths/1", None),
)


class AccessTest(AdminApiTest):
    def test_people_who_are_not_admins_are_refused_everywhere(self):
        for path in READS:
            code, data = self.call(path, user="ana")
            self.assertEqual((code, data), (403, {"error": "forbidden", "detail": "admin_only"}), path)
        for method, path, body in WRITES:
            code, data = self.call(path, method, body, user="ana")
            self.assertEqual((code, data), (403, {"error": "forbidden", "detail": "admin_only"}), path)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM audit_log").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT role FROM users WHERE username = 'ana'").fetchone()[0], "user")

    def test_signed_out_is_401(self):
        for path in READS:
            code, data = self.call(path, user=None)
            self.assertEqual((code, data["error"]), (401, "auth_required"), path)

    def test_everything_is_404_while_the_new_app_is_off(self):
        self.flags_on = set()
        for path in READS:
            code, data = self.admin(path)
            self.assertEqual((code, data["error"]), (404, "disabled"), path)

    def test_writes_need_the_xsrf_token(self):
        code, data = self.admin("/api/admin/flags/file_upload", "PUT", {"on": False}, xsrf=False)
        self.assertEqual((code, data["error"]), (403, "xsrf_stale"))
        self.assertEqual(self.audits("feature_flag"), [])

    def test_the_access_policy_engine_can_refuse_an_admin(self):
        from unittest import mock

        self.flags_on.add("abac_engine")
        decision = mock.Mock(is_deny=True)
        with mock.patch("aird.handlers.base_handler.BaseHandler.check_access", return_value=decision):
            code, data = self.admin("/api/admin/settings")
        self.assertEqual((code, data["detail"]), (403, "admin_only"))

    def test_bad_bodies_are_400(self):
        response = self.fetch(
            "/api/admin/flags/file_upload",
            method="PUT",
            body="not json",
            headers={"X-Test-User": "adam", "Cookie": "_xsrf=0123456789abcdef0123456789abcdef", "X-XSRFToken": "0123456789abcdef0123456789abcdef"},
            raise_error=False,
        )
        self.assertEqual(response.code, 400)
        code, data = self.admin("/api/admin/flags/file_upload", "PUT", [1, 2])
        self.assertEqual((code, data["detail"]), (400, "expected_object"))
