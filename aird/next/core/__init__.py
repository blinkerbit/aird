"""Code the ``aird/next`` packages share, and the foundation's own server parts.

Shared: the JSON handler base (:mod:`.http`), the staging guard (:mod:`.staging`),
the timer queue (:mod:`.timers`) and web push with notification buttons
(:mod:`.push`, used through ``live.notify(push=True)``). The foundation's parts, wired in through
the hooks below: ``/api/me`` (:mod:`.me`), ``/api/settings`` (:mod:`.settings`),
``/api/timers``, the new-UI switches (:mod:`.ui_next`, :mod:`aird.next.shell`),
the new app's page on URLs no old page serves, live updates on ``/ws/chat``
(:mod:`.socket`), and the answers other packages ask for (:mod:`.wiring`).

Owned by the foundation session; ask it for changes (web/OWNERS.json).
"""

from __future__ import annotations

import sqlite3

_SECTION = r"([a-z][a-z0-9-]*)"


def ensure_schema(conn: sqlite3.Connection) -> None:
    from aird.next import shell
    from aird.next.core import push, settings, timers

    shell.ensure_schema(conn)
    settings.ensure_schema(conn)
    timers.ensure_schema(conn)
    push.ensure_schema(conn)


def routes() -> list:
    from aird.next import shell
    from aird.next.core import me, settings, socket, timers, ui_next, wiring

    # Once per worker: live.publish_* now reaches sockets on every worker, and
    # packages that ask the foundation questions (the mail bridge) get answers.
    socket.install()
    wiring.install()
    return [
        (r"/api/me", me.MeHandler),
        (r"/api/settings", settings.SettingsHandler),
        (r"/api/settings/([A-Za-z0-9_.-]{1,140})", settings.SettingHandler),
        (r"/api/timers", timers.TimersHandler),
        (r"/api/timers/([A-Za-z0-9]{1,64})", timers.TimerHandler),
        (r"/api/ui-next", ui_next.UiNextHandler),
        (rf"/api/ui-next/{_SECTION}", ui_next.UiNextOwnHandler),
        (rf"/api/ui-next/{_SECTION}/policy", ui_next.UiNextPolicyHandler),
        (rf"/api/ui-next/{_SECTION}/people", ui_next.UiNextPeopleHandler),
        (rf"/api/ui-next/{_SECTION}/people/([^/]{{1,128}})", ui_next.UiNextPersonHandler),
        *shell.routes(),
    ]


def jobs() -> list:
    from aird.next.core import timers

    return timers.jobs()
