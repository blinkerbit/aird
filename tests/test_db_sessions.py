"""Server-side login session persistence tests."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

import pytest

from aird.constants import SESSION_CLIENT_ANDROID, SESSION_IDLE_TIMEOUT_SECONDS
from aird.db import init_db
from aird.db.sessions import (
    SESSION_COOKIE_NAME,
    create_session,
    get_session,
    list_sessions_for_user,
    promote_android_session,
    revoke_other_client_sessions,
    revoke_session_for_user,
    user_agent_is_android_app,
)
from aird.handlers.base_handler import _try_cookie_auth
from aird.db.users import create_user


@pytest.fixture
def db_conn():
    import sqlite3

    conn = sqlite3.connect(":memory:")
    init_db(conn)
    yield conn
    conn.close()


def test_create_and_validate_session(db_conn):
    session_id = create_session(
        db_conn,
        username="alice",
        user_role="user",
        ip_address="127.0.0.1",
        user_agent="TestAgent",
    )
    session = get_session(db_conn, session_id)
    assert session is not None
    assert session["username"] == "alice"
    assert session["user_role"] == "user"
    assert session["client"] == "web"


def test_idle_timeout_invalidates_session(db_conn):
    session_id = create_session(db_conn, username="alice", user_role="user")
    stale = (
        datetime.now(timezone.utc) - timedelta(seconds=SESSION_IDLE_TIMEOUT_SECONDS + 60)
    ).isoformat().replace("+00:00", "Z")
    db_conn.execute(
        "UPDATE user_sessions SET last_active_at = ? WHERE id = ?",
        (stale, session_id),
    )
    db_conn.commit()
    assert get_session(db_conn, session_id) is None


def test_a_loopback_address_is_replaced_by_the_visitor(db_conn):
    from aird.core.security import client_ip, public_session_ip
    from aird.db.sessions import remember_client_ip

    assert client_ip("127.0.0.1", "203.0.113.9") == "203.0.113.9"
    assert client_ip("203.0.113.9", "1.2.3.4") == "203.0.113.9"
    assert public_session_ip("127.0.0.1") is None
    session_id = create_session(
        db_conn, username="alice", user_role="user", ip_address="127.0.0.1"
    )
    remember_client_ip(db_conn, session_id, "203.0.113.9")
    assert get_session(db_conn, session_id)["ip_address"] == "203.0.113.9"
    remember_client_ip(db_conn, session_id, "198.51.100.4")
    assert get_session(db_conn, session_id)["ip_address"] == "203.0.113.9"


def test_a_phone_visit_keeps_a_web_session(db_conn):
    assert user_agent_is_android_app("okhttp AirdAndroid")
    assert not user_agent_is_android_app("Mozilla/5.0")
    session_id = create_session(db_conn, username="alice", user_role="user")
    promote_android_session(db_conn, session_id)
    stale = (
        datetime.now(timezone.utc) - timedelta(days=30)
    ).isoformat().replace("+00:00", "Z")
    db_conn.execute(
        "UPDATE user_sessions SET last_active_at = ? WHERE id = ?",
        (stale, session_id),
    )
    db_conn.commit()
    session = get_session(db_conn, session_id)
    assert session is not None
    assert session["client"] == SESSION_CLIENT_ANDROID


def test_android_session_survives_idle_and_age(db_conn):
    session_id = create_session(
        db_conn,
        username="alice",
        user_role="user",
        client=SESSION_CLIENT_ANDROID,
    )
    stale = (
        datetime.now(timezone.utc) - timedelta(days=400)
    ).isoformat().replace("+00:00", "Z")
    db_conn.execute(
        "UPDATE user_sessions SET last_active_at = ?, created_at = ? WHERE id = ?",
        (stale, stale, session_id),
    )
    db_conn.commit()
    session = get_session(db_conn, session_id)
    assert session is not None
    assert session["client"] == SESSION_CLIENT_ANDROID


def test_android_login_keeps_only_one_android_session(db_conn):
    web = create_session(db_conn, username="alice", user_role="user")
    first = create_session(
        db_conn, username="alice", user_role="user", client=SESSION_CLIENT_ANDROID
    )
    second = create_session(
        db_conn, username="alice", user_role="user", client=SESSION_CLIENT_ANDROID
    )
    revoked = revoke_other_client_sessions(
        db_conn,
        "alice",
        client=SESSION_CLIENT_ANDROID,
        keep_session_id=second,
    )
    assert revoked == 1
    assert get_session(db_conn, first) is None
    assert get_session(db_conn, second) is not None
    assert get_session(db_conn, web) is not None


def test_revoke_session_for_user(db_conn):
    session_id = create_session(db_conn, username="alice", user_role="user")
    assert revoke_session_for_user(db_conn, session_id, "alice") is True
    assert get_session(db_conn, session_id) is None


def test_cookie_auth_requires_server_session(db_conn):
    create_user(db_conn, "alice", "Str0ng!Pass#1", role="user")
    session_id = create_session(db_conn, username="alice", user_role="user")
    handler = MagicMock()
    handler.get_secure_cookie.side_effect = (
        lambda name: session_id.encode() if name == SESSION_COOKIE_NAME else None
    )
    handler.settings = {"db_conn": db_conn}
    user = _try_cookie_auth(handler)
    assert user is not None
    assert user["username"] == "alice"
    assert user["_session_id"] == session_id


def test_cookie_auth_rejects_legacy_user_cookie_only(db_conn):
    create_user(db_conn, "alice", "Str0ng!Pass#1", role="user")
    handler = MagicMock()
    handler.get_secure_cookie.return_value = None
    handler.settings = {"db_conn": db_conn}
    assert _try_cookie_auth(handler) is None


def test_list_sessions_for_user(db_conn):
    first = create_session(db_conn, username="alice", user_role="user")
    second = create_session(db_conn, username="alice", user_role="user")
    sessions = list_sessions_for_user(db_conn, "alice")
    assert {s["id"] for s in sessions} == {first, second}
