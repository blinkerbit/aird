"""One invite flow: every invite is an Authentik invitation sent by email."""

import sqlite3
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from aird.core import invite_send
from aird.core.authentik_directory import AuthentikError
from aird.core.invite_provision import provision_enrolled
from aird.db.invites import get_invite, insert_direct, mark_sent
from aird.db.invites_aird import (
    get_invite_by_token,
    insert_aird_invite,
    list_aird_invites,
    mark_opened,
)
from aird.db.schema import init_db
from aird.db.users import create_user
from aird.email.invite_letters import ESTATE_QUOTA_BYTES, ESTATE_STORAGE_GB
from aird.email.outbound import DeliveryError

_FLOW = {"pk": "flow-1", "slug": "aird-enrollment"}


@pytest.fixture()
def conn(tmp_path):
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    yield db
    db.close()


class _Client:
    """Just enough of the Authentik API for sending invitations."""

    def __init__(self):
        self.created = []
        self.deleted = []

    def create_invitation(self, *, name, email, flow_id, expires):
        self.created.append({"name": name, "email": email, "flow_id": flow_id})
        return f"inv-{len(self.created)}"

    def get_flow(self, flow_id):
        assert flow_id == _FLOW["pk"]
        return dict(_FLOW)

    def delete_invitation(self, invite_pk):
        self.deleted.append(invite_pk)


@pytest.fixture()
def mail(monkeypatch):
    """Authentik configured, relay captured instead of sending."""
    client = _Client()
    sent = []
    monkeypatch.setattr(invite_send, "directory_enabled", lambda _c: True)
    monkeypatch.setattr(invite_send, "client_from_conn", lambda _c: client)
    monkeypatch.setattr(
        invite_send,
        "load_directory",
        lambda _c: {
            "flow_id": _FLOW["pk"],
            "from_address": "invites@myaird.com",
            "public_base": "https://myaird.com",
        },
    )
    monkeypatch.setattr(invite_send, "load_relay", lambda _c: {"password": "x", "port": 2525})

    def _submit(relay, sender, recipient, subject, body, *, html_body=None):
        sent.append(
            SimpleNamespace(to=recipient, subject=subject, body=body, html=html_body or "")
        )

    monkeypatch.setattr(invite_send, "submit_to_relay", _submit)
    return SimpleNamespace(client=client, sent=sent)


def _row(conn, invite_id):
    return conn.execute(
        "SELECT status, delivery, estate, authentik_invite_id, invite_token_hash "
        "FROM invites WHERE id = ?",
        (invite_id,),
    ).fetchone()


def test_invite_by_email_sends_one_authentik_invitation(conn, mail):
    assert invite_send.invite_by_email(conn, "New@Example.com", "vis") is None
    invite_id = conn.execute("SELECT id FROM invites").fetchone()[0]
    assert _row(conn, invite_id) == ("sent", "authentik", 1, "inv-1", "")
    assert mail.client.created == [
        {"name": f"aird-{invite_id}", "email": "new@example.com", "flow_id": "flow-1"}
    ]
    [letter] = mail.sent
    assert letter.to == "new@example.com"
    link = "https://myaird.com/if/flow/aird-enrollment/?itoken=inv-1&next=%2Ffiles%2F"
    assert link in letter.body
    assert link.replace("&", "&amp;") in letter.html or link in letter.html
    assert "recovery" in letter.body.lower()
    assert f"{ESTATE_STORAGE_GB} GB" in letter.body


def test_invite_by_email_refuses_a_taken_address(conn, mail):
    assert invite_send.invite_by_email(conn, "a@example.com", "vis") is None
    error = invite_send.invite_by_email(conn, "A@example.com", "vis")
    assert error == "That email is already invited or already has an account"
    assert len(mail.client.created) == 1


def test_invite_needs_authentik(conn, monkeypatch):
    monkeypatch.setattr(invite_send, "directory_enabled", lambda _c: False)
    assert invite_send.invite_by_email(conn, "a@example.com", "vis") == (
        "Configure Authentik before sending invites"
    )
    assert conn.execute("SELECT COUNT(*) FROM invites").fetchone()[0] == 0


