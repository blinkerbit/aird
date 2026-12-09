"""NextJsonHandler: JSON errors, no redirects, flags, plugins, XSRF, limits."""

from __future__ import annotations

import json
from unittest import mock

import pytest
import tornado.testing
import tornado.web

from aird.next import contracts, flags
from aird.next.core.http import ApiError, NextJsonHandler

try:
    import fastjsonschema

    _api_error = fastjsonschema.compile(contracts.definition("ApiError"))
    _conflict = fastjsonschema.compile(contracts.definition("SettingConflict"))
except ImportError:  # schema checks run where fastjsonschema is installed (CI, scripts/pytest-next.sh)
    _api_error = _conflict = None


class _TestAuth:
    """Signed in as the X-Test-User header; X-Test-Must-Change forces a password change."""

    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        if not name:
            return None
        return {"username": name, "role": "user", "must_change_password": bool(self.request.headers.get("X-Test-Must-Change"))}


class Echo(_TestAuth, NextJsonHandler):
    flag = flags.MAIL_GATEWAY
    max_body_bytes = 64

    def get(self):
        self.send_json({"user": self.username})

    def post(self):
        self.send_json(self.json_body())


class Boom(_TestAuth, NextJsonHandler):
    def get(self):
        raise RuntimeError("secret detail")


class Conflict(_TestAuth, NextJsonHandler):
    def get(self):
        raise ApiError(409, "conflict", extra={"current": None})


class Limited(_TestAuth, NextJsonHandler):
    def get(self):
        raise ApiError(429, "rate_limited", retry_after=2.5)


class PluginGated(_TestAuth, NextJsonHandler):
    plugin = "onedrive"  # nobody by default

    def get(self):
        self.send_json({})


class Public(_TestAuth, NextJsonHandler):
    allow_anonymous = True

    def get(self):
        self.send_json({"ok": True})


XSRF = "0123456789abcdef0123456789abcdef"


class NextJsonHandlerTest(tornado.testing.AsyncHTTPTestCase):
    def get_app(self):
        return tornado.web.Application(
            [
                (r"/echo", Echo),
                (r"/boom", Boom),
                (r"/conflict", Conflict),
                (r"/limited", Limited),
                (r"/plugin", PluginGated),
                (r"/public", Public),
            ],
            cookie_secret="test-secret",
            xsrf_cookies=True,
        )

    def setUp(self):
        super().setUp()
        self.flags_on = {flags.MAIL_GATEWAY}
        patcher = mock.patch.object(flags, "enabled", lambda name: name in self.flags_on)
        patcher.start()
        self.addCleanup(patcher.stop)

    def call(self, path, method="GET", body=None, user="ana", xsrf=False, headers=None):
        all_headers = {"Accept": "application/json", **(headers or {})}
        if user:
            all_headers["X-Test-User"] = user
        if xsrf:
            all_headers["Cookie"] = f"_xsrf={XSRF}"
            all_headers["X-XSRFToken"] = XSRF
        response = self.fetch(path, method=method, body=body, headers=all_headers, follow_redirects=False, raise_error=False)
        data = json.loads(response.body) if response.body else None
        if response.code >= 400 and _api_error is not None and data and "current" not in data:
            _api_error(data)
        return response, data

    def test_signed_out_gets_401_not_a_redirect(self):
        response, data = self.call("/echo", user=None)
        assert response.code == 401 and data == {"error": "auth_required"}
        assert "Location" not in response.headers

    def test_flag_off_answers_disabled_before_auth(self):
        self.flags_on.clear()
        response, data = self.call("/echo", user=None)
        assert response.code == 404 and data == {"error": "disabled"}

    def test_signed_in_gets_json_that_is_never_cached(self):
        response, data = self.call("/echo")
        assert response.code == 200 and data == {"user": "ana"}
        assert response.headers["Content-Type"].startswith("application/json")
        assert response.headers["Cache-Control"] == "no-store"

    def test_writes_need_the_xsrf_header(self):
        response, data = self.call("/echo", method="POST", body='{"a":1}')
        assert response.code == 403 and data == {"error": "xsrf_stale"}
        response, data = self.call("/echo", method="POST", body='{"a":1}', xsrf=True)
        assert response.code == 200 and data == {"a": 1}

    def test_bad_bodies(self):
        response, data = self.call("/echo", method="POST", body="{nope", xsrf=True)
        assert response.code == 400 and data == {"error": "bad_request", "detail": "invalid_json"}
        response, data = self.call("/echo", method="POST", body="[1]", xsrf=True)
        assert data == {"error": "bad_request", "detail": "expected_object"}
        response, data = self.call("/echo", method="POST", body='{"a":"' + "x" * 100 + '"}', xsrf=True)
        assert response.code == 413 and data == {"error": "too_large"}

    def test_unexpected_errors_do_not_leak_details(self):
        response, data = self.call("/boom")
        assert response.code == 500 and data == {"error": "internal"}

    def test_api_error_extra_fields_and_retry_after(self):
        response, data = self.call("/conflict")
        assert response.code == 409 and data == {"error": "conflict", "current": None}
        if _conflict is not None:
            _conflict(data)
        response, data = self.call("/limited")
        assert response.code == 429 and data == {"error": "rate_limited", "retryAfter": 2.5}
        assert response.headers["Retry-After"] == "3"

    def test_plugin_assignment_is_enforced(self):
        response, data = self.call("/plugin")
        assert response.code == 403 and data == {"error": "forbidden", "detail": "plugin_not_allowed"}

    def test_forced_password_change_is_a_403_not_a_redirect(self):
        with mock.patch("aird.core.authentik_sso.password_change_url", return_value=""):
            response, data = self.call("/echo", headers={"X-Test-Must-Change": "1"})
        assert response.code == 403
        assert data == {"error": "forbidden", "detail": "password_change_required"}

    def test_public_endpoints_need_no_session(self):
        response, data = self.call("/public", user=None)
        assert response.code == 200 and data == {"ok": True}


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409, 413, 429, 503])
def test_status_codes_map_to_schema_codes(status):
    from aird.next.core.http import _STATUS_CODES

    codes = contracts.wire_schema()["definitions"]["ApiErrorCode"]["enum"]
    assert _STATUS_CODES[status] in codes
