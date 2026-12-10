"""Admin: the JSON behind the new app's admin pages, ``/api/admin/*``.

Hooks for ``aird.next.register``:

``routes()``
    ``/api/admin/*``. Every route answers ``404 disabled`` while the
    ``next_shell`` flag is off, and ``403 forbidden`` / ``admin_only`` to anyone
    who isn't an admin (see :class:`aird.next.admin.base.AdminJsonHandler`).
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.admin.api import routes as admin_routes

    return admin_routes()
