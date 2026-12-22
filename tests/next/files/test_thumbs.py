"""GET /api/file-thumbs: small WebP pictures of photos for the Files grid."""

from __future__ import annotations

import io
import os
import struct
from types import SimpleNamespace
from unittest import mock

import pytest
import tornado.testing
import tornado.web
from PIL import Image

from aird.next import flags
from aird.next.core.http import ApiError
from aird.next.files import routes as files_routes
from aird.next.files import thumbs
from aird.next.files.thumbs import FileThumbHandler, NotAPicture, make_thumb, thumb_size


def _photo(path, size=(1200, 800), color=(200, 30, 30), **save):
    Image.new("RGB", size, color).save(path, **save)
    return str(path)


def _webp_size(data: bytes) -> tuple[int, int]:
    with Image.open(io.BytesIO(data)) as image:
        assert image.format == "WEBP"
        return image.size


def test_the_package_adds_the_route():
    assert [pattern for pattern, _ in files_routes()] == [
        r"/api/file-thumbs",
        r"/api/next/files/find",
        r"/api/next/files/stat",
        r"/api/next/files/relink",
    ]


@pytest.mark.parametrize(("asked", "size"), [("1", 64), ("64", 64), ("65", 128), ("256", 256), ("300", 512), ("9999", 512)])
def test_sizes_round_up_to_a_few_kept_ones(asked, size):
    assert thumb_size(asked) == size


@pytest.mark.parametrize("asked", ["", "x", "0", "-5"])
def test_a_size_must_be_a_positive_number(asked):
    with pytest.raises(ApiError) as caught:
        thumb_size(asked)
    assert caught.value.status_code == 400


def test_a_photo_shrinks_to_the_size_keeping_its_shape(tmp_path):
    data = make_thumb(_photo(tmp_path / "a.jpg"), 256)
    assert _webp_size(data) == (256, 171)
    assert len(data) < 20_000


def test_small_pictures_are_not_enlarged(tmp_path):
    assert _webp_size(make_thumb(_photo(tmp_path / "s.png", size=(40, 30)), 256)) == (40, 30)


def test_a_photo_is_turned_the_way_the_camera_was_held(tmp_path):
    exif = Image.Exif()
    exif[0x0112] = 6  # rotated 90° clockwise
    path = _photo(tmp_path / "r.jpg", size=(1200, 800), exif=exif)
    assert _webp_size(make_thumb(path, 256)) == (171, 256)


def test_transparency_is_kept(tmp_path):
    path = tmp_path / "t.png"
    Image.new("RGBA", (300, 300), (0, 0, 0, 0)).save(path)
    with Image.open(io.BytesIO(make_thumb(str(path), 64))) as image:
        assert image.mode == "RGBA"
        assert image.getpixel((10, 10))[3] == 0


def test_camera_raw_uses_the_jpeg_inside(tmp_path):
    preview = io.BytesIO()
    Image.new("RGB", (640, 480), (10, 120, 40)).save(preview, "JPEG", quality=95)
    raw = tmp_path / "shot.dng"
    raw.write_bytes(b"II*\x00" + b"\x00" * 200 + preview.getvalue() + b"\x00" * 64)
    assert len(preview.getvalue()) >= 4096
    assert _webp_size(make_thumb(str(raw), 128)) == (128, 96)