def test_failed_email_puts_invite_back_and_deletes_invitation(conn, mail, monkeypatch):
    def _down(*_a, **_k):
        raise DeliveryError("Relay is down")

    monkeypatch.setattr(invite_send, "submit_to_relay", _down)
    assert invite_send.invite_by_email(conn, "a@example.com", "vis") == "Relay is down"
    invite_id = conn.execute("SELECT id FROM invites").fetchone()[0]
    assert _row(conn, invite_id)[0] == "pending"
    assert mail.client.deleted == ["inv-1"]


def test_resend_moves_an_old_aird_link_to_authentik(conn, mail):
    old = insert_aird_invite(conn, "old@example.com", "vis", estate=True)
    token = old["_plain_token"]
    mark_opened(conn, int(old["id"]))
    second = insert_aird_invite(conn, "other@example.com", "vis", estate=False)

    assert invite_send.resend_invite(conn, int(old["id"])) is None
    status, delivery, estate, invite_pk, token_hash = _row(conn, int(old["id"]))
    assert (status, delivery, estate, invite_pk, token_hash) == (
        "sent",
        "authentik",
        1,
        "inv-1",
        "",
    )
    # The old AIRD link no longer opens anything.
    assert get_invite_by_token(conn, token) is None
    # A second conversion must not collide on the emptied token column.
    assert invite_send.resend_invite(conn, int(second["id"])) is None
    assert _row(conn, int(second["id"]))[:3] == ("sent", "authentik", 0)
    # Both show up in the admin list.
    emails = {row["email"] for row in list_aird_invites(conn)}
    assert {"old@example.com", "other@example.com"} <= emails


def test_resend_revokes_the_previous_invitation(conn, mail):
    assert invite_send.invite_by_email(conn, "a@example.com", "vis") is None
    invite_id = conn.execute("SELECT id FROM invites").fetchone()[0]
    assert invite_send.resend_invite(conn, invite_id) is None
    assert mail.client.deleted == ["inv-1"]
    assert _row(conn, invite_id)[3] == "inv-2"
    assert len(mail.sent) == 2


def test_resend_refuses_finished_or_unknown_invites(conn, mail):
    assert invite_send.resend_invite(conn, 999) == "That invite cannot be sent again"
    conn.execute(
        "INSERT INTO invites (email, status, created_at, updated_at) "
        "VALUES ('done@example.com', 'enrolled', 'x', 'x')"
    )
    conn.commit()
    done = conn.execute("SELECT id FROM invites").fetchone()[0]
    assert invite_send.resend_invite(conn, done) == "That invite cannot be sent again"
    assert mail.client.created == []


# --- after the person finishes in Authentik ----------------------------------


class _Api:
    def __init__(self, email):
        self.deleted = []
        self.user = {
            "pk": 9,
            "username": "ada",
            "name": "Ada Lovelace",
            "email": email,
            "is_active": True,
            "password_change_date": "2026-12-01T00:00:00Z",
        }

    def get_user(self, username):
        return self.user if username == self.user["username"] else None

    def email_confirmed(self, pk, email):
        return True

    def delete_invitation(self, invite_pk):
        self.deleted.append(invite_pk)


def _sent(conn, email, *, estate):
    invite = insert_direct(conn, email, "vis", estate=estate)
    mark_sent(conn, int(invite["id"]), "inv-7")
    return int(invite["id"])


@pytest.fixture()
def after(monkeypatch):
    mailbox = MagicMock()
    monkeypatch.setattr("aird.core.invite_provision._mailbox_exists", lambda _n: False)
    letters = []
    monkeypatch.setattr("aird.mail.provision.ensure_oidc_mailbox", mailbox)
    monkeypatch.setattr(
        "aird.mail.send.send_system",
        lambda to, subject, text, html_body=None: letters.append((to, subject, text)) or True,
    )
    return SimpleNamespace(mailbox=mailbox, letters=letters)


def test_full_account_gets_storage_mailbox_and_welcome(conn, after):
    invite_id = _sent(conn, "ada@example.com", estate=True)
    api = _Api("ada@example.com")
    assert provision_enrolled(conn, api, "ada") is None
    quota, email = conn.execute(
        "SELECT quota_bytes, email FROM users WHERE username = 'ada'"
    ).fetchone()
    assert quota == ESTATE_QUOTA_BYTES == 10 * 1024**3
    assert email == "ada@example.com"
    after.mailbox.assert_called_once_with(conn, "ada")
    [(to, _subject, text)] = after.letters
    assert to == "ada@example.com" and "ada" in text
    assert api.deleted == ["inv-7"]
    assert get_invite(conn, invite_id)["status"] == "enrolled"


