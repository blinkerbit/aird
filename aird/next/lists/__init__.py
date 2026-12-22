"""Lists for the new web app.

Hooks for ``aird.next.register``:

``routes()``
    The engine's calls ``/api/next/lists/{get,query,changes,queryChanges,set}``
    and the preview's data ``/api/next/lists/<id>/preview`` (see
    :mod:`aird.next.lists.handlers`). They answer ``404 disabled`` while the
    ``lists`` flag is off, and ``403`` for people without the ``lists`` plugin.
``ensure_schema(conn)``
    ``next_list_states`` (snapshots behind the engine's states, see
    :mod:`aird.next.lists.states`), ``next_list_edits`` (when item fields were
    last edited, see :mod:`aird.next.lists.store`), ``next_lists_followers`` and
    ``next_list_mention_people`` (see :mod:`aird.next.lists.refs`).
``live_areas()``
    The topic ``lists`` (see :mod:`aird.next.lists.live`).

Lists keep their tables in :mod:`aird.plugins.collab.lists_db`; this package
reads and writes them through the same functions the old Lists page uses. The
list preview page (``/lists/<id>/preview``) is rendered by
:func:`aird.next.lists.preview.render_page`.
"""

from __future__ import annotations

from typing import Any

#: The flag and plugin of the old Lists page; the new screens use the same switches.
FLAG = "lists"
PLUGIN = "lists"
TOPIC = "lists"


def routes() -> list[Any]:
    from aird.next.lists.handlers import routes as lists_routes

    return lists_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.lists import e2ee, live, refs, states, store, tasks

    # The space kind ``list`` (end-to-end lists, behind the ``e2ee`` flag); its tables are made on first use.
    e2ee.register()
    states.ensure_schema(conn)
    store.ensure_schema(conn)
    # Who made each line (the Planner's "took a task" and My tasks' created scope).
    tasks.ensure_schema(conn)
    live.ensure_schema(conn)
    refs.ensure_schema(conn)


def live_areas() -> list[Any]:
    from aird.next.lists.live import area

    return [area()]
