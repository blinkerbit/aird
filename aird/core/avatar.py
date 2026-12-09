"""Profile photos: one JPEG per user, size-capped, or initials drawn here."""

from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import struct
from html import escape
from pathlib import Path

logger = logging.getLogger(__name__)

MAX_UPLOAD = 10 * 1024 * 1024
MAX_EDGE = 12000
OUT_EDGE = 512
MAX_SAVED = 512 * 1024

JPEG_SOI = b"\xff\xd8"
PNG_SIG = b"\x89PNG\r\n\x1a\n"
WEBP_RIFF = b"RIFF"


def avatar_dir(root: str | Path) -> Path:
    path = Path(root) / ".aird_data" / "avatars"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _safe_name(username: str) -> str:
    return (username or "").strip().lower().replace("/", "_")


def avatar_path(root: str | Path, username: str) -> Path:
    return avatar_dir(root) / f"{_safe_name(username)}.jpg"


def generated_avatar_path(root: str | Path, username: str) -> Path:
    return avatar_dir(root) / f"{_safe_name(username)}.svg"


# Neutral colours for initials. None stands for a gender, and white text is
# easy to read on each. People can pick one on their profile.
AVATAR_COLORS = (
    "#1d4ed8",
    "#0f766e",
    "#15803d",
    "#b45309",
    "#b91c1c",
    "#7e22ce",
    "#334155",
    "#4338ca",
    "#0e7490",
    "#c2410c",
)
INITIALS_MARK = b'data-aird="initials"'
COLOR_PREFS_KEY = "avatar_colors"


def initials_for(name: str) -> str:
    """One or two letters: "Ada Lovelace" is AL, "sankeerth" is S, "prp_test" is PT."""
    parts = [part for part in re.split(r"[\s._-]+", (name or "").strip()) if part]
    letters = []
    for part in parts:
        first = next((ch for ch in part if ch.isalnum()), "")
        if first:
            letters.append(first)
        if len(letters) == 2:
            break
    return "".join(letters).upper() or "?"


def default_color_index(username: str) -> int:
    digest = hashlib.sha256((username or "").strip().lower().encode("utf-8")).digest()
    return digest[0] % len(AVATAR_COLORS)


def color_index(conn, username: str) -> int:
    """The colour this person picked, or one that stays the same for their name."""
    if conn is not None and username:
        try:
            from aird.db.config import load_json_server_config

            picked = load_json_server_config(conn, COLOR_PREFS_KEY).get(_safe_name(username))
            if isinstance(picked, int) and 0 <= picked < len(AVATAR_COLORS):
                return picked
        except Exception:
            logger.debug("avatar colour lookup failed", exc_info=True)
    return default_color_index(username)


def set_color_index(conn, username: str, index: int) -> bool:
    if conn is None or not username or not (0 <= int(index) < len(AVATAR_COLORS)):
        return False
    from aird.db.config import load_json_server_config, save_json_server_config

    prefs = load_json_server_config(conn, COLOR_PREFS_KEY)
    prefs[_safe_name(username)] = int(index)
    save_json_server_config(conn, COLOR_PREFS_KEY, prefs)
    return True


def initials_svg(name: str, color: str) -> bytes:
    letters = initials_for(name)
    size = 56 if len(letters) == 1 else 48
    fill = color if re.fullmatch(r"#[0-9a-fA-F]{6}", color or "") else AVATAR_COLORS[0]
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" '
        f'height="128" data-aird="initials" role="img" aria-label="{escape(letters)}">'
        f'<rect width="128" height="128" fill="{fill}"/>'
        '<text x="64" y="64" dy=".35em" text-anchor="middle" fill="#ffffff" '
        "font-family=\"system-ui,-apple-system,'Segoe UI',Roboto,'Noto Sans',sans-serif\" "
        f'font-size="{size}" font-weight="600">{escape(letters)}</text></svg>'
    ).encode("utf-8")


def is_initials_avatar(path: Path) -> bool:
    try:
        with open(path, "rb") as handle:
            return INITIALS_MARK in handle.read(400)
    except OSError:
        return False


def write_initials_avatar(root: str | Path, username: str, *, name: str = "", color: str = "") -> Path:
    path = generated_avatar_path(root, username)
    data = initials_svg(name or username, color or AVATAR_COLORS[default_color_index(username)])
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)
    return path


def ensure_generated_avatar(
    root: str | Path, username: str, gender: str = "", *, name: str = "", color: str = ""
) -> tuple[Path | None, bool]:
    """The initials avatar. The bool is true when this call wrote the file.

    Drawn here, never fetched, and never based on gender (the argument is
    ignored). A portrait from the old outside service is replaced.
    """
    who = (username or "").strip()
    if not who:
        return None, False
    path = generated_avatar_path(root, who)
    if path.is_file() and is_initials_avatar(path):
        return path, False
    return write_initials_avatar(root, who, name=name, color=color), True


def remove_photo(root: str | Path, username: str) -> bool:
    path = avatar_path(root, username)
    if path.is_file():
        path.unlink()
        return True
    return False


def _jpeg_size(data: bytes) -> tuple[int, int] | None:
    if not data.startswith(JPEG_SOI):
        return None
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            h = struct.unpack(">H", data[i + 5 : i + 7])[0]
            w = struct.unpack(">H", data[i + 7 : i + 9])[0]
            return w, h
        if marker in (0xD8, 0xD9):
            break
        seg = struct.unpack(">H", data[i + 2 : i + 4])[0]
        i += 2 + seg
    return None


def _png_size(data: bytes) -> tuple[int, int] | None:
    if not data.startswith(PNG_SIG) or len(data) < 24:
        return None
    w = struct.unpack(">I", data[16:20])[0]
    h = struct.unpack(">I", data[20:24])[0]
    return w, h


