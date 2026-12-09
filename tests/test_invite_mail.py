"""Invite queue, mail caps, and Authentik provisioning."""

import sqlite3
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from aird.core.authentik_directory import (
    AuthentikError,
    password_is_set,
    webhook_allowed,
)
from aird.core.authentik_sso import decide_authentik_login
from aird.core.directory_users import create_linked_user
from aird.core.invite_provision import provision_enrolled
from aird.db.invites import claim_pending, nominate
from aird.db.schema import init_db
from aird.db.users import create_user
from aird.email.budget import charge, release, reserve
from aird.email.outbound import invite_url
from aird.email.relay import plan_delivery


@pytest.fixture()
def conn(tmp_path):
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    yield db
    db.close()


def test_nomination_does_not_send(conn):
    assert nominate(conn, "a@example.com", "vis") is None
    row = conn.execute("SELECT status FROM invites").fetchone()
    assert row[0] == "pending"


def test_double_approve_claims_once(conn):
    nominate(conn, "a@example.com", "vis")
    invite_id = conn.execute("SELECT id FROM invites").fetchone()[0]
    first = claim_pending(conn, invite_id)
    second = claim_pending(conn, invite_id)
    assert first is not None
    assert second is None


def test_daily_caps_and_release(conn):
    day = "2026-12-01"
    for n in range(200):
        assert charge(conn, f"u{n}@example.com", 1, day=day)
    assert charge(conn, "extra@example.com", 1, day=day) is False
    other = "2026-12-02"
    for n in range(9):
        assert charge(conn, "one@example.com", 1, day=other)
    assert reserve(conn, "one@example.com", 2, day=other) is False
    release(conn, "one@example.com", 1, day=other)
    assert reserve(conn, "one@example.com", 2, day=other)


def test_relay_refuses_a_second_recipient_and_releases(conn):
    code, kind, email = plan_delivery(conn, ["a@example.com", "b@example.com"])
    assert code == 550 and kind == "" and email == ""
    code, kind, email = plan_delivery(conn, ["a@example.com"])
    assert code == 250 and kind == "charged" and email == "a@example.com"
    from aird.email.budget import release_delivery

    release_delivery(conn, email, kind)
    assert charge(conn, "a@example.com", 10, day=_today())


def _today() -> str:
    return datetime.now(ZoneInfo("Asia/Kolkata")).date().isoformat()


def test_spoofed_header_does_not_create_a_user(conn):
    nominate(conn, "a@example.com", "vis")
    decision = decide_authentik_login(
        {"enabled": True, "username_header": "X-authentik-username", "secret": ""},
        {"X-authentik-username": "intruder", "X-authentik-email": "a@example.com"},
        lambda _name: None,
    )
    assert decision.action == "forbidden"
    assert conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0
    assert webhook_allowed("8.8.8.8", "Bearer secret", "secret") is False
    assert webhook_allowed("127.0.0.1", "Bearer secret", "secret") is True
    assert webhook_allowed("172.28.0.11", "Bearer secret", "secret") is True
    assert webhook_allowed("172.28.0.11", "Bearer wrong", "secret") is False
    assert (
        invite_url("https://dx6si.aiccloud.online", "aird-enrollment", "abc")
        == "https://dx6si.aiccloud.online/if/flow/aird-enrollment/?itoken=abc&next=%2Ffiles%2F"
    )


class _Api:
    def __init__(self, user, confirmed=True):
        self.user = user
        self.confirmed = confirmed
        self.deleted = []

    def get_user(self, username):
        if self.user and self.user.get("username") == username:
            return self.user
        return None

    def email_confirmed(self, pk, email):
        return self.confirmed

    def delete_invitation(self, invite_pk):
        self.deleted.append(invite_pk)


def _sent_invite(conn, email="a@example.com"):
    nominate(conn, email, "vis")
    invite_id = conn.execute("SELECT id FROM invites").fetchone()[0]
    claim_pending(conn, invite_id)
    conn.execute(
        "UPDATE invites SET status = 'sent', authentik_invite_id = 'inv-1' WHERE id = ?",
        (invite_id,),
    )
    conn.commit()


def test_webhook_creates_one_user_after_recheck(conn):
    _sent_invite(conn)
    api = _Api(
        {
            "pk": 4,
            "username": "ada",
            "email": "a@example.com",
            "is_active": True,
            "password_change_date": "2026-12-01T00:00:00Z",
        }
    )
    assert provision_enrolled(conn, api, "ada") is None
    # A second call finds the account already linked; Authentik treats it as done.
    assert provision_enrolled(conn, api, "ada") == "That Authentik account is already linked to AirD"
    assert conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 1
    assert api.deleted == ["inv-1"]
    assert password_is_set({"is_active": True, "password_change_date": None}) is False


def test_taken_username_does_not_attach(conn):
    create_user(conn, "ada", "Complex!1Password", role="user")
    _sent_invite(conn)
    api = _Api(
        {
            "pk": 4,
            "username": "ada",
            "email": "a@example.com",
            "is_active": True,
            "password_change_date": "2026-12-01T00:00:00Z",
        }
    )
    assert provision_enrolled(conn, api, "ada") == "That username already has an AirD account"
    assert conn.execute("SELECT email FROM users WHERE username = 'ada'").fetchone()[0] in (
        None,
        "",
    )
    assert conn.execute("SELECT status FROM invites").fetchone()[0] == "sent"


def test_failed_admin_create_deletes_authentik_user(conn):
    class Api:
        def __init__(self):
            self.deleted = []

        def create_user(self, body):
            return {"pk": 9}

        def set_password(self, pk, password):
            raise AuthentikError("rejected")

        def delete_user(self, pk):
            self.deleted.append(pk)

    api = Api()
    with pytest.raises(AuthentikError):
        create_linked_user(
            conn,
            api,
            username="ada",
            password="Complex!1Password",
            role="user",
            name="Ada",
            email="ada@example.com",
            is_active=True,
            path="users",
            user_type="internal",
            groups=[],
            roles=[],
            attributes_raw="{}",
            confirm_superuser=False,
            known_groups=[],
            known_roles=[],
        )
    assert api.deleted == [9]
    assert conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0


def test_service_token_is_not_stored(conn):
    class Api:
        def create_service_account(self, name):
            return {"user_pk": 3, "token": "sekret-token"}

        def update_user(self, pk, body):
            return None

        def delete_user(self, pk):
            raise AssertionError("deleted")

    _user, token = create_linked_user(
        conn,
        Api(),
        username="bot",
        password="Complex!1Password",
        role="user",
        name="Bot",
        email="",
        is_active=True,
        path="users",
        user_type="service_account",
        groups=[],
        roles=[],
        attributes_raw='{"email": "nope@example.com"}',
        confirm_superuser=False,
        known_groups=[],
        known_roles=[],
    )
    assert token == "sekret-token"
    blob = " ".join(
        str(row[0]) for row in conn.execute("SELECT value FROM server_config").fetchall()
    )
    users = " ".join(str(item) for item in conn.execute("SELECT * FROM users").fetchall())
    assert "sekret-token" not in blob
    assert "sekret-token" not in users
