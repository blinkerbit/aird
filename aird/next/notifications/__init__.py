"""Notifications: one feed per person for updates that aren't chat messages.

Hooks for ``aird.next.register`` and ``aird.next.jobs``:

``routes()``
    ``/api/next/notifications*`` (see :mod:`aird.next.notifications.handlers`).
``ensure_schema(conn)``
    The ``notifications`` table, and the list activity tables it is fed from.
``live_areas()``
    The topic ``notifications`` (see :mod:`aird.next.notifications.live`).
``jobs()``
    On worker 0: send list change alerts whose wait is over (every 15 s), and
    prune old items and list history (hourly).

Features add items with :func:`aird.next.notifications.store.put`.
"""

from __future__ import annotations

from typing import Any

FLAG = "lists"


def routes() -> list[Any]:
    from aird.next.notifications.handlers import routes as feed_routes

    return feed_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.notifications import store
    from aird.plugins.collab.list_activity import ACTIVITY_SCHEMA

    store.ensure_schema(conn)
    conn.executescript(ACTIVITY_SCHEMA)


def live_areas() -> list[Any]:
    from aird.next.notifications.live import area

    return [area()]


def _with_collab(work: Any) -> None:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return
    try:
        work(conn)
    finally:
        conn.close()


def jobs() -> list[Any]:
    import asyncio

    from aird.next.jobs import Job

    async def list_alerts() -> None:
        from aird.plugins.collab import list_activity

        await asyncio.get_running_loop().run_in_executor(None, _with_collab, list_activity.send_due_alerts)

    async def prune() -> None:
        from aird.next.notifications import store
        from aird.plugins.collab import list_activity

        def work(conn: Any) -> None:
            list_activity.prune(conn)
            store.prune(conn)

        await asyncio.get_running_loop().run_in_executor(None, _with_collab, work)

    return [
        Job(name="notifications.list_alerts", flag=FLAG, interval_s=15, run=list_alerts, first_delay_s=20, jitter=0.0),
        Job(name="notifications.prune", flag=FLAG, interval_s=3600, run=prune, first_delay_s=300),
    ]
