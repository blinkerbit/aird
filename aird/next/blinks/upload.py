"""Read a spooled ``multipart/form-data`` body without holding file bytes in memory.

Like :func:`aird.plugins.chat.upload_stream.parse_spooled_form` (and built on
its helpers), but keeps each file part's field name: a video blink sends two
files, ``file`` and ``poster``.
"""

from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass, field

from aird.plugins.chat import upload_stream as spool

#: Parts after these are refused (a form with more is not one of ours).
MAX_PARTS = 12


class FormError(ValueError):
    pass


@dataclass
class Form:
    fields: dict[str, str] = field(default_factory=dict)
    #: field name -> temp file path (the first part of each name only)
    files: dict[str, str] = field(default_factory=dict)
    #: every temp file made, to delete afterwards
    temps: list[str] = field(default_factory=list)

    def cleanup(self) -> None:
        for path in self.temps:
            try:
                os.unlink(path)
            except OSError:
                pass
        self.temps.clear()


def read_form(path: str, content_type: str) -> Form:
    """Fields and files of the multipart body spooled at *path*. Raises FormError."""
    if "multipart/form-data" not in (content_type or "").lower():
        raise FormError("expected multipart/form-data")
    boundary = spool._boundary(content_type)
    if not boundary:
        raise FormError("missing boundary")
    first = b"--" + boundary.encode("utf-8", "replace")
    marker = b"\r\n--" + boundary.encode("utf-8", "replace")
    form = Form()
    try:
        _read(path, first, marker, form)
    except Exception:
        form.cleanup()
        raise
    return form


def _read(path: str, first: bytes, marker: bytes, form: Form) -> None:
    parts = 0
    with open(path, "rb") as src:
        if not spool._drain_until(src, first, None):
            return
        while True:
            nxt = src.read(2)
            if nxt in (b"--", b""):
                return
            if nxt != b"\r\n":
                src.seek(-len(nxt), os.SEEK_CUR)
            parts += 1
            if parts > MAX_PARTS:
                raise FormError("too many parts")
            try:
                headers = spool._read_headers(src)
            except ValueError as problem:
                raise FormError(str(problem)) from None
            name, filename, _mime = spool._part_meta(headers)
            if filename is not None:
                fd, tmp = tempfile.mkstemp(prefix="aird_blink_")
                os.close(fd)
                form.temps.append(tmp)
                with open(tmp, "wb") as dest:
                    found = spool._drain_until(src, marker, dest)
                if name and name not in form.files:
                    form.files[name] = tmp
            else:
                try:
                    found, raw = spool._drain_field(src, marker)
                except ValueError as problem:
                    raise FormError(str(problem)) from None
                if name and name not in form.fields:
                    form.fields[name] = raw.decode("utf-8", "replace")
            if not found:
                return
