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
        "aird.handlers.file_op_handlers.resolve_handler_rel", return_value=("/root/test.txt", "/root")
    ), patch(
        "aird.handlers.file_op_handlers.is_within_root", return_value=True
    ), patch("os.path.isfile", return_value=True), patch("os.remove"), patch(
        "aird.handlers.file_op_handlers.get_file_size_safe", return_value=7
    ), patch.object(handler, "get_service", return_value=quota), patch.object(handler, "redirect"):
        handler.post()
    quota.update_used_bytes.assert_called_once()
    assert quota.update_used_bytes.call_args.args[1:] == ("ana", -7)


def _flags_on(name, default=False):
    return True


def _services(conn):
    quota = QuotaService()
    audit = MagicMock()
    return lambda name: quota if name == "quota_service" else audit


def _tree(tmp_path):
    folder = tmp_path / "trip"
    (folder / "day1").mkdir(parents=True)
    (folder / "a.jpg").write_bytes(b"123")
    (folder / "day1" / "b.jpg").write_bytes(b"4567")
    return folder


def test_bulk_delete_of_a_folder_gives_its_space_back(conn, tmp_path):
    from aird.handlers.file_op_handlers import _bulk_delete_one

    conn.execute("UPDATE users SET used_bytes = 20 WHERE username = 'ana'")
    folder = _tree(tmp_path)
    with patch("aird.handlers.file_op_handlers.is_feature_enabled", side_effect=_flags_on):
        error = _bulk_delete_one(str(folder), "trip", conn, lambda: "ana", "127.0.0.1", _services(conn), str(tmp_path))
    assert error is None and not folder.exists()
    assert used(conn) == 13


def test_bulk_delete_of_a_file_gives_its_space_back(conn, tmp_path):
    from aird.handlers.file_op_handlers import _bulk_delete_one

    conn.execute("UPDATE users SET used_bytes = 20 WHERE username = 'ana'")
    photo = _tree(tmp_path) / "a.jpg"
    with patch("aird.handlers.file_op_handlers.is_feature_enabled", side_effect=_flags_on):
        assert _bulk_delete_one(str(photo), "trip/a.jpg", conn, lambda: "ana", "127.0.0.1", _services(conn), str(tmp_path)) is None
    assert used(conn) == 17


def test_deleting_a_folder_gives_its_space_back_to_the_login(conn, tmp_path):
    conn.execute("UPDATE users SET used_bytes = 20 WHERE username = 'ana'")
    folder = _tree(tmp_path)
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret", "services": _default_services(), "db_conn": conn}
    handler = prepare_handler(DeleteHandler(app, MagicMock()))
    user = authenticate(handler, role="user", username="ana")
    user["display_name"] = "Ana Alvarez"
    handler.get_argument = MagicMock(side_effect=lambda name, default=None: "1" if name == "recursive" else default)
    handler.require_feature = MagicMock(return_value=True)
    handler.audit = MagicMock()
    quota = QuotaService()
    with patch("aird.handlers.file_op_handlers.is_feature_enabled", side_effect=_flags_on), patch(
        "aird.handlers.file_op_handlers.get_user_root", return_value=str(tmp_path)
    ), patch.object(handler, "get_service", return_value=quota):
        assert handler._delete_directory(str(folder)) is True
    assert not folder.exists()
    assert used(conn) == 13


def test_with_quotas_off_a_delete_still_gives_the_space_back(conn, tmp_path):
    """Usage is counted whether or not quotas are on, so deletes are credited too."""
    from aird.handlers.file_op_handlers import _bulk_delete_one

    conn.execute("UPDATE users SET used_bytes = 20 WHERE username = 'ana'")
    folder = _tree(tmp_path)
    with patch(
        "aird.handlers.file_op_handlers.is_feature_enabled",
        side_effect=lambda name, default=False: name != "storage_quotas",
    ):
        assert _bulk_delete_one(str(folder), "trip", conn, lambda: "ana", "127.0.0.1", _services(conn), str(tmp_path)) is None
    assert used(conn) == 13


def test_with_quotas_off_an_upload_is_counted_but_never_refused(conn):
    from aird.db.quota import reserve_user_bytes

    conn.execute("UPDATE users SET used_bytes = 0, quota_bytes = 10 WHERE username = 'ana'")
    assert reserve_user_bytes(conn, "ana", 50, enforce=False) is True
    assert used(conn) == 50
    assert reserve_user_bytes(conn, "ana", 1) is False
