"""Uploads keep the quota under the login, not the display label.

``get_display_username()`` gives "Ana Alvarez (User)" while ``users.username``
is "ana". Since 0.5.6 the upload paths reserved quota under the label, which
matched no row, so with ``storage_quotas`` on (the default) every non-empty
upload through ``/upload`` or a ranged upload answered 413 "Storage quota
exceeded". The contract probes (``e2e/contracts``) found it.
"""

import sqlite3
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from aird.db import init_db
from aird.db.quota import reserve_user_bytes
from aird.handlers.file_op_handlers import DeleteHandler, UploadHandler, finalize_upload_to_disk
from aird.handlers.transfer_ws_handlers import FileTransferWebSocketHandler
from aird.services.quota_service import QuotaService
from tests.handler_helpers import _default_services, authenticate, prepare_handler
from tests.test_api_handlers import make_ws_handler


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    init_db(db)
    db.execute(
        "INSERT INTO users (username, password_hash, role, created_at, quota_bytes, used_bytes)"
        " VALUES ('ana', 'x', 'user', '2026-12-10', 100, 0)"
    )
    db.commit()
    yield db
    db.close()


def used(conn, username="ana"):
    return conn.execute("SELECT used_bytes FROM users WHERE username = ?", (username,)).fetchone()[0]


def test_reserve_counts_under_the_login_and_refuses_over_quota(conn):
    assert reserve_user_bytes(conn, "ana", 60) is True
    assert used(conn) == 60
    assert reserve_user_bytes(conn, "ana", 50) is False
    assert used(conn) == 60


def test_someone_without_a_users_row_has_no_quota_to_keep(conn):
    # An access token, say: chat attachments already let them through.
    assert reserve_user_bytes(conn, "token_user", 10) is True
    assert used(conn) == 0


def test_finalize_keeps_quota_under_the_login_and_audits_the_label(conn, tmp_path):
    staged = tmp_path / ".aird_up_x"
    staged.write_bytes(b"hello")
    root = tmp_path / "home"
    root.mkdir()
    audit = MagicMock()
    with patch("aird.handlers.file_op_handlers.is_feature_enabled", lambda name, default=False: True):
        ok, status, _message = finalize_upload_to_disk(
            upload_dir="",
            filename="a.txt",
            temp_path=str(staged),
            user_root=str(root),
            username="ana",
            db_conn=conn,
            quota_service=QuotaService(),
            audit_service=audit,
            remote_ip="127.0.0.1",
            upload_bytes=5,
            actor="Ana Alvarez (User)",
        )
    assert (ok, status) == (True, 200)
    assert (root / "a.txt").read_bytes() == b"hello"
    assert used(conn) == 5
    assert audit.log.call_args.kwargs["username"] == "Ana Alvarez (User)"


@pytest.mark.asyncio
async def test_upload_handler_reserves_under_the_login_not_the_label():
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret", "services": _default_services()}
    request = MagicMock()
    request.headers = {"X-Upload-Dir": "uploads", "X-Upload-Filename": "test.txt"}
    handler = prepare_handler(UploadHandler(app, request))
    user = authenticate(handler, role="user", username="ana")
    user["display_name"] = "Ana Alvarez"
    handler._reject = False
    handler._reject_reason = None
    handler._temp_path = "/tmp/test_upload"
    handler._moved = False
    handler._too_large = False
    handler._writer_task = None
    handler._aiofile = AsyncMock()
    handler._buffer = []
    handler._writing = False
    handler._bytes_received = 100
    handler.upload_dir = "uploads"
    handler.filename = "test.txt"
    with patch(
        "aird.handlers.base_handler.is_feature_enabled",
        side_effect=lambda k, default=True: k != "abac_engine",
    ), patch(
        "aird.handlers.file_op_handlers.finalize_upload_to_disk",
        return_value=(True, 200, "Upload successful"),
    ) as finalize, patch.object(handler, "write"), patch.object(handler, "set_status"):
        await handler.post()
    assert finalize.call_args.kwargs["username"] == "ana"
    assert finalize.call_args.kwargs["actor"] == "Ana Alvarez (User)"


@pytest.mark.asyncio
async def test_websocket_upload_reserves_under_the_login(tmp_path):
    handler = make_ws_handler(FileTransferWebSocketHandler)
    handler.write_message = AsyncMock()
    user = authenticate(handler, role="user", username="ana")
    user["display_name"] = "Ana Alvarez"
    data = b"hello"
    with patch(
        "aird.handlers.transfer_ws_handlers.get_user_root", return_value=str(tmp_path)
    ), patch(
        "aird.handlers.transfer_ws_handlers.is_feature_enabled", return_value=True
    ), patch(
        "aird.handlers.transfer_ws_handlers._ws_check_access", return_value=False
    ), patch(
        "aird.handlers.transfer_ws_handlers.finalize_upload_to_disk",
        return_value=(True, 200, "Upload successful"),
    ) as finalize:
        await handler._handle_upload_start({"upload_dir": "", "filename": "a.txt", "total_size": len(data)})
        await handler._handle_upload_binary(data)
        await handler._handle_upload_end()
    assert finalize.call_args.kwargs["username"] == "ana"
    assert finalize.call_args.kwargs["actor"] == "Ana Alvarez (User)"


def test_delete_gives_the_space_back_to_the_login():
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret", "services": _default_services()}
    handler = prepare_handler(DeleteHandler(app, MagicMock()))
    user = authenticate(handler, role="user", username="ana")
    user["display_name"] = "Ana Alvarez"
    handler.get_argument = MagicMock(return_value="test.txt")
    quota = MagicMock()
    with patch(
        "aird.handlers.base_handler.is_feature_enabled",
        side_effect=lambda k, default=True: k != "abac_engine",
    ), patch(
        "aird.handlers.file_op_handlers.is_feature_enabled", return_value=True
    ), patch("os.path.abspath", return_value="/root/test.txt"), patch(
        "aird.handlers.file_op_handlers.is_within_root", return_value=True
    ), patch("os.path.isfile", return_value=True), patch("os.remove"), patch(
        "aird.handlers.file_op_handlers.get_file_size_safe", return_value=7
    ), patch.object(handler, "get_service", return_value=quota), patch.object(handler, "redirect"):
        handler.post()
    quota.update_used_bytes.assert_called_once()
    assert quota.update_used_bytes.call_args.args[1:] == ("ana", -7)
