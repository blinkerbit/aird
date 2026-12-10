"""Extended ranged upload handler tests."""

from __future__ import annotations

import asyncio
import json
import os
from collections import deque
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from aird.db import init_db
from aird.db.ranged_uploads import create_session
from aird.handlers.ranged_upload_handlers import (
    RangedUploadChunkHandler,
    RangedUploadStatusHandler,
)
from tests.handler_helpers import _default_services, authenticate, patch_db_conn, prepare_handler


@pytest.fixture
def db_conn():
    import sqlite3

    conn = sqlite3.connect(":memory:")
    init_db(conn)
    yield conn
    conn.close()


def _make_handler(handler_cls, body: bytes = b"", headers=None):
    app = MagicMock()
    app.settings = {"services": _default_services()}
    req = MagicMock()
    req.body = body
    req.headers = headers or {}
    req.arguments = {}
    req.remote_ip = "127.0.0.1"
    req.connection = MagicMock()
    req.connection.context = MagicMock()
    handler = handler_cls(app, req)
    authenticate(handler, username="alice")
    prepare_handler(handler)
    handler.get_display_username = MagicMock(return_value="alice")
    handler.get_cookie = MagicMock(return_value="xsrf")
    req.headers.setdefault("X-XSRFToken", "xsrf")
    return handler


