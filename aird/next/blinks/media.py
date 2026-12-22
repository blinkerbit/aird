"""Blink files: where they live, and checking what was uploaded.

* **Photo:** up to 15 MB as uploaded (JPEG, PNG, WebP, GIF or HEIF where Pillow
  reads it). It is re-encoded to WebP, at most 1080 px on the long side, turned
  upright from its EXIF orientation, and saved without EXIF or XMP. Only the
  WebP is kept.
* **Video:** up to 60 MB, kept as uploaded. Its type is read from the first
  bytes (MP4 or MOV ``ftyp``/QuickTime atoms, WebM's EBML header with doctype
  ``webm``), never from the file name or the browser's word. The browser sends
  the length and a poster frame (JPEG or WebP); the server has no ffmpeg, so it
  checks only that the length is at most 61 seconds.
* **Poster frame:** up to 2 MB, re-encoded like a photo.

Files go in the poster's home under ``.aird-blinks/`` (one folder per person in
single-user mode, where everyone shares one home).

**End-to-end blinks** (the ``e2ee`` flag, :mod:`aird.next.blinks.e2ee`): the
device cleans the photo (upright, no location, at most 1080 px) and makes the
poster frame, then encrypts both (docs/e2ee-format.md §7.1). The server can't
read them, so there is no Pillow here: :func:`store_sealed` only checks the
file's header and size and keeps the bytes as ``<stem>.e2e``.
"""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass

MB = 1024 * 1024
PHOTO_MAX_BYTES = 15 * MB
VIDEO_MAX_BYTES = 60 * MB
THUMB_MAX_BYTES = 2 * MB
#: Longest side of a stored photo or poster frame.
LONG_SIDE = 1080
#: Bigger pictures are refused before decoding (decompression bombs).
MAX_PIXELS = 60_000_000
#: The browser says how long a video is; a little over 60 s allows for rounding.
VIDEO_MAX_SECONDS = 61.0
FOLDER = ".aird-blinks"
PHOTO_TYPE = "image/webp"
VIDEO_TYPES = ("video/mp4", "video/webm", "video/quicktime")
_EXT = {"image/webp": ".webp", "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov"}
_PHOTO_FORMATS = frozenset({"JPEG", "MPO", "PNG", "WEBP", "GIF", "HEIF", "AVIF"})
_THUMB_FORMATS = frozenset({"JPEG", "WEBP"})
_AUDIO_BRANDS = frozenset({b"M4A ", b"M4B ", b"M4P "})
_QUICKTIME_ATOMS = frozenset({b"moov", b"mdat", b"wide", b"free", b"skip", b"pnot"})


#: docs/e2ee-format.md §7.1: magic, then the segment size (uint32 big-endian).
SEALED_MAGIC = b"AIRDE2E\x01"
SEALED_HEADER = 96
SEALED_TAG = 16
#: What the device may send, encrypted: a cleaned photo, a video, a poster frame.
SEALED_MAX = {"photo": PHOTO_MAX_BYTES, "video": VIDEO_MAX_BYTES + 64 * 1024, "poster": THUMB_MAX_BYTES}
#: The plain types an end-to-end blink's files may say they are (the viewer decrypts to these).
SEALED_TYPES = {"photo": ("image/webp", "image/jpeg"), "video": VIDEO_TYPES, "poster": ("image/webp", "image/jpeg")}


class MediaError(ValueError):
    """An upload the server won't keep. ``code`` is the API error, ``field`` what it is about."""

    def __init__(self, code: str, field_name: str) -> None:
        super().__init__(f"{code}: {field_name}")
        self.code = code
        self.field = field_name


@dataclass(frozen=True)
class Stored:
    """A file written under the poster's home: its path from the home, size, type and picture size."""

    rel: str
    size: int
    content_type: str
    width: int = 0
    height: int = 0


def _home(username: str) -> str:
    from aird.core.user_storage import ensure_user_home_layout, user_home_for_username

    home = user_home_for_username(username)
    # Lay out the home first: a brand-new home moves loose entries into data/.
    ensure_user_home_layout(home)
    return home


def folder_rel(username: str) -> str:
    """The poster's folder, relative to their home."""
    import aird.constants as constants
    from aird.core.security import sanitize_username_for_folder

    if constants.MULTI_USER:
        return FOLDER
    return f"{FOLDER}/{sanitize_username_for_folder(username) or 'user'}"


def abs_path(username: str, rel: str) -> str:
    """Where a stored file is; ValueError for anything outside the poster's blinks folder."""
    clean = (rel or "").replace("\\", "/").lstrip("/")
    parts = clean.split("/")
    if not clean or ".." in parts or parts[0] != FOLDER:
        raise ValueError("not a blinks path")
    home = os.path.realpath(_home(username))
    path = os.path.realpath(os.path.join(home, *parts))
    if not path.startswith(home + os.sep):
        raise ValueError("path escapes the home")
    return path


def new_rel(username: str, stem: str, content_type: str) -> str:
    return f"{folder_rel(username)}/{stem}{_EXT[content_type]}"


