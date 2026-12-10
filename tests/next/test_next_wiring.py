"""aird/next/core/wiring.py and the helpers behind it: whom the mail bridge serves,
how each person's settings reach it, and timers added without a connection."""

from __future__ import annotations

import importlib.machinery
import json
import sqlite3
import sys
import types
from datetime import datetime, timedelta, timezone
from unittest import mock

import pytest

from aird.db import init_db
from aird.next import flags, shell
from aird.next.core import settings, timers, wiring

fastjsonschema = pytest.importorskip("fastjsonschema")

SECTIONS = [
    {"id": "mail", "plugin": "mail", "staging": False, "routes": ["/mail", "/mail/:id*"], "nav": "/mail"},
    {"id": "files", "plugin": None, "staging": False, "routes": ["/files/*"], "nav": "/files/"},
    {"id": "devkit", "plugin": None, "staging": True, "routes": ["/dev/kit"], "nav": None},
]


@pytest.fixture
def build(tmp_path):
    manifest = {
        "build": "b1",
        "entries": {"app": {"js": "app.js", "preload": []}},
        "sections": SECTIONS,
        "files": [],
    }
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(manifest))
    shell.use_manifest(path)
    yield shell.current_build()
    shell.use_manifest(None)


@pytest.fixture
def db(monkeypatch):
    import aird.constants as constants

    conn = sqlite3.connect(":memory:")
    init_db(conn)
    shell.ensure_schema(conn)
    settings.ensure_schema(conn)
    timers.ensure_schema(conn)
    for name, active in (("ana", 1), ("ben", 1), ("cy", 0)):
        conn.execute(
            "INSERT INTO users (username, password_hash, role, created_at, active) VALUES (?, 'x', 'user', '2026-12-09', ?)",
            (name, active),
        )
    conn.commit()
    monkeypatch.setattr(constants, "DB_CONN", conn, raising=False)
    yield conn
    conn.close()


def validate(name: str, value: object) -> None:
    from aird.next import contracts

    fastjsonschema.compile(contracts.definition(name))(value)


# --------------------------------------------------------------------- people_on


def test_people_on_follows_switches_plugins_and_active_accounts(build, db):
    no_mail_for_ben = lambda plugin, name, conn: not (plugin == "mail" and name == "ben")  # noqa: E731
    with mock.patch.object(flags, "enabled", lambda name: True), mock.patch.object(shell, "plugin_on", no_mail_for_ben):
        assert shell.people_on(db, "mail") == []  # default is the old UI and nobody chose

        for name in ("ana", "ben", "cy"):
            shell.set_own_choice(db, name, "mail", 1, by=name)
        assert shell.people_on(db, "mail") == ["ana"]  # ben lacks the plugin, cy is inactive

        shell.set_policy(db, "files", default=1, opt_in=True, by="admin")
        shell.set_own_choice(db, "ben", "files", 0, by="ben")
        on = shell.people_on(db, "files")
        assert "ana" in on and "ben" not in on and "cy" not in on

        assert shell.people_on(db, "calendar") == []  # not in this build
        assert shell.people_on(db, "devkit") == []  # staging-only section outside staging
        assert shell.people_on(None, "mail") == []


def test_people_on_is_empty_while_next_shell_is_off(build, db):
    shell.set_own_choice(db, "ana", "mail", 1, by="ana")
    with mock.patch.object(flags, "enabled", lambda name: False), mock.patch.object(shell, "plugin_on", lambda *a: True):
        assert shell.people_on(db, "mail") == []


# --------------------------------------------------------------------- mail prefs


def test_mail_prefs_turn_settings_into_the_bridges_keys(db):
    stored = {
        "enabled": False,
        "push": True,
        "inboxOnly": False,
        "mutedAccounts": ["a1", "b2"],
        "mutedMailboxes": ["m1"],
        "calendarAlerts": False,
    }
    quiet = {"start": "22:00", "end": "07:00", "timeZone": "Asia/Kolkata"}
    validate("MailNotifySettings", stored)
    validate("QuietHours", quiet)
    settings.put_setting(db, "ana", wiring.MAIL_NOTIFY_KEY, stored, 0)
    settings.put_setting(db, "ana", wiring.QUIET_HOURS_KEY, quiet, 0)

    assert wiring.mail_prefs("ana") == {
        "mail": False,
        "push": True,
        "inboxOnly": False,
        "mutedAccounts": ["a1", "b2"],
        "mutedMailboxes": ["m1"],
        "calendarAlerts": False,
        "quietHours": quiet,
    }
    assert wiring.mail_prefs("ben") == {}  # nothing stored: the bridge's defaults


def test_mail_prefs_drop_malformed_fields(db):
    settings.put_setting(db, "ana", wiring.MAIL_NOTIFY_KEY, {"push": "no", "mutedAccounts": ["a1", "bad id", 5], "x": 1}, 0)
    settings.put_setting(db, "ana", wiring.QUIET_HOURS_KEY, {"start": "25:00", "end": "07:00"}, 0)
    assert wiring.mail_prefs("ana") == {"mutedAccounts": ["a1"]}

    settings.put_setting(db, "ben", wiring.MAIL_NOTIFY_KEY, ["not", "an", "object"], 0)
    settings.put_setting(db, "ben", wiring.QUIET_HOURS_KEY, {"start": "23:00", "end": "06:30", "timeZone": ""}, 0)
    assert wiring.mail_prefs("ben") == {"quietHours": {"start": "23:00", "end": "06:30"}}


