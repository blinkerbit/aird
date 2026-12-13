"""The Features page: a switch per person, on until an admin turns it off."""

from __future__ import annotations

from tests.next.admin.support import AdminApiTest


class FeaturesTest(AdminApiTest):
    def test_everyone_starts_on_and_one_switch_stays_off(self):
        code, data = self.admin("/api/admin/features")
        self.assertEqual(code, 200)
        self.check("AdminFeatures", data)
        self.assertEqual(data["features"], ["mailReceive", "mailSend", "mailbox", "chat", "files"])
        ana = next(user for user in data["users"] if user["username"] == "ana")
        self.assertTrue(all(ana["features"].values()))

        code, saved = self.admin("/api/admin/features", "PATCH", {"username": "ana", "feature": "chat", "enabled": False})
        self.assertEqual(code, 200)
        self.check("AdminFeatureUser", saved)
        self.assertFalse(saved["features"]["chat"])
        self.assertTrue(saved["features"]["files"])

        code, again = self.admin("/api/admin/features")
        self.assertEqual(code, 200)
        ana = next(user for user in again["users"] if user["username"] == "ana")
        adam = next(user for user in again["users"] if user["username"] == "adam")
        self.assertFalse(ana["features"]["chat"])
        self.assertTrue(adam["features"]["chat"])
        self.assertEqual(self.audits("admin_user_feature"), [("adam", "user=ana feature=chat enabled=0")])

    def test_an_unknown_feature_or_person_is_refused(self):
        code, data = self.admin("/api/admin/features", "PATCH", {"username": "ana", "feature": "calendar", "enabled": False})
        self.assertEqual(code, 400)
        self.assertEqual(data["detail"], "feature_invalid")
        code, data = self.admin("/api/admin/features", "PATCH", {"username": "nobody", "feature": "chat", "enabled": False})
        self.assertEqual(code, 404)
        self.assertEqual(data["detail"], "user")

    def test_a_new_account_with_a_deleted_name_starts_with_everything_on(self):
        from aird.db.users import create_user, delete_user, get_user_by_username
        from aird.next.admin.features import allows

        user = create_user(self.conn, "gone", "pw-123456789")
        self.admin("/api/admin/features", "PATCH", {"username": "gone", "feature": "chat", "enabled": False})
        self.assertFalse(allows(self.conn, "gone", "chat"))
        self.assertTrue(delete_user(self.conn, int(user["id"])))
        self.assertIsNone(get_user_by_username(self.conn, "gone"))
        self.assertTrue(allows(self.conn, "gone", "chat"))
