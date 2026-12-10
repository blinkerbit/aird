"""The Invites page. Nothing here reaches Authentik or sends mail: both are stood in for."""

from __future__ import annotations

from unittest import mock

from tests.next.admin.support import AdminApiTest


class FakeClient:
    def __init__(self):
        self.deleted: list[str] = []

    def delete_invitation(self, pk: str) -> None:
        self.deleted.append(pk)


class InvitesTest(AdminApiTest):
    def setUp(self):
        super().setUp()
        self.client = FakeClient()
        self.sent: list[str] = []

        def dispatch(conn, client, invite):
            from aird.db.invites import mark_sent

            self.sent.append(invite["email"])
            mark_sent(conn, int(invite["id"]), f"ak-{invite['id']}")
            return None

        for target, value in (
            ("aird.core.invite_send.dispatch_invite", dispatch),
            ("aird.core.invite_send.directory_enabled", lambda conn: True),
            ("aird.core.invite_send.client_from_conn", lambda conn: self.client),
            ("aird.core.authentik_directory.directory_enabled", lambda conn: True),
            ("aird.core.authentik_directory.client_from_conn", lambda conn: self.client),
        ):
            patcher = mock.patch(target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def nominate(self, email: str) -> int:
        from aird.db.invites import nominate

        self.assertIsNone(nominate(self.conn, email, "ana"))
        return int(self.conn.execute("SELECT id FROM invites WHERE email = ?", (email,)).fetchone()[0])

    def test_list(self):
        self.nominate("pat@example.org")
        code, data = self.admin("/api/admin/invites")
        self.assertEqual(code, 200)
        self.check("AdminInvites", data)
        [invite] = data["invites"]
        self.assertEqual((invite["email"], invite["status"], invite["nominatedBy"], invite["canWithdraw"]), ("pat@example.org", "pending", "ana", False))
        self.assertFalse(data["directory"]["webhookTokenSet"])

    def test_invite_by_email(self):
        code, data = self.admin("/api/admin/invites", "POST", {"email": "Pat@Example.org", "fullAccount": False})
        self.assertEqual(code, 201, data)
        self.check("AdminInviteSent", data)
        self.assertEqual((data["invite"]["email"], data["invite"]["status"], data["invite"]["fullAccount"]), ("pat@example.org", "sent", False))
        self.assertEqual(self.sent, ["pat@example.org"])
        self.assertEqual(self.audits("invite_sent"), [("adam", "email=pat@example.org")])
        code, data = self.admin("/api/admin/invites", "POST", {"email": "pat@example.org"})
        self.assertEqual((code, data["detail"]), (409, "email_taken"))

    def test_invite_checks(self):
        code, data = self.admin("/api/admin/invites", "POST", {"email": ""})
        self.assertEqual((code, data["detail"]), (400, "email_invalid"))
        code, data = self.admin("/api/admin/invites", "POST", {"email": "not an email"})
        self.assertEqual((code, data["detail"]), (400, "email_invalid"))
        with mock.patch("aird.core.invite_send.directory_enabled", lambda conn: False):
            code, data = self.admin("/api/admin/invites", "POST", {"email": "pat@example.org"})
        self.assertEqual((code, data["detail"]), (409, "directory_off"))
        self.assertEqual(self.sent, [])

    def test_approve_and_reject_nominations(self):
        first, second = self.nominate("one@example.org"), self.nominate("two@example.org")
        code, data = self.admin(f"/api/admin/invites/{first}/approve", "POST", {"fullAccount": True})
        self.assertEqual(code, 200, data)
        self.check("AdminInviteChanged", data)
        self.assertEqual((data["invite"]["status"], data["invite"]["fullAccount"]), ("sent", True))
        code, data = self.admin(f"/api/admin/invites/{first}/approve", "POST", {})
        self.assertEqual((code, data["detail"]), (409, "not_pending"))
        code, data = self.admin(f"/api/admin/invites/{second}/reject", "POST", {})
        self.assertEqual((code, data["invite"]["status"]), (200, "rejected"))
        code, data = self.admin(f"/api/admin/invites/{second}/reject", "POST", {})
        self.assertEqual((code, data["detail"]), (409, "not_pending"))
        self.assertEqual(self.audits("invite_rejected"), [("adam", f"id={second}")])

    def test_approve_without_authentik_puts_it_back(self):
        first = self.nominate("one@example.org")
        with mock.patch("aird.core.authentik_directory.directory_enabled", lambda conn: False):
            code, data = self.admin(f"/api/admin/invites/{first}/approve", "POST", {})
        self.assertEqual((code, data["detail"]), (409, "directory_off"))
        self.assertEqual(self.conn.execute("SELECT status FROM invites WHERE id = ?", (first,)).fetchone()[0], "pending")

    def test_resend(self):
        self.admin("/api/admin/invites", "POST", {"email": "pat@example.org"})
        invite_id = int(self.conn.execute("SELECT id FROM invites").fetchone()[0])
        code, data = self.admin(f"/api/admin/invites/{invite_id}/resend", "POST", {})
        self.assertEqual((code, data["invite"]["status"]), (200, "sent"))
        self.assertEqual(self.sent, ["pat@example.org", "pat@example.org"])
        pending = self.nominate("new@example.org")
        code, data = self.admin(f"/api/admin/invites/{pending}/resend", "POST", {})
        self.assertEqual((code, data["detail"]), (409, "not_resendable"))

    def test_withdraw_frees_the_address(self):
        self.admin("/api/admin/invites", "POST", {"email": "pat@example.org"})
        invite_id = int(self.conn.execute("SELECT id FROM invites").fetchone()[0])
        code, data = self.admin(f"/api/admin/invites/{invite_id}/withdraw", "POST", {})
        self.assertEqual((code, data["invite"]["status"], data["invite"]["canWithdraw"]), (200, "withdrawn", False))
        self.assertEqual(self.client.deleted, [f"ak-{invite_id}"])
        self.assertEqual(self.audits("invite_withdrawn"), [("adam", f"id={invite_id} email=pat@example.org")])
        code, data = self.admin(f"/api/admin/invites/{invite_id}/withdraw", "POST", {})
        self.assertEqual((code, data["detail"]), (409, "not_withdrawable"))
        code, _data = self.admin("/api/admin/invites", "POST", {"email": "pat@example.org"})
        self.assertEqual(code, 201)

    def test_unknown_invites(self):
        code, data = self.admin("/api/admin/invites/999/withdraw", "POST", {})
        self.assertEqual((code, data["detail"]), (404, "invite"))

    def test_link_after_enrollment(self):
        with mock.patch("aird.core.invite_provision.provision_enrolled", return_value=None) as provision:
            code, data = self.admin("/api/admin/invites/link", "POST", {"username": "pat"})
        self.assertEqual((code, data), (200, {"username": "pat"}))
        provision.assert_called_once()
        self.assertEqual(self.audits("invite_enrolled"), [("adam", "user=pat linked by admin")])
        with mock.patch("aird.core.invite_provision.provision_enrolled", return_value="No open invite for that email"):
            code, data = self.admin("/api/admin/invites/link", "POST", {"username": "pat"})
        self.assertEqual((code, data["detail"]), (400, "no_open_invite"))
        code, data = self.admin("/api/admin/invites/link", "POST", {"username": ""})
        self.assertEqual((code, data["detail"]), (400, "username_required"))

    def test_settings_and_secrets(self):
        body = {"enabled": False, "baseUrl": "https://auth.example.org/", "flowId": "enroll", "fromAddress": "Aird@Example.org", "relayPort": 2526}
        code, data = self.admin("/api/admin/invites/settings", "PUT", body)
        self.assertEqual(code, 200, data)
        self.check("AdminDirectory", data)
        self.assertEqual((data["baseUrl"], data["flowId"], data["relayPort"]), ("https://auth.example.org", "enroll", 2526))
        self.assertTrue(data["webhookTokenSet"] and data["relayPasswordSet"])
        code, data = self.admin("/api/admin/invites/settings", "PUT", {"enabled": True})
        self.assertEqual((code, data["detail"]), (400, "directory_incomplete"))
        code, data = self.admin("/api/admin/invites/settings", "PUT", {"relayPort": "x"})
        self.assertEqual((code, data["detail"]), (400, "number_invalid:relayPort"))
        code, data = self.admin("/api/admin/invites/secrets")
        self.assertEqual(code, 200)
        self.check("AdminDirectorySecrets", data)
        self.assertTrue(data["webhookToken"] and data["relayPassword"])
        _code, listing = self.admin("/api/admin/invites")
        self.assertNotIn(data["webhookToken"], str(listing))
        self.assertNotIn(data["relayPassword"], str(listing))
        self.assertEqual(len(self.audits("authentik_secrets_shown")), 1)
