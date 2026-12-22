"""Polls for the new web app.

Hooks for ``aird.next.register``:

``routes()``
    The engine's calls ``/api/next/polls/{get,query,changes,queryChanges,set}``
    and the app-wide search ``/api/next/polls/search`` (see
    :mod:`aird.next.polls.handlers`). They
    answer ``404 disabled`` while the ``polls`` flag is off, and ``403`` for
    people without the ``polls`` plugin.
``ensure_schema(conn)``
    ``next_polls_followers`` (see :mod:`aird.next.polls.live`); the states
    behind the engine's calls are kept in Lists' ``next_list_states`` under the
    scope ``polls:<username>`` (see :mod:`aird.next.lists.states`).
``live_areas()``
    The topic ``polls``.
``timer_handlers()``
    ``{"poll.closing": …}``: a day and an hour before a poll closes, and at its
    deadline (the Planner's polls; see :mod:`aird.next.polls.planner`).

Polls keep their tables (``polls``, ``poll_options``, ``poll_votes``,
``poll_participants``) from :mod:`aird.plugins.collab.polls_db`, which the old
Polls page and chat still use; this package reads and writes the same rows.
"""

from __future__ import annotations

from typing import Any

#: The old Polls page's flag and plugin; the new screen uses the same switches.
FLAG = "polls"
PLUGIN = "polls"
TOPIC = "polls"


def routes() -> list[Any]:
    from aird.next.polls.handlers import routes as polls_routes

    return polls_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.lists import states
    from aird.next.polls import e2ee, live, planner

    # The space kind ``poll`` (end-to-end polls, behind the ``e2ee`` flag).
    e2ee.register()
    states.ensure_schema(conn)
    live.ensure_schema(conn)
    # The Planner's reminder and event bookkeeping (read only with the planner flag).
    planner.ensure_schema(conn)


def live_areas() -> list[Any]:
    from aird.next.polls.live import area

    return [area()]


def timer_handlers() -> dict[str, Any]:
    from aird.next.polls.planner import CLOSING_KIND, closing_timer

    return {CLOSING_KIND: closing_timer}
