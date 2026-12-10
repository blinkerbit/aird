"""The LDAP page (only when LDAP sign-in is on)."""

from __future__ import annotations

from tests.next.admin.support import AdminApiTest

SERVER = {"name": "Office", "server": "ldap://ldap.example.org", "baseDn": "dc=example,dc=org", "userTemplate": "uid={username},ou=people,dc=example,dc=org"}


class LdapOffTest(AdminApiTest):
    def test_off(self):
        code, data = self.admin("/api/admin/ldap")
        self.assertEqual((code, data["detail"]), (404, "ldap_off"))


class LdapTest(AdminApiTest):
    def get_app(self):
        app = super().get_app()
        app.settings["ldap_server"] = "ldap://ldap.example.org"
        return app

    def test_servers(self):
        code, data = self.admin("/api/admin/ldap", "POST", SERVER)
        self.assertEqual(code, 201, data)
        self.check("AdminLdapConfig", data)
        self.assertEqual((data["memberAttribute"], data["active"]), ("member", True))
        config_id = data["id"]
        code, data = self.admin("/api/admin/ldap")
        self.assertEqual(code, 200)
        self.check("AdminLdap", data)
        self.assertEqual([config["name"] for config in data["configs"]], ["Office"])
        code, data = self.admin(f"/api/admin/ldap/{config_id}", "PATCH", {"active": False, "server": "ldaps://ldap.example.org"})
        self.assertEqual((code, data["active"], data["server"]), (200, False, "ldaps://ldap.example.org"))
        code, data = self.admin(f"/api/admin/ldap/{config_id}", "DELETE")
        self.assertEqual((code, data), (200, {"deleted": True, "id": config_id}))
        code, data = self.admin(f"/api/admin/ldap/{config_id}", "DELETE")
        self.assertEqual(code, 404)
        for action in ("ldap_config_create", "ldap_config_update", "ldap_config_delete"):
            self.assertEqual(len(self.audits(action)), 1, action)

    def test_checks(self):
        self.admin("/api/admin/ldap", "POST", SERVER)
        code, data = self.admin("/api/admin/ldap", "POST", {**SERVER, "server": ""})
        self.assertEqual((code, data["detail"]), (400, "fields_required"))
        code, data = self.admin("/api/admin/ldap", "POST", {**SERVER, "name": "ab"})
        self.assertEqual((code, data["detail"]), (400, "name_length"))
        code, data = self.admin("/api/admin/ldap", "POST", SERVER)
        self.assertEqual((code, data["detail"]), (409, "name_taken"))
        code, other = self.admin("/api/admin/ldap", "POST", {**SERVER, "name": "Branch"})
        code, data = self.admin(f"/api/admin/ldap/{other['id']}", "PATCH", {"name": "Office"})
        self.assertEqual((code, data["detail"]), (409, "name_taken"))
        code, data = self.admin("/api/admin/ldap/999", "PATCH", SERVER)
        self.assertEqual(code, 404)
