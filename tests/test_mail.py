"""Mailbox address, backup email, calendar copies, and the file library."""

import sqlite3
from datetime import timedelta, timezone

from aird.db.schema import init_db
from aird.db.users import create_user
from aird.mail.actions import begin_backup, confirm_reset, request_reset
from aird.mail.address import mailbox_address
from aird.mail.calendar import render_ics
from aird.mail.otp import stamp
from aird.mail.settings import MAIL_QUOTA_BYTES, OUTBOUND_PER_DAY
from aird.mail.stalwart import (
    certificate_names,
    mail_client_services,
    outlook_sasl,
    public_http_allowed_endpoints,
    user_account_body,
    user_outbound_throttle,
)
from aird.mail import store
from aird.plugins.collab.lists_db import add_item, create_list
from aird.plugins.collab.meet_db import create_meet
from aird.plugins.collab.schema import ensure_collab_schema


def _db():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    init_db(conn)
    ensure_collab_schema(conn)
    return conn


def test_mailbox_address(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "example.com")
    assert mailbox_address("Test") == "test@example.com"
    assert mailbox_address("bad name") is None
    assert MAIL_QUOTA_BYTES == 2 * 1024 * 1024 * 1024
    assert OUTBOUND_PER_DAY == 10


def test_outlook_autodiscover_services():
    services = mail_client_services("mail.example.net")
    assert services["services/imap"] == {"hostname": "mail.example.net", "cleartext": False}
    assert services["services/smtp"] == {"hostname": "mail.example.net", "cleartext": True}
    assert "xoauth2" not in outlook_sasl()["saslMechanisms"]["match"]["0"]["then"]
    names = certificate_names("example.net", "mail.example.org")
    assert names["autodiscover.example.net"] is True
    assert names["autoconfig.example.net"] is True


def test_public_http_access_rule():
    rule = public_http_allowed_endpoints()
    assert rule["else"] == "404"
    assert "172.16.0.0/12" in rule["match"]["0"]["if"]
    assert rule["match"]["0"]["then"] == "200"
    assert rule["match"]["1"]["if"] == "starts_with(path, '/api')"
    assert rule["match"]["1"]["then"] == "200"
    assert rule["match"]["2"]["then"] == "404"
    assert rule["match"]["3"]["if"] == "starts_with(path, '/jmap')"
    assert "starts_with(path, '/admin')" in rule["match"]["4"]["if"]
    assert rule["match"]["5"]["if"] == "starts_with(path, '/dav')"


def test_account_and_throttle():
    body = user_account_body("test", "dom", "secret")
    assert body["quotas"]["maxDiskQuota"] == MAIL_QUOTA_BYTES
    assert body["name"] == "test"
    throttle = user_outbound_throttle()
    assert throttle["rate"]["count"] == 10
    assert throttle["key"] == {"sender": True}
    assert "@example.net" in throttle["match"]["else"]
    assert "noreply@example.net" in throttle["match"]["else"]
    assert "admin@example.net" in throttle["match"]["else"]


def test_backup_and_reset(monkeypatch):
    conn = _db()
    create_user(conn, "ada", "Complex!1Password")
    sent = []

    def fake_send(recipient, subject, body):
        sent.append((recipient, body))
        return True

    assert begin_backup(conn, "ada", "ada@example.net", send=fake_send) == (
        "Use an email address outside your Aird mailbox."
    )
    assert begin_backup(conn, "ada", "ada@example.com", send=fake_send) is None
    code = sent[-1][1].split("is ", 1)[1].split(".", 1)[0]
    from aird.mail.actions import verify_backup

    assert verify_backup(conn, "ada", code) is None
    assert store.backup_row(conn, "ada")["verified"] is True

    assert request_reset(conn, "ada", send=fake_send).startswith("If that account")
    reset_code = sent[-1][1].split("is ", 1)[1].split(".", 1)[0]
    assert confirm_reset(conn, "ada", "000000", "Complex!1Password") == "That code is not valid."
    assert confirm_reset(conn, "ada", reset_code, "Better!2Password") is None
    assert request_reset(conn, "missing", send=fake_send).startswith("If that account")
    assert sent[-1][0] == "ada@example.com"


