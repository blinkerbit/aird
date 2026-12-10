"""The Users page: list, create, change, remove, reset a password."""

from __future__ import annotations

from unittest import mock

from tests.next.admin.support import AdminApiTest

STRONG = "Brand-new-pass-1!"


class UsersTest(AdminApiTest):
    def add_session(self, username: str) -> None:
        self.conn.execute(
            "INSERT INTO user_sessions (id, username, user_role, created_at, last_active_at, expires_at) "
            "VALUES (?, ?, 'user', '2026-01-01', '2026-01-01', '2099-01-01')",
            (f"s-{username}", username),
        )
        self.conn.commit()

    def setUp(self):
        super().setUp()
        # No mail server in tests: creating, renaming or removing people must not reach one.
        for name in ("provision_user", "sync_password", "deprovision_user"):
            patcher = mock.patch(f"aird.mail.provision.{name}")
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_list(self):
        code, data = self.admin("/api/admin/users")
        self.assertEqual(code, 200)
        self.check("AdminUsers", data)
        self.assertEqual(sorted(user["username"] for user in data["users"]), ["adam", "ana"])
        self.assertEqual((data["createMode"], data["me"], data["passwordUrl"], data["ldap"]), ("local", "adam", None, False))
        self.assertEqual(data["directory"]["state"], "off")
        adam = next(user for user in data["users"] if user["username"] == "adam")
        self.assertEqual((adam["role"], adam["active"], adam["authentik"]["state"]), ("admin", True, "off"))

    def test_create(self):
        code, data = self.admin("/api/admin/users", "POST", {"username": "bea", "password": STRONG, "role": "user"})
        self.assertEqual(code, 201)
        self.check("AdminUserCreated", data)
        self.assertEqual((data["user"]["username"], data["user"]["role"], data["serviceToken"]), ("bea", "user", None))
        self.assertEqual(self.audits("admin_create_user"), [("adam", "user=bea role=user")])

    def test_create_checks(self):
        cases = (
            ({"username": "", "password": STRONG}, 400, "fields_required"),
            ({"username": "be", "password": STRONG}, 400, "username_length"),
            ({"username": "bea smith", "password": STRONG}, 400, "username_chars"),
            ({"username": "bea", "password": "short"}, 400, "password_short"),
            ({"username": "bea", "password": STRONG, "role": "owner"}, 400, "role_invalid"),
            ({"username": "ana", "password": STRONG}, 409, "username_taken"),
        )
        for body, status, detail in cases:
            code, data = self.admin("/api/admin/users", "POST", body)
            self.assertEqual((code, data["detail"]), (status, detail), body)
        self.assertEqual(self.audits("admin_create_user"), [])

    def test_create_options_without_authentik(self):
        code, data = self.admin("/api/admin/users/create-options")
        self.assertEqual((code, data), (200, {"mode": "local", "groups": [], "roles": [], "error": None}))
        self.check("AdminCreateOptions", data)

    def test_create_in_authentik(self):
        context = {"groups": [{"pk": "g1", "name": "staff", "is_superuser": False}], "roles": [], "authentik_error": None}

        def create(conn, client, form, groups, roles):
            from aird.db.users import create_user

            self.assertEqual((form["username"], form["ak_email"], form["groups"], form["ak_type"], form["actor"]), ("cy", "cy@example.org", ["g1"], "internal", "adam"))
            return create_user(conn, "cy", form["password"], role="user"), ""

        with (
            mock.patch("aird.core.authentik_directory.directory_enabled", return_value=True),
            mock.patch("aird.core.authentik_directory.client_from_conn", return_value=object()),
            mock.patch("aird.handlers.invite_handlers.linked_create_context", return_value=context),
            mock.patch("aird.handlers.invite_handlers.create_user_in_directory", side_effect=create),
        ):
            code, options = self.admin("/api/admin/users/create-options")
            self.assertEqual(options["groups"], [{"id": "g1", "name": "staff", "superuser": False}])
            code, data = self.admin("/api/admin/users", "POST", {"username": "cy", "password": STRONG, "email": "cy@example.org", "groups": ["g1"]})
        self.assertEqual(code, 201)
        self.assertEqual(data["user"]["username"], "cy")

    def test_create_in_authentik_reports_its_refusal(self):
        context = {"groups": [], "roles": [], "authentik_error": None}
        with (
            mock.patch("aird.core.authentik_directory.directory_enabled", return_value=True),
            mock.patch("aird.core.authentik_directory.client_from_conn", return_value=object()),
            mock.patch("aird.handlers.invite_handlers.linked_create_context", return_value=context),
            mock.patch("aird.handlers.invite_handlers.create_user_in_directory", side_effect=ValueError("Attributes must be a JSON object")),
        ):
            code, data = self.admin("/api/admin/users", "POST", {"username": "cy", "password": STRONG, "attributes": "[1]"})
        self.assertEqual((code, data["detail"]), (400, "attributes_invalid"))

    def test_detail_shows_the_email(self):
        ana = self.user_id("ana")
        self.conn.execute("UPDATE users SET email = 'ana@example.org' WHERE id = ?", (ana,))
        code, data = self.admin(f"/api/admin/users/{ana}")
        self.assertEqual((code, data["email"]), (200, "ana@example.org"))
        self.check("AdminUserDetail", data)
        code, data = self.admin("/api/admin/users/9999")
        self.assertEqual((code, data["detail"]), (404, "user"))

    def test_edit(self):
        ana = self.user_id("ana")
        body = {"username": "anna", "displayName": "Anna K", "role": "admin", "email": "anna@example.org"}
        code, data = self.admin(f"/api/admin/users/{ana}", "PATCH", body)
        self.assertEqual(code, 200, data)
        self.check("AdminUserDetail", data)
        self.assertEqual((data["username"], data["displayName"], data["role"], data["email"]), ("anna", "Anna K", "admin", "anna@example.org"))
        [(who, details)] = self.audits("admin_update_user")
        self.assertEqual(who, "adam")
        self.assertIn("renamed from ana", details)
        self.assertIn("role=admin", details)

    def test_edit_password_signs_the_person_out(self):
        ana = self.user_id("ana")
        self.add_session("ana")
        code, data = self.admin(f"/api/admin/users/{ana}", "PATCH", {"password": STRONG})
        self.assertEqual(code, 200, data)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM user_sessions WHERE username = 'ana'").fetchone()[0], 0)
        from aird.db.users import authenticate_user

        self.assertIsNotNone(authenticate_user(self.conn, "ana", STRONG))

    def test_edit_checks(self):
        ana, adam = self.user_id("ana"), self.user_id("adam")
        self.conn.execute("UPDATE users SET authentik_username = 'adam-ak' WHERE id = ?", (adam,))
        cases = (
            (adam, {"role": "user"}, 409, "self_change"),
            (adam, {"active": False}, 409, "self_change"),
            (ana, {"role": "boss"}, 400, "role_invalid"),
            (ana, {"username": "a b"}, 400, "username_chars"),
            (ana, {"username": "adam"}, 409, "username_taken"),
            (ana, {"authentikUsername": "adam-ak"}, 409, "authentik_name_taken"),
            (ana, {"authentikUsername": "bad name"}, 400, "authentik_name_chars"),
            (ana, {"displayName": "x" * 81}, 400, "display_name_long"),
            (ana, {"email": "not-an-email"}, 400, "email_invalid"),
            (ana, {"password": "weak"}, 400, "password_short"),
        )
        for user_id, body, status, detail in cases:
            code, data = self.admin(f"/api/admin/users/{user_id}", "PATCH", body)
            self.assertEqual((code, data["detail"]), (status, detail), body)
        self.assertEqual(self.conn.execute("SELECT username, role FROM users WHERE id = ?", (ana,)).fetchone(), ("ana", "user"))

    def test_the_last_admin_stays(self):
        from aird.db.users import create_user

        other = create_user(self.conn, "olga", STRONG, role="admin")
        # adam demotes olga: fine, adam is still an admin.
        code, _data = self.admin(f"/api/admin/users/{other['id']}", "PATCH", {"role": "user"})
        self.assertEqual(code, 200)
        # Make adam's admin rights come from the role header only, so no active admin is left to lose.
        self.conn.execute("UPDATE users SET role = 'user' WHERE username = 'adam'")
        self.conn.execute("UPDATE users SET role = 'admin' WHERE username = 'olga'")
        code, data = self.call(f"/api/admin/users/{other['id']}", "PATCH", {"active": False}, user="adam", role="admin")
        self.assertEqual((code, data["detail"]), (409, "last_admin"))
        code, data = self.call(f"/api/admin/users/{other['id']}", "DELETE", user="adam", role="admin")
        self.assertEqual((code, data["detail"]), (409, "last_admin"))

    def test_password_is_refused_when_authentik_owns_passwords(self):
        ana = self.user_id("ana")
        with mock.patch("aird.core.authentik_sso.password_change_url", return_value="https://auth.example.org/if/user/"):
            code, data = self.admin(f"/api/admin/users/{ana}", "PATCH", {"password": STRONG})
            self.assertEqual((code, data["detail"]), (409, "managed_by_authentik"))
            code, data = self.admin(f"/api/admin/users/{ana}/reset-password", "POST", {})
            self.assertEqual((code, data["detail"]), (409, "managed_by_authentik"))
            code, data = self.admin("/api/admin/users")
            self.assertEqual(data["passwordUrl"], "https://auth.example.org/if/user/")

    def test_delete(self):
        ana, adam = self.user_id("ana"), self.user_id("adam")
        code, data = self.admin(f"/api/admin/users/{adam}", "DELETE")
        self.assertEqual((code, data["detail"]), (409, "self_delete"))
        code, data = self.admin(f"/api/admin/users/{ana}", "DELETE")
        self.assertEqual((code, data), (200, {"deleted": True, "username": "ana"}))
        self.check("AdminUserDeleted", data)
        self.assertIsNone(self.conn.execute("SELECT id FROM users WHERE username = 'ana'").fetchone())
        self.assertEqual(self.audits("admin_delete_user"), [("adam", "user=ana")])
        code, data = self.admin(f"/api/admin/users/{ana}", "DELETE")
        self.assertEqual(code, 404)

    def test_reset_password(self):
        ana = self.user_id("ana")
        self.add_session("ana")
        code, data = self.admin(f"/api/admin/users/{ana}/reset-password", "POST", {})
        self.assertEqual(code, 200, data)
        self.check("AdminPasswordReset", data)
        from aird.db.users import authenticate_user

        self.assertIsNotNone(authenticate_user(self.conn, "ana", data["password"]))
        self.assertEqual(self.conn.execute("SELECT must_change_password FROM users WHERE id = ?", (ana,)).fetchone()[0], 1)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM user_sessions WHERE username = 'ana'").fetchone()[0], 0)
        [(who, details)] = self.audits("admin_password_reset")
        self.assertEqual(who, "adam")
        self.assertNotIn(data["password"], details)
        code, data = self.admin("/api/admin/users/9999/reset-password", "POST", {})
        self.assertEqual(code, 404)
