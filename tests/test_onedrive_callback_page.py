"""OneDrive's browser sign-in comes back to /onedrive-browser/callback.

The page has to start the engine's finish step itself: loading
onedrive-fe/index.js only defines it, so without the call the page stayed on
"Finishing OneDrive sign-in…" for ever.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import tornado.template

TEMPLATES = Path(__file__).resolve().parents[1] / "aird" / "templates"


def _render() -> str:
    loader = tornado.template.Loader(str(TEMPLATES))
    source = (TEMPLATES / "onedrive_browser_callback.html").read_text(encoding="utf-8")
    source = source.replace("{% include '_theme_early.html' %}", "")
    page = tornado.template.Template(source, name="onedrive_browser_callback.html", loader=loader).generate(
        static_url=lambda path: "/static/" + path + "?v=abc",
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
