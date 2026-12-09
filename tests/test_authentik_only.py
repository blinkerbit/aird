"""Authentik as the only way in: AIRD's own sign-in only works on the server itself."""

import sqlite3
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from aird.core.authentik_sso import (
    SECRET_HEADER,
    authentik_only,
    load_authentik_sso,
    local_login_allowed,
    merge_authentik_sso,
    public_authentik_sso,
    save_authentik_sso,
)
from aird.core.security import is_server_local_request
from aird.db.schema import init_db
from tests.handler_helpers import _default_services, patch_db_conn, prepare_handler

_SECRET = "shared-authentik-secret"
_PROXY_HEADERS = {"X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https"}


@pytest.fixture(autouse=True)
def _no_login_side_effects(monkeypatch):
    monkeypatch.setattr(
        "aird.handlers.auth_handlers._publish_user_authenticated", lambda *a, **k: None
    )


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    init_db(db)
    yield db
    db.close()


def _sso_only(conn, local_login=False):
    save_authentik_sso(
        conn,
        {
            "enabled": True,
            "username_header": "X-authentik-username",
            "secret": _SECRET,
            "local_login": local_login,
        },
    )


def _request(peer="127.0.0.1", headers=None, *, remote_ip=None):
    """A request shaped like Tornado's: raw peer on the connection context."""
    return SimpleNamespace(
        connection=SimpleNamespace(context=SimpleNamespace(address=(peer, 40000))),
        remote_ip=remote_ip or peer,
        headers=dict(headers or {}),
    )


# --- where a request comes from -------------------------------------------


def test_loopback_without_proxy_headers_is_server_local():
    assert is_server_local_request(_request("127.0.0.1"))
    assert is_server_local_request(_request("::1"))
    assert is_server_local_request(_request("::ffff:127.0.0.1"))
    assert is_server_local_request(_request("127.0.0.53"))


def test_proxied_or_remote_requests_are_not_server_local():
    assert not is_server_local_request(_request("127.0.0.1", _PROXY_HEADERS))
    assert not is_server_local_request(_request("127.0.0.1", {"x-real-ip": "203.0.113.9"}))
    assert not is_server_local_request(_request("127.0.0.1", {"Via": "1.1 caddy"}))
    assert not is_server_local_request(_request("172.28.0.5"))
    assert not is_server_local_request(_request("203.0.113.9"))
    assert not is_server_local_request(None)


def test_raw_peer_wins_over_rewritten_remote_ip():
    # With X-Forwarded-* rewriting on, remote_ip can claim loopback; the socket peer can't.
    assert not is_server_local_request(_request("203.0.113.9", remote_ip="127.0.0.1"))


# --- the setting -------------------------------------------------------------


def test_local_login_defaults_on_and_round_trips(conn):
    assert load_authentik_sso(conn)["local_login"] is True
    assert public_authentik_sso({})["local_login"] is True
    assert authentik_only(conn) is False

    _sso_only(conn)
    stored = load_authentik_sso(conn)
    assert stored["local_login"] is False
    assert public_authentik_sso(stored)["local_login"] is False
    assert authentik_only(conn) is True

    # Saving other fields keeps the choice.
    save_authentik_sso(conn, {"password_url": "/if/flow/default-password-change/"})
    assert authentik_only(conn) is True
    save_authentik_sso(conn, {"local_login": "true"})
    assert authentik_only(conn) is False


def test_authentik_only_needs_auto_login_on(conn):
    save_authentik_sso(conn, {"enabled": False, "local_login": False})
    assert authentik_only(conn) is False
    assert local_login_allowed(conn, _request("203.0.113.9")) is True


def test_merge_reads_string_booleans():
    merged = merge_authentik_sso({"enabled": True}, {"local_login": "off"})
    assert merged["local_login"] is False


def test_local_login_allowed_only_from_the_server(conn):
    _sso_only(conn)
    assert local_login_allowed(conn, _request("127.0.0.1")) is True
    assert local_login_allowed(conn, _request("127.0.0.1", _PROXY_HEADERS)) is False
    assert local_login_allowed(conn, _request("172.28.0.5")) is False


# --- handlers ----------------------------------------------------------------


def _app():
    app = MagicMock()
    app.settings = {
        "cookie_secret": "test_secret",
        "login_url": "/login",
        "debug": False,
        "services": _default_services(),
    }
    return app


def _handler(cls, request, args=None):
    tornado_request = MagicMock()
    tornado_request.connection = MagicMock()
    tornado_request.connection.context = request.connection.context
    tornado_request.remote_ip = request.remote_ip
    tornado_request.headers = request.headers
    tornado_request.protocol = "http"
    tornado_request.path = "/login"
    handler = prepare_handler(cls(_app(), tornado_request))
    handler.set_secure_cookie = MagicMock()
    values = dict(args or {})
    handler.get_argument = MagicMock(side_effect=lambda k, d=None: values.get(k, d))
    return handler


def test_login_form_post_from_network_is_refused(conn):
    from aird.handlers.auth_handlers import SSO_ONLY_MSG, LoginHandler

    _sso_only(conn)
    handler = _handler(
        LoginHandler,
        _request("127.0.0.1", _PROXY_HEADERS),
        {"username": "alice", "password": "pw"},
    )
    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]), patch(
        "aird.services.user_service.authenticate_user"
    ) as auth:
        handler.post()
    auth.assert_not_called()
    handler.set_status.assert_called_with(403)
    assert handler.render.call_args.kwargs["error"] == SSO_ONLY_MSG
    handler.set_secure_cookie.assert_not_called()


