"""Server side of the new web app.

Every part here is additive and sits behind a feature flag that is off by
default (see :mod:`aird.next.flags`). The rest of Aird calls in at exactly two
places in ``aird/main.py``: :func:`aird.next.register.register_next` when the
application is built, and :func:`aird.next.jobs.start_worker0_jobs` on worker 0.

A package ``aird/next/<name>/`` plugs in by defining any of these in its
``__init__.py``; no shared file needs editing:

``routes() -> list``
    Tornado routes. They are added after all existing routes, so they can never
    shadow an old URL, and they are registered whatever the flags say: each
    handler checks its own flag (use :class:`aird.next.core.http.NextJsonHandler`).
``ensure_schema(conn) -> None``
    ``CREATE TABLE IF NOT EXISTS`` and other additive schema changes.
``jobs() -> list[aird.next.jobs.Job]``
    Work that runs on worker 0 only, each behind a flag.
``live_areas() -> list[aird.next.live.TopicArea]``
    Live-update topics the package serves over ``/ws/chat``.
``timer_handlers() -> dict[str, handler]``
    Handlers for the package's timer kinds, run by the timer queue on worker 0
    (see :mod:`aird.next.core.timers` for what a handler may raise).
``timer_validators() -> dict[str, check]``
    Optional: ``check(payload) -> payload`` (raises ``ValueError``) for kinds
    people may schedule themselves through ``POST /api/timers``. A kind without
    one can only be scheduled from server code.

``contracts`` holds the wire schema shared with ``web/``; ``core`` holds code
the packages share. A package that fails to import or set up is logged and
skipped, so one broken package cannot stop Aird from starting.
"""