def test_plain_account_gets_no_quota_or_mailbox(conn, after):
    _sent(conn, "ada@example.com", estate=False)
    assert provision_enrolled(conn, _Api("ada@example.com"), "ada") is None
    quota = conn.execute("SELECT quota_bytes FROM users WHERE username = 'ada'").fetchone()[0]
    assert quota is None
    after.mailbox.assert_not_called()
    assert len(after.letters) == 1


def test_mailbox_failure_keeps_the_account(conn, after):
    after.mailbox.side_effect = RuntimeError("Stalwart is down")
    _sent(conn, "ada@example.com", estate=True)
    assert provision_enrolled(conn, _Api("ada@example.com"), "ada") is None
    assert conn.execute("SELECT COUNT(*) FROM users WHERE username = 'ada'").fetchone()[0] == 1


def test_welcome_letter_points_to_mail_in_aird(monkeypatch):
    from aird.email.invite_letters import AIR_DOMAIN, welcome_letter

    monkeypatch.setattr("aird.email.invite_letters.public_base_url", lambda: "https://myaird.example/")
    _subject, text, html_body = welcome_letter(first_name="Ada", username="ada", estate=True, email="ada@example.com")
    assert "\nMail: https://myaird.example/mail\n" in text
    assert 'Mail: <a href="https://myaird.example/mail">https://myaird.example/mail</a>' in html_body
    for part in (text, html_body):
        # mail.<domain> is Stalwart's own host, not a webmail any more.
        assert "webmail" not in part.lower() and f"mail.{AIR_DOMAIN}" not in part
    # No mailbox, no Mail link.
    _subject, text, html_body = welcome_letter(first_name="Ada", username="ada", estate=False, email="ada@example.com")
    assert "/mail" not in text and "/mail" not in html_body


# --- retired AIRD-hosted sign-up and the admin buttons -------------------------


def _handler(cls, args=None):
    from tests.handler_helpers import _default_services, prepare_handler

    app = MagicMock()
    app.settings = {
        "cookie_secret": "test_secret",
        "login_url": "/login",
        "services": _default_services(),
    }
    handler = prepare_handler(cls(app, MagicMock()))
    values = dict(args or {})
    handler.get_argument = MagicMock(side_effect=lambda k, d=None: values.get(k, d))
    return handler


def test_old_invite_links_explain_what_to_do():
    from aird.handlers.invite_signup_handlers import (
        RETIRED_INVITE_MSG,
        InviteCompleteHandler,
        InviteOtpSendHandler,
        InviteOtpVerifyHandler,
        InviteSignupHandler,
    )

    page = _handler(InviteSignupHandler)
    page.get("A" * 43)
    page.set_status.assert_called_with(410)
    assert page.render.call_args.kwargs["error"] == RETIRED_INVITE_MSG

    for cls in (InviteOtpSendHandler, InviteOtpVerifyHandler, InviteCompleteHandler):
        api = _handler(cls)
        api.post()
        api.set_status.assert_called_with(410)
        api.write.assert_called_with({"error": RETIRED_INVITE_MSG})


def test_admin_send_and_resend_use_authentik(conn, monkeypatch):
    from aird.handlers.invite_signup_handlers import AdminAirdInviteHandler
    from tests.handler_helpers import authenticate, patch_db_conn

    calls = []
    monkeypatch.setattr(
        invite_send,
        "invite_by_email",
        lambda c, email, admin, *, estate=True: calls.append(("send", email, admin, estate)),
    )
    monkeypatch.setattr(
        invite_send, "resend_invite", lambda c, invite_id: calls.append(("resend", invite_id))
    )
    with patch_db_conn(conn):
        send = _handler(
            AdminAirdInviteHandler,
            {"invite_action": "send", "invite_email": "a@example.com", "invite_estate": "on"},
        )
        authenticate(send, role="admin", username="vis")
        send.post()
        assert send.redirect.call_args.args[0].startswith("/admin/users?invite_notice=")

        resend = _handler(AdminAirdInviteHandler, {"invite_action": "resend", "invite_id": "4"})
        authenticate(resend, role="admin", username="vis")
        resend.post()
        resend.redirect.assert_called_with("/admin/users?invite_notice=Invite%20sent%20again")
    assert calls == [("send", "a@example.com", "vis", True), ("resend", 4)]