@pytest.mark.asyncio
async def test_chunk_handler_partial_upload(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "part.bin")
    with open(temp_path, "wb") as fh:
        fh.write(b"\x00" * 100)
    create_session(
        db_conn,
        session_id="up-1",
        username="alice",
        upload_dir="",
        filename="big.bin",
        temp_path=temp_path,
        total_size=100,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"a" * 50,
        headers={"Content-Range": "bytes 0-49/100", "X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch("aird.handlers.ranged_upload_handlers.get_user_root", return_value=temp_dir):
        await handler.put("up-1")
    handler.set_status.assert_called_with(200)
    payload = handler.write.call_args[0][0]
    assert payload["status"] == "chunk_received"


@pytest.mark.asyncio
async def test_chunk_handler_completes_upload(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "full.bin")
    with open(temp_path, "wb") as fh:
        fh.write(b"\x00" * 20)
    create_session(
        db_conn,
        session_id="up-2",
        username="alice",
        upload_dir="",
        filename="done.bin",
        temp_path=temp_path,
        total_size=20,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x" * 20,
        headers={"Content-Range": "bytes 0-19/20", "X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.get_user_root", return_value=temp_dir
    ), patch(
        "aird.handlers.ranged_upload_handlers.finalize_upload_to_disk",
        return_value=(True, 201, "ok"),
    ):
        await handler.put("up-2")
    handler.set_status.assert_called_with(201)
    assert handler.write.call_args[0][0]["status"] == "complete"


@pytest.mark.asyncio
async def test_chunk_handler_errors(db_conn):
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x",
        headers={"X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(handler, "require_feature", return_value=True):
        await handler.put("missing")
    handler.set_status.assert_called_with(404)


@pytest.mark.asyncio
async def test_status_handler(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "stat.bin")
    open(temp_path, "wb").close()
    create_session(
        db_conn,
        session_id="up-3",
        username="alice",
        upload_dir="",
        filename="stat.bin",
        temp_path=temp_path,
        total_size=10,
    )
    handler = _make_handler(RangedUploadStatusHandler)
    with patch_db_conn(db_conn):
        await handler.get("up-3")
    payload = handler.write.call_args[0][0]
    assert payload["upload_id"] == "up-3"
    assert payload["complete"] is False


@pytest.mark.asyncio
async def test_chunk_wrong_user(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "part2.bin")
    open(temp_path, "wb").close()
    create_session(
        db_conn,
        session_id="up-4",
        username="bob",
        upload_dir="",
        filename="x.bin",
        temp_path=temp_path,
        total_size=10,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x" * 5,
        headers={"Content-Range": "bytes 0-4/10", "X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(handler, "require_feature", return_value=True):
        await handler.put("up-4")
    handler.set_status.assert_called_with(403)


@pytest.mark.asyncio
async def test_chunk_bad_range(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "part3.bin")
    open(temp_path, "wb").close()
    create_session(
        db_conn,
        session_id="up-5",
        username="alice",
        upload_dir="",
        filename="x.bin",
        temp_path=temp_path,
        total_size=10,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x",
        headers={"X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(handler, "require_feature", return_value=True):
        await handler.put("up-5")
    handler.set_status.assert_called_with(400)


@pytest.mark.asyncio
async def test_chunk_finalize_failure(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "part4.bin")
    with open(temp_path, "wb") as fh:
        fh.write(b"\x00" * 5)
    create_session(
        db_conn,
        session_id="up-6",
        username="alice",
        upload_dir="",
        filename="fail.bin",
        temp_path=temp_path,
        total_size=5,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x" * 5,
        headers={"Content-Range": "bytes 0-4/5", "X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.get_user_root", return_value=temp_dir
    ), patch(
        "aird.handlers.ranged_upload_handlers.finalize_upload_to_disk",
        return_value=(False, 500, "fail"),
    ):
        await handler.put("up-6")
    handler.set_status.assert_called_with(500)


@pytest.mark.asyncio
async def test_chunk_finish_reserves_under_the_login_and_audits_the_label(db_conn, temp_dir):
    # Sessions and the quota belong to the login; the audit names the label.
    temp_path = os.path.join(temp_dir, "part-login.bin")
    with open(temp_path, "wb") as fh:
        fh.write(b"\x00" * 5)
    create_session(
        db_conn,
        session_id="up-login",
        username="alice",
        upload_dir="",
        filename="mine.bin",
        temp_path=temp_path,
        total_size=5,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x" * 5,
        headers={"Content-Range": "bytes 0-4/5", "X-XSRFToken": "xsrf"},
    )
    handler.get_display_username = MagicMock(return_value="Alice A (User)")
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.get_user_root", return_value=temp_dir
    ), patch(
        "aird.handlers.ranged_upload_handlers.finalize_upload_to_disk",
        return_value=(True, 201, "ok"),
    ) as finalize:
        await handler.put("up-login")
    assert finalize.call_args.kwargs["username"] == "alice"
    assert finalize.call_args.kwargs["actor"] == "Alice A (User)"


@pytest.mark.asyncio
async def test_a_failed_finish_removes_its_temp_file(db_conn, temp_dir):
    # The session is deleted either way, so nothing could clean the file up later.
    temp_path = os.path.join(temp_dir, "part-full.bin")
    with open(temp_path, "wb") as fh:
        fh.write(b"\x00" * 5)
    create_session(
        db_conn,
        session_id="up-full",
        username="alice",
        upload_dir="",
        filename="full.bin",
        temp_path=temp_path,
        total_size=5,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x" * 5,
        headers={"Content-Range": "bytes 0-4/5", "X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.get_user_root", return_value=temp_dir
    ), patch(
        "aird.handlers.ranged_upload_handlers.finalize_upload_to_disk",
        return_value=(False, 413, "Storage quota exceeded"),
    ):
        await handler.put("up-full")
    handler.set_status.assert_called_with(413)
    assert not os.path.exists(temp_path)


def test_chunk_xsrf_required():
    handler = _make_handler(RangedUploadChunkHandler)
    handler.get_cookie = MagicMock(return_value=None)
    with pytest.raises(Exception):
        handler.check_xsrf_cookie()


@pytest.mark.asyncio
async def test_chunk_body_length_mismatch(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "part5.bin")
    open(temp_path, "wb").close()
    create_session(
        db_conn,
        session_id="up-7",
        username="alice",
        upload_dir="",
        filename="x.bin",
        temp_path=temp_path,
        total_size=10,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"short",
        headers={"Content-Range": "bytes 0-9/10", "X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(handler, "require_feature", return_value=True):
        await handler.put("up-7")
    handler.set_status.assert_called_with(400)


@pytest.mark.asyncio
async def test_status_no_db():
    handler = _make_handler(RangedUploadStatusHandler)
    with patch_db_conn(None):
        await handler.get("x")
    handler.set_status.assert_called_with(500)


@pytest.mark.asyncio
async def test_drain_request_buffer_does_not_retry_on_disk_full():
    handler = _make_handler(RangedUploadChunkHandler)
    handler._request_buffer = deque([b"chunk"])
    handler._request_writing = False
    handler._request_write_error = None
    mock_file = AsyncMock()
    mock_file.write = AsyncMock(side_effect=OSError(28, "No space left on device"))
    handler._request_file = mock_file

    await handler._drain_request_buffer()

    assert handler._request_write_error is not None
    assert handler._request_writing is False
    assert getattr(handler, "_request_writer_task", None) is None


@pytest.mark.asyncio
async def test_chunk_put_disk_full_returns_507(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "full-disk.bin")
    open(temp_path, "wb").close()
    create_session(
        db_conn,
        session_id="up-disk",
        username="alice",
        upload_dir="",
        filename="big.bin",
        temp_path=temp_path,
        total_size=10,
    )
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"x" * 10,
        headers={"Content-Range": "bytes 0-9/10", "X-XSRFToken": "xsrf"},
    )
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers._write_range_sync",
        side_effect=OSError(28, "No space left on device"),
    ):
        await handler.put("up-disk")
    handler.set_status.assert_called_with(507)
    assert "disk space" in handler.write.call_args[0][0]["error"].lower()


def test_session_reuses_matching_incomplete(db_conn, tmp_path, monkeypatch):
    import aird.constants as constants
    from aird.handlers.ranged_upload_handlers import RangedUploadSessionHandler

    monkeypatch.setitem(constants.UPLOAD_CONFIG, "allow_all_file_types", 1)
    total = constants.LARGE_FILE_THRESHOLD_BYTES + 1000
    temp = tmp_path / "old.tmp"
    temp.write_bytes(b"")
    create_session(
        db_conn,
        session_id="existing-up",
        username="alice",
        upload_dir="",
        filename="big.bin",
        temp_path=str(temp),
        total_size=total,
    )
    body = json.dumps(
        {"filename": "big.bin", "total_size": total, "upload_dir": ""}
    ).encode()
    handler = _make_handler(RangedUploadSessionHandler, body=body)
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.is_feature_enabled", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.get_user_root", return_value=str(tmp_path)
    ):
        asyncio.run(handler.post())
    handler.set_status.assert_called_with(200)
    payload = handler.write.call_args[0][0]
    assert payload["upload_id"] == "existing-up"
    assert payload.get("resumed") is True


def test_session_reclaims_empty_when_at_cap(db_conn, tmp_path, monkeypatch):
    import aird.constants as constants
    import aird.handlers.ranged_upload_handlers as ruh
    from aird.db.ranged_uploads import count_active_sessions
    from aird.handlers.ranged_upload_handlers import RangedUploadSessionHandler

    monkeypatch.setattr(ruh, "_MAX_ACTIVE_SESSIONS_PER_USER", 2)
    monkeypatch.setitem(constants.UPLOAD_CONFIG, "allow_all_file_types", 1)
    total = constants.LARGE_FILE_THRESHOLD_BYTES + 1000
    for i in range(2):
        p = tmp_path / f"empty-{i}.tmp"
        p.write_bytes(b"")
        create_session(
            db_conn,
            session_id=f"empty-{i}",
            username="alice",
            upload_dir="",
            filename=f"other-{i}.bin",
            temp_path=str(p),
            total_size=total,
        )
    assert count_active_sessions(db_conn, "alice") == 2
    body = json.dumps(
        {"filename": "fresh.bin", "total_size": total, "upload_dir": ""}
    ).encode()
    handler = _make_handler(RangedUploadSessionHandler, body=body)
    with patch_db_conn(db_conn), patch.object(
        handler, "require_feature", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.is_feature_enabled", return_value=True
    ), patch(
        "aird.handlers.ranged_upload_handlers.get_user_root", return_value=str(tmp_path)
    ):
        asyncio.run(handler.post())
    handler.set_status.assert_called_with(201)
    assert count_active_sessions(db_conn, "alice") == 2
    ids = {
        row[0]
        for row in db_conn.execute(
            "SELECT id FROM ranged_upload_sessions WHERE username = ?", ("alice",)
        )
    }
    assert "empty-0" not in ids  # oldest empty session reclaimed
    assert "empty-1" in ids


def _bobs_session(db_conn, temp_dir):
    temp_path = os.path.join(temp_dir, "bob-part.bin")
    with open(temp_path, "wb") as fh:
        fh.write(b"\x00" * 8)
    create_session(
        db_conn,
        session_id="up-bob",
        username="bob",
        upload_dir="",
        filename="bob.bin",
        temp_path=temp_path,
        total_size=8,
    )
    return temp_path


@pytest.mark.asyncio
async def test_a_session_belongs_to_the_login_not_the_display_label(db_conn, temp_dir):
    # Two people can share a display label ("Alice A (User)"); only the login owns a session.
    temp_path = _bobs_session(db_conn, temp_dir)
    handler = _make_handler(
        RangedUploadChunkHandler,
        body=b"EVILEVIL",
        headers={"Content-Range": "bytes 0-7/8", "X-XSRFToken": "xsrf"},
    )
    handler.get_display_username = MagicMock(return_value="bob")  # same label, login alice
    with patch_db_conn(db_conn), patch.object(handler, "require_feature", return_value=True), patch.object(
        handler, "set_status"
    ) as status, patch.object(handler, "write"):
        await handler.put("up-bob")
    status.assert_called_with(403)
    with open(temp_path, "rb") as fh:
        assert fh.read() == b"\x00" * 8


@pytest.mark.asyncio
@pytest.mark.parametrize("signed_in", [True, False])
async def test_a_chunk_put_refuses_keeps_none_of_its_body(db_conn, temp_dir, signed_in):
    # prepare() used to point the body at the session's file before put() checked
    # who was sending it.
    temp_path = _bobs_session(db_conn, temp_dir)
    handler = _make_handler(
        RangedUploadChunkHandler,
        headers={"Content-Range": "bytes 0-7/8", "X-XSRFToken": "xsrf"},
    )
    handler.request.method = "PUT"
    handler.path_args = ["up-bob"]
    if not signed_in:
        handler.get_current_user = MagicMock(return_value=None)
    with patch_db_conn(db_conn), patch(
        "aird.handlers.ranged_upload_handlers.BaseHandler.prepare", return_value=None
    ), patch.object(handler, "sync_upload_config_from_db"), patch(
        "aird.handlers.ranged_upload_handlers._tune_chunk_upload_socket"
    ):
        await handler.prepare()
        handler.data_received(b"EVILEVIL")
        if handler._request_writer_task is not None:
            await handler._request_writer_task
    assert handler._direct_path is None and handler._request_temp_path is None
    with open(temp_path, "rb") as fh:
        assert fh.read() == b"\x00" * 8

