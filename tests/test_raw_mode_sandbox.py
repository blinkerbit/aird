"""A raw file a browser would run as a page opens in a sandbox.

``?mode=raw`` serves a file inline on Aird's own address. Someone else may have
uploaded it (a share, a shared folder), so HTML, SVG and XML must not run
script as the person opening it. Everything else keeps its headers: the web app
shows pictures, video, sound and PDF from these URLs.
"""

from __future__ import annotations

import pytest

from aird.handlers.view_handlers import _raw_mode_sandbox, _serve_raw_mode

BODY = b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"


class RecordingHandler:
    """Just what _serve_raw_mode touches."""

    def __init__(self) -> None:
        self.headers: dict[str, str] = {}
        self.body = b""

    def set_header(self, name: str, value: str) -> None:
        self.headers[name] = value

    def write(self, chunk: bytes) -> None:
        self.body += chunk

    async def flush(self) -> None:
        return None


async def serve(tmp_path, name: str) -> RecordingHandler:
    path = tmp_path / name
    path.write_bytes(BODY)
    handler = RecordingHandler()
    await _serve_raw_mode(handler, str(path))
    return handler


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name", ["page.html", "page.htm", "page.xhtml", "drawing.svg", "feed.xml", "style.xsl", "saved.mht"]
)
async def test_a_page_like_file_opens_in_a_sandbox(tmp_path, name):
    handler = await serve(tmp_path, name)
    policy = handler.headers["Content-Security-Policy"].split("; ")
    assert "sandbox" in policy
    assert "default-src 'none'" in policy
    assert not [part for part in policy if part.startswith("script-src")]
    # Still the file itself, shown in the browser.
    assert handler.headers["Content-Disposition"] == "inline"
    assert handler.body == BODY


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["photo.png", "photo.jpg", "doc.pdf", "notes.txt", "clip.mp4", "song.mp3", "data.json"])
async def test_other_files_keep_their_headers(tmp_path, name):
    handler = await serve(tmp_path, name)
    assert "Content-Security-Policy" not in handler.headers
    assert handler.headers["Content-Disposition"] == "inline"


def test_svg_stays_embeddable_in_our_own_pages():
    assert "frame-ancestors 'self'" in _raw_mode_sandbox("image/svg+xml")
    assert "frame-ancestors 'none'" in _raw_mode_sandbox("text/html; charset=utf-8")


def test_the_types_it_covers():
    for kind in ("text/html", "TEXT/HTML", "application/xhtml+xml", "text/xml", "application/atom+xml", "message/rfc822"):
        assert _raw_mode_sandbox(kind), kind
    for kind in ("image/png", "application/pdf", "text/plain", "video/mp4", "application/json", "text/javascript"):
        assert _raw_mode_sandbox(kind) is None, kind
