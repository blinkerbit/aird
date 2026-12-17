"""A list reminder names the line it is about, so apps can open on that line."""

from __future__ import annotations

from unittest import mock

from aird.notifications import engine
from aird.plugins.chat import db as chat_db
from aird.plugins.collab import live, reminders


class _Conn:
    def close(self):
        pass


def test_a_due_reminder_passes_its_line_on():
    due = [{"list_id": "L1", "item_id": "I7", "text": "Buy milk", "title": "Shop"}]
    with (
        mock.patch.object(reminders, "is_reminders_enabled", return_value=True),
        mock.patch.object(reminders, "collab_conn", return_value=_Conn()),
        mock.patch.object(reminders.lists_db, "claim_due_reminders", return_value=due),
        mock.patch.object(reminders, "notify_event") as notify,
    ):
        assert reminders.fire_due_reminders() == 1
    kwargs = notify.call_args.kwargs
    assert kwargs["artifact_id"] == "L1"
    assert kwargs["item_id"] == "I7"
    assert kwargs["preview"] == "Buy milk is due"


def _sent(item_id: str = "") -> dict:
    with (
        mock.patch.object(live, "audience_names", return_value={"ann"}),
        mock.patch.object(live, "_place", return_value=("Shop", "/lists?id=L1", "")),
        mock.patch.object(chat_db, "resolve_user_id", return_value=3),
        mock.patch.object(engine, "deliver") as deliver,
    ):
        live._notify_event(
            None, kind="list", artifact_id="L1", actor="", preview="Buy milk is due",
            recipients=None, item_id=item_id,
        )
    return deliver.call_args.kwargs["socket_payload"]


def test_the_socket_frame_carries_the_line_id():
    frame = _sent("I7")
    assert frame["collab_item_id"] == "I7"
    assert frame["collab_id"] == "L1"


def test_other_notices_have_no_line_id():
    assert "collab_item_id" not in _sent()
