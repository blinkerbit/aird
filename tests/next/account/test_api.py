"""/api/account/*: overview, password, recovery email, app passwords, mail, sessions, nominations."""

from __future__ import annotations

from unittest import mock

from aird.db.sessions import create_session as _create_session, list_sessions_for_user
from aird.db.users import get_user_by_username, verify_password
from aird.next.account import api

from tests.next.account.support import AccountApiTest


def create_session(conn, username, **kw):
    return _create_session(conn, username=username, user_role="user", **kw)


class OverviewTests(AccountApiTest):
    def test_signed_out(self):
        self.assertEqual(self.call("/api/account", user=None), (401, {"error": "auth_required"}))

    def test_overview_of_a_person(self):
        code, data = self.call("/api/account")
        self.assertEqual(code, 200)
        self.check("AccountOverview", data)
        self.assertEqual(data["username"], "ana")
        self.assertEqual(data["role"], "user")
        self.assertFalse(data["token"])
        self.assertEqual(data["password"], {"kind": "local", "url": None})
        self.assertEqual(
            data["recovery"],
            {"email": None, "verified": False, "pending": None, "domain": "example.test", "confirmWith": "password"},
        )
        self.assertEqual(data["avatar"]["url"], "/api/avatar/ana")
        self.assertEqual(len(data["avatar"]["colors"]), 10)
        self.assertFalse(data["passkeys"])
        self.assertTrue(data["mail"])

    def test_admin_and_authentik(self):
        with mock.patch("aird.core.authentik_sso.password_change_url", return_value="/if/flow/default-password-change/"):
            code, data = self.call("/api/account", user="adam")
        self.assertEqual(code, 200)
        self.assertEqual(data["role"], "admin")
        self.assertEqual(data["password"], {"kind": "authentik", "url": "/if/flow/default-password-change/"})

    def test_access_token_session(self):
        code, data = self.call("/api/account", user="token_user")
        self.assertEqual(code, 200)
        self.check("AccountOverview", data)
        self.assertTrue(data["token"])
        self.assertEqual(data["password"]["kind"], "none")
        self.assertEqual(self.call("/api/account/sessions", user="token_user"), (403, {"error": "forbidden", "detail": "token_session"}))


class PasswordTests(AccountApiTest):
    def change(self, current, new, **kw):
        return self.call("/api/account/password", "POST", {"current": current, "new": new}, **kw)

    def test_change_signs_out_other_sessions(self):
        mine = create_session(self.conn, "ana", ip_address="1.1.1.1", user_agent="Firefox")
        create_session(self.conn, "ana", ip_address="2.2.2.2", user_agent="Phone")
        with mock.patch.object(api.AccountHandler, "get_session_id", return_value=mine):
            code, data = self.change("Old-password-1!", "  New-password-2?  ")
        self.assertEqual(code, 200)
        self.check("AccountPasswordChanged", data)
        self.assertEqual(data, {"signedOutOthers": 1})
        row = get_user_by_username(self.conn, "ana")
        self.assertTrue(verify_password("New-password-2?", row["password_hash"]))
        self.assertEqual([s["id"] for s in list_sessions_for_user(self.conn, "ana")], [mine])
        actions = [r[0] for r in self.conn.execute("SELECT action FROM audit_log WHERE username='ana'")]
        self.assertIn("password_change", actions)

    def test_wrong_current_password_and_limit(self):
        for _ in range(api.WRONG_LIMIT):
            self.assertEqual(self.change("nope", "New-password-2?"), (400, {"error": "bad_request", "detail": "password_wrong"}))
        code, data = self.change("Old-password-1!", "New-password-2?")
        self.assertEqual(code, 429)
        self.assertEqual(data["detail"], "too_many_wrong")
        self.assertGreater(data["retryAfter"], 0)
        api.wrong_passwords.clear("ana")

    def test_rules(self):
        self.assertEqual(self.change("Old-password-1!", "short"), (400, {"error": "bad_request", "detail": "password_short"}))
        self.assertEqual(self.change("Old-password-1!", "alllowercase-123!"), (400, {"error": "bad_request", "detail": "password_upper"}))
        self.assertEqual(self.change("Old-password-1!", ""), (400, {"error": "bad_request", "detail": "password_missing"}))
        self.assertEqual(self.change("Old-password-1!", "Old-password-1!"), (400, {"error": "bad_request", "detail": "password_same"}))

    def test_managed_elsewhere(self):
        with mock.patch("aird.core.authentik_sso.password_change_url", return_value="/if/flow/x/"):
            self.assertEqual(self.change("Old-password-1!", "New-password-2?"), (409, {"error": "conflict", "detail": "managed_by_authentik"}))

    def test_needs_xsrf(self):
        code, data = self.call("/api/account/password", "POST", {"current": "a", "new": "b"}, xsrf=False)
        self.assertEqual((code, data["error"]), (403, "xsrf_stale"))


