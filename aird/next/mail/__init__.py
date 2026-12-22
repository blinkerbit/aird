"""Server side of the new Mail section (owner: mail-server).

What the foundation wires in (all behind flags that start off):

* :func:`routes` — the ``/api/mail/*`` handlers: the JMAP gateway, uploads,
  downloads, the image proxy and link tools, Files attach/save, push actions
  and the admin health view.
* :func:`ensure_schema` — this package's tables (``mail_*``); idempotent.
* :func:`jobs` — worker-0 jobs (the live bridge).
* :func:`live_areas` — the ``mail`` topic area for ``aird.next.live``.
* :func:`timer_handlers` — handlers for the ``mail.*`` timer kinds, and
  :func:`timer_validators` — their payload checks for ``POST /api/timers``.
* :func:`health` — the admin page's mail section.

Imports stay lazy so that importing the package costs nothing when Mail is off.
"""

from __future__ import annotations

import sqlite3
from typing import Any


def routes() -> list:
    from aird.next.mail import admin, e2ee, files, gateway, links, push_actions

    return [
        *gateway.routes(),
        *push_actions.routes(),
        *links.routes(),
        *files.routes(),
        *admin.routes(),
        *e2ee.routes(),
    ]


def ensure_schema(conn: sqlite3.Connection) -> None:
    from aird.next.mail.schema import ensure_schema as _ensure

    _ensure(conn)


def jobs() -> list:
    from aird.next.mail import live

    return live.jobs()


def live_areas() -> list:
    from aird.next.mail import live

    return live.live_areas()


def timer_handlers() -> dict[str, Any]:
    from aird.next.mail import timers

    return timers.timer_handlers()


def timer_validators() -> dict[str, Any]:
    from aird.next.mail import timers

    return timers.timer_validators()


def health(conn: sqlite3.Connection | None = None) -> dict[str, Any]:
    from aird.next.mail import admin

    return admin.health(conn)
