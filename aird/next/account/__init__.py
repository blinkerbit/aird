"""Profile and Help: the JSON behind them, and the look of the kept server pages.

Hooks for ``aird.next.register``:

``routes()``
    ``/api/account/*`` (see :mod:`aird.next.account.api` and
    :mod:`aird.next.account.help`).

Also here: :mod:`aird.next.account.pages` (stylesheet, logo and script for the
server-rendered sign-in, password and error pages), the Help page for people
who are not signed in (:class:`aird.next.account.help.PublicHelpHandler`) and
:mod:`aird.next.account.errors` (the old forms' messages as stable codes). The
JSON formats are definitions in ``aird/next/contracts/wire.schema.json``
(Account*, AppPassword*, RecoveryEmailState, CalendarCopy, Help*, Admin*).
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.account.api import routes as account_routes

    return account_routes()
