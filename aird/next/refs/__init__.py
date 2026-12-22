"""References: one sign per kind (``@ @@ # $$ %% // >> !! ~/``), a peek, then the full view.

The product plan is docs/references-plan.md and the contract the parts share
is docs/references-api.md (§2 is this package). Hooks for ``aird.next.register``
and ``aird.next.jobs``:

``routes()``
    ``/api/refs/*`` and ``/r/<word>/<name>`` (see :mod:`aird.next.refs.handlers`).
    Every route answers ``404 disabled`` while the ``references`` flag is off
    (it is on by default).
``ensure_schema(conn)``
    ``ref_names``, ``ref_uses``, ``ref_shares``, ``ref_access_requests``,
    ``ref_mention_log`` and ``ref_failures`` (see :mod:`aird.next.refs.schema`).
``live_areas()``
    The topic ``refs`` (see :mod:`aird.next.refs.live`).
``jobs()``
    ``refs.prune`` on worker 0, hourly: old ``/r/`` misses, mention logs and
    access requests.

What other server code calls:

* :mod:`aird.next.refs.tokens`: ``find(text)``, the parser (same rules as the web);
* :mod:`aird.next.refs.registry`: ``mint``, ``lookup``, ``rename_target``, ``retitle``;
* :mod:`aird.next.refs.resolve`: ``resolve(conn, viewer, tokens)``, ``plain_text``;
* :mod:`aird.next.refs.uses`: ``set_uses``, ``linked_from``, ``place_removed``;
* :mod:`aird.next.refs.mentions`: ``on_text``, ``on_removed``;
* :mod:`aird.next.refs.shares` and :mod:`aird.next.refs.access` behind the HTTP routes.

Pass a collab connection (``aird.plugins.collab.schema.collab_conn()``); any
connection to the same database works, whatever its ``row_factory``.
"""

from __future__ import annotations

from typing import Any

FLAG = "references"
TOPIC = "refs"


def routes() -> list[Any]:
    from aird.next.refs.handlers import routes as refs_routes

    return refs_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.refs import access  # noqa: F401 - teaches the feed the access.request kind
    from aird.next.refs.schema import ensure_schema as create

    create(conn)


def live_areas() -> list[Any]:
    from aird.next.refs.live import area

    return [area()]


def _prune() -> None:
    from aird.next.refs import access, handlers, mentions
    from aird.next.refs.schema import collab

    conn = collab()
    if conn is None:
        return
    try:
        handlers.prune_misses(conn)
        mentions.prune(conn)
        access.prune(conn)
    finally:
        conn.close()


def jobs() -> list[Any]:
    from aird.next.jobs import Job

    async def prune() -> None:
        import asyncio

        await asyncio.get_running_loop().run_in_executor(None, _prune)

    return [Job(name="refs.prune", flag=FLAG, interval_s=3600, run=prune, first_delay_s=240)]
