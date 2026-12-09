"""aird.next.mail's hooks, as the foundation's registry uses them."""

from __future__ import annotations

import aird.next.mail as mail
from aird.next import live as next_live
from aird.next import register
from aird.next.core.http import NextJsonHandler


def test_hooks_register_cleanly(conn, monkeypatch):
    monkeypatch.setattr(next_live, "_areas", {})
    monkeypatch.setattr(register, "_found", [mail])
    routes = [(r"/api/files/(.*)", object)]
    added = register.register_next(routes, conn)
    assert added and all(pattern.startswith("/api/mail/") for pattern in added)
    assert len(added) == len(set(added)) == len(mail.routes())
    assert set(next_live.areas()) == {"mail"}
    for _pattern, handler, *_ in mail.routes():
        assert issubclass(handler, NextJsonHandler), handler


def test_other_hooks(conn):
    mail.ensure_schema(conn)
    mail.ensure_schema(conn)  # idempotent
    assert set(mail.timer_handlers()) == {"mail.snooze", "mail.follow_up", "mail.send_later"}
    (job,) = mail.jobs()
    assert job.uses_stalwart
    report = mail.health(conn)
    assert {"flags", "stalwart", "gateway", "live", "flaggedAccounts", "recentEvents"} <= set(report)
