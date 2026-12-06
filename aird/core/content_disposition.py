"""Content-Disposition values Tornado can send on the wire."""

from __future__ import annotations

import os
from urllib.parse import quote


def attachment_content_disposition(filename: str) -> str:
    """Attachment header for an ASCII or non-ASCII filename.

    Tornado rejects header values outside Latin-1, so a Chinese name used to
    500 the download. ASCII names stay ``filename="..."``. Anything else also
    sends RFC 5987 ``filename*`` with a plain ASCII fallback.
    """
    name = os.path.basename((filename or "").replace("\\", "/")).strip()
    name = "".join(ch for ch in name if ch >= " " and ch not in {'"', "\\"})
    name = name or "download"
    if name.isascii():
        return f'attachment; filename="{name}"'

    stem, dot, suffix = name.rpartition(".")
    ext = ""
    if dot and suffix.isascii() and suffix.replace(".", "").isalnum():
        ext = "." + suffix
        stem_src = stem
    else:
        stem_src = name
    ascii_stem = "".join(ch for ch in stem_src if ch.isascii() and ch.isalnum())
    fallback = f"{ascii_stem}{ext}" if ascii_stem else (f"download{ext}" if ext else "download")
    encoded = quote(name, safe="")
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"