def test_admin_send_error_is_shown(conn, monkeypatch):
    from aird.handlers.invite_signup_handlers import AdminAirdInviteHandler
    from tests.handler_helpers import authenticate, patch_db_conn

    monkeypatch.setattr(
        invite_send, "invite_by_email", lambda *a, **k: "Configure Authentik before sending invites"
    )
    with patch_db_conn(conn):
        send = _handler(
            AdminAirdInviteHandler, {"invite_action": "send", "invite_email": "a@example.com"}
        )
        authenticate(send, role="admin", username="vis")
        send.post()
    target = send.redirect.call_args.args[0]
    assert target.startswith("/admin/users?invite_error=Configure")


def _api_handler(cls, conn, monkeypatch, body, *, allowed=True):
    from aird.handlers import invite_handlers

    monkeypatch.setattr(invite_handlers, "load_directory", lambda _c: {"webhook_token": "t"})
    monkeypatch.setattr(invite_handlers, "webhook_allowed", lambda *_a: allowed)
    handler = _handler(cls)
    handler.request.remote_ip = "172.28.0.11"
    handler.request.headers = {"Authorization": "Bearer t"}
    handler.request.body = body.encode("utf-8")
    return handler


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (None, 204),
        ("Invite was already used", 409),
        ("That Authentik account is already linked to AirD", 409),
        ("That username already has an AirD account", 422),
        ("Email is not verified", 422),
    ],
)
def test_webhook_reports_real_failures_to_authentik(conn, monkeypatch, error, status):
    """Only 'done before' is a 409; anything else is a 422 that Authentik shows."""
    from aird.handlers import invite_handlers
    from tests.handler_helpers import patch_db_conn

    monkeypatch.setattr(invite_handlers, "client_from_conn", lambda _c: object())
    monkeypatch.setattr(invite_handlers, "provision_enrolled", lambda *_a: error)
    with patch_db_conn(conn):
        hook = _api_handler(
            invite_handlers.AuthentikEnrollWebhook, conn, monkeypatch, '{"username": "ada"}'
        )
        hook.post()
    hook.set_status.assert_called_with(status)


def test_username_check_needs_the_webhook_token(conn, monkeypatch):
    from aird.handlers.invite_handlers import AuthentikUsernameCheck
    from tests.handler_helpers import patch_db_conn

    with patch_db_conn(conn):
        check = _api_handler(
            AuthentikUsernameCheck, conn, monkeypatch, '{"username": "ada"}', allowed=False
        )
        check.post()
    check.set_status.assert_called_with(403)
    check.write.assert_not_called()


def test_username_check_answers_and_fails_closed(conn, monkeypatch):
    from aird.handlers import invite_handlers
    from tests.handler_helpers import patch_db_conn

    create_user(conn, "test", "Complex!1Password", role="admin")
    monkeypatch.setattr("aird.core.invite_provision._mailbox_exists", lambda _n: False)
    with patch_db_conn(conn):
        for name, expected in (("ada", True), ("TEST", False), ("postmaster", False)):
            check = _api_handler(
                invite_handlers.AuthentikUsernameCheck,
                conn,
                monkeypatch,
                '{"username": "%s"}' % name,
            )
            check.post()
            check.write.assert_called_with({"available": expected})

        def _down(*_a):
            raise RuntimeError("mail server is down")

        monkeypatch.setattr(invite_handlers, "username_available", _down)
        check = _api_handler(
            invite_handlers.AuthentikUsernameCheck, conn, monkeypatch, '{"username": "ada"}'
        )
        check.post()
    check.set_status.assert_called_with(503)


# --- which AIRD account an Authentik username signs in to ---------------------


def _link(conn, username, authentik_username, role="user"):
    from aird.db.users import set_authentik_username

    user = create_user(conn, username, "Complex!1Password", role=role)
    if authentik_username:
        set_authentik_username(conn, int(user["id"]), authentik_username)
    return user


def _authentik_only(conn, on=True):
    from aird.core.authentik_sso import save_authentik_sso

    save_authentik_sso(
        conn,
        {
            "enabled": True,
            "username_header": "X-authentik-username",
            "secret": "s",
            "local_login": not on,
        },
    )


