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


def test_proposed_wire_definitions_are_enforced():
    import pytest

    from tests.next.mail.conftest import PROPOSED, SUCCESS_SCHEMAS, VALIDATORS, check

    pytest.importorskip("fastjsonschema")
    assert set(PROPOSED) <= set(VALIDATORS)
    assert {name for _pattern, name in SUCCESS_SCHEMAS} <= set(PROPOSED)
    check("MailFileSaved", {"path": "Mail attachments/b.pdf", "name": "b.pdf", "size": 3})
    for name, bad in [
        ("MailFileSaved", {"path": "b.pdf", "name": "b.pdf", "size": 3, "extra": 1}),
        ("MailUnsubscribe", {"done": True, "method": "manual", "reason": "no_one_click"}),
        ("MailImagesSigned", {"urls": {"https://x.test/a.png": "https://elsewhere.test/a.png"}}),
        ("MailActDone", {"ok": True, "action": "delete"}),
    ]:
        with pytest.raises(Exception):
            check(name, bad)
    # Every route the package serves with a JSON body of its own has a definition.
    import aird.next.mail as mail

    served = {pattern.removesuffix("$") for pattern, *_ in mail.routes()}
    covered = {p.pattern.strip("^$") for p, _ in SUCCESS_SCHEMAS}
    own_shapes = served - {r"/api/mail/jmap", r"/api/mail/upload/([A-Za-z0-9_-]{1,255})/?"} - {
        p for p in served if p.startswith(("/api/mail/download/", "/api/mail/img/("))}
    assert own_shapes <= covered, own_shapes - covered
