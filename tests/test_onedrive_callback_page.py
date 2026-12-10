"""OneDrive's browser sign-in comes back to /onedrive-browser/callback.

The page has to start the engine's finish step itself: loading
onedrive-fe/index.js only defines it, so without the call the page stayed on
"Finishing OneDrive sign-in…" for ever. It looks like the other kept pages
(aird/next/account/pages.py), with the web app's stylesheet.
"""

from __future__ import annotations

import json
import re
import types
from pathlib import Path
from unittest import mock

import tornado.template

TEMPLATES = Path(__file__).resolve().parents[1] / "aird" / "templates"


class FakeHandler:
    def get_csp_nonce(self):
        return "n0nce"

    def static_url(self, path):
        return "/static/" + path + "?v=abc"


def _render() -> str:
    loader = tornado.template.Loader(str(TEMPLATES))
    source = (TEMPLATES / "onedrive_browser_callback.html").read_text(encoding="utf-8")
    source = source.replace("{% include '_theme_early.html' %}", "")
    handler = FakeHandler()
    build = types.SimpleNamespace(app_css="app-123.css")
    with mock.patch("aird.next.shell.current_build", return_value=build):
        page = tornado.template.Template(source, name="onedrive_browser_callback.html", loader=loader).generate(
            handler=handler,
            static_url=handler.static_url,
            csp_nonce="n0nce",
            od_browser={"client_id": "client-1", "tenant": "common"},
            json_encode_for_script=json.dumps,
        )
    return page.decode("utf-8")


def test_the_callback_page_finishes_the_sign_in():
    page = _render()
    module = re.search(r'<script nonce="n0nce" type="module">(.*?)</script>', page, re.S)
    assert module, "an inline module with the page's nonce"
    code = module.group(1)
    assert 'import { initOneDriveFeUi } from "/static/js/onedrive-fe/index.js?v=abc";' in code
    assert "initOneDriveFeUi()" in code
    assert '"client-1"' in page and 'id="odCbMsg"' in page


def test_the_callback_page_looks_like_the_other_kept_pages():
    page = _render()
    assert 'href="/static/app/app-123.css"' in page
    assert 'class="auth-page"' in page
    assert "/static/css/" not in page
    for tag in re.findall(r"<(?:script|style)\b[^>]*>", page):
        assert 'nonce="n0nce"' in tag
