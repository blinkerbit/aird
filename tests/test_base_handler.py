from unittest.mock import patch, MagicMock
from aird.handlers.base_handler import BaseHandler
import json

from tests.handler_helpers import authenticate, prepare_handler, _default_services


class TestBaseHandler:
    def setup_method(self):
        self.mock_app = MagicMock()
        self.mock_request = MagicMock()
        self.mock_app.settings = {"cookie_secret": "test_secret", "services": _default_services()}
        self.mock_request.headers = {}
        self.mock_request.protocol = "http"

    def test_get_current_user_from_cookie(self):
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))
        user_data = {"username": "testuser", "role": "user", "active": True}

        db_conn = MagicMock()
        self.mock_app.settings["db_conn"] = db_conn
        session_row = {
            "id": "sess-1",
            "username": "testuser",
            "user_role": "user",
            "is_admin": 0,
        }
        with patch.object(
            handler,
            "get_secure_cookie",
            return_value=b"sess-1",
        ), patch(
            "aird.db.sessions.get_session", return_value=session_row
        ), patch(
            "aird.db.sessions.touch_session", return_value=None
        ), patch(
            "aird.handlers.base_handler.get_user_by_username", return_value=user_data
        ):

            user = handler.get_current_user()
            assert user["username"] == "testuser"

    def test_get_current_user_from_token_header(self):
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))
        handler.request.headers = {"Authorization": "Bearer valid_token"}

        with patch.object(handler, "get_secure_cookie", return_value=None), patch(
            "aird.handlers.base_handler.config_module.ACCESS_TOKEN", "valid_token"
        ):

            user = handler.get_current_user()
            assert user["username"] == "token_user"
            assert user["role"] == "user"

    def test_is_admin_user_true(self):
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))
        authenticate(handler, role="admin")
        assert handler.is_admin_user() is True

    def test_is_admin_user_false(self):
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))
        authenticate(handler, role="user")
        with patch.object(handler, "get_secure_cookie", return_value=None):
            assert handler.is_admin_user() is False

    def test_get_display_username(self):
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))

        # Test regular user
        with patch.object(
            handler,
            "get_current_user",
            return_value={"username": "user", "role": "user"},
        ):
            assert handler.get_display_username() == "user (User)"

        # Test admin user
        with patch.object(
            handler,
            "get_current_user",
            return_value={"username": "admin", "role": "admin"},
        ):
            assert handler.get_display_username() == "admin (Admin)"

        # Test access token user
        with patch.object(
            handler,
            "get_current_user",
            return_value={"username": "token_user", "role": "user"},
        ):
            assert handler.get_display_username() == "Access (Token)"

        # Test admin token session user
        with patch.object(
            handler,
            "get_current_user",
            return_value={"username": "admin_token", "role": "admin"},
        ):
            assert handler.get_display_username() == "Admin (Token)"

    def test_csp_nonce_generation(self):
        """Test that CSP nonce is generated and is cryptographically strong."""
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))
        handler.prepare()

        nonce = handler.get_csp_nonce()
        assert nonce is not None
        assert len(nonce) > 16  # Base64 encoded 16 bytes should be ~24 chars

        # Nonce should be consistent for same request
        assert handler.get_csp_nonce() == nonce

    def test_csp_nonce_in_template_namespace(self):
        """Test that CSP nonce is available in template namespace."""
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))
        handler.prepare()

        namespace = handler.get_template_namespace()
        assert "csp_nonce" in namespace
        assert namespace["csp_nonce"] == handler.get_csp_nonce()

    def test_csp_header_contains_nonce(self):
        """Test that CSP header contains nonce and not unsafe-inline for scripts."""
        handler = prepare_handler(BaseHandler(self.mock_app, self.mock_request))
        handler.prepare()
        handler._set_csp_header()

        # Get the set header
        calls = handler.set_header.call_args_list
        csp_calls = [c for c in calls if c[0][0] == "Content-Security-Policy"]
        assert len(csp_calls) > 0

        csp_value = csp_calls[-1][0][1]
        nonce = handler.get_csp_nonce()

        assert f"'nonce-{nonce}'" in csp_value
        assert "'unsafe-inline'" not in csp_value.split("script-src")[1].split(";")[0]
        # Without media-src the call ring (blob:) and the audio unlock (data:) are blocked.
        assert "media-src 'self' data: blob:;" in csp_value