def test_login_form_post_on_the_server_still_works(conn):
    from aird.handlers.auth_handlers import LoginHandler

    _sso_only(conn)
    handler = _handler(
        LoginHandler, _request("127.0.0.1"), {"username": "admin", "password": "pw"}
    )
    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]), patch(
        "aird.services.user_service.authenticate_user",
        return_value={"username": "admin", "role": "admin"},
    ):
        handler.post()
    handler.redirect.assert_called_with("/files/")
    assert handler.set_secure_cookie.called


def test_token_login_from_network_is_refused(conn):
    from aird.handlers.auth_handlers import LoginHandler

    _sso_only(conn)
    handler = _handler(
        LoginHandler, _request("127.0.0.1", _PROXY_HEADERS), {"token": "server-token"}
    )
    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]), patch(
        "aird.config.ACCESS_TOKEN", "server-token"
    ):
        handler.post()
    handler.set_status.assert_called_with(403)
    handler.set_secure_cookie.assert_not_called()


def test_api_login_from_network_is_refused(conn):
    from aird.handlers.auth_handlers import ApiLoginHandler

    _sso_only(conn)
    handler = _handler(ApiLoginHandler, _request("127.0.0.1", _PROXY_HEADERS))
    handler.write_json_error = MagicMock()
    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]):
        handler.post()
    assert handler.write_json_error.call_args.args[0] == 403


def test_admin_login_from_network_redirects_or_refuses(conn):
    from aird.handlers.auth_handlers import AdminLoginHandler

    _sso_only(conn)
    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]):
        anonymous = _handler(AdminLoginHandler, _request("127.0.0.1", _PROXY_HEADERS))
        anonymous.get_current_user = MagicMock(return_value=None)
        anonymous.get()
        anonymous.redirect.assert_called_with("/login?next=%2Fadmin")

        posted = _handler(
            AdminLoginHandler,
            _request("127.0.0.1", _PROXY_HEADERS),
            {"username": "admin", "password": "pw"},
        )
        posted.post()
        posted.set_status.assert_called_with(403)
        posted.set_secure_cookie.assert_not_called()


def test_login_after_logout_signs_in_again_through_authentik(conn):
    from aird.handlers.auth_handlers import LoginHandler

    _sso_only(conn)
    conn.execute(
        "INSERT INTO users (username, password_hash, role, created_at, active, authentik_username) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("alice", "x", "user", "2020-01-01T00:00:00", 1, "alice"),
    )
    conn.commit()
    headers = {**_PROXY_HEADERS, SECRET_HEADER: _SECRET, "X-authentik-username": "alice"}
    handler = _handler(LoginHandler, _request("127.0.0.1", headers), {"logged_out": "1"})
    handler.get_current_user = MagicMock(return_value=None)
    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]):
        handler.get()
    handler.render.assert_not_called()
    handler.redirect.assert_called_with("/files/")
    assert handler.set_secure_cookie.called


def test_login_page_hides_form_when_authentik_only(conn):
    from aird.handlers.auth_handlers import LoginHandler

    _sso_only(conn)
    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]):
        remote = _handler(LoginHandler, _request("127.0.0.1", _PROXY_HEADERS))
        assert remote.get_template_namespace()["sso_only"] is True
        local = _handler(LoginHandler, _request("127.0.0.1"))
        assert local.get_template_namespace()["sso_only"] is False


def test_access_token_only_on_the_server(conn):
    from aird.handlers.base_handler import BearerAuthStrategy

    _sso_only(conn)
    strategy = BearerAuthStrategy()
    with patch_db_conn(conn), patch("aird.config.ACCESS_TOKEN", "server-token"):
        remote = _handler_with_bearer(_request("127.0.0.1", _PROXY_HEADERS), conn)
        assert strategy.authenticate(remote) is None
        local = _handler_with_bearer(_request("127.0.0.1"), conn)
        assert strategy.authenticate(local) == {"username": "token_user", "role": "user"}


def _handler_with_bearer(request, conn):
    headers = dict(request.headers)
    headers["Authorization"] = "Bearer server-token"
    return SimpleNamespace(
        request=SimpleNamespace(
            connection=request.connection, remote_ip=request.remote_ip, headers=headers
        ),
        settings={"db_conn": conn},
    )


def test_reset_password_goes_to_authentik(conn):
    from aird.handlers.mail_handlers import ResetPasswordHandler

    _sso_only(conn)
    handler = _handler(ResetPasswordHandler, _request("127.0.0.1", _PROXY_HEADERS))
    with patch_db_conn(conn, modules=["aird.handlers.mail_handlers"]):
        handler.get()
    handler.redirect.assert_called_with("/if/flow/default-password-change/")
    handler.render.assert_not_called()


def test_aird_passkeys_off_when_authentik_only(conn):
    from aird.handlers import webauthn_handlers

    _sso_only(conn)
    with patch.object(webauthn_handlers, "is_feature_enabled", return_value=True):
        assert webauthn_handlers._webauthn_enabled() is True
        assert webauthn_handlers._webauthn_enabled(SimpleNamespace(db_conn=conn)) is False
        save_authentik_sso(conn, {"local_login": True})
        assert webauthn_handlers._webauthn_enabled(SimpleNamespace(db_conn=conn)) is True
