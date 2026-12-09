"""The admin page's Mail section."""

from __future__ import annotations

import pytest

from aird.next import flags
from aird.next.mail import admin as health
from aird.next.mail import creds, gateway
from aird.next.mail import db as mail_db
from tests.next.mail.conftest import Server, add_person


@pytest.fixture
async def admin(conn, stalwart, flags_on):
    add_person(conn, stalwart, "ana", account="g")
    server = Server([*health.routes(), *gateway.routes()], conn)
    server.fake = stalwart
    yield server
    server.close()


async def test_health_is_for_admins_only(admin):
    response, data = await admin.call("/api/mail/health")
    assert response.code == 403 and data == {"error": "forbidden", "detail": "admin_only"}
    response, data = await admin.call("/api/mail/health", user=None)
    assert response.code == 401


async def test_health_reports_flags_streams_flags_and_errors_without_secrets(admin, flags_on):
    admin.fake.users["ana@mailserver.test"]["secret"] = "changed"
    await admin.call("/api/mail/jmap")  # Stalwart refuses: the credential is flagged
    mail_db.save_status(admin.app.settings["db_conn"], "live", {"streams": {"open": 2}})
    flags_on.discard(flags.MAIL_GATEWAY)  # works with the mail flags off
    response, data = await admin.call("/api/mail/health", headers={"X-Test-Role": "admin"})
    assert response.code == 200
    assert data["flags"][flags.MAIL_GATEWAY] is False
    assert data["stalwart"]["configured"] is False and data["stalwart"]["url"].startswith("http://127.0.0.1:")
    assert data["live"]["snapshot"] == {"streams": {"open": 2}}
    assert [f["username"] for f in data["flaggedAccounts"]] == ["ana"]
    assert any(e["kind"] == "credential_rejected" for e in data["recentEvents"])
    assert data["gateway"]["refusals"]["credentialRejected"] >= 1
    assert "s3cret" not in response.body.decode() and "changed" not in response.body.decode()


async def test_repair_gives_a_new_password_and_clears_the_flag(admin, monkeypatch):
    conn = admin.app.settings["db_conn"]
    admin.fake.users["ana@mailserver.test"]["secret"] = "new-one"
    await admin.call("/api/mail/jmap")
    assert creds.flag_of(conn, "ana")

    class Admin:
        def create_app_password_with_id(self, account, label, *, permissions=None):
            return "p2", "new-one"

    monkeypatch.setattr(creds, "_admin_client", lambda: Admin())
    response, data = await admin.call("/api/mail/health/repair", "POST", {"username": "ana"},
                                      headers={"X-Test-Role": "admin"})
    assert response.code == 200 and data == {"ok": True, "username": "ana"}
    assert creds.flag_of(conn, "ana") is None
    response, _ = await admin.call("/api/mail/jmap")
    assert response.code == 200
    response, data = await admin.call("/api/mail/health/repair", "POST", {"username": "nobody"},
                                      headers={"X-Test-Role": "admin"})
    assert response.code == 404


def test_health_without_a_database():
    out = health.health(None)
    assert out["flaggedAccounts"] == [] and "gateway" in out
