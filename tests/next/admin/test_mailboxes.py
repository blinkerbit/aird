"""The Mailboxes page: shared mailboxes. The mail server is stood in for."""

from __future__ import annotations

from unittest import mock

from tests.next.admin.support import AdminApiTest

OVERVIEW = {
    "shared": [
        {
            "address": "support@example.test",
            "stalwart_id": "s1",
            "name": "Support",
            "created_by": "adam",
            "created_at": "2026-12-01T10:00:00+00:00Z",
            "missing": False,
            "usage": "1 MB of 5 GB",
            "members": [{"address": "support@example.test", "username": "ana", "added_by": "adam", "added_at": "2026-12-01 10:00:00", "mailbox": "ana@example.test", "state": "ok"}],
            "candidates": [{"username": "adam", "address": "adam@example.test"}],
        }
    ],
    "people": [{"username": "ana", "address": "ana@example.test"}, {"username": "adam", "address": "adam@example.test"}],
    "error": "",
    "configured": True,
    "domain": "example.test",
}


class MailboxesTest(AdminApiTest):
    def test_list_without_a_mail_server(self):
        code, data = self.admin("/api/admin/mailboxes")
        self.assertEqual(code, 200)
        self.check("AdminMailboxes", data)
        self.assertEqual((data["shared"], data["reachable"]), ([], True))

    def test_list(self):
        with mock.patch("aird.mail.shared.overview", return_value=OVERVIEW):
            code, data = self.admin("/api/admin/mailboxes")
        self.assertEqual(code, 200)
        self.check("AdminMailboxes", data)
        [box] = data["shared"]
        self.assertEqual((box["address"], box["createdAt"]), ("support@example.test", "2026-12-01T10:00:00+00:00"))
        self.assertEqual(box["members"][0]["addedAt"], "2026-12-01T10:00:00+00:00")
        self.assertEqual(box["candidates"], [{"username": "adam", "address": "adam@example.test"}])

    def test_create_needs_a_mail_server(self):
        code, data = self.admin("/api/admin/mailboxes", "POST", {"local": "support", "name": "Support"})
        self.assertEqual((code, data["detail"]), (409, "mail_off"))
        self.assertEqual(self.audits("shared_mailbox_create"), [])

    def test_create(self):
        result = {"address": "support@example.test", "failed": ["bo: bo has no mailbox of their own yet"]}
        with mock.patch("aird.mail.shared.create_shared", return_value=result) as create:
            code, data = self.admin("/api/admin/mailboxes", "POST", {"local": "support", "name": "Support", "members": ["ana", "bo"]})
        self.assertEqual(code, 201)
        self.check("AdminMailboxCreated", data)
        self.assertEqual(data["failed"], [{"username": "bo", "reason": "member_no_mailbox"}])
        self.assertEqual(create.call_args.kwargs, {"actor": "adam", "members": ["ana", "bo"]})
        self.assertEqual(self.audits("shared_mailbox_create"), [("adam", "support@example.test members=ana,bo")])

    def test_create_checks(self):
        from aird.mail.shared import SharedMailboxError

        code, data = self.admin("/api/admin/mailboxes", "POST", {"local": ""})
        self.assertEqual((code, data["detail"]), (400, "address_invalid"))
        code, data = self.admin("/api/admin/mailboxes", "POST", {"local": "x", "members": "ana"})
        self.assertEqual((code, data["detail"]), (400, "members_invalid"))
        with mock.patch("aird.mail.shared.create_shared", side_effect=SharedMailboxError("ana is a person's username")):
            code, data = self.admin("/api/admin/mailboxes", "POST", {"local": "ana"})
        self.assertEqual((code, data["detail"]), (409, "address_person"))

    def test_members(self):
        with mock.patch("aird.mail.shared.add_member") as add, mock.patch("aird.mail.shared.overview", return_value=OVERVIEW):
            code, data = self.admin("/api/admin/mailboxes/support%40example.test/members", "POST", {"username": "adam"})
        self.assertEqual(code, 200)
        self.check("AdminMailboxes", data)
        self.assertEqual(add.call_args.args[1:], ("support@example.test", "adam"))
        with mock.patch("aird.mail.shared.remove_member") as remove, mock.patch("aird.mail.shared.overview", return_value=OVERVIEW):
            code, _data = self.admin("/api/admin/mailboxes/support%40example.test/members/ana", "DELETE")
        self.assertEqual(code, 200)
        self.assertEqual(remove.call_args.args[1:], ("support@example.test", "ana"))
        self.assertEqual(self.audits("shared_mailbox_add_member"), [("adam", "support@example.test adam")])
        self.assertEqual(self.audits("shared_mailbox_remove_member"), [("adam", "support@example.test ana")])
        code, data = self.admin("/api/admin/mailboxes/support%40example.test/members", "POST", {"username": ""})
        self.assertEqual((code, data["detail"]), (400, "username_required"))

    def test_delete(self):
        from aird.mail.shared import SharedMailboxError

        with mock.patch("aird.mail.shared.delete_shared", side_effect=SharedMailboxError("Type support@example.test to confirm")):
            code, data = self.admin("/api/admin/mailboxes/support%40example.test?confirm=support", "DELETE")
        self.assertEqual((code, data["detail"]), (400, "confirm_mismatch"))
        with mock.patch("aird.mail.shared.delete_shared") as delete:
            code, data = self.admin("/api/admin/mailboxes/support%40example.test?confirm=support%40example.test", "DELETE")
        self.assertEqual((code, data), (200, {"deleted": True, "address": "support@example.test"}))
        self.check("AdminMailboxDeleted", data)
        self.assertEqual(delete.call_args.args[1:], ("support@example.test", "support@example.test"))
        self.assertEqual(self.audits("shared_mailbox_delete"), [("adam", "support@example.test")])
        with mock.patch("aird.mail.shared.delete_shared", side_effect=SharedMailboxError("That shared mailbox was not found")):
            code, data = self.admin("/api/admin/mailboxes/nobody%40example.test?confirm=nobody%40example.test", "DELETE")
        self.assertEqual(code, 404)
