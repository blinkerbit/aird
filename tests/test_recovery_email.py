"""Recovery email: a code to the new address, then Authentik and AIRD change together."""

import re
import sqlite3
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from aird.core import recovery_email as rec
from aird.core.authentik_directory import AuthentikError
from aird.db.invites import get_user_email, set_user_email
from aird.db.schema import init_db
from aird.db.users import create_user, set_authentik_username
from aird.mail.settings import mail_domain


@pytest.fixture()
def conn(tmp_path):
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    yield db
    db.close()


class _Mail:
    def __init__(self):
        self.sent = []

    def __call__(self, to, subject, text, **_kw):
        self.sent.append(SimpleNamespace(to=to, subject=subject, text=text))
        return True

    def code(self):
        return re.search(r"\b(\d{6})\b", self.sent[-1].text).group(1)


class _Authentik:
    def __init__(self, fail=False):
        self.fail = fail
        self.updates = []

    def get_user(self, username):
        if self.fail:
            raise AuthentikError("Authentik is down")
        return {"pk": 7, "username": username} if username == "ada" else None

    def update_user(self, pk, body):
        self.updates.append((pk, body))


def _ada(conn, email="old@example.com", linked="ada"):
    user = create_user(conn, "ada", "Complex!1Password", role="user")
    if linked:
        set_authentik_username(conn, int(user["id"]), linked)
    if email:
        set_user_email(conn, int(user["id"]), email)
    return user


def _authentik_only(conn, on=True):
    from aird.core.authentik_sso import save_authentik_sso

    save_authentik_sso(
        conn,
        {"enabled": True, "username_header": "X-authentik-username", "secret": "s", "local_login": not on},
    )


def test_change_updates_authentik_then_aird_and_tells_the_old_address(conn):
    _ada(conn)
    mail, ak = _Mail(), _Authentik()
    assert rec.start_change(conn, "ada", "New@Example.org", send=mail) is None
    assert mail.sent[0].to == "new@example.org"
    assert rec.pending_change(conn, "ada") == "new@example.org"
    # Nothing changes until the code is confirmed.
    assert get_user_email(conn, "ada") == "old@example.com"

    assert rec.finish_change(conn, "ada", mail.code(), directory=ak, send=mail) is None
    assert ak.updates == [(7, {"email": "new@example.org"})]
    assert get_user_email(conn, "ada") == "new@example.org"
    assert rec.pending_change(conn, "ada") == ""
    notice = mail.sent[-1]
    assert notice.to == "old@example.com"
    assert "ne…@example.org" in notice.text and "new@example.org" not in notice.text


def test_address_rules(conn):
    _ada(conn)
    create_user(conn, "bob", "Complex!1Password", role="user")
    conn.execute("UPDATE users SET email = 'bob@example.com' WHERE username = 'bob'")
    conn.commit()
    mail = _Mail()
    assert rec.start_change(conn, "ada", "not-an-email", send=mail) == "Enter a valid email address."
    assert "outside" in rec.start_change(conn, "ada", f"ada@{mail_domain()}", send=mail)
    assert rec.start_change(conn, "ada", "OLD@example.com", send=mail) == (
        "That is already your recovery email."
    )
    assert rec.start_change(conn, "ada", "bob@example.com", send=mail) == (
        "That email belongs to another account."
    )
    assert mail.sent == []


def test_one_code_a_minute(conn):
    _ada(conn)
    mail = _Mail()
    assert rec.start_change(conn, "ada", "new@example.org", send=mail) is None
    assert rec.start_change(conn, "ada", "other@example.org", send=mail) == (
        "Wait a minute before sending another code."
    )
    assert len(mail.sent) == 1


def test_wrong_codes_are_capped(conn):
    _ada(conn)
    mail, ak = _Mail(), _Authentik()
    rec.start_change(conn, "ada", "new@example.org", send=mail)
    good = mail.code()
    bad = "000000" if good != "000000" else "111111"
    assert rec.finish_change(conn, "ada", bad, directory=ak) == "That code is not right. 4 tries left."
    for _ in range(3):
        rec.finish_change(conn, "ada", bad, directory=ak)
    assert rec.finish_change(conn, "ada", bad, directory=ak) == "Too many wrong codes. Send a new code."
    # Even the right code no longer works.
    assert rec.finish_change(conn, "ada", good, directory=ak) == "Too many wrong codes. Send a new code."
    assert ak.updates == []
    assert get_user_email(conn, "ada") == "old@example.com"


def test_expired_code(conn, monkeypatch):
    _ada(conn)
    mail = _Mail()
    rec.start_change(conn, "ada", "new@example.org", send=mail)
    monkeypatch.setattr(rec, "expired", lambda _value: True)
    assert rec.finish_change(conn, "ada", mail.code(), directory=_Authentik()) == (
        "That code has expired. Send a new one."
    )