@pytest.mark.parametrize(
    ("name", "body"),
    [
        ("drawing.svg", b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
        ("notes.txt", b"hello"),
        ("broken.jpg", b"\xff\xd8\xff\xe0 not really a jpeg"),
        ("empty.dng", b"II*\x00" + b"\x00" * 10),
        ("photo.heic", b"\x00\x00\x00\x18ftypheic"),
    ],
)
def test_what_it_cannot_draw_is_refused(tmp_path, name, body):
    path = tmp_path / name
    path.write_bytes(body)
    with pytest.raises(NotAPicture):
        make_thumb(str(path), 64)


def test_pictures_with_too_many_pixels_are_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(thumbs, "MAX_PIXELS", 1000)
    with pytest.raises(NotAPicture):
        make_thumb(_photo(tmp_path / "big.png", size=(100, 100)), 64)


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user"} if name else None


class _Thumbs(_TestAuth, FileThumbHandler):
    deny = False

    def check_access(self, action, resource_path=None, **_):
        self.application.settings["checked"].append((action, resource_path))
        return SimpleNamespace(is_deny=True, reason="no") if type(self).deny else None


class ThumbHandlerTest(tornado.testing.AsyncHTTPTestCase):
    def get_app(self):
        return tornado.web.Application([(r"/api/file-thumbs", _Thumbs)], cookie_secret="test-secret", checked=[])

    def setUp(self):
        super().setUp()
        self.root = self.enterContext(__import__("tempfile").TemporaryDirectory())
        _Thumbs.deny = False
        self.flags_on: set[str] = set()
        for patcher in (
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.handlers.base_handler.resolve_handler_rel", self._resolve),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        os.makedirs(os.path.join(self.root, "Photos"))
        _photo(os.path.join(self.root, "Photos", "beach.jpg"))
        with open(os.path.join(self.root, "notes.txt"), "w") as fh:
            fh.write("hi")

    def _resolve(self, _handler, rel):
        if rel.startswith("outside"):
            return "/etc/passwd", self.root
        return os.path.join(self.root, rel), self.root

    def get(self, query, user="ana", headers=None):
        all_headers = {**({"X-Test-User": user} if user else {}), **(headers or {})}
        return self.fetch(f"/api/file-thumbs?{query}", headers=all_headers, raise_error=False)

    def test_answers_a_webp_kept_for_a_year(self):
        response = self.get("path=Photos/beach.jpg&size=256&v=1")
        assert response.code == 200
        assert response.headers["Content-Type"] == "image/webp"
        assert "immutable" in response.headers["Cache-Control"] and "private" in response.headers["Cache-Control"]
        assert _webp_size(response.body) == (256, 171)
        assert self._app.settings["checked"] == [("file.read", "Photos/beach.jpg")]

    def test_asks_again_get_not_modified_without_drawing(self):
        first = self.get("path=Photos/beach.jpg&size=64")
        with mock.patch.object(thumbs, "make_thumb", side_effect=AssertionError("drew again")):
            again = self.get("path=Photos/beach.jpg&size=64", headers={"If-None-Match": first.headers["ETag"]})
        assert again.code == 304

    def test_is_not_behind_the_new_app_switch(self):
        self.flags_on.clear()
        assert self.get("path=Photos/beach.jpg").code == 200

    def test_a_decoder_failure_of_any_kind_gets_415(self):
        with mock.patch("PIL.ImageOps.exif_transpose", side_effect=struct.error("bad EXIF")):
            assert self.get("path=Photos/beach.jpg").code == 415

    def test_signed_out_is_refused(self):
        assert self.get("path=Photos/beach.jpg", user=None).code == 401

    def test_paths_outside_the_person_s_files_are_refused(self):
        assert self.get("path=outside/x.jpg").code == 403

    def test_access_rules_apply(self):
        _Thumbs.deny = True
        assert self.get("path=Photos/beach.jpg").code == 403

    def test_missing_files_folders_and_no_path(self):
        assert self.get("path=Photos/gone.jpg").code == 404
        assert self.get("path=Photos").code == 404
        assert self.get("path=").code == 400

    def test_what_it_cannot_draw_gets_415(self):
        assert self.get("path=notes.txt").code == 415

    def test_too_big_files_get_415_before_reading(self):
        with mock.patch.object(thumbs, "MAX_SOURCE_BYTES", 10), mock.patch.object(thumbs, "make_thumb", side_effect=AssertionError("read it")):
            assert self.get("path=Photos/beach.jpg").code == 415
