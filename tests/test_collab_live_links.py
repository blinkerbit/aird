"""Polls, lists and the new app: notification links, live topics, the preview page.

- A notification about a poll or list opens it (/polls?id=…, /lists?id=…).
- Changes made by old code (old pages, chat cards, reminders) also reach the
  new app's live topics through the section's changed_elsewhere() hook, unless
  the new app made the change and published them itself.
- /lists/<id>/preview is answered by the new guest page once the build has it.
"""

from __future__ import annotations

import sqlite3
from unittest.mock import MagicMock, patch

import pytest

from aird.plugins.collab import live


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(
        """
        CREATE TABLE polls (id TEXT PRIMARY KEY, question TEXT);
        CREATE TABLE collab_lists (id TEXT PRIMARY KEY, title TEXT);
        CREATE TABLE meets (id TEXT PRIMARY KEY, title TEXT, slug TEXT);
        CREATE TABLE collab_conv_refs (kind TEXT, artifact_id TEXT, conversation_id TEXT, created_at TEXT);
        INSERT INTO polls VALUES ('p 1', 'Lunch?');
        INSERT INTO collab_lists VALUES ('L1', 'Groceries');
        INSERT INTO meets VALUES ('m1', 'Standup', 'standup-x');
        """
    )
    yield db
    db.close()


def test_a_poll_or_list_notification_opens_it(conn):
    assert live._place(conn, "poll", "p 1")[:2] == ("Lunch?", "/polls?id=p%201")
    assert live._place(conn, "list", "L1")[:2] == ("Groceries", "/lists?id=L1")
    assert live._place(conn, "meet", "m1")[:2] == ("Standup", "/meet/standup-x")


def test_a_deleted_poll_or_list_links_to_the_overview(conn):
    assert live._place(conn, "list", "gone")[1] == "/lists"
    assert live._place(conn, "poll", "gone")[1] == "/polls"


def test_old_writers_reach_the_new_apps_live_topics(conn):
    changed = MagicMock()
    with patch.object(live, "_fanout") as fanout, patch(
        "aird.next.hooks.optional", side_effect=lambda module, name: changed if (module, name) == ("aird.next.lists.live", "changed_elsewhere") else None
    ):
        live.notify_changed(conn, "list", "L1")
    fanout.assert_called_once_with(conn, "list", "L1")
    changed.assert_called_once_with(conn, "L1")


def test_the_new_app_publishes_its_own_changes_once(conn):
    changed = MagicMock()
    with patch.object(live, "_fanout") as fanout, patch("aird.next.hooks.optional", return_value=changed):
        live.notify_changed(conn, "list", "L1", new_topics=False)
    fanout.assert_called_once()
    changed.assert_not_called()


def test_no_hook_for_meetings_or_sections_not_merged_yet(conn):
    with patch.object(live, "_fanout"), patch("aird.next.hooks.optional", return_value=None) as optional:
        live.notify_changed(conn, "meet", "m1")
        live.notify_changed(conn, "poll", "p 1")
    assert [c.args for c in optional.call_args_list] == [("aird.next.polls.live", "changed_elsewhere")]


def test_a_hook_that_writes_again_is_not_called_again(conn):
    def changed(db, artifact_id):
        live.notify_changed(db, "list", artifact_id)  # say it announces through the old path too

    hook = MagicMock(side_effect=changed)
    with patch.object(live, "_fanout") as fanout, patch("aird.next.hooks.optional", return_value=hook):
        live.notify_changed(conn, "list", "L1")
    hook.assert_called_once_with(conn, "L1")
    assert fanout.call_count == 2  # old pages still hear of both writes
    with patch.object(live, "_fanout"), patch("aird.next.hooks.optional", return_value=hook):
        live.notify_changed(conn, "list", "L1")  # and the guard was let go
    assert hook.call_count == 2


def test_a_failing_hook_never_fails_the_writer(conn):
    with patch.object(live, "_fanout"), patch("aird.next.hooks.optional", return_value=MagicMock(side_effect=RuntimeError("boom"))):
        live.notify_changed(conn, "poll", "p 1")  # no raise


def _preview_handler(signed_in: bool = False):
    from aird.plugins.lists.handlers import ListPreviewHandler

    handler = ListPreviewHandler.__new__(ListPreviewHandler)
    handler.get_argument = MagicMock(side_effect=lambda name, default="": "item9" if name == "item" else default)
    handler.render = MagicMock()
    handler.set_header = MagicMock()
    handler.set_status = MagicMock()
    handler.write = MagicMock()
    handler._current_user = {"username": "ana"} if signed_in else None
    handler.application = MagicMock(settings={"db_conn": MagicMock()})
    return handler


def test_the_new_guest_page_answers_the_preview_link():
    handler = _preview_handler()
    with patch("aird.plugins.lists.handlers.is_lists_enabled", return_value=True), patch(
        "aird.next.hooks.served_by", return_value=True
    ) as served:
        handler.get("L1")
    served.assert_called_once_with("aird.next.lists.preview", "render_page", handler, "L1", "item9")
    handler.render.assert_not_called()


def test_the_old_preview_answers_while_the_build_has_no_guest_page():
    handler = _preview_handler()
    with patch("aird.plugins.lists.handlers.is_lists_enabled", return_value=True), patch(
        "aird.next.hooks.served_by", return_value=False
    ):
        handler.get("L1")
    handler.render.assert_called_once()
    assert handler.render.call_args.kwargs["signed_in"] is False