def test_linked_account_wins(conn):
    from aird.core.authentik_sso import find_sso_user

    _link(conn, "test", "vis", role="admin")
    _authentik_only(conn)
    assert find_sso_user(conn, "vis")["username"] == "test"


def test_new_authentik_user_cannot_take_an_owned_aird_name(conn):
    """The admin AIRD account 'test' belongs to Authentik 'vis'. A new Authentik
    user who calls themself 'test' must not get it, in either mode."""
    from aird.core.authentik_sso import find_sso_user

    _link(conn, "test", "vis", role="admin")
    _authentik_only(conn, on=False)
    assert find_sso_user(conn, "test") is None
    _authentik_only(conn, on=True)
    assert find_sso_user(conn, "test") is None


def test_unlinked_name_match_only_outside_authentik_only(conn):
    from aird.core.authentik_sso import find_sso_user

    _link(conn, "legacy", "")
    _authentik_only(conn, on=False)
    assert find_sso_user(conn, "legacy")["username"] == "legacy"
    _authentik_only(conn, on=True)
    assert find_sso_user(conn, "legacy") is None
    assert find_sso_user(conn, "") is None
    assert find_sso_user(None, "legacy") is None


def test_tornado_sign_in_refuses_the_owned_name(conn):
    from aird.handlers.auth_handlers import LoginHandler

    _link(conn, "test", "vis", role="admin")
    _authentik_only(conn)
    handler = _handler(LoginHandler)
    handler.request.headers = {
        "X-authentik-username": "test",
        "X-Aird-Authentik-Secret": "s",
        "X-Forwarded-For": "203.0.113.9",
    }
    handler.request.connection.context.address = ("127.0.0.1", 40000)
    handler.get_current_user = MagicMock(return_value=None)
    handler.set_secure_cookie = MagicMock()
    from tests.handler_helpers import patch_db_conn

    with patch_db_conn(conn, modules=["aird.handlers.auth_handlers"]), patch_publish():
        handler.get()
    handler.set_secure_cookie.assert_not_called()
    handler.set_status.assert_any_call(403)


def patch_publish():
    from unittest.mock import patch

    return patch("aird.handlers.auth_handlers._publish_user_authenticated", lambda *a, **k: None)


# --- usernames a new person may take -------------------------------------------


def test_username_available_rules(conn, monkeypatch):
    from aird.core import invite_provision

    monkeypatch.setattr(invite_provision, "_mailbox_exists", lambda name: name == "mailonly")
    _link(conn, "test", "vis", role="admin")
    assert invite_provision.username_available(conn, "ada") is True
    assert invite_provision.username_available(conn, "Test") is False  # AIRD name
    assert invite_provision.username_available(conn, "VIS") is False  # linked Authentik name
    assert invite_provision.username_available(conn, "Postmaster") is False  # reserved
    assert invite_provision.username_available(conn, "mailonly") is False  # mailbox exists
    assert invite_provision.username_available(conn, "a b") is False
    assert invite_provision.username_available(conn, "") is False


def test_provision_refuses_reserved_and_returns_done_when_linked(conn, after):
    from aird.core.invite_provision import ALREADY_LINKED

    _link(conn, "ada", "ada")
    assert provision_enrolled(conn, _Api("ada@example.com"), "ada") == ALREADY_LINKED
    assert provision_enrolled(conn, _Api("x@example.com"), "postmaster") == (
        "That username is reserved"
    )


def test_existing_mailbox_is_never_attached(conn, after, monkeypatch):
    monkeypatch.setattr("aird.core.invite_provision._mailbox_exists", lambda _n: True)
    _sent(conn, "ada@example.com", estate=True)
    assert provision_enrolled(conn, _Api("ada@example.com"), "ada") is None
    after.mailbox.assert_not_called()


def test_authentik_error_during_create_puts_invite_back(conn, mail, monkeypatch):
    def _boom(**_k):
        raise AuthentikError("Authentik said no")

    monkeypatch.setattr(mail.client, "create_invitation", _boom)
    assert invite_send.invite_by_email(conn, "a@example.com", "vis") == "Authentik said no"
    assert conn.execute("SELECT status FROM invites").fetchone()[0] == "pending"
    assert mail.sent == []
