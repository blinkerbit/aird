"""Blinks over HTTP: a fresh Aird database and homes, a few people, chats between some of them, live updates recorded."""

from __future__ import annotations

import io
import json
import os
import shutil
import sqlite3
import tempfile
import uuid
from typing import Any
from unittest import mock

import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags

XSRF = "0123456789abcdef0123456789abcdef"
#: ana chats with ben (accepted); ana asked cleo (not accepted yet); dee and eve share nothing with ana.
PEOPLE = ("ana", "ben", "cleo", "dee", "eve")


def prepare_database(path: str) -> None:
    from aird.db import init_db
    from aird.next.blinks import ensure_schema
    from aird.next.core.settings import ensure_schema as settings_schema

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        ensure_schema(conn)
        settings_schema(conn)
        for name in PEOPLE:
            conn.execute(
                "INSERT INTO users (username, password_hash, role, created_at, active) VALUES (?,?,?,?,1)",
                (name, "-", "user", "2026-01-01T00:00:00+00:00"),
            )
        conn.commit()
    finally:
        conn.close()


def jpeg_bytes(size: tuple[int, int] = (1600, 1200), *, exif: bool = True, color: str = "orange") -> bytes:
    """A JPEG with EXIF (camera make and GPS), as phones write them."""
    from PIL import Image

    picture = Image.new("RGB", size, color)
    out = io.BytesIO()
    if exif:
        data = Image.Exif()
        data[0x010F] = "PhoneMaker"  # Make
        data[0x0110] = "Phone 9"  # Model
        data[0x0112] = 1  # Orientation
        gps = {1: "N", 2: (12.0, 58.0, 0.0), 3: "E", 4: (77.0, 35.0, 0.0)}
        data[0x8825] = gps
        picture.save(out, "JPEG", exif=data.tobytes(), quality=90)
    else:
        picture.save(out, "JPEG", quality=90)
    return out.getvalue()


def png_bytes(size: tuple[int, int] = (64, 64)) -> bytes:
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGBA", size, (10, 20, 30, 128)).save(out, "PNG")
    return out.getvalue()


def mp4_bytes(size: int = 64 * 1024, brand: bytes = b"isom") -> bytes:
    """Bytes that start like an MP4 (an ftyp box), then a counting pattern so ranges can be checked."""
    head = b"\x00\x00\x00\x18ftyp" + brand + b"\x00\x00\x02\x00" + brand + b"mp41"
    body = bytes(i % 251 for i in range(max(0, size - len(head))))
    return head + body


def webm_bytes(size: int = 4096) -> bytes:
    head = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81\x04\x42\xf3\x81\x08\x42\x82\x84webm"
    return head + bytes(size - len(head))


def multipart(fields: dict[str, str], files: dict[str, tuple[str, bytes, str]]) -> tuple[bytes, str]:
    boundary = f"----blinks{uuid.uuid4().hex}"
    out = io.BytesIO()
    for name, value in fields.items():
        out.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n".encode())
        out.write(value.encode("utf-8"))
        out.write(b"\r\n")
    for name, (filename, data, mime) in files.items():
        out.write(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {mime}\r\n\r\n".encode()
        )
        out.write(data)
        out.write(b"\r\n")
    out.write(f"--{boundary}--\r\n".encode())
    return out.getvalue(), f"multipart/form-data; boundary={boundary}"