def test_list_reminders_land_on_the_calendar_but_meet_now_rooms_do_not():
    conn = _db()
    # A Meet now room is not a calendar event (docs/meetings-plan.md).
    create_meet(conn, organizer="ada", title="Standup", visibility="public")
    assert store.events_for_user(conn, "ada") == []

    created = create_list(
        conn, organizer="ada", title="Tasks", kind="todo", visibility="public", items=[]
    )
    when = stamp()
    later = stamp(__import__("datetime").datetime.now(timezone.utc) + timedelta(hours=2))
    add_item(conn, created["id"], "ada", "Ship mail", due_at=later, remind_at=when)
    events = store.events_for_user(conn, "ada")
    assert "Ship mail" in [item["title"] for item in events]
    ics = render_ics(events, "ada@example.net")
    assert "BEGIN:VEVENT" in ics and "Ship mail" in ics


def test_library_lists_only_files_from_other_people(tmp_path, monkeypatch):
    import aird.constants as constants
    from aird.mail.actions import library_for

    monkeypatch.setattr(constants, "ROOT_DIR", str(tmp_path))
    monkeypatch.setattr(constants, "MULTI_USER", True)
    data = tmp_path / "ada" / "data"
    data.mkdir(parents=True)
    (data / "notes.txt").write_text("own")
    chats = tmp_path / "ada" / ".aird-chats"
    chats.mkdir()
    (chats / "mailbox.sqlite3").write_bytes(b"db")

    conn = _db()
    create_user(conn, "ada", "Complex!1Password")
    create_user(conn, "bob", "Complex!1Password")
    conn.execute(
        "INSERT INTO shares (id, created, paths, allowed_users, created_by) VALUES (?, ?, ?, ?, ?)",
        (
            "s1",
            "2026-01-02T00:00:00+00:00",
            '["report.pdf", ".aird-chats/mailbox.sqlite3", "mailbox.sqlite3"]',
            '["ada"]',
            "bob",
        ),
    )
    conn.execute(
        "INSERT INTO shares (id, created, paths, allowed_users, created_by) VALUES (?, ?, ?, ?, ?)",
        ("s2", "2026-01-03T00:00:00+00:00", '["mine.txt"]', '["bob"]', "ada"),
    )
    conn.commit()

    def fake_chat(_conn, username):
        assert username == "ada"
        return [
            {
                "id": "m1",
                "index": 0,
                "sender_username": "bob",
                "original_name": "pic.png",
                "size_bytes": 4,
                "created_at": "2026-02-01T12:00:00+00:00",
                "file_url": "/api/chat/conversations/c/messages/m1/file",
            },
            {
                "id": "m2",
                "index": 0,
                "sender_username": "ada",
                "original_name": "mine.png",
                "size_bytes": 1,
                "created_at": "2026-02-01T12:00:00+00:00",
                "file_url": "/x",
            },
            {
                "id": "m3",
                "index": 0,
                "sender_username": "bob",
                "original_name": "mailbox.sqlite3",
                "size_bytes": 9,
                "created_at": "2026-02-01T12:00:00+00:00",
                "file_url": "/x",
            },
        ]

    class _Mail:
        def list_attachments(self, address, secret):
            assert address == "ada@example.net"
            return [
                {
                    "name": "invoice.pdf",
                    "subject": "Invoice",
                    "size": 20,
                    "from_email": "bob@example.com",
                    "from_name": "Bob",
                    "email_id": "e1",
                    "blob_id": "b1",
                    "received_at": "2026-03-01T00:00:00Z",
                },
                {
                    "name": "code.txt",
                    "subject": "Code",
                    "size": 8,
                    "from_email": "noreply@example.net",
                    "from_name": "Aird",
                    "email_id": "e2",
                    "blob_id": "b2",
                    "received_at": "",
                },
                {
                    "name": "own.pdf",
                    "subject": "",
                    "size": 1,
                    "from_email": "ada@example.net",
                    "from_name": "Ada",
                    "email_id": "e3",
                    "blob_id": "b3",
                    "received_at": "",
                },
            ]

    monkeypatch.setattr("aird.plugins.chat.db.list_shared_with_me", fake_chat)
    monkeypatch.setattr("aird.mail.actions.client_from_env", lambda: _Mail())
    monkeypatch.setattr(
        "aird.mail.store.mailbox_row",
        lambda _conn, _username: {"address": "ada@example.net", "service_secret": "s"},
    )

    library = library_for(conn, "ada", "ada", False)
    names = [item["name"] for person in library["people"] for item in person["files"]]
    assert names.count("pic.png") == 1
    assert "report.pdf" in names
    assert "invoice.pdf" in names
    for banned in ("notes.txt", "mailbox.sqlite3", "mine.txt", "mine.png", "code.txt", "own.pdf"):
        assert banned not in names
    assert {person["name"] for person in library["people"]} == {"bob", "bob@example.com"}
    bob = next(person for person in library["people"] if person["name"] == "bob")
    assert {item["source"] for item in bob["files"]} == {"chat", "share"}

    pic = next(item for item in bob["files"] if item["name"] == "pic.png")
    assert store.set_library_tag(conn, "ada", pic["key"], "Trip photos", remove=False) is None
    assert store.set_library_tag(conn, "ada", pic["key"], "!!!", remove=False)
    library = library_for(conn, "ada", "ada", False)
    pic = next(
        item
        for person in library["people"]
        if person["name"] == "bob"
        for item in person["files"]
        if item["name"] == "pic.png"
    )
    assert pic["tags"] == ["Trip photos"]
    assert library["tags"] == ["Trip photos"]
    tagged = next(group for group in library["tag_groups"] if group["name"] == "Trip photos")
    assert tagged["files"][0]["name"] == "pic.png"
    assert store.set_library_tag(conn, "ada", pic["key"], "Trip photos", remove=True) is None


