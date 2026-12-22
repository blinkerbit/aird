"""The list preview page, ``/lists/<id>/preview[?item=<itemId>]``.

Calendar copies of list items and meeting invites link here (see
``lists_db.preview_path``), so it must open quickly anywhere, signed in or not.
The page is a small guest app (``web/src/public/lists``): it reads
``/api/next/lists/<id>/preview`` and shows the list (or the item and what is
under it), or asks the person to sign in, or says they have no access.

The route's handler (``aird.plugins.lists.handlers.ListPreviewHandler``)
calls :func:`render_page`, which answers 503 while the web build has no
``lists`` guest entry.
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


def _sealed(list_id: str) -> bool:
    """Whether the list is end-to-end (never with the ``e2ee`` flag off)."""
    from aird.next.lists import e2ee

    if not e2ee.on():
        return False
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return False
    try:
        return e2ee.is_e2e(conn, list_id)
    finally:
        conn.close()


def render_page(handler: Any, list_id: str, item_id: str = "") -> None:
    """Answer *handler*'s GET with the guest preview page (503 when the build has none)."""
    from aird.next.core.assets import public_entry_tags
    from aird.next.shell import no_build

    list_id = list_id if _ID_RE.match(list_id or "") else ""
    item_id = item_id if _ID_RE.match(item_id or "") else ""
    if list_id and _sealed(list_id):
        # An end-to-end list: only the app, with the keys, can show it (it opens on the line).
        from urllib.parse import urlencode

        handler.redirect("/lists?" + urlencode({"id": list_id, **({"note": item_id} if item_id else {})}))
        return
    assets = str(public_entry_tags(handler, ENTRY))
    if not assets:
        raise no_build()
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
