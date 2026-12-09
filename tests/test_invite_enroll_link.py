"""A finished Authentik enrollment becomes an AirD account.

Authentik's email devices API has no ``confirmed`` field, so AirD's check for
it never passed: every enrollment was refused with "Email is not verified" and
the person was shut out of AirD. The self-service endpoint also ignores
``?user=``, so AirD now reads the admin list and matches the user itself.
"""

import json
import logging
import sqlite3
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import pytest

from aird.core import invite_provision
from aird.core.authentik_directory import AuthentikClient
from aird.db.invites import get_invite, insert_direct, mark_sent, nominate
from aird.db.schema import init_db
from aird.db.users import get_user_by_authentik_username

BASE = "https://auth.example"


@pytest.fixture()
def conn(tmp_path):
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    yield db
    db.close()


class _Response:
    def __init__(self, status, payload=None):
        self.status_code = status
        self._payload = payload
        self.content = b"" if payload is None else json.dumps(payload).encode()

    def json(self):
        return self._payload


class _Authentik:
    """The few Authentik endpoints AirD reads, shaped like the real API."""

    def __init__(self, devices, *, users=None, page_size=2, endless=False):
        self.devices = devices
        self.users = users or {}
        self.page_size = page_size
        self.endless = endless
        self.calls = []

    def request(self, method, url, headers=None, json=None, timeout=None):
        parsed = urlparse(url)
        query = {k: v[0] for k, v in parse_qs(parsed.query).items()}
        path = parsed.path.removeprefix("/api/v3")
        self.calls.append((method, path, query))
        if method == "DELETE":
            return _Response(204)
        if path == "/core/users/":
            user = self.users.get(query.get("username"))
            return _Response(200, {"pagination": {"next": 0}, "results": [user] if user else []})
        if path == "/authenticators/email/":
            # Self-service list: "user" is ignored and there is no "confirmed".
            return _Response(200, {"pagination": {"next": 0}, "results": list(self.devices)})
        if path == "/authenticators/admin/email/":
            page = int(query.get("page", "1"))
            start = (page - 1) * self.page_size
            chunk = self.devices[start:start + self.page_size]
            more = self.endless or start + self.page_size < len(self.devices)
            return _Response(
                200, {"pagination": {"next": page + 1 if more else 0}, "results": chunk}
            )
        return _Response(404, {"detail": "Not found."})


def _device(user_pk, email, pk=1):
    # Fields of Authentik's EmailDeviceSerializer: no "confirmed".
    return {
        "name": "Email Device",
        "pk": pk,
        "email": email,
        "user": {"pk": user_pk, "username": f"u{user_pk}", "name": ""},
    }


def _client(api):
    return AuthentikClient(BASE, "token", session=api)


def test_email_confirmed_finds_the_device_on_a_later_page():
    api = _Authentik([
        _device(3, "ada@example.com", 1),
        _device(4, "bob@example.com", 2),
        _device(18, "Ada@Example.com ", 3),
    ])
    assert _client(api).email_confirmed(18, "ada@example.com") is True
    paths = {path for _m, path, _q in api.calls}
    assert paths == {"/authenticators/admin/email/"}
    assert [q["page"] for _m, _p, q in api.calls] == ["1", "2"]


@pytest.mark.parametrize(
    ("devices", "label"),
    [
        ([_device(3, "ada@example.com")], "same address, someone else"),
        ([_device(18, "other@example.com")], "same person, other address"),
        ([], "no device at all"),
    ],
)
def test_email_confirmed_needs_this_person_and_this_address(devices, label):
    assert _client(_Authentik(devices)).email_confirmed(18, "ada@example.com") is False, label


def test_email_confirmed_stops_if_pages_never_end():
    api = _Authentik([_device(3, "x@example.com")], page_size=1, endless=True)
    assert _client(api).email_confirmed(18, "ada@example.com") is False
    assert len(api.calls) == 50


def _finished_user(pk=18, username="manash", email="ada@example.com"):
    return {
        "pk": pk,
        "username": username,
        "name": "Ada",
        "email": email,
        "is_active": True,
        "password_change_date": "2026-12-09T07:47:11Z",
    }


