"""New flags default off; new plugins stay hidden until the shell flag is on."""

from __future__ import annotations

from aird import constants
from aird.next import flags
from aird.plugins import access


def test_every_new_flag_exists_and_is_off():
    for name in flags.ALL:
        assert constants.FEATURE_FLAGS.get(name) is False, name


def test_new_plugins_are_hidden_until_the_shell_is_on(monkeypatch):
    new_ids = {access.PLUGIN_MAIL, access.PLUGIN_CALENDAR, access.PLUGIN_CONTACTS, access.PLUGIN_BOOKING}
    monkeypatch.setattr(flags, "enabled", lambda name: False)
    assert not new_ids & {item["id"] for item in access.catalog()}
    monkeypatch.setattr(flags, "enabled", lambda name: name == flags.NEXT_SHELL)
    shown = {item["id"]: item for item in access.catalog()}
    assert new_ids <= set(shown)
    assert shown["mail"]["flag"] == flags.MAIL_CLIENT
    assert all(shown[pid]["audience"] == "user" for pid in new_ids)


def test_new_plugins_default_to_everyone():
    for pid in ("mail", "calendar", "contacts", "booking"):
        assert access.get_assignment(None, pid)["scope"] == access.SCOPE_ALL
