"""Profile and Help: the JSON behind them, and the look of the kept server pages.

Hooks for ``aird.next.register``:

``routes()``
    ``/api/account/*`` (see :mod:`aird.next.account.api` and
    :mod:`aird.next.account.help`). Every route answers ``404 disabled`` while
    the ``next_shell`` flag is off.

Also here: :mod:`aird.next.account.pages` (stylesheet, logo and script for the
server-rendered sign-in, password and error pages), :mod:`aird.next.account.wire`
(the JSON formats, checked by the tests) and :mod:`aird.next.account.errors`
(the old forms' messages as stable codes).
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.account.api import routes as account_routes

    return account_routes()
