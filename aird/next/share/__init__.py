"""Share and P2P for the new web app.

Hooks for ``aird.next.register``:

``routes()``
    The JSON behind the new /share and /p2p screens (:mod:`.handlers`).
``ensure_schema(conn)``
    The P2P room tables (:mod:`.p2p`).

Called from the old handlers, which keep their URLs (see each module):

* :mod:`.guest`: ``serve_list``, ``serve_verify`` and ``serve_p2p`` answer
  ``/shared/<id>``, ``/shared/<id>/verify`` and a guest's ``/p2p`` with the
  guest app when the Share section is on.
* :mod:`.p2p`: ``P2PSignalHandler`` for ``/p2p/signal``, ``find_room`` and
  ``room_join_error`` for the /p2p page, and ``on_bus_frame`` for hub-bus
  frames with op ``next_share_p2p``.
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.share.handlers import routes as share_routes

    return share_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.share.p2p import ensure_schema as create

    create(conn)
