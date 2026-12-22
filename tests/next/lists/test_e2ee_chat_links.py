"""Sharing an end-to-end list into a chat, or taking it back, re-syncs its key space.

``aird.plugins.collab.refs.link_ref`` / ``unlink_refs`` change who may open a
list or poll, so the list's ``list:<id>`` space must follow at once (the keys
sweep would otherwise catch up only later, and someone who lost access could
still get the next epoch's key until then).
"""

from __future__ import annotations

from unittest import mock

from tests.next.lists.test_e2ee import _E2EEBase


class ChatLinksResyncTest(_E2EEBase):
    def _calls(self):
        calls: list[str] = []
        return calls, mock.patch("aird.next.keys.members_changed", lambda _conn, space: calls.append(space))

    def test_linking_an_end_to_end_list_resyncs_its_key_space(self):
        from aird.plugins.collab import chat_access, refs

        list_id = self.e2e_list()
        conn = self.conn()
        chat_access.ensure_schema(conn)
        calls, patch = self._calls()
        with patch, mock.patch("aird.plugins.chat.autotags.linked", lambda *a, **k: None):
            refs.link_ref(conn, conversation_id="c1", kind="list", username="ana", artifact_id=list_id, member_names=["ana", "ben"])
        assert f"list:{list_id}" in calls

    def test_unlinking_an_end_to_end_list_resyncs_its_key_space(self):
        from aird.plugins.collab import chat_access, refs

        list_id = self.e2e_list()
        conn = self.conn()
        chat_access.ensure_schema(conn)
        conn.execute(
            "INSERT INTO collab_conv_refs (conversation_id, kind, artifact_id, created_by, created_at) VALUES ('c1', 'list', ?, 'ana', '2026-12-20')",
            (list_id,),
        )
        conn.commit()
        calls, patch = self._calls()
        with patch:
            removed = refs.unlink_refs(conn, "c1", [{"kind": "list", "id": list_id}])
        assert removed == 1
        assert f"list:{list_id}" in calls

    def test_a_plain_list_is_left_alone(self):
        from aird.plugins.collab import chat_access, refs

        plain = self.make_list("Groceries")["id"]
        conn = self.conn()
        chat_access.ensure_schema(conn)
        calls, patch = self._calls()
        with patch, mock.patch("aird.plugins.chat.autotags.linked", lambda *a, **k: None):
            refs.link_ref(conn, conversation_id="c1", kind="list", username="ana", artifact_id=plain, member_names=["ana", "ben"])
            refs.unlink_refs(conn, "c1", [{"kind": "list", "id": plain}])
        assert calls == []