def _prepare(username: str, rel: str) -> str:
    path = abs_path(username, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path


def remove(username: str, rel: str) -> int:
    """Delete a stored file; returns the bytes freed (0 when it was already gone)."""
    if not rel:
        return 0
    try:
        path = abs_path(username, rel)
    except ValueError:
        return 0
    try:
        size = os.path.getsize(path)
        os.remove(path)
        return size
    except FileNotFoundError:
        return 0


def _picture(src_path: str, dest_path: str, formats: frozenset[str], field_name: str) -> tuple[int, int]:
    """Re-encode a picture to WebP at most LONG_SIDE on its long side, upright, without metadata."""
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        with Image.open(src_path) as opened:
            if (opened.format or "").upper() not in formats:
                raise MediaError("bad_type", field_name)
            width, height = opened.size
            if width <= 0 or height <= 0 or width * height > MAX_PIXELS:
                raise MediaError("too_large", field_name)
            if opened.format == "JPEG":
                opened.draft("RGB", (LONG_SIDE * 2, LONG_SIDE * 2))
            opened.seek(0)
            picture = ImageOps.exif_transpose(opened)
            alpha = picture.mode in ("RGBA", "LA", "PA") or (picture.mode == "P" and "transparency" in picture.info)
            picture = picture.convert("RGBA" if alpha else "RGB")
            picture.thumbnail((LONG_SIDE, LONG_SIDE), Image.Resampling.LANCZOS)
            tmp = f"{dest_path}.{secrets.token_hex(4)}.part"
            try:
                # No exif or xmp passed: the WebP carries none.
                picture.save(tmp, "WEBP", quality=82, method=4)
                os.replace(tmp, dest_path)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
            return picture.size
    except MediaError:
        raise
    except Image.DecompressionBombError:
        raise MediaError("too_large", field_name) from None
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
        raise MediaError("bad_type", field_name) from None


def store_photo(username: str, src_path: str, stem: str) -> Stored:
    size = os.path.getsize(src_path)
    if size <= 0:
        raise MediaError("bad_type", "file")
    if size > PHOTO_MAX_BYTES:
        raise MediaError("too_large", "file")
    rel = new_rel(username, stem, PHOTO_TYPE)
    dest = _prepare(username, rel)
    width, height = _picture(src_path, dest, _PHOTO_FORMATS, "file")
    return Stored(rel=rel, size=os.path.getsize(dest), content_type=PHOTO_TYPE, width=width, height=height)


def store_thumb(username: str, src_path: str, stem: str) -> Stored:
    size = os.path.getsize(src_path)
    if size <= 0:
        raise MediaError("bad_type", "poster")
    if size > THUMB_MAX_BYTES:
        raise MediaError("too_large", "poster")
    rel = new_rel(username, f"{stem}-poster", PHOTO_TYPE)
    dest = _prepare(username, rel)
    width, height = _picture(src_path, dest, _THUMB_FORMATS, "poster")
    return Stored(rel=rel, size=os.path.getsize(dest), content_type=PHOTO_TYPE, width=width, height=height)


def video_type(head: bytes) -> str | None:
    """The video type the first bytes of a file show, or None when it isn't MP4, MOV or WebM."""
    if len(head) >= 12 and head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in _AUDIO_BRANDS:
            return None
        return "video/quicktime" if brand == b"qt  " else "video/mp4"
    if len(head) >= 8 and head[4:8] in _QUICKTIME_ATOMS:
        return "video/quicktime"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        # EBML: a WebM names its doctype near the start; plain Matroska is refused.
        return "video/webm" if b"webm" in head[:256] else None
    return None


def store_video(username: str, src_path: str, stem: str, duration_s: float) -> Stored:
    size = os.path.getsize(src_path)
    if size <= 0:
        raise MediaError("bad_type", "file")
    if size > VIDEO_MAX_BYTES:
        raise MediaError("too_large", "file")
    if not (0 < duration_s <= VIDEO_MAX_SECONDS):
        raise MediaError("too_long", "duration")
    with open(src_path, "rb") as handle:
        head = handle.read(256)
    content_type = video_type(head)
    if content_type is None:
        raise MediaError("bad_type", "file")
    rel = new_rel(username, stem, content_type)
    dest = _prepare(username, rel)
    tmp = f"{dest}.{secrets.token_hex(4)}.part"
    try:
        # Same disk as the spooled upload, usually: a copy keeps the temp file the handler owns.
        import shutil

        shutil.copyfile(src_path, tmp)
        os.replace(tmp, dest)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return Stored(rel=rel, size=os.path.getsize(dest), content_type=content_type)


def sealed_header_ok(head: bytes, size: int) -> bool:
    """Whether *head* starts an encrypted file (format §7.1) of *size* bytes."""
    if len(head) < 12 or head[:8] != SEALED_MAGIC:
        return False
    segment = int.from_bytes(head[8:12], "big")
    if not 1024 <= segment <= 1 << 24 or size < SEALED_HEADER + SEALED_TAG:
        return False
    whole = segment + SEALED_TAG
    count = -(-(size - SEALED_HEADER) // whole)
    return size - SEALED_HEADER - SEALED_TAG * count >= 0


def store_sealed(username: str, src_path: str, stem: str, part: str) -> Stored:
    """Keep an encrypted file as sent (``part``: photo, video or poster): header and size checked, nothing decoded."""
    field_name = "poster" if part == "poster" else "file"
    size = os.path.getsize(src_path)
    if size <= 0:
        raise MediaError("bad_type", field_name)
    if size > SEALED_MAX[part]:
        raise MediaError("too_large", field_name)
    with open(src_path, "rb") as handle:
        head = handle.read(16)
    if not sealed_header_ok(head, size):
        raise MediaError("bad_type", field_name)
    rel = f"{folder_rel(username)}/{stem}{'-poster' if part == 'poster' else ''}.e2e"
    dest = _prepare(username, rel)
    tmp = f"{dest}.{secrets.token_hex(4)}.part"
    try:
        import shutil

        shutil.copyfile(src_path, tmp)
        os.replace(tmp, dest)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return Stored(rel=rel, size=os.path.getsize(dest), content_type="application/octet-stream")
