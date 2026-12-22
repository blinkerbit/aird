"""Small pictures of photos for the Files grid: ``GET /api/file-thumbs``.

``?path=<browse path>&size=<px>&v=<mtime>`` answers a WebP no bigger than
``size`` on its longer side (sizes are rounded up to one of :data:`SIZES`).
It reads the file through the same checks as ``/files/<path>?mode=raw``: the
person's own tree, their mounts and paths shared with them by tag
(``resolve_handler_rel``), then ABAC ``file.read``. Pictures are turned the
way the camera held them (EXIF orientation); camera RAW files use the JPEG
preview inside them, as the viewer does.

Signed-in people only, and on whether or not the new web app is: like the
rest of the Files JSON, it is not behind the new-app switch.

The browser keeps each answer for a year: ``v`` (the file's modified time)
changes the URL when the file changes. Nothing is stored on the server.
Answers ``415 bad_request`` for what it can't draw (SVG is never drawn on the server;
HEIC needs a plugin this server lacks), so the page shows the file's icon.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import os
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from aird.constants.media import IMAGE_RAW_EXTENSIONS
from aird.core.user_storage import VAULT_REFUSED, is_vault_rel, vault_refused_body
from aird.next.core.http import ApiError, NextJsonHandler

#: Thumbnail sizes (longest side, px). The grid asks for 256, rows for 64.
SIZES = (64, 128, 256, 512)
#: Bigger files get an icon: reading them would cost more than a thumbnail is worth.
MAX_SOURCE_BYTES = 64 * 1024 * 1024
#: Pictures with more pixels than this are refused (Pillow's own guard is 89 M).
MAX_PIXELS = 60_000_000
#: Formats Pillow draws here. HEIC/HEIF would need pillow-heif.
RASTER_EXTENSIONS = frozenset({".jpg", ".jpeg", ".jpe", ".jfif", ".png", ".gif", ".bmp", ".webp", ".tif", ".tiff", ".ico", ".avif"})
#: A year: the URL changes when the file does.
CACHE_SECONDS = 365 * 24 * 3600

# Decoding is CPU work; two at a time per worker keeps a folder of photos from
# crowding out everything else on a shared server.
_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="aird-thumbs")


class NotAPicture(Exception):
    """The file is not something this server can draw."""


def thumb_size(asked: str | None) -> int:
    """The smallest of :data:`SIZES` at least ``asked`` (the largest when more is asked)."""
    try:
        wanted = int(asked or "")
    except ValueError:
        raise ApiError(400, "bad_request", "size") from None
    if wanted < 1:
        raise ApiError(400, "bad_request", "size")
    return next((size for size in SIZES if size >= wanted), SIZES[-1])


def _source(abspath: str) -> Any:
    """What Pillow should open: the file, or the JPEG inside a camera RAW file."""
    extension = os.path.splitext(abspath)[1].lower()
    if extension in IMAGE_RAW_EXTENSIONS:
        from aird.core.image_preview import embedded_jpeg_preview

        data = embedded_jpeg_preview(abspath)
        if not data:
            raise NotAPicture("no preview inside")
        return io.BytesIO(data)
    if extension in RASTER_EXTENSIONS:
        return abspath
    raise NotAPicture(extension or "no extension")


def make_thumb(abspath: str, size: int) -> bytes:
    """A WebP of the picture at ``abspath``, at most ``size`` px on its longer side.

    Raises :class:`NotAPicture` for anything it can't draw.
    """
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        with Image.open(_source(abspath)) as opened:
            if opened.width * opened.height > MAX_PIXELS:
                raise NotAPicture("too many pixels")
            # JPEGs decode straight at a fraction of their size: much less work.
            opened.draft("RGB", (size * 2, size * 2))
            image = ImageOps.exif_transpose(opened) or opened
            image.thumbnail((size, size), Image.Resampling.LANCZOS, reducing_gap=2.0)
            if image.mode not in ("RGB", "RGBA"):
                image = image.convert("RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB")
            out = io.BytesIO()
            image.save(out, "WEBP", quality=78, method=4)
            return out.getvalue()
    except NotAPicture:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError, SyntaxError) as error:
        raise NotAPicture(str(error)) from None
    except Exception as error:  # a damaged file can trip anything in a decoder
        raise NotAPicture(f"{type(error).__name__}: {error}") from None


class FileThumbHandler(NextJsonHandler):
    async def get(self) -> None:
        from aird.core.security import is_within_root
        from aird.handlers.base_handler import resolve_handler_rel

        rel = (self.get_query_argument("path", "") or "").strip("/")
        size = thumb_size(self.get_query_argument("size", "256"))
        if not rel:
            raise ApiError(400, "bad_request", "path")
        if is_vault_rel(rel):
            # Encrypted storage keeps its own thumbnails, made and encrypted in the browser.
            raise ApiError(403, VAULT_REFUSED, vault_refused_body(VAULT_REFUSED)["detail"], extra={"feature": "thumbs"})
        abspath, confine = resolve_handler_rel(self, rel)
        if not abspath or not confine or not is_within_root(abspath, confine):
            raise ApiError(403, "forbidden")
        try:
            stat = os.stat(abspath)
        except OSError:
            raise ApiError(404, "not_found") from None
        if not os.path.isfile(abspath):
            raise ApiError(404, "not_found")
        decision = self.check_access("file.read", resource_path=rel, resource_size=stat.st_size)
        if decision is not None and decision.is_deny:
            raise ApiError(403, "forbidden")
        if stat.st_size > MAX_SOURCE_BYTES:
            raise ApiError(415, "bad_request", "too_big")

        tag = hashlib.sha256(f"{abspath}\0{stat.st_mtime_ns}\0{stat.st_size}\0{size}".encode()).hexdigest()[:24]
        etag = f'"{tag}"'
        if etag in (self.request.headers.get("If-None-Match") or ""):
            self._cache_headers(etag)
            self.set_status(304)
            self.finish()
            return
        try:
            data = await asyncio.get_running_loop().run_in_executor(_pool, make_thumb, abspath, size)
        except NotAPicture:
            raise ApiError(415, "bad_request", "unsupported") from None
        self._cache_headers(etag)
        self.set_header("Content-Type", "image/webp")
        self.finish(data)

    def _cache_headers(self, etag: str) -> None:
        self.set_header("Cache-Control", f"private, max-age={CACHE_SECONDS}, immutable")
        self.set_header("ETag", etag)
        self.set_header("X-Content-Type-Options", "nosniff")


def routes() -> list[Any]:
    return [(r"/api/file-thumbs", FileThumbHandler)]
