"""The Planner space: lists and polls as one place to plan work (docs/planner-api.md).

Everything new for the Planner sits behind the ``planner`` flag. While it is
rolled out, server config ``planner_preview`` = ``{"people": [...]}`` limits it
to those people: :func:`allows` is what server code asks, per person, before it
does anything the Planner changes (new calendar entries, reminders to
assignees, digests). With the flag off, Lists and Polls behave as before.

Hooks: ``routes()`` (``/api/next/planner/*``, :mod:`aird.next.planner.handlers`),
``ensure_schema()`` (:mod:`aird.next.planner.store`), ``live_areas()`` (the topic
``planner:<username>``, :mod:`aird.next.planner.live`) and ``jobs()`` (the daily
digest and overdue alerts, :mod:`aird.next.planner.digest`).
"""

from __future__ import annotations

import json
import logging
import sqlite3

logger = logging.getLogger(__name__)

FLAG = "planner"
#: Server config key: ``{"people": [...]}`` while the Planner is shown to some people only.
#: Missing or an empty list: everyone (once the flag is on).
PREVIEW = "planner_preview"


def on() -> bool:
    """Whether the ``planner`` flag is on right now (checked on every call)."""
    try:
        from aird.next import flags

        return flags.enabled(FLAG)
    except Exception:  # noqa: BLE001
        return False


def preview_allows(conn: sqlite3.Connection | None, username: str) -> bool:
    """Whether *username* is in the rollout list.

    True when there is no list (or it is empty: the Planner is open to all). False
    when the list can't be read or isn't a JSON object: a database hiccup or a bad
    value must not show the Planner to everyone. The row is read directly, because
    ``load_server_config`` turns errors into an empty config.
    """
    if conn is None or not username:
        return True
    try:
        row = conn.execute("SELECT value FROM server_config WHERE key = ?", (PREVIEW,)).fetchone()
    except Exception:  # noqa: BLE001
        logger.warning("planner preview list unavailable", exc_info=True)
        return False
    if row is None or not row[0]:
        return True
    try:
        data = json.loads(row[0])
    except (TypeError, ValueError):
        logger.warning("planner preview list is not JSON")
        return False
    if not isinstance(data, dict):
        logger.warning("planner preview list is not an object")
        return False
    people = data.get("people")
    if not isinstance(people, list) or not people:
        return True
    return username in {str(name) for name in people}


def allows(conn: sqlite3.Connection | None, username: str) -> bool:
    """Whether the Planner's behaviour applies to *username*: the flag is on and they are in the rollout.

    *conn* must be the main database (server config lives there). Use the list's
    organizer for things that belong to a list (its calendar entries, its reminders).
    """
    return on() and preview_allows(conn, username)


# --------------------------------------------------------------------------- hooks for aird.next.register and aird.next.jobs


def routes() -> list:
    """``/api/next/planner/{tasks,tasks/<id>,filters,settings}`` (:mod:`aird.next.planner.handlers`)."""
    from aird.next.planner.handlers import routes as planner_routes

    return planner_routes()


def ensure_schema(conn: sqlite3.Connection) -> None:
    """The Planner's own tables (:mod:`aird.next.planner.store`) and who made each line (:mod:`aird.next.lists.tasks`)."""
    from aird.next.lists import tasks
    from aird.next.planner import store

    store.ensure_schema(conn)
    tasks.ensure_schema(conn)


def live_areas() -> list:
    """The topic ``planner:<username>`` (:mod:`aird.next.planner.live`)."""
    from aird.next.planner.live import area

    return [area()]


def _with_collab(work) -> None:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return
    try:
        work(conn)
    finally:
        conn.close()


def jobs() -> list:
    """On worker 0, while the flag is on: digests (every minute), overdue alerts (every 5 minutes), pruning (daily)."""
    import asyncio

    from aird.next.jobs import Job

    async def digests() -> None:
        from aird.next.planner import digest

        await asyncio.get_running_loop().run_in_executor(None, _with_collab, digest.send_digests)

    async def overdue() -> None:
        from aird.next.planner import digest

        await asyncio.get_running_loop().run_in_executor(None, _with_collab, digest.send_overdue)

    async def prune() -> None:
        from aird.next.planner import store

        await asyncio.get_running_loop().run_in_executor(None, _with_collab, store.prune)

    return [
        Job(name="planner.digest", flag=FLAG, interval_s=60, run=digests, first_delay_s=45),
        Job(name="planner.overdue", flag=FLAG, interval_s=300, run=overdue, first_delay_s=120),
        Job(name="planner.prune", flag=FLAG, interval_s=86400, run=prune, first_delay_s=900),
    ]
