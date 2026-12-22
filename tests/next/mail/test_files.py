"""Attach from Files and save to Files, through Aird's file rules."""

from __future__ import annotations

import os
from unittest import mock

import pytest

import aird.constants as constants_module
from aird.next.mail import accounts, files
from tests.next.mail.conftest import Server, add_person


class Quota:
    def __init__(self, free: int) -> None:
        self.free = free
        self.used: dict[str, int] = {}

    def reserve_bytes(self, conn, username, delta, enforce=True):
        if enforce and delta > self.free:
            return False
        self.free -= delta
        self.used[username] = self.used.get(username, 0) + delta
        return True

    def update_used_bytes(self, conn, username, delta):
        self.free -= delta
        self.used[username] = self.used.get(username, 0) + delta


class Audit:
    def __init__(self) -> None:
        self.lines: list[tuple] = []

    def log(self, conn, action, **kwargs):
        self.lines.append((action, kwargs))


@pytest.fixture
async def fs(conn, stalwart, flags_on, tmp_path, monkeypatch):
    monkeypatch.setattr(constants_module, "MULTI_USER", True)
    monkeypatch.setattr(constants_module, "ROOT_DIR", str(tmp_path))
    flags = {"file_upload": True, "file_download": True, "storage_quotas": True}
    monkeypatch.setattr("aird.utils.util.get_current_feature_flags", lambda: flags)
    add_person(conn, stalwart, "ana", account="g")
    home = tmp_path / "ana" / "data"
    (home / "Docs").mkdir(parents=True)
    (home / "Docs" / "report.pdf").write_bytes(b"%PDF-1.7\n" + bytes(range(256)) * 2000)
    quota, audit = Quota(10_000_000), Audit()
    server = Server(files.routes(), conn, services={"quota_service": quota, "audit_service": audit})
    server.home, server.quota, server.audit, server.flags = home, quota, audit, flags
    server.fake = stalwart
    yield server
    server.close()


async def test_attach_from_files_streams_the_file_to_stalwart(fs):
    response, data = await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": "Docs/report.pdf"})
    assert response.code == 201, response.body
    content = (fs.home / "Docs" / "report.pdf").read_bytes()
    assert data["name"] == "report.pdf" and data["type"] == "application/pdf" and data["size"] == len(content)
    assert fs.fake.blobs[data["blobId"]] == content
    assert accounts.owns_blob(fs.app.settings["db_conn"], "ana", data["blobId"])


@pytest.mark.parametrize("path, status", [("../../etc/passwd", 403), ("Docs/missing.pdf", 404), ("Docs", 404),
                                          ("/etc/passwd", 404), ("", 400)])
async def test_attach_refuses_what_ana_cannot_read(fs, path, status):
    response, data = await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": path})
    assert response.code == status and "error" in data
    assert fs.fake.blobs == {}


async def test_attach_respects_the_download_feature_and_policy(fs):
    fs.flags["file_download"] = False
    response, data = await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": "Docs/report.pdf"})
    assert response.code == 403 and data["detail"] == "file_download_disabled"
    fs.flags["file_download"] = True
    deny = mock.Mock(is_deny=True)
    with mock.patch.object(files.AttachHandler, "check_access", return_value=deny):
        response, data = await fs.call("/api/mail/files/attach", "POST",
                                       {"accountId": "g", "path": "Docs/report.pdf"})
    assert response.code == 403 and data["detail"] == "policy"


async def test_attach_size_limit(fs, monkeypatch):
    from aird.next.mail import policy

    monkeypatch.setitem(policy.OUR_LIMITS, "maxSizeUpload", 1000)
    response, data = await fs.call("/api/mail/files/attach", "POST", {"accountId": "g", "path": "Docs/report.pdf"})
    assert response.code == 413 and data["error"] == "too_large"


async def test_save_to_files_goes_through_quota_and_audit(fs):
    fs.fake.blobs["B5"] = b"%PDF-1.4 attachment"
    body = {"accountId": "g", "blobId": "B5", "name": "invoice.pdf"}
    response, data = await fs.call("/api/mail/files/save", "POST", body)
    assert response.code == 201, response.body
    assert data == {"path": "Mail attachments/invoice.pdf", "name": "invoice.pdf", "size": 19}
    assert (fs.home / "Mail attachments" / "invoice.pdf").read_bytes() == b"%PDF-1.4 attachment"
    assert fs.quota.used["ana"] == 19
    assert fs.audit.lines[0][0] == "file_upload"
    # The same name again does not overwrite.
    response, data = await fs.call("/api/mail/files/save", "POST", {**body, "folder": "Mail attachments"})
    assert data["name"] == "invoice (1).pdf"
    assert sorted(os.listdir(fs.home / "Mail attachments")) == ["invoice (1).pdf", "invoice.pdf"]


async def test_save_refusals(fs):
    fs.fake.blobs["B6"] = b"x" * 100
    response, data = await fs.call("/api/mail/files/save", "POST",
                                   {"accountId": "g", "blobId": "B6", "name": "x.pdf", "folder": "../../.."})
    assert response.code == 201 and data["path"] == "x.pdf"  # normalised into the person's own tree
    fs.quota.free = 10
    response, data = await fs.call("/api/mail/files/save", "POST",
                                   {"accountId": "g", "blobId": "B6", "name": "y.pdf"})
    assert response.code == 413 and data["error"] == "too_large"
    assert not (fs.home / "Mail attachments" / "y.pdf").exists()
    response, data = await fs.call("/api/mail/files/save", "POST",
                                   {"accountId": "g", "blobId": "NOPE", "name": "z.pdf"})
    assert response.code == 404
    fs.flags["file_upload"] = False
    response, data = await fs.call("/api/mail/files/save", "POST",
                                   {"accountId": "g", "blobId": "B6", "name": "w.pdf"})
    assert response.code == 403 and data["detail"] == "file_upload_disabled"


@pytest.mark.parametrize("name", ["", "..", "/", "a/../../b.pdf"])
async def test_save_cleans_names(fs, name):
    fs.fake.blobs["B7"] = b"data"
    response, data = await fs.call("/api/mail/files/save", "POST", {"accountId": "g", "blobId": "B7", "name": name})
    if response.code == 201:
        assert "/" not in data["name"] and data["name"] not in ("", "..")
    else:
        assert response.code == 400