def detect_image(data: bytes) -> str | None:
    if data.startswith(JPEG_SOI):
        return "jpeg"
    if data.startswith(PNG_SIG):
        return "png"
    if data[:4] == WEBP_RIFF and len(data) > 12 and data[8:12] == b"WEBP":
        return "webp"
    return None


def validate_upload(data: bytes) -> str | None:
    if not data or len(data) > MAX_UPLOAD:
        return "Image is too large"
    kind = detect_image(data)
    if kind is None:
        return "Use a JPEG, PNG, or WebP image"
    size = _jpeg_size(data) if kind == "jpeg" else _png_size(data) if kind == "png" else None
    if kind == "webp":
        try:
            from PIL import Image

            with Image.open(io.BytesIO(data)) as im:
                size = im.size
        except Exception:
            return "WebP image could not be read"
    if size and (size[0] > MAX_EDGE or size[1] > MAX_EDGE):
        return "Image dimensions are too large"
    return None


def _square_box(size: tuple[int, int], crop: tuple[float, float, float, float] | None) -> tuple[int, int, int, int]:
    width, height = size
    if width < 1 or height < 1:
        raise ValueError("empty image")
    if crop is None:
        side = min(width, height)
        left = (width - side) // 2
        top = (height - side) // 2
        return left, top, left + side, top + side
    x, y, w, h = crop
    if any(n != n for n in (x, y, w, h)):
        raise ValueError("crop out of range")
    x = min(max(float(x), 0.0), 1.0)
    y = min(max(float(y), 0.0), 1.0)
    w = min(max(float(w), 0.0), 1.0)
    h = min(max(float(h), 0.0), 1.0)
    if x + w > 1:
        w = 1 - x
    if y + h > 1:
        h = 1 - y
    if w <= 0 or h <= 0:
        raise ValueError("crop out of range")
    left = max(0, min(int(round(x * width)), width - 1))
    top = max(0, min(int(round(y * height)), height - 1))
    right = max(left + 1, min(int(round((x + w) * width)), width))
    bottom = max(top + 1, min(int(round((y + h) * height)), height))
    return left, top, right, bottom


def save_jpeg(
    dest: Path,
    data: bytes,
    crop: tuple[float, float, float, float] | None = None,
) -> str | None:
    err = validate_upload(data)
    if err:
        return err
    try:
        from PIL import Image, ImageOps
    except ImportError:
        if crop is not None or detect_image(data) != "jpeg" or len(data) > MAX_SAVED:
            return "Image processing is not available on this server"
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        return None
    try:
        with Image.open(io.BytesIO(data)) as opened:
            im = ImageOps.exif_transpose(opened).convert("RGB")
            im = im.crop(_square_box(im.size, crop))
            resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS")
            im.thumbnail((OUT_EDGE, OUT_EDGE), resample)
            buf = io.BytesIO()
            quality = 88
            im.save(buf, format="JPEG", optimize=True, quality=quality)
            while buf.tell() > MAX_SAVED and quality > 50:
                buf = io.BytesIO()
                quality -= 8
                im.save(buf, format="JPEG", optimize=True, quality=quality)
            out = buf.getvalue()
    except Exception:
        logger.warning("Avatar save failed", exc_info=True)
        return "Image could not be processed"
    if len(out) > MAX_SAVED:
        return "Image is still too large after processing"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(out)
    return None


def process_and_save(
    root: str | Path,
    username: str,
    data: bytes,
    crop: tuple[float, float, float, float] | None = None,
) -> str | None:
    return save_jpeg(avatar_path(root, username), data, crop)


_CONV_ID = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def group_avatar_path(root: str | Path, conversation_id: str) -> Path:
    cid = str(conversation_id or "").strip().lower()
    if not _CONV_ID.match(cid):
        raise ValueError("Invalid conversation")
    return Path(root) / ".aird_data" / "group-avatars" / f"{cid}.jpg"


def group_avatar_file(root: str | Path, conversation_id: str) -> Path | None:
    try:
        path = group_avatar_path(root, conversation_id)
    except ValueError:
        return None
    return path if path.is_file() else None


def group_avatar_url(root: str | Path, conversation_id: str) -> str:
    path = group_avatar_file(root, conversation_id)
    if path is None:
        return ""
    try:
        version = path.stat().st_mtime_ns
    except OSError:
        return ""
    return f"/api/chat/conversations/{conversation_id}/avatar?v={version}"


def public_avatar_url(base_url: str, username: str) -> str:
    base = (base_url or "").rstrip("/")
    safe = (username or "").strip()
    return f"{base}/api/avatar/{safe}"


def versioned_avatar_url(base_url: str, username: str, version: int) -> str:
    return f"{public_avatar_url(base_url, username)}?v={int(version)}"


def portrait_file(root: str | Path, username: str) -> tuple[Path, str] | None:
    """Saved portrait and its media type. An uploaded JPEG wins over the generated SVG."""
    jpeg = avatar_path(root, username)
    if jpeg.is_file():
        return jpeg, "image/jpeg"
    svg = generated_avatar_path(root, username)
    if svg.is_file():
        return svg, "image/svg+xml"
    return None


def file_etag(path: Path) -> str:
    st = path.stat()
    return f'"{st.st_mtime_ns}-{st.st_size}"'


def etag_matches(header: str, etag: str) -> bool:
    raw = (header or "").strip()
    if not raw:
        return False
    if raw == "*":
        return True
    want = etag.strip().removeprefix("W/").strip().strip('"')
    for part in raw.split(","):
        token = part.strip()
        if token.startswith("W/"):
            token = token[2:].strip()
        if token.strip('"') == want:
            return True
    return False