def test_finished_enrollment_is_linked(conn, monkeypatch):
    """The 2026-12-09 enrollment that was refused, replayed with the real client."""
    welcomed = []
    monkeypatch.setattr(invite_provision, "_welcome", lambda *a: welcomed.append(a))
    monkeypatch.setattr(invite_provision, "_set_up_estate", lambda *a: None)
    invite = insert_direct(conn, "ada@example.com", "vis")
    mark_sent(conn, int(invite["id"]), "inv-pk-3")
    api = _Authentik(
        [_device(18, "ada@example.com")], users={"manash": _finished_user()}
    )
    assert invite_provision.provision_enrolled(conn, _client(api), "manash") is None
    linked = get_user_by_authentik_username(conn, "manash")
    assert linked is not None and linked["username"] == "manash"
    assert get_invite(conn, int(invite["id"]))["status"] == "enrolled"
    assert ("DELETE", "/stages/invitation/invitations/inv-pk-3/", {}) in api.calls
    assert len(welcomed) == 1


def test_enrollment_without_a_code_check_is_still_refused(conn, monkeypatch):
    monkeypatch.setattr(invite_provision, "_welcome", lambda *a: None)
    invite = insert_direct(conn, "ada@example.com", "vis")
    mark_sent(conn, int(invite["id"]), "inv-pk-3")
    api = _Authentik([], users={"manash": _finished_user()})
    assert invite_provision.provision_enrolled(conn, _client(api), "manash") == (
        "Email is not verified"
    )
    assert get_user_by_authentik_username(conn, "manash") is None
    assert get_invite(conn, int(invite["id"]))["status"] == "sent"


def _approve_with(conn, monkeypatch, args):
    from aird.handlers import invite_handlers

    sent = []
    monkeypatch.setattr(
        invite_handlers, "_dispatch", lambda h, c, invite, action: sent.append(invite) or None
    )
    handler = SimpleNamespace(get_argument=lambda k, d=None: args.get(k, d))
    return invite_handlers._approve(handler, conn), sent


@pytest.mark.parametrize(("ticked", "estate"), [(True, 1), (False, 0)])
def test_approving_a_nomination_follows_full_account(conn, monkeypatch, ticked, estate):
    assert nominate(conn, "friend@example.com", "test") is None
    invite_id = conn.execute("SELECT id FROM invites").fetchone()[0]
    args = {"invite_id": str(invite_id)}
    if ticked:
        args["estate"] = "on"
    error, sent = _approve_with(conn, monkeypatch, args)
    assert error is None and len(sent) == 1
    row = conn.execute("SELECT status, estate FROM invites WHERE id = ?", (invite_id,)).fetchone()
    assert row == ("sending", estate)


def test_approve_page_ticks_full_account_by_default():
    from pathlib import Path

    page = Path("aird/templates/admin_invites.html").read_text(encoding="utf-8")
    form = page.split('value="approve"', 1)[1].split("</form>", 1)[0]
    assert 'name="estate"' in form and "checked" in form


def test_refused_enrollment_logs_why(conn, monkeypatch, caplog):
    from unittest.mock import MagicMock

    from aird.handlers import invite_handlers
    from tests.handler_helpers import _default_services, patch_db_conn, prepare_handler

    monkeypatch.setattr(invite_handlers, "load_directory", lambda _c: {"webhook_token": "t"})
    monkeypatch.setattr(invite_handlers, "webhook_allowed", lambda *_a: True)
    monkeypatch.setattr(invite_handlers, "client_from_conn", lambda _c: object())
    monkeypatch.setattr(
        invite_handlers, "provision_enrolled", lambda *_a: "Email is not verified"
    )
    app = MagicMock()
    app.settings = {"cookie_secret": "s", "login_url": "/login", "services": _default_services()}
    hook = prepare_handler(invite_handlers.AuthentikEnrollWebhook(app, MagicMock()))
    hook.request.remote_ip = "172.28.0.7"
    hook.request.headers = {"Authorization": "Bearer t"}
    hook.request.body = b'{"username": "manash"}'
    with patch_db_conn(conn), caplog.at_level(logging.WARNING):
        hook.post()
    hook.set_status.assert_called_with(422)
    assert "'manash' was not linked: Email is not verified" in caplog.text