class _TestAuth:
    """Signed in as the X-Test-User header."""

    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class BlinksHttpTest(tornado.testing.AsyncHTTPTestCase):
    """Base class: ``self.call(path, method, body, user=…)`` and helpers that post blinks."""

    def setUp(self):
        from aird.plugins.chat.mailbox import reset_pool

        self.tmp = tempfile.mkdtemp(prefix="aird-blinks-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        path = os.path.join(self.tmp, "aird.sqlite3")
        self.root = os.path.join(self.tmp, "root")
        os.makedirs(self.root)
        prepare_database(path)
        self.flags_on = {"blinks", "storage_quotas"}
        #: (username, topic, changed, accountId) of every live_state sent.
        self.published: list[tuple[str, str, dict[str, str], str | None]] = []

        def publish(username, topic, changed, *, account_id=None):
            self.published.append((username, topic, dict(changed), account_id))
            return True

        reset_pool()
        self.addCleanup(reset_pool)
        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch.object(constants, "ROOT_DIR", self.root),
            mock.patch.object(constants, "MULTI_USER", True),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.next.live.publish_state", publish),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.chat("ana", "ben")
        self.chat("ana", "cleo", accepted=False)
        super().setUp()

    def get_app(self):
        from aird.next.blinks import routes

        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    # ── Set-up helpers ──────────────────────────────────────────────────

    def chat(self, left: str, right: str, *, accepted: bool = True) -> str:
        """A direct chat *left* started with *right*; *right* accepts it when *accepted*."""
        from aird.plugins.chat import db as chat_db

        left_id = chat_db.resolve_user_id(self.db, left)
        right_id = chat_db.resolve_user_id(self.db, right)
        conv = chat_db.create_dm_conversation(self.db, left_id, right_id)
        if accepted:
            chat_db.respond_to_request(actor=right, conversation_id=conv, action="accept")
        return conv

    def set_quota(self, username: str, quota: int | None, used: int = 0) -> None:
        self.db.execute("UPDATE users SET quota_bytes = ?, used_bytes = ? WHERE username = ?", (quota, used, username))

    def used(self, username: str) -> int:
        return int(self.db.execute("SELECT COALESCE(used_bytes, 0) FROM users WHERE username = ?", (username,)).fetchone()[0])

    def home(self, username: str) -> str:
        return os.path.join(self.root, username)

    def blink_files(self, username: str) -> list[str]:
        folder = os.path.join(self.home(username), ".aird-blinks")
        return sorted(os.listdir(folder)) if os.path.isdir(folder) else []

    # ── Calls ───────────────────────────────────────────────────────────

    def call(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana", headers: dict[str, str] | None = None):
        response = self.raw(path, method, body, user=user, headers=headers)
        data = response.body
        if response.headers.get("Content-Type", "").startswith("application/json"):
            return response.code, (json.loads(data) if data else None)
        return response.code, data

    def raw(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana", headers: dict[str, str] | None = None, content_type: str | None = None):
        sent = {"Accept": "application/json", **(headers or {})}
        if user:
            sent["X-Test-User"] = user
        if method not in ("GET", "HEAD"):
            sent["Cookie"] = f"_xsrf={XSRF}"
            sent["X-XSRFToken"] = XSRF
            if content_type:
                sent["Content-Type"] = content_type
            elif not isinstance(body, bytes):
                body = json.dumps(body if body is not None else {})
                sent["Content-Type"] = "application/json"
        return self.fetch(path, method=method, body=body, headers=sent, follow_redirects=False, raise_error=False)

    def post_text(self, text: str = "Hello", *, user: str = "ana", expect: int = 200, **extra: Any) -> Any:
        code, data = self.call("/api/next/blinks/text", "POST", {"text": text, **extra}, user=user)
        assert code == expect, (code, data)
        return data["blink"] if code == 200 else data

    def post_media(
        self,
        kind: str,
        data: bytes,
        *,
        user: str = "ana",
        filename: str = "clip.mp4",
        mime: str = "application/octet-stream",
        poster: bytes | None = None,
        duration: str | None = None,
        caption: str | None = None,
        audience: Any = None,
        expect: int = 200,
    ) -> Any:
        fields = {"kind": kind}
        if duration is not None:
            fields["duration"] = duration
        if caption is not None:
            fields["caption"] = caption
        if audience is not None:
            fields["audience"] = json.dumps(audience)
        files = {"file": (filename, data, mime)}
        if poster is not None:
            files["poster"] = ("poster.jpg", poster, "image/jpeg")
        body, content_type = multipart(fields, files)
        response = self.raw("/api/next/blinks/media", "POST", body, user=user, content_type=content_type)
        reply = json.loads(response.body) if response.body else None
        assert response.code == expect, (response.code, reply)
        return reply["blink"] if response.code == 200 else reply

    def post_video(self, data: bytes | None = None, **extra: Any) -> Any:
        extra.setdefault("poster", jpeg_bytes((640, 360), exif=False))
        extra.setdefault("duration", "12.5")
        return self.post_media("video", data if data is not None else mp4_bytes(), **extra)

    def rings(self, user: str = "ana") -> dict[str, Any]:
        code, data = self.call("/api/next/blinks/rings", user=user)
        assert code == 200, (code, data)
        return data

    def ring_names(self, user: str = "ana") -> list[str]:
        return [r["username"] for r in self.rings(user)["rings"]]

    def blinks_of(self, poster: str, user: str = "ana") -> list[dict[str, Any]]:
        code, data = self.call(f"/api/next/blinks/list?by={poster}", user=user)
        assert code == 200, (code, data)
        return data["blinks"]

    def view(self, blink_id: str, user: str, expect: int = 200) -> Any:
        code, data = self.call("/api/next/blinks/view", "POST", {"id": blink_id}, user=user)
        assert code == expect, (code, data)
        return data

    def told(self) -> set[str]:
        """Who got a blinks live frame since the last call (then forgets them)."""
        names = {name for name, topic, changed, account in self.published if topic == "blinks" and "Blink" in changed and account == "me"}
        self.published.clear()
        return names
