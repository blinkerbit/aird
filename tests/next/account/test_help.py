"""GET /api/account/help."""

from __future__ import annotations

from unittest import mock

from tests.next.account.support import AccountApiTest


class HelpTest(AccountApiTest):
    def test_signed_out_gets_401(self):
        code, data = self.call("/api/account/help", user=None)
        assert code == 401
        assert data == {"error": "auth_required"}

    def test_off_while_next_shell_is_off(self):
        self.flags_on.discard("next_shell")
        code, data = self.call("/api/account/help")
        assert code == 404
        assert data == {"error": "disabled"}

    def test_mail_facts(self):
        with mock.patch.dict("os.environ", {"AIRD_MAIL_DOMAIN": "example.test", "AIRD_MAIL_PUBLIC_HOST": "mail.example.test"}):
            code, data = self.call("/api/account/help")
        assert code == 200
        self.check("AccountHelp", data)
        assert data["support"] == "admin@example.test"
        mail = data["mail"]
        assert mail["address"] == "ana@example.test"
        assert mail["imap"] == {"host": "mail.example.test", "port": 993, "security": "ssl"}
        assert mail["smtp"] == {"host": "mail.example.test", "port": 465, "security": "ssl"}
        assert mail["caldav"] == "https://mail.example.test/.well-known/caldav"
        assert mail["sendPerDay"] == 10
        assert mail["quotaBytes"] == 2 * 1024**3

    def test_no_mail_while_aird_mail_is_off(self):
        self.flags_off.add("aird_mail")
        code, data = self.call("/api/account/help")
        assert code == 200
        self.check("AccountHelp", data)
        assert data["mail"] is None
        assert data["support"].startswith("admin@")
