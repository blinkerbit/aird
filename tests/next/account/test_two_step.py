"""/api/account/two-step* and the recovery email of an account linked to Authentik.

A fake Authentik answers the flows the way the real one does (checked against
2026.11 on 2026-12-17): identification, then the password or, for someone with
an authenticator, a code; then the setup stages. Its admin API lists, renames
and deletes devices.
"""

from __future__ import annotations

import itertools
from unittest import mock

import requests

from tests.next.account.support import AccountApiTest

PASSWORD = "Sign-in-password-1!"
APP_CODE = "246810"


class FakeAuthentik:
    def __init__(self):
        self.users = {
            "ana-ak": {"pk": 7, "username": "ana-ak", "email": "ana@home.test", "attributes": {"theme": "dark"}},
            "bob-ak": {"pk": 8, "username": "bob-ak", "email": "bob@home.test", "attributes": {}},
        }
        self.totp: dict[int, dict] = {}  # pk -> {user, name}
        self.static: dict[int, dict] = {}  # pk -> {user, tokens}
        self.runs: dict[str, dict] = {}
        self.ids = itertools.count(100)
        self.patches: list[tuple[str, dict]] = []

    # --- flows -------------------------------------------------------------
    def has_code(self, pk):
        return any(d["user"] == pk for d in self.totp.values()) or any(d["user"] == pk and d["tokens"] for d in self.static.values())

    def flow(self, session_id, slug, body):
        run = self.runs.setdefault(session_id, {"slug": slug, "at": "ident", "user": None})
        if body is None:
            run.update(at="ident", user=None)
            return {"component": "ak-stage-identification"}
        at = run["at"]
        if at == "ident":
            user = self.users.get(body.get("uid_field"))
            if not user:
                return {"component": "ak-stage-identification", "response_errors": {"uid_field": ["no"]}}
            run["user"] = user["pk"]
            run["at"] = "code" if self.has_code(user["pk"]) else "password"
            return self.challenge(run)
        if at == "password":
            if body.get("password") != PASSWORD:
                return {"component": "ak-stage-password", "response_errors": {"password": ["Invalid password"]}}
            return self.after_check(run)
        if at == "code":
            code = body.get("code")
            static = next((d for d in self.static.values() if d["user"] == run["user"] and code in d["tokens"]), None)
            if static:
                static["tokens"].remove(code)
            elif not (code == APP_CODE and any(d["user"] == run["user"] for d in self.totp.values())):
                return {"component": "ak-stage-authenticator-validate", "response_errors": {"code": ["Invalid"]}}
            return self.after_check(run)
        if at == "totp":
            if body.get("code") != APP_CODE:
                return {"component": "ak-stage-authenticator-totp", "config_url": self.url(run), "response_errors": {"code": ["no"]}}
            self.totp[next(self.ids)] = {"user": run["user"], "name": "TOTP Authenticator"}
            return self.codes(run)
        if at == "static":
            self.static[next(self.ids)] = {"user": run["user"], "tokens": list(run["codes"])}
            run["at"] = "done"
            return {"component": "xak-flow-redirect", "to": "/"}
        raise AssertionError(at)

    def challenge(self, run):
        if run["at"] == "password":
            return {"component": "ak-stage-password"}
        return {"component": "ak-stage-authenticator-validate", "device_challenges": [{"device_class": "totp"}]}

    def after_check(self, run):
        if run["slug"] == "aird-confirm":
            run["at"] = "done"
            return {"component": "xak-flow-redirect", "to": "/"}
        if run["slug"] == "aird-two-step-setup":
            run["at"] = "totp"
            return {"component": "ak-stage-authenticator-totp", "config_url": self.url(run)}
        return self.codes(run)

    def url(self, run):
        return f"otpauth://totp/Aird:x?secret=JBSWY3DPEHPK3PXP&issuer=Aird&u={run['user']}"

    def codes(self, run):
        run["at"] = "static"
        run["codes"] = [f"c{run['user']}-{n}-{len(self.static)}" for n in range(10)]
        return {"component": "ak-stage-authenticator-static", "codes": run["codes"]}

    # --- admin API (the AuthentikClient surface Aird uses) -------------------
    def get_user(self, username):
        user = self.users.get(username)
        return {**user, "attributes": dict(user["attributes"])} if user else None

    def update_user(self, pk, body):
        self.patches.append((f"user/{pk}", body))
        user = next(u for u in self.users.values() if u["pk"] == pk)
        user.update({k: (dict(v) if isinstance(v, dict) else v) for k, v in body.items()})

    def _request(self, method, path, body=None):
        if method == "GET" and path.startswith("/authenticators/admin/all/?user="):
            pk = int(path.rsplit("=", 1)[1])
            return [
                {"pk": str(k), "name": d["name"], "meta_model_name": "authentik_stages_authenticator_totp.totpdevice", "confirmed": True, "created": "2026-12-17T10:00:00Z", "last_used": None}
                for k, d in self.totp.items()
                if d["user"] == pk
            ]
        if method == "GET" and path.startswith("/authenticators/admin/static/"):
            return {"results": [{"pk": k, "user": {"pk": d["user"]}, "token_set": [{"token": t} for t in d["tokens"]]} for k, d in self.static.items()]}
        if method == "PATCH" and path.startswith("/authenticators/admin/totp/"):
            self.totp[int(path.strip("/").rsplit("/", 1)[1])]["name"] = body["name"]
            return {}
        if method == "DELETE" and path.startswith("/authenticators/admin/totp/"):
            del self.totp[int(path.strip("/").rsplit("/", 1)[1])]
            return None
        if method == "DELETE" and path.startswith("/authenticators/admin/static/"):
            del self.static[int(path.strip("/").rsplit("/", 1)[1])]
            return None
        raise AssertionError((method, path))


