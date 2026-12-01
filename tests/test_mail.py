"""Mailbox address, backup email, calendar copies, and the file library."""

import sqlite3
from datetime import timedelta, timezone

from aird.db.schema import init_db
from aird.db.users import create_user
from aird.mail.actions import begin_backup, confirm_reset, request_reset
from aird.mail.address import mailbox_address
from aird.mail.calendar import render_ics
from aird.mail.files import list_local_files
from aird.mail.otp import stamp
from aird.mail.settings import MAIL_QUOTA_BYTES, OUTBOUND_PER_DAY
from aird.mail.stalwart import user_account_body, user_outbound_throttle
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


def test_mailbox_address():
    assert mailbox_address("Test") == "test@example.net"
    assert mailbox_address("bad name") is None
    assert MAIL_QUOTA_BYTES == 2 * 1024 * 1024 * 1024
    assert OUTBOUND_PER_DAY == 10


def test_account_and_throttle():
    body = user_account_body("test", "dom", "secret")
    assert body["quotas"]["maxDiskQuota"] == MAIL_QUOTA_BYTES
    assert body["name"] == "test"
    throttle = user_outbound_throttle()
    assert throttle["rate"]["count"] == 10
    assert throttle["key"] == {"sender": True}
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


def test_meet_and_list_land_on_the_calendar():
    conn = _db()
    meet = create_meet(conn, organizer="ada", title="Standup", visibility="public")
    events = store.events_for_user(conn, "ada")
    assert len(events) == 1
    assert events[0]["title"] == "Standup"
    assert "meet" in events[0]["source"]
    ics = render_ics(events, "ada@example.net")
    assert "BEGIN:VEVENT" in ics
    assert "Standup" in ics
    assert meet["id"] in ics

    created = create_list(
        conn, organizer="ada", title="Tasks", kind="todo", visibility="public", items=[]
    )
    when = stamp()
    later = stamp(__import__("datetime").datetime.now(timezone.utc) + timedelta(hours=2))
    add_item(conn, created["id"], "ada", "Ship mail", due_at=later, remind_at=when)
    titles = [item["title"] for item in store.events_for_user(conn, "ada")]
    assert "Ship mail" in titles


def test_library_groups_files_chat_and_shares(tmp_path, monkeypatch):
    import aird.constants as constants

    monkeypatch.setattr(constants, "ROOT_DIR", str(tmp_path))
    monkeypatch.setattr(constants, "MULTI_USER", True)
    data = tmp_path / "ada" / "data"
    data.mkdir(parents=True)
    (data / "notes.txt").write_text("hi")
    chat = tmp_path / "ada" / ".aird-chats"
    chat.mkdir()
    (chat / "pic.bin").write_bytes(b"x")
    shares = tmp_path / "ada" / ".aird-shares"
    shares.mkdir()
    (shares / "from.txt").write_text("s")
    sources = {item["source"] for item in list_local_files("ada")}
    assert sources == {"files", "chat", "shares"}
    assert {item["address"] for item in list_local_files("ada")} == {"ada@example.net"}


def test_reset_without_backup_does_not_send():
    conn = _db()
    create_user(conn, "ada", "Complex!1Password")
    sent = []
    request_reset(conn, "ada", send=lambda *args: sent.append(args) or True)
    assert sent == []