class RecoveryEmailTests(AccountApiTest):
    PASSWORD = "Old-password-1!"

    def send(self, email, confirm=PASSWORD):
        body = {"email": email}
        if confirm is not None:
            body["confirm"] = confirm
        return self.call("/api/account/recovery-email", "POST", body)

    def test_send_confirm_cancel(self):
        sent = []
        with mock.patch("aird.core.recovery_email.send_system", lambda to, subject, text: sent.append((to, text)) or True):
            code, data = self.send("Ana@Elsewhere.test")
            self.assertEqual(code, 200)
            self.check("RecoveryEmailState", data)
            self.assertEqual(data["pending"], "ana@elsewhere.test")
            mailed_code = sent[0][1].split("Your Aird code is ")[1][:6]
            self.assertEqual(self.call("/api/account/recovery-email/confirm", "POST", {"code": "000000" if mailed_code != "000000" else "111111"}), (400, {"error": "bad_request", "detail": "code_wrong:4"}))
            code, data = self.call("/api/account/recovery-email/confirm", "POST", {"code": mailed_code})
        self.assertEqual(code, 200)
        self.assertEqual(
            data,
            {"email": "ana@elsewhere.test", "verified": True, "pending": None, "domain": "example.test", "confirmWith": "password"},
        )

    def test_a_new_address_needs_the_password_first(self):
        with mock.patch("aird.core.recovery_email.send_system", lambda *a: True):
            self.assertEqual(self.send("a@b.test", confirm=None), (400, {"error": "bad_request", "detail": "secret_missing"}))
            self.assertEqual(self.send("a@b.test", confirm="wrong"), (400, {"error": "bad_request", "detail": "secret_wrong"}))
            self.assertEqual(self.send("a@b.test")[0], 200)

    def test_wrong_passwords_are_limited(self):
        from aird.core import two_step

        with mock.patch("aird.core.recovery_email.send_system", lambda *a: True):
            for _ in range(two_step.FAIL_LIMIT):
                self.assertEqual(self.send("a@b.test", confirm="wrong")[1]["detail"], "secret_wrong")
            code, data = self.send("a@b.test")
        self.assertEqual((code, data["detail"]), (429, "too_many_wrong"))

    def test_verifying_the_current_address_needs_no_password(self):
        from aird.db.invites import set_user_email
        from aird.db.users import get_user_by_username

        set_user_email(self.conn, int(get_user_by_username(self.conn, "ana")["id"]), "ana@home.test")
        sent = []
        with mock.patch("aird.core.recovery_email.send_system", lambda to, subject, text: sent.append((to, text)) or True):
            code, data = self.send("ana@home.test", confirm=None)
            self.assertEqual((code, data["verified"], data["pending"]), (200, False, "ana@home.test"))
            self.assertIn("to verify your recovery email", sent[0][1])
            mailed_code = sent[0][1].split("Your Aird code is ")[1][:6]
            code, data = self.call("/api/account/recovery-email/confirm", "POST", {"code": mailed_code})
            self.assertEqual((code, data["email"], data["verified"]), (200, "ana@home.test", True))
            # Proved now: asking again is refused, and the old address got no "changed" note.
            self.assertEqual(self.send("ana@home.test", confirm=None), (400, {"error": "bad_request", "detail": "email_same"}))
        self.assertEqual([to for to, _ in sent], ["ana@home.test"])

    def test_own_domain_and_cancel(self):
        with mock.patch("aird.core.recovery_email.send_system", lambda *a: True):
            self.assertEqual(self.send("ana@example.test"), (400, {"error": "bad_request", "detail": "email_own_domain"}))
            self.assertEqual(self.send("a@b.test")[0], 200)
            self.assertEqual(self.send("c@d.test"), (400, {"error": "bad_request", "detail": "wait_a_minute"}))
        code, data = self.call("/api/account/recovery-email/pending", "DELETE")
        self.assertEqual((code, data["pending"]), (200, None))

    def test_send_failure(self):
        with mock.patch("aird.core.recovery_email.send_system", lambda *a: False):
            self.assertEqual(self.send("a@b.test"), (400, {"error": "bad_request", "detail": "send_failed"}))