def test_reset_without_backup_does_not_send():
    conn = _db()
    create_user(conn, "ada", "Complex!1Password")
    sent = []
    request_reset(conn, "ada", send=lambda *args: sent.append(args) or True)
    assert sent == []


def test_library_is_shares_received_list_and_keeps_its_tag_posts(monkeypatch):
    from unittest.mock import MagicMock

    from aird.handlers import mail_handlers
    from tests.handler_helpers import authenticate

    def handler(args=None, headers=None):
        app = MagicMock()
        app.settings = {"db_conn": None}
        request = MagicMock()
        request.headers = dict(headers or {})
        made = mail_handlers.LibraryHandler(app, request)
        authenticate(made, role="user", username="ada")
        values = dict(args or {})
        made.get_argument = MagicMock(side_effect=lambda name, default=None: values.get(name, default))
        made.is_admin_user = MagicMock(return_value=False)
        return made

    monkeypatch.setattr(mail_handlers, "_mail_on", lambda: True)
    page = handler()
    page.get()
    page.redirect.assert_called_once_with("/share?view=received")

    saved = []

    def apply(conn, owner, item, tag, remove, color):
        saved.append((owner, item, tag, remove, color))
        return ""

    monkeypatch.setattr(mail_handlers, "apply_library_tag", apply)
    tag = handler({"item": "share:s1:report.pdf", "tag": "Work", "op": "add"}, {"X-Library-Tag": "1"})
    tag.post()
    assert saved == [("ada", "share:s1:report.pdf", "Work", False, "")]
    tag.write.assert_called_once_with({"ok": True, "error": ""})

    monkeypatch.setattr(mail_handlers, "_mail_on", lambda: False)
    off = handler()
    off.get()
    off.set_status.assert_called_once_with(404)


def test_mail_domain_and_hosts_follow_the_settings(monkeypatch):
    from aird.mail import settings

    monkeypatch.setattr(settings, "_MAIL_ENV_LOADED", True)  # this machine's mail.env stays out of it
    for name in ("AIRD_MAIL_DOMAIN", "AIRD_MAIL_PUBLIC_HOST", "AIRD_MAIL_SERVER_HOST", "AIRD_PUBLIC_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    assert settings.mail_domain() == "localhost"
    monkeypatch.setenv("AIRD_PUBLIC_BASE_URL", "https://www.Example.org/aird")
    assert settings.mail_domain() == "example.org"
    assert settings.public_host() == "mail.example.org"
    assert settings.server_host() == "mail.example.org"
    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "corp.test")
    monkeypatch.setenv("AIRD_MAIL_PUBLIC_HOST", "imap.corp.test")
    monkeypatch.setenv("AIRD_MAIL_SERVER_HOST", "mx1.corp.test")
    assert (settings.mail_domain(), settings.public_host(), settings.server_host()) == ("corp.test", "imap.corp.test", "mx1.corp.test")
