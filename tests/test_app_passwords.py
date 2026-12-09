"""Mail app passwords: made in Stalwart, shown once, revocable."""

import sqlite3
from unittest.mock import MagicMock

import pytest

from aird.db.schema import init_db
from aird.mail import app_passwords, store
from aird.mail.stalwart import Stalwart, StalwartError


@pytest.fixture()
def conn(tmp_path):
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    store.save_mailbox(db, "ada", "ada@example.net", "acct-1", "")
    yield db
    db.close()


@pytest.fixture()
def stalwart(monkeypatch):
    client = MagicMock()
    client.create_app_password.return_value = "s3cret-app-password"
    client.list_app_passwords.return_value = [
        {"id": "p1", "description": "Phone", "created": "2026-12-08"}
    ]
    monkeypatch.setattr(app_passwords, "_client", lambda timeout=30: client)
    return client


def test_create_shows_the_secret_once_and_labels_it(conn, stalwart):
    secret, error = app_passwords.create_for(conn, "ada", "  My   phone  ")
    assert (secret, error) == ("s3cret-app-password", "")
    stalwart.create_app_password.assert_called_once_with("acct-1", "My phone")
    assert app_passwords.clean_label("") == "Mail app"
    assert len(app_passwords.clean_label("x" * 200)) == app_passwords.MAX_LABEL


def test_no_mailbox_no_app_password(conn, stalwart):
    assert app_passwords.create_for(conn, "bob", "Phone") == ("", app_passwords.NO_MAILBOX)
    assert app_passwords.list_for(conn, "bob") == []
    assert app_passwords.has_mailbox(conn, "bob") is False
    assert app_passwords.has_mailbox(conn, "ada") is True
    stalwart.create_app_password.assert_not_called()


def test_mail_server_trouble_is_a_message_not_a_crash(conn, stalwart):
    stalwart.create_app_password.side_effect = StalwartError("down")
    stalwart.list_app_passwords.side_effect = StalwartError("down")
    stalwart.destroy_app_password.side_effect = StalwartError("down")
    assert app_passwords.create_for(conn, "ada", "Phone") == ("", app_passwords.MAIL_DOWN)
    assert app_passwords.list_for(conn, "ada") == []
    assert app_passwords.revoke_for(conn, "ada", "p1") == app_passwords.MAIL_DOWN


def test_revoke_checks_the_id(conn, stalwart):
    assert app_passwords.revoke_for(conn, "ada", "p1") is None
    stalwart.destroy_app_password.assert_called_once_with("acct-1", "p1")
    assert app_passwords.revoke_for(conn, "ada", "../x") == "That app password was not found."


def test_stalwart_client_lists_without_secrets_and_checks_destroy(monkeypatch):
    client = Stalwart("https://127.0.0.1:443", "t")
    replies = {
        "x:AppPassword/query": {"ids": ["p1"]},
        "x:AppPassword/get": {
            "list": [
                {
                    "id": "p1",
                    "description": "Phone",
                    "createdAt": "2026-12-08T10:00:00Z",
                    "secret": "never-shown",
                }
            ]
        },
    }
    monkeypatch.setattr(client, "call", lambda method, args: replies[method])
    assert client.list_app_passwords("acct-1") == [
        {"id": "p1", "description": "Phone", "created": "2026-12-08"}
    ]
    monkeypatch.setattr(client, "call", lambda method, args: {"destroyed": ["p1"]})
    client.destroy_app_password("acct-1", "p1")
    monkeypatch.setattr(client, "call", lambda method, args: {"notDestroyed": {"p1": {}}})
    with pytest.raises(StalwartError):
        client.destroy_app_password("acct-1", "p1")


def test_handler_create_is_not_cached(conn, stalwart, monkeypatch):
    from aird.handlers import mail_handlers
    from tests.handler_helpers import _default_services, authenticate, patch_db_conn, prepare_handler

    monkeypatch.setattr(mail_handlers, "_mail_on", lambda: True)
    rendered = []
    monkeypatch.setattr(mail_handlers, "_profile_render", lambda h, user, **kw: rendered.append(kw))
    app = MagicMock()
    app.settings = {"cookie_secret": "x", "login_url": "/login", "services": _default_services()}
    handler = prepare_handler(mail_handlers.ProfileAppPasswordHandler(app, MagicMock()))
    values = {"action": "create", "label": "Phone"}
    handler.get_argument = MagicMock(side_effect=lambda k, d=None: values.get(k, d))
    authenticate(handler, role="user", username="ada")
    with patch_db_conn(conn):
        handler.post()
    handler.set_header.assert_any_call("Cache-Control", "no-store")
    assert rendered[0]["app_password_plain"] == "s3cret-app-password"
    assert rendered[0]["app_password_label"] == "Phone"
