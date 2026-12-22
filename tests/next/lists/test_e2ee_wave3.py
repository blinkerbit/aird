"""End-to-end lists meeting the other sections (docs/build-notes/e2ee-built-E.md, "Wave 3").

Chat names never go out sealed, key spaces follow chat shares, references
and mentions go to refs as the device's lists (``tokens=``, ``mentions=``,
``push=``), and a list's meeting is an end-to-end meeting draft.
"""

from __future__ import annotations

from unittest import mock

from aird.next.lists import e2ee
from tests.next.lists.test_e2ee import _E2EEBase, push_for, sealed


class ListsMeetOtherSectionsTest(_E2EEBase):
    # --- key spaces follow chat shares

    def test_a_nudge_resyncs_an_end_to_end_lists_key_space(self):
        list_id = self.e2e_list()
        plain = self.make_list("Groceries")["id"]
        calls: list[str] = []
        with mock.patch("aird.next.keys.members_changed", lambda _conn, space: calls.append(space)):
            code, data = self.call("/api/next/lists/nudge", "POST", {"ids": [list_id, plain]})
        assert code == 200, data
        assert calls == [f"list:{list_id}"]

    def test_the_follow_switch_resyncs_the_key_space(self):
        from aird.plugins.collab import chat_access

        list_id = self.e2e_list()
        conn = self.conn()
        chat_access.ensure_schema(conn)
        conn.execute(
            "INSERT INTO collab_conv_refs (conversation_id, kind, artifact_id, created_by, created_at) VALUES ('c1', 'list', ?, 'ana', '2026-12-20')",
            (list_id,),
        )
        conn.commit()
        group = {"id": "c1", "kind": "group", "title": sealed(), "members": ["ana", "ben"]}
        calls: list[str] = []
        with mock.patch.object(chat_access, "conversation_of", lambda _viewer, _cid: group), mock.patch(
            "aird.next.keys.members_changed", lambda _conn, space: calls.append(space)
        ):
            chat_access.change(conn, kind="list", item_id=list_id, conversation_id="c1", viewer="ana", follow=True)
        assert f"list:{list_id}" in calls

    # --- chat names

    def test_a_sealed_group_name_is_never_passed_on(self):
        from aird.plugins.collab import chat_access

        name = sealed()
        conv = {"kind": "group", "title": name, "members": [{"username": "ana", "accepted": 1}, {"username": "ben", "accepted": 1}]}
        with mock.patch.object(chat_access, "_chat_on", lambda: True), mock.patch("aird.plugins.chat.db.get_conversation", lambda _viewer, _cid: conv):
            seen = chat_access.conversation_of("ana", "c1")
            assert seen is not None
            assert seen["title"] == chat_access.SEALED_GROUP and seen["sealedTitle"] == name
            list_id = self.e2e_list()
            conn = self.conn()
            chat_access.ensure_schema(conn)
            conn.execute(
                "INSERT INTO collab_chat_access (kind, item_id, conversation_id, follow, granted_json, set_by, set_at) VALUES ('list', ?, 'c1', 0, '[\"ben\"]', 'ana', 1)",
                (list_id,),
            )
            conn.commit()
            rows = chat_access.chats(conn, "list", list_id, "ana")
        assert rows and rows[0]["title"] == "a group" and rows[0]["sealedTitle"] == name
        # A plain name is passed on as before, with no new field.
        conv["title"] = "Family"
        with mock.patch.object(chat_access, "_chat_on", lambda: True), mock.patch("aird.plugins.chat.db.get_conversation", lambda _viewer, _cid: conv):
            plain = chat_access.conversation_of("ana", "c1")
        assert plain is not None and plain["title"] == "Family" and "sealedTitle" not in plain

    # --- references and mentions

    def test_references_go_as_tokens_with_the_lists_sealed_title(self):
        list_id = self.e2e_list()
        title = self.conn().execute("SELECT title FROM collab_lists WHERE id = ?", (list_id,)).fetchone()[0]
        kept: list[dict] = []

        def set_uses(_conn, *, tokens=None, **kwargs):
            kept.append({"tokens": tokens, **kwargs})
            return {"added": [], "removed": []}

        with mock.patch("aird.next.refs.uses.set_uses", set_uses):
            self.sealed_lines(list_id, refs=[{"kind": "list", "name": "abc123"}, "$$def456"])
        sealed_calls = [call for call in kept if call.get("tokens") is not None]
        assert sealed_calls, kept
        last = sealed_calls[-1]
        assert last["tokens"] == [{"kind": "list", "name": "abc123"}, "$$def456"]
        assert last["place_kind"] == "lists.item" and last["place_title"] == title

    def test_a_mention_carries_the_lines_sealed_push(self):
        list_id = self.e2e_list(participants=["ben"])
        told: list[dict] = []
        push = push_for(f"list:{list_id}")

        def on_text(_conn, *, mentions=None, before_mentions=None, push=None, **kwargs):
            told.append({"mentions": mentions, **({"push": push} if push is not None else {}), **kwargs})
            return []

        with mock.patch("aird.next.refs.mentions.on_text", on_text):
            item_id = self.sealed_lines(list_id, mentions=["ben"], refs=[], push=push)[0]["id"]
            self.update_item(list_id, item_id, text=sealed(), mentions=["ben", "cleo"], push=push_for("list:someone-else"))
        assert told[0]["mentions"] == ["ben"]
        assert told[0]["push"]["space"] == f"list:{list_id}" and told[0]["push"]["ct"] == push["ct"]
        # A push for any other space is dropped, the mention still goes.
        assert "push" not in told[1] and told[1]["mentions"] == ["ben", "cleo"]

    # --- meetings

    def test_a_meeting_on_an_end_to_end_list_is_a_sealed_draft(self):
        from aird.plugins.collab import lists_db

        list_id = self.e2e_list(participants=["ben"])
        placed: list[str] = []

        def place(_conn, _meet, _people, title, *_args, **_kwargs):
            placed.append(title)

        with mock.patch.object(lists_db, "_place_meet_on_calendars", place), mock.patch(
            "aird.plugins.meet.e2ee.changed", lambda *_a: None
        ), mock.patch("aird.plugins.meet.e2ee.ready", lambda *_a: True):
            event = lists_db.schedule_event(
                self.conn(), list_id, "ana", title=sealed(), starts_at="2026-12-24T10:00:00Z", ends_at="2026-12-24T10:30:00Z", meet=True
            )
        assert event is not None and event["meet_draft"] is True and event["meet_e2e_ready"] is True
        row = self.conn().execute("SELECT title, e2e_draft, slug FROM meets WHERE id = ?", (event["meet_id"],)).fetchone()
        assert row["title"] == "" and row["e2e_draft"] == 1 and "e2e1" not in row["slug"]
        assert placed == [e2ee.CALENDAR_TITLE]

    def test_a_meeting_on_a_plain_list_is_unchanged(self):
        from aird.plugins.collab import lists_db

        list_id = self.make_list("Trip")["id"]
        with mock.patch.object(lists_db, "_place_meet_on_calendars", lambda *_a, **_k: None):
            event = lists_db.schedule_event(
                self.conn(), list_id, "ana", title="Plan the trip", starts_at="2026-12-24T10:00:00Z", ends_at="2026-12-24T10:30:00Z", meet=True
            )
        assert event is not None and "meet_draft" not in event
        row = self.conn().execute("SELECT title FROM meets WHERE id = ?", (event["meet_id"],)).fetchone()
        assert row["title"] == "Plan the trip"
