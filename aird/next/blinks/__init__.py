"""Blinks: 24-hour text, photo and video posts, like WhatsApp Status.

Hooks for ``aird.next.register`` and ``aird.next.jobs``:

``routes()``
    ``/api/next/blinks/*`` (see :mod:`aird.next.blinks.handlers`). Every route
    answers ``404 disabled`` while the ``blinks`` flag is off and ``403`` for
    people without the ``blinks`` plugin.
``ensure_schema(conn)``
    ``next_blinks``, ``next_blink_audience``, ``next_blink_views`` and
    ``next_blink_mutes`` (see :mod:`aird.next.blinks.db`).
``jobs()``
    ``blinks.sweep`` on worker 0, every 5 minutes: blinks older than 24 hours
    go, with their files, viewers and the quota bytes they held.
``live_areas()``
    The topic ``blinks`` (see :mod:`aird.next.blinks.live`).

The API is described in ``docs/blinks-notifications-api.md`` (section Blinks).
Files live in the poster's home under ``.aird-blinks/``; they count toward the
poster's storage quota while the blink lives.
"""

from __future__ import annotations

from typing import Any

#: The flag (Admin → Features, on by default) and the plugin (Admin → Plugins, everyone by default).
FLAG = "blinks"
PLUGIN = "blinks"
TOPIC = "blinks"


def routes() -> list[Any]:
    from aird.next.blinks.handlers import routes as blinks_routes

    return blinks_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.blinks.db import ensure_schema as create

    create(conn)


def jobs() -> list[Any]:
    from aird.next.jobs import Job

    async def sweep() -> None:
        import asyncio

        from aird.next.blinks import store

        # File deletes and SQLite writes: keep them off the IO loop.
        await asyncio.get_running_loop().run_in_executor(None, store.sweep)

    return [Job(name="blinks.sweep", flag=FLAG, interval_s=300, run=sweep, first_delay_s=90)]


def live_areas() -> list[Any]:
    from aird.next.blinks.live import area

    return [area()]
