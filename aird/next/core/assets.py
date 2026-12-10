"""Script and style tags for the new web app's public pages.

Pages for people who are not signed in (booking, and later P2P guests and list
previews) are served by their own packages' handlers. Each has an entry in
``web/src/public/<id>/main.tsx``, which the build names ``public-<id>``.
:func:`public_entry_tags` gives the tags one needs, with the page's CSP nonce:
call it after the handler's CSP header is set. Owned by the foundation session.
"""

from __future__ import annotations

import html
from typing import Any

from aird.next import shell


def _url(file: str) -> str:
    return html.escape(shell.APP_URL + file, quote=True)


def app_stylesheet_tag() -> str:
    """The app stylesheet's ``<link>`` alone, for a public page shown without its script; empty when the build has none."""
    build = shell.current_build()
    if build is None or not build.app_css:
        return ""
    return f'<link rel="stylesheet" href="{_url(build.app_css)}">'


def public_entry_tags(handler: Any, entry_id: str) -> str:
    """``<link>`` and ``<script>`` tags for public entry *entry_id*; empty when the build has none."""
    build = shell.current_build()
    entry = build.public_entry(entry_id) if build else None
    if build is None or entry is None:
        return ""
    nonce = html.escape(str(handler.get_csp_nonce()), quote=True)
    tags = []
    if build.app_css:
        tags.append(f'<link rel="stylesheet" href="{_url(build.app_css)}">')
    tags.append(f'<link rel="modulepreload" href="{_url(entry.js)}">')
    tags.extend(f'<link rel="modulepreload" href="{_url(file)}">' for file in entry.preload)
    tags.append(f'<script type="module" nonce="{nonce}" src="{_url(entry.js)}"></script>')
    return "".join(tags)