class FakeResponse:
    def __init__(self, data):
        self.status_code = 200
        self._data = data

    def json(self):
        return self._data


class FakeHttp:
    """Stands in for requests.Session: one browser talking to FakeAuthentik."""

    counter = itertools.count(1)

    def __init__(self, server):
        self.server = server
        self.cookies = requests.cookies.RequestsCookieJar()

    def _session(self):
        if "authentik_session" not in self.cookies:
            self.cookies.set("authentik_session", f"s{next(self.counter)}")
        return self.cookies.get("authentik_session")

    def _slug(self, url):
        return url.split("/executor/")[1].split("/")[0]

    def get(self, url, **_kw):
        return FakeResponse(self.server.flow(self._session(), self._slug(url), None))

    def post(self, url, json=None, **_kw):
        return FakeResponse(self.server.flow(self._session(), self._slug(url), json))


class LinkedTest(AccountApiTest):
    def setUp(self):
        super().setUp()
        self.ak = FakeAuthentik()
        self.conn.execute("UPDATE users SET authentik_username = 'ana-ak' WHERE username = 'ana'")
        self.conn.commit()
        self.sent: list[tuple[str, str, str]] = []
        for target, value in (
            ("aird.core.authentik_directory.client_from_conn", lambda conn: self.ak),
            ("aird.core.authentik_directory.directory_enabled", lambda conn: True),
            ("aird.core.authentik_directory.load_directory", lambda conn: {"base_url": "http://ak"}),
            ("aird.core.two_step.requests.Session", lambda: FakeHttp(self.ak)),
            ("aird.core.recovery_email.send_system", lambda to, subject, text: self.sent.append((to, subject, text)) or True),
        ):
            patcher = mock.patch(target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def setup_app(self, secret=PASSWORD, app="microsoft"):
        code, data = self.call("/api/account/two-step/setup", "POST", {"secret": secret, "app": app})
        self.assertEqual(code, 200, data)
        self.check("TwoStepSetup", data)
        code, data = self.call("/api/account/two-step/setup/verify", "POST", {"code": APP_CODE})
        self.assertEqual(code, 200, data)
        self.check("TwoStepCodes", data)
        return data


class TwoStepTests(LinkedTest):
    def test_off_at_first(self):
        code, data = self.call("/api/account/two-step")
        self.assertEqual(code, 200)
        self.check("TwoStepState", data)
        self.assertEqual(data, {"available": True, "on": False, "apps": [], "backupCodes": None, "confirmWith": "password"})

    def test_not_available_without_a_sign_in_account(self):
        code, data = self.call("/api/account/two-step", user="adam")
        self.assertEqual((code, data["available"]), (200, False))
        self.assertEqual(self.call("/api/account/two-step/setup", "POST", {"secret": "x"}, user="adam")[1]["detail"], "not_linked")

    def test_setup_needs_the_password_then_the_apps_code(self):
        self.assertEqual(self.call("/api/account/two-step/setup", "POST", {"secret": "nope"}), (400, {"error": "bad_request", "detail": "secret_wrong"}))
        code, data = self.call("/api/account/two-step/setup", "POST", {"secret": PASSWORD, "app": "google"})
        self.assertEqual(code, 200)
        self.assertTrue(data["otpauth"].startswith("otpauth://totp/"))
        self.assertEqual((data["key"], data["account"]), ("JBSWY3DPEHPK3PXP", "ana-ak"))
        self.assertEqual(self.call("/api/account/two-step/setup/verify", "POST", {"code": "111111"}), (400, {"error": "bad_request", "detail": "code_wrong_app"}))
        code, data = self.call("/api/account/two-step/setup/verify", "POST", {"code": APP_CODE})
        self.assertEqual(code, 200)
        self.assertEqual(len(data["codes"]), 10)
        state = data["state"]
        self.assertEqual((state["on"], state["backupCodes"], state["confirmWith"]), (True, 10, "code"))
        self.assertEqual([a["name"] for a in state["apps"]], ["Google Authenticator"])
        # The verified recovery email hears about it... once it is verified; here it isn't yet.
        self.assertEqual(self.sent, [])
        # A second verify has nothing to continue.
        self.assertEqual(self.call("/api/account/two-step/setup/verify", "POST", {"code": APP_CODE})[1]["detail"], "setup_expired")

    def test_once_on_every_change_asks_for_a_code_not_the_password(self):
        codes = self.setup_app()["codes"]
        self.assertEqual(self.call("/api/account/two-step/backup-codes", "POST", {"secret": PASSWORD})[1]["detail"], "secret_wrong")
        code, data = self.call("/api/account/two-step/backup-codes", "POST", {"secret": APP_CODE})
        self.assertEqual(code, 200)
        self.assertEqual(data["state"]["backupCodes"], 10)
        self.assertEqual(len(self.ak.static), 1, "old backup codes are gone")
        self.assertNotIn(codes[0], data["codes"])
        # An old backup code no longer works; a new one does, once.
        self.assertEqual(self.call("/api/account/two-step/backup-codes", "POST", {"secret": codes[0]})[1]["detail"], "secret_wrong")
        fresh = data["codes"][0]
        self.assertEqual(self.call("/api/account/two-step/backup-codes", "POST", {"secret": fresh})[0], 200)

    def test_removing_the_last_app_turns_it_off_and_drops_backup_codes(self):
        state = self.setup_app()["state"]
        app = state["apps"][0]["id"]
        self.assertEqual(self.call(f"/api/account/two-step/apps/{app}/remove", "POST", {"secret": PASSWORD})[1]["detail"], "secret_wrong")
        code, data = self.call(f"/api/account/two-step/apps/{app}/remove", "POST", {"secret": APP_CODE})
        self.assertEqual(code, 200)
        self.assertEqual((data["on"], data["apps"], data["backupCodes"], data["confirmWith"]), (False, [], None, "password"))
        self.assertEqual(self.ak.static, {})

    def test_cannot_remove_someone_elses_app(self):
        self.ak.totp[999] = {"user": 8, "name": "Bob's phone"}
        code, data = self.call("/api/account/two-step/apps/999/remove", "POST", {"secret": PASSWORD})
        self.assertEqual((code, data["detail"]), (404, "not_found"))
        self.assertIn(999, self.ak.totp)

    def test_wrong_answers_are_limited(self):
        from aird.core import two_step

        for _ in range(two_step.FAIL_LIMIT):
            self.call("/api/account/two-step/setup", "POST", {"secret": "nope"})
        code, data = self.call("/api/account/two-step/setup", "POST", {"secret": PASSWORD})
        self.assertEqual((code, data["detail"]), (429, "too_many_wrong"))


class LinkedRecoveryTests(LinkedTest):
    def state(self):
        code, data = self.call("/api/account/recovery-email")
        self.assertEqual(code, 200)
        self.check("RecoveryEmailState", data)
        return data

    def mailed_code(self):
        return self.sent[-1][2].split("Your Aird code is ")[1][:6]

    def test_the_sign_in_email_counts_and_starts_unverified(self):
        data = self.state()
        self.assertEqual((data["email"], data["verified"], data["confirmWith"]), ("ana@home.test", False, "password"))

    def test_verifying_marks_the_address_for_forgot_password(self):
        self.assertEqual(self.call("/api/account/recovery-email", "POST", {"email": "ana@home.test"})[0], 200)
        code, data = self.call("/api/account/recovery-email/confirm", "POST", {"code": self.mailed_code()})
        self.assertEqual((code, data["verified"]), (200, True))
        attrs = self.ak.users["ana-ak"]["attributes"]
        self.assertEqual(attrs, {"theme": "dark", "aird_recovery_verified": "ana@home.test"}, "other attributes are kept")

    def test_changing_it_with_two_step_on_needs_the_code(self):
        self.setup_app()
        self.assertEqual(self.state()["confirmWith"], "code")
        self.assertEqual(self.call("/api/account/recovery-email", "POST", {"email": "new@else.test", "confirm": PASSWORD})[1]["detail"], "secret_wrong")
        self.assertEqual(self.call("/api/account/recovery-email", "POST", {"email": "new@else.test", "confirm": APP_CODE})[0], 200)
        code, data = self.call("/api/account/recovery-email/confirm", "POST", {"code": self.mailed_code()})
        self.assertEqual((code, data["email"], data["verified"]), (200, "new@else.test", True))
        self.assertEqual(self.ak.users["ana-ak"]["email"], "new@else.test")
        self.assertEqual(self.ak.users["ana-ak"]["attributes"]["aird_recovery_verified"], "new@else.test")
        # The old address is told about the change.
        self.assertEqual(self.sent[-1][0], "ana@home.test")
        self.assertIn("was changed", self.sent[-1][1])

    def test_authentik_down_refuses_rather_than_guessing(self):
        with mock.patch.object(self.ak, "get_user", side_effect=__import__("aird.core.authentik_directory", fromlist=["AuthentikError"]).AuthentikError("down")):
            self.assertEqual(self.state()["verified"], None)
            code, data = self.call("/api/account/recovery-email", "POST", {"email": "x@y.test", "confirm": PASSWORD})
        self.assertEqual((code, data["detail"]), (503, "authentik_down"))