def test_authentik_failure_changes_nothing(conn):
    _ada(conn)
    mail = _Mail()
    rec.start_change(conn, "ada", "new@example.org", send=mail)
    assert rec.finish_change(conn, "ada", mail.code(), directory=_Authentik(fail=True)) == (
        rec.AUTHENTIK_DOWN
    )
    assert get_user_email(conn, "ada") == "old@example.com"
    assert rec.pending_change(conn, "ada") == "new@example.org"


def test_unlinked_account_in_authentik_only_mode(conn):
    _ada(conn, linked="")
    _authentik_only(conn)
    mail = _Mail()
    rec.start_change(conn, "ada", "new@example.org", send=mail)
    assert rec.finish_change(conn, "ada", mail.code(), directory=_Authentik()) == rec.NOT_LINKED


def test_local_account_outside_authentik_only_keeps_email_in_aird(conn):
    _ada(conn, email="", linked="")
    _authentik_only(conn, on=False)
    mail, ak = _Mail(), _Authentik()
    rec.start_change(conn, "ada", "first@example.org", send=mail)
    assert rec.finish_change(conn, "ada", mail.code(), directory=ak, send=mail) is None
    assert ak.updates == []
    assert get_user_email(conn, "ada") == "first@example.org"
    # No old address, so no notice.
    assert [m.to for m in mail.sent] == ["first@example.org"]


def test_cancel_keeps_the_current_address(conn):
    _ada(conn)
    mail = _Mail()
    rec.start_change(conn, "ada", "new@example.org", send=mail)
    rec.cancel_change(conn, "ada")
    assert rec.pending_change(conn, "ada") == ""
    assert rec.finish_change(conn, "ada", mail.code(), directory=_Authentik()) == "Send a code first."
    assert get_user_email(conn, "ada") == "old@example.com"


def test_mask_email():
    assert rec.mask_email("new@example.org") == "ne…@example.org"
    assert rec.mask_email("ab@x.io") == "a…@x.io"
    assert rec.mask_email("nope") == "…"


# --- handlers ------------------------------------------------------------------


def _handler(cls, args):
    from tests.handler_helpers import _default_services, authenticate, prepare_handler

    app = MagicMock()
    app.settings = {"cookie_secret": "x", "login_url": "/login", "services": _default_services()}
    handler = prepare_handler(cls(app, MagicMock()))
    values = dict(args)
    handler.get_argument = MagicMock(side_effect=lambda k, d=None: values.get(k, d))
    authenticate(handler, role="user", username="ada")
    return handler


def test_recovery_handler_routes_each_action(conn, monkeypatch):
    from aird.handlers import mail_handlers
    from tests.handler_helpers import patch_db_conn

    calls = []
    monkeypatch.setattr(mail_handlers, "start_change", lambda c, u, e: calls.append(("send", u, e)))
    monkeypatch.setattr(mail_handlers, "finish_change", lambda c, u, code: "That code is not right.")
    monkeypatch.setattr(mail_handlers, "cancel_change", lambda c, u: calls.append(("cancel", u)))
    rendered = []
    monkeypatch.setattr(
        mail_handlers, "_profile_render", lambda h, user, **kw: rendered.append(kw)
    )
    with patch_db_conn(conn):
        for args in (
            {"action": "send", "email": "new@example.org"},
            {"action": "confirm", "code": "123456"},
            {"action": "cancel"},
        ):
            handler = _handler(mail_handlers.ProfileRecoveryEmailHandler, args)
            handler.post()
    assert calls == [("send", "ada", "new@example.org"), ("cancel", "ada")]
    assert rendered[0]["success"] == mail_handlers.RECOVERY_CODE_SENT
    assert rendered[1]["error"] == "That code is not right."
    assert "cancelled" in rendered[2]["success"]


def test_old_backup_email_actions_use_the_same_flow(conn, monkeypatch):
    from aird.handlers import mail_handlers
    from tests.handler_helpers import patch_db_conn

    calls = []
    monkeypatch.setattr(mail_handlers, "_mail_on", lambda: True)
    monkeypatch.setattr(mail_handlers, "start_change", lambda c, u, e: calls.append(e))
    monkeypatch.setattr(mail_handlers, "_profile_render", lambda *a, **k: None)
    with patch_db_conn(conn):
        handler = _handler(
            mail_handlers.ProfileMailHandler,
            {"action": "backup_email", "backup_email": "new@example.org"},
        )
        handler.post()
    assert calls == ["new@example.org"]
