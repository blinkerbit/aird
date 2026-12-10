"""aird/next/core/health.py: package health for the admin Overview."""

from __future__ import annotations

import types

import pytest

from aird.next import contracts, register
from aird.next.core import health

fastjsonschema = pytest.importorskip("fastjsonschema")

AT = 1_765_270_800.0  # 2025-12-09 09:00:00 UTC


def mail_report(events: int = 2) -> dict:
    return {
        "at": AT,
        "flags": {"mail_gateway": True, "mail_live": False},
        "stalwart": {"configured": True, "url": "http://127.0.0.1:28080", "allowed": True, "staging": False},
        "gateway": {
            "since": AT - 60,
            "requests": {"Email/get": 12},
            "refusals": {},
            "upstreamErrors": {},
            "lastError": None,
        },
        "live": {"snapshot": {"streams": {"open": 3}}, "updatedAt": AT},
        "flaggedAccounts": [
            {"username": "ana<script>", "reason": "401 from Stalwart", "source": "bridge", "flaggedAt": AT, "recoveredAt": None},
            {"username": "ben", "reason": "401", "source": "gateway", "flaggedAt": AT, "recoveredAt": AT + 5},
        ],
        "recentEvents": [
            {"at": AT + i, "source": "bridge", "username": "ana", "kind": "stream_open", "detail": f"#{i}"} for i in range(events)
        ],
    }


def fake_packages(monkeypatch, *modules):
    monkeypatch.setattr(register, "discover", lambda **_: list(modules))
    monkeypatch.setattr(register, "package_name", lambda module: module.__name__.rsplit(".", 1)[-1])


def module(name: str, **hooks) -> types.ModuleType:
    found = types.ModuleType(f"aird.next.{name}")
    for hook, fn in hooks.items():
        setattr(found, hook, fn)
    return found


def test_the_sample_is_a_mail_health_report():
    fastjsonschema.compile(contracts.definition("MailHealth"))(mail_report())


def test_reports_collect_every_package_and_isolate_failures(monkeypatch):
    def broken(conn):
        raise RuntimeError("boom")

    fake_packages(
        monkeypatch,
        # core's health is a submodule (aird/next/core/health.py), not a hook.
        module("core", health=types.ModuleType("aird.next.core.health")),
        module("mail", health=lambda conn: mail_report()),
        module("booking", health=broken),
    )
    found = health.reports(None)
    assert [name for name, _ in found] == ["mail", "booking"]
    assert found[1][1] == {"error": "health() failed; see the server log"}
