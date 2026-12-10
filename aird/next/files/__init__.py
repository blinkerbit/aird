"""Files: what the new web app's Files section needs beyond the old routes.

The section itself uses Aird's existing file routes (``/api/files/*``,
``/files/*``, ``/upload``, ``/delete``, ``/edit``, ``/stream/*`` …), so the
Android app, aird-cli and old links keep working unchanged. This package adds:

``routes()``
    ``GET /api/file-thumbs``: small pictures of photos for the grid view; see
    :mod:`aird.next.files.thumbs`. Behind the ``next_shell`` flag.
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.files.thumbs import routes as thumb_routes

    return thumb_routes()