def test_mail_prefs_without_a_database(monkeypatch):
    import aird.constants as constants

    monkeypatch.setattr(constants, "DB_CONN", None, raising=False)
    assert wiring.mail_prefs("ana") == {}
    assert wiring.mail_wanted() == []


# --------------------------------------------------------------------- install


def fake_mail_package(monkeypatch) -> types.SimpleNamespace:
    seen = types.SimpleNamespace(wanted=None, prefs=None)
    package = types.ModuleType("aird.next.mail")
    package.__spec__ = importlib.machinery.ModuleSpec("aird.next.mail", None, is_package=True)
    package.__path__ = []
    live = types.ModuleType("aird.next.mail.live")
    live.set_wanted_source = lambda source: setattr(seen, "wanted", source)
    live.set_prefs_source = lambda source: setattr(seen, "prefs", source)
    package.live = live
    monkeypatch.setitem(sys.modules, "aird.next.mail", package)
    monkeypatch.setitem(sys.modules, "aird.next.mail.live", live)
    return seen


def test_install_hands_the_mail_bridge_its_sources(monkeypatch):
    seen = fake_mail_package(monkeypatch)
    wiring.install()
    assert seen.wanted is wiring.mail_wanted
    assert seen.prefs is wiring.mail_prefs


def test_install_skips_a_missing_mail_package(monkeypatch):
    monkeypatch.setattr(wiring.importlib.util, "find_spec", lambda name: None)
    wiring.install()  # nothing to wire, nothing raised


def test_core_routes_install_the_wiring(monkeypatch):
    from aird.next import core

    calls = []
    monkeypatch.setattr(wiring, "install", lambda: calls.append("wired"))
    core.routes()
    assert calls == ["wired"]


# --------------------------------------------------------------------- timers.schedule


def test_schedule_uses_the_shared_connection_when_given_none(db):
    due = datetime.now(timezone.utc) + timedelta(hours=1)
    timer = timers.schedule(kind="booking.reminder", owner="ana", due_at=due, payload={"bookingId": "b1"}, key="booking:b1:1:60")
    assert timer["kind"] == "booking.reminder" and timer["owner"] == "ana"
    assert db.execute("SELECT COUNT(*) FROM next_timers WHERE state = 'pending'").fetchone()[0] == 1

    # The same key replaces the pending timer (booking reschedules do this).
    timers.schedule(kind="booking.reminder", owner="ana", due_at=due + timedelta(hours=1), payload={}, key="booking:b1:1:60")
    assert db.execute("SELECT COUNT(*) FROM next_timers WHERE state = 'pending'").fetchone()[0] == 1


def test_schedule_refuses_naive_times_and_a_closed_database(db, monkeypatch):
    import aird.constants as constants

    with pytest.raises(ValueError, match="time zone"):
        timers.schedule(kind="booking.reminder", owner="ana", due_at=datetime(2027, 1, 1, 9, 0), payload={})
    monkeypatch.setattr(constants, "DB_CONN", None, raising=False)
    with pytest.raises(RuntimeError, match="not open"):
        timers.schedule(kind="booking.reminder", owner="ana", due_at=datetime.now(timezone.utc), payload={})


# --------------------------------------------------------------------- public pages


def test_public_entry_tags_come_from_the_build(tmp_path):
    from aird.next.core import assets

    manifest = {
        "build": "b2",
        "entries": {
            "app": {"js": "app-A.js", "preload": [], "css": "app-C.css"},
            "public-booking": {"js": "public-booking-B.js", "preload": ["chunks/c-1.js"]},
            "public-Bad Name": {"js": "x.js"},
        },
        "sections": [],
        "files": [],
    }
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(manifest))
    shell.use_manifest(path)
    handler = types.SimpleNamespace(get_csp_nonce=lambda: "n0nce")
    try:
        assert [e.id for e in shell.current_build().public] == ["booking"]
        assert assets.public_entry_tags(handler, "booking") == (
            '<link rel="stylesheet" href="/static/app/app-C.css">'
            '<link rel="modulepreload" href="/static/app/public-booking-B.js">'
            '<link rel="modulepreload" href="/static/app/chunks/c-1.js">'
            '<script type="module" nonce="n0nce" src="/static/app/public-booking-B.js"></script>'
        )
        assert assets.public_entry_tags(handler, "p2p") == ""
        assert assets.app_stylesheet_tag() == '<link rel="stylesheet" href="/static/app/app-C.css">'
    finally:
        shell.use_manifest(None)
    shell.use_manifest(tmp_path / "missing.json")
    try:
        assert assets.public_entry_tags(handler, "booking") == ""
        assert assets.app_stylesheet_tag() == ""
    finally:
        shell.use_manifest(None)
