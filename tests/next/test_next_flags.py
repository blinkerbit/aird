"""New flags default off; the new sections are plugins like the others."""

from __future__ import annotations

from aird import constants
from aird.next import flags
from aird.plugins import access


def test_every_new_flag_exists_and_is_off():
    # Flags in DEFAULT_ON (references) start on; every other new flag starts off.
    for name in set(flags.ALL) - flags.DEFAULT_ON:
        assert constants.FEATURE_FLAGS.get(name) is False, name
    for name in flags.DEFAULT_ON:
        assert constants.FEATURE_FLAGS.get(name) is True, name


def test_new_plugins_are_listed(monkeypatch):
    new_ids = {access.PLUGIN_MAIL, access.PLUGIN_CALENDAR, access.PLUGIN_CONTACTS, access.PLUGIN_BOOKING}
    monkeypatch.setattr(flags, "enabled", lambda name: False)
    shown = {item["id"]: item for item in access.catalog()}
    assert new_ids <= set(shown)
    assert shown["mail"]["flag"] == flags.MAIL_CLIENT
    assert all(shown[pid]["audience"] == "user" for pid in new_ids)


def test_new_plugins_default_to_everyone():
    for pid in ("mail", "calendar", "contacts", "booking"):
        assert access.get_assignment(None, pid)["scope"] == access.SCOPE_ALL
