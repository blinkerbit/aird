"""The list preview page, ``/lists/<id>/preview[?item=<itemId>]``.

Calendar copies of list items and meeting invites link here (see
``lists_db.preview_path``), so it must open quickly anywhere, signed in or not.
The page is a small guest app (``web/src/public/lists``): it reads
``/api/next/lists/<id>/preview`` and shows the list (or the item and what is
under it), or asks the person to sign in, or says they have no access.

The old route's handler (``aird.plugins.lists.handlers.ListPreviewHandler``)
calls :func:`render_page`; it falls back to the old template while the web
build has no ``lists`` guest entry.
"""

from __future__ import annotations

import html
import logging
import re
from typing import Any

logger = logging.getLogger(__name__)

ENTRY = "lists"
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
NOSCRIPT = "This list preview needs JavaScript. Turn it on, or open the list in Aird."


def available() -> bool:
    """Whether this build has the guest preview page."""
    try:
        from aird.next.shell import current_build

        build = current_build()
        return bool(build is not None and build.public_entry(ENTRY) is not None)
    except Exception:
        logger.exception("lists preview: build lookup failed")
        return False


def _assets(handler: Any) -> str:
    from aird.next.core.assets import public_entry_tags

    try:
        return str(public_entry_tags(handler, ENTRY))
    except Exception:
        logger.exception("lists preview: asset helper failed")
        return ""


def render_page(handler: Any, list_id: str, item_id: str = "") -> bool:
    """Answer *handler*'s GET with the guest preview page; False (nothing written) when the build has none."""
    assets = _assets(handler)
    if not assets:
        return False
    list_id = list_id if _ID_RE.match(list_id or "") else ""
    item_id = item_id if _ID_RE.match(item_id or "") else ""
    handler.set_status(200)
    handler.set_header("Content-Type", "text/html; charset=utf-8")
    handler.set_header("Cache-Control", "no-store")
    handler.set_header("X-Robots-Tag", "noindex, nofollow")
    handler._set_csp_header()
    handler.xsrf_token  # noqa: B018 - sets the _xsrf cookie
    attrs = f' data-list="{html.escape(list_id, quote=True)}"'
    if item_id:
        attrs += f' data-item="{html.escape(item_id, quote=True)}"'
    handler.finish(
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta name="robots" content="noindex, nofollow">'
        f"<title>List · Aird</title>{assets}</head>"
        f'<body><div id="app" data-section="lists-preview"{attrs}></div>'
        f"<noscript>{html.escape(NOSCRIPT)}</noscript></body></html>"
    )
    return True
