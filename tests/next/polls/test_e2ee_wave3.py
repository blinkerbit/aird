"""End-to-end polls meeting the other sections (docs/build-notes/e2ee-built-E.md, "Wave 3").

References and mentions go to refs under the plain poll's place kind, with
the sealed question whole and the device's push; a plain-poll question is no
longer cut before refs sees it; chat shares re-sync the key space.
"""

from __future__ import annotations

import secrets
from unittest import mock

from aird.next.polls import refs as poll_refs
from tests.next.polls.test_e2ee import _E2EEBase, options, sealed


def push_for(space: str) -> dict:
    return {"v": 1, "space": space, "e": 1, "iv": secrets.token_urlsafe(12), "ct": secrets.token_urlsafe(32)}


class PollsMeetOtherSectionsTest(_E2EEBase):
    def test_references_and_mentions_go_as_lists_under_polls_poll(self):
        kept: list[dict] = []
        told: list[dict] = []

        def set_uses(_conn, *, tokens=None, **kwargs):
            kept.append({"tokens": tokens, **kwargs})
            return {"added": [], "removed": []}

        def on_text(_conn, *, mentions=None, before_mentions=None, push=None, **kwargs):
            told.append({"mentions": mentions, "push": push, **kwargs})
            return []

        poll_id = self.claim()
        self.make_e2e(poll_id)
        question = sealed()
        push = push_for(f"poll:{poll_id}")
        with mock.patch("aird.next.refs.uses.set_uses", set_uses), mock.patch("aird.next.refs.mentions.on_text", on_text):
            data = self.engine(
                "set",
                create={
                    "new": {
                        "id": poll_id,
                        "question": question,
                        "options": options(),
                        "visibility": "private",
                        "people": ["ben"],
                        "mentions": ["ben"],
                        "refs": [{"kind": "list", "name": "abc123"}],
                        "push": push,
                    }
                },
            )
        assert not data["notCreated"], data["notCreated"]
        assert kept and kept[-1]["place_kind"] == poll_refs.POLL and kept[-1]["place_title"] == question
        assert kept[-1]["tokens"] == [{"kind": "list", "name": "abc123"}]
        assert told and told[-1]["place_kind"] == poll_refs.POLL and told[-1]["mentions"] == ["ben"]
        assert told[-1]["push"]["ct"] == push["ct"]

    def test_a_plain_question_reaches_refs_whole_and_a_sealed_one_is_not_parsed(self):
        kept: list[dict] = []
        with mock.patch("aird.next.refs.uses.set_uses", lambda _conn, **kwargs: kept.append(kwargs) or {"added": [], "removed": []}):
            long_question = "Which day? " + "x" * 400
            self.make_poll(question=long_question)
        assert kept and kept[-1]["place_title"] == long_question  # refs clips plain titles itself
        ctx = mock.Mock(conn=self.conn(), main=None, username="ana")
        poll_id = self.e2e_poll()["id"]
        kept.clear()
        with mock.patch("aird.next.refs.uses.set_uses", lambda _conn, **kwargs: kept.append(kwargs)):
            poll_refs.question_saved(ctx, poll_id)
        assert kept == []

    def test_sync_route_resyncs_the_key_space_for_people_who_may_open_it(self):
        poll_id = self.e2e_poll(people=["ben"])["id"]
        calls: list[str] = []
        with mock.patch("aird.next.keys.members_changed", lambda _conn, space: calls.append(space)):
            code, data = self.call("/api/next/polls/e2ee/sync", "POST", {"ids": [poll_id]}, user="ben")
            assert code == 200 and data["synced"] == [poll_id]
            code, data = self.call("/api/next/polls/e2ee/sync", "POST", {"ids": [poll_id]}, user="cleo")
            assert code == 200 and data["synced"] == []
        assert calls == [f"poll:{poll_id}"]

    def test_sync_route_is_off_with_the_flag(self):
        self.flags_on = {"polls"}
        assert self.call("/api/next/polls/e2ee/sync", "POST", {"ids": ["x"]})[0] == 404
