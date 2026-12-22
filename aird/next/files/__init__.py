"""Files: what the new web app's Files section needs beyond the old routes.

The section itself uses Aird's existing file routes (``/api/files/*``,
``/files/*``, ``/upload``, ``/delete``, ``/edit``, ``/stream/*`` …), so the
Android app, aird-cli and old links keep working unchanged. This package adds:

``routes()``
    ``GET /api/file-thumbs``: small pictures of photos for the grid view; see
    :mod:`aird.next.files.thumbs`.
    ``GET /api/next/files/find``, ``GET /api/next/files/stat`` and
    ``POST /api/next/files/relink``: what the ``file`` reference kind
    (``~/q3-report``) asks; see :mod:`aird.next.files.refs`.

Hooks other code calls (never raising): :mod:`aird.next.files.hooks` after a
file is uploaded, saved, renamed, moved, copied or deleted, so automatic tags
and references follow it; :mod:`aird.next.files.listing` puts automatic tags
on a folder listing.
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.files.refs import routes as ref_routes
    from aird.next.files.thumbs import routes as thumb_routes

    return thumb_routes() + ref_routes()