class FakeStalwart:
    def __init__(self):
        self.items = [{"id": "svc", "description": "Aird", "created": "2026-01-01T00:00:00Z"}, {"id": "p1", "description": "Phone", "created": "2026-02-03T00:00:00Z"}]
        self.timeout = 30

    def list_app_passwords(self, account):
        return list(self.items)

    def create_app_password(self, account, label):
        self.items.append({"id": "p2", "description": label, "created": "2026-03-04"})
        return "secret-once"

    def destroy_app_password(self, account, password_id):
        self.items = [i for i in self.items if i["id"] != password_id]


class AppPasswordTests(AccountApiTest):
    def setUp(self):
        super().setUp()
        self.fake = FakeStalwart()
        for patcher in (
            mock.patch("aird.mail.app_passwords.has_mailbox", return_value=True),
            mock.patch("aird.mail.app_passwords._account_id", return_value="acc1"),
            mock.patch("aird.mail.app_passwords._client", return_value=self.fake),
            mock.patch("aird.mail.store.mailbox_row", return_value={"stalwart_id": "acc1"}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_list_hides_the_service_password(self):
        code, data = self.call("/api/account/app-passwords")
        self.assertEqual(code, 200)
        self.check("AppPasswordList", data)
        self.assertEqual([i["id"] for i in data["items"]], ["p1"])
        self.assertTrue(data["reachable"])

    def test_create_and_revoke(self):
        code, data = self.call("/api/account/app-passwords", "POST", {"label": "  My   laptop "})
        self.assertEqual(code, 201)
        self.check("AppPasswordMade", data)
        self.assertEqual((data["label"], data["secret"]), ("My laptop", "secret-once"))
        code, _ = self.call("/api/account/app-passwords/p1", "DELETE")
        self.assertEqual(code, 204)
        self.assertEqual(self.call("/api/account/app-passwords/svc", "DELETE")[0], 404)
        self.assertIn("svc", [i["id"] for i in self.fake.items])
        self.assertEqual(self.call("/api/account/app-passwords", "POST", {"label": "Aird"}), (400, {"error": "bad_request", "detail": "label_reserved"}))

    def test_mail_off(self):
        self.flags_off.add("aird_mail")
        self.assertEqual(self.call("/api/account/app-passwords"), (404, {"error": "not_found", "detail": "mail_off"}))


class MailSettingsTests(AccountApiTest):
    def test_feed_and_copies(self):
        with mock.patch("aird.mail.actions.mail_secret", return_value="x" * 32):
            code, data = self.call(
                "/api/account/calendar-copies", "POST", {"label": "Work", "url": "https://cal.example.org/dav/ana/", "username": "ana", "password": "pw"}
            )
        self.assertEqual(code, 201)
        self.check("CalendarCopy", data)
        self.assertEqual((data["label"], data["host"]), ("Work", "cal.example.org"))
        code, mail = self.call("/api/account/mail")
        self.assertEqual(code, 200)
        self.check("AccountMail", mail)
        self.assertTrue(mail["webcalUrl"].startswith("webcal://"))
        self.assertEqual(mail["calendarCopies"], [data])
        self.assertEqual(self.call(f"/api/account/calendar-copies/{data['id']}", "DELETE")[0], 204)
        self.assertEqual(self.call(f"/api/account/calendar-copies/{data['id']}", "DELETE")[0], 404)

    def test_feed_without_a_mailbox(self):
        # The contract probes read the feed token here (feedUrl): it must not need a
        # mailbox, and only the aird_mail flag turns it off, as on the old page.
        code, mail = self.call("/api/account/mail")
        self.assertEqual(code, 200)
        self.check("AccountMail", mail)
        self.assertFalse(mail["hasMailbox"])
        self.assertRegex(mail["feedUrl"], r"^https?://[^/]+/calendar/feed/[\w-]+\.ics$")
        again = self.call("/api/account/mail")[1]
        self.assertEqual(again["feedUrl"], mail["feedUrl"])
        with mock.patch("aird.utils.util.is_feature_enabled", side_effect=lambda name, default=False: False if name == "aird_mail" else default):
            self.assertEqual(self.call("/api/account/mail"), (404, {"error": "not_found", "detail": "mail_off"}))

    def test_copy_needs_https(self):
        self.assertEqual(
            self.call("/api/account/calendar-copies", "POST", {"url": "http://x.test/", "username": "a", "password": "b"}),
            (400, {"error": "bad_request", "detail": "url_invalid"}),
        )


class SessionTests(AccountApiTest):
    def test_list_and_revoke_by_handle(self):
        mine = create_session(self.conn, "ana", ip_address="1.1.1.1", user_agent="Firefox on Linux")
        other = create_session(self.conn, "ana", ip_address="2.2.2.2", user_agent="Phone", client="android")
        with mock.patch.object(api.AccountHandler, "get_session_id", return_value=mine):
            code, data = self.call("/api/account/sessions")
            self.assertEqual(code, 200)
            self.check("AccountSessions", data)
            self.assertTrue(data["items"][0]["current"])
            self.assertNotIn(mine, str(data))
            self.assertNotIn(other, str(data))
            phone = next(i for i in data["items"] if not i["current"])
            self.assertEqual(phone["client"], "android")
            self.assertEqual(self.call(f"/api/account/sessions/{phone['handle']}", "DELETE"), (200, {"signedOut": False}))
            self.assertEqual(self.call(f"/api/account/sessions/{phone['handle']}", "DELETE")[0], 404)
        self.assertEqual([s["id"] for s in list_sessions_for_user(self.conn, "ana")], [mine])

    def test_sign_out_others(self):
        mine = create_session(self.conn, "ana")
        create_session(self.conn, "ana")
        create_session(self.conn, "ana")
        with mock.patch.object(api.AccountHandler, "get_session_id", return_value=mine):
            self.assertEqual(self.call("/api/account/sessions/sign-out-others", "POST"), (200, {"signedOut": 2}))


class NominationTests(AccountApiTest):
    def test_nominate(self):
        code, data = self.call("/api/account/nominations", "POST", {"email": "Friend@Example.org"})
        self.assertEqual(code, 201)
        self.check("AccountNomination", data)
        self.assertEqual(self.call("/api/account/nominations", "POST", {"email": "friend@example.org"}), (409, {"error": "conflict", "detail": "email_taken"}))
        self.assertEqual(self.call("/api/account/nominations", "POST", {"email": "nope"}), (400, {"error": "bad_request", "detail": "email_invalid"}))
