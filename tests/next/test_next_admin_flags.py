"""The old admin page lists the new web app's flags (aird/next/flags.py) and saves them."""

from __future__ import annotations

from unittest import mock

import tornado.template

from aird.constants import FEATURE_FLAGS
from aird.handlers import admin_handlers
from aird.next import flags


class _Form:
    def __init__(self, on):
        self.on = set(on)

    def get_argument(self, name, default=None):
        return "on" if name in self.on else default


def test_saving_the_form_sets_every_new_flag():
    with (
        mock.patch.dict(FEATURE_FLAGS),
        mock.patch.object(admin_handlers, "chat_library_available", return_value=True),
        mock.patch.object(admin_handlers, "calls_library_available", return_value=True),
        mock.patch.object(admin_handlers, "gitlab_library_available", return_value=True),
    ):
        FEATURE_FLAGS[flags.MAIL_CLIENT] = True
        admin_handlers._apply_admin_feature_flags(_Form({flags.NEXT_SHELL, "file_upload"}))
        assert FEATURE_FLAGS[flags.NEXT_SHELL] is True
        assert FEATURE_FLAGS[flags.MAIL_CLIENT] is False
        assert all(name in FEATURE_FLAGS for name in flags.ALL)


def test_the_admin_page_has_a_toggle_for_each():
    loader = tornado.template.Loader(str(admin_handlers.__file__).rsplit("/handlers/", 1)[0] + "/templates")
    code = loader.load("admin.html").code
    assert "from aird.next.flags import DESCRIPTIONS" in code
    assert set(flags.LABELS) == set(flags.DESCRIPTIONS)
