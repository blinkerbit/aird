"""End-to-end polls on the server (docs/build-notes/e2ee-built-E.md): sealed question and options, plain refused."""

from __future__ import annotations

import json
import secrets
import sqlite3
from unittest import mock

import aird.constants as constants
from aird.next.polls import e2ee
from tests.next.polls.support import XSRF, PollsHttpTest


def sealed() -> str:
    return f"e2e1.1.{secrets.token_urlsafe(12)}.{secrets.token_urlsafe(24)}"


def options(*ids: str) -> list[dict]:
    return [{"id": option_id, "label": sealed()} for option_id in ids or ("opt-aaaa", "opt-bbbb")]


class _E2EEBase(PollsHttpTest):
    """Polls and e2ee on; ana, ben and cleo have turned encryption on (helpers only, no tests)."""

    def setUp(self):
        super().setUp()
        self.flags_on = {"polls", "e2ee"}
        from aird.next.keys.schema import ensure_schema

        conn = sqlite3.connect(constants.DB_PATH)
        ensure_schema(conn)
        for name in ("ana", "ben", "cleo"):
            conn.execute(
                "INSERT INTO e2e_accounts (username, state, keyring_json, created_at, updated_at) VALUES (?, 'on', '{}', 1, 1)", (name,)
            )
        conn.commit()
        conn.close()

    def conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(constants.DB_PATH)
        conn.row_factory = sqlite3.Row
        self.addCleanup(conn.close)
        return conn

    def make_e2e(self, poll_id: str) -> None:
        conn = self.conn()
        conn.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) VALUES (?, 'poll', ?, 'e2e', 1, 1, 1, 1) "
            "ON CONFLICT(space) DO UPDATE SET state = 'e2e', epoch = 1",
            (f"poll:{poll_id}", poll_id),
        )
        conn.commit()

    def claim(self, user: str = "ana") -> str:
        code, data = self.call("/api/next/polls/e2ee/claim", "POST", {}, user=user)
        assert code == 200, data
        return data["id"]

    def e2e_poll(self, user: str = "ana", **props) -> dict:
        poll_id = self.claim(user)
        self.make_e2e(poll_id)
        data = self.engine("set", user=user, create={"new": {"id": poll_id, "question": sealed(), "options": options(), "visibility": "private", **props}})
        assert not data["notCreated"], data["notCreated"]
        return data["created"]["new"]


class E2EEPollsTest(_E2EEBase):
    def test_flag_off_changes_nothing(self):
        self.flags_on = {"polls"}
        made = self.make_poll()
        assert "e2e" not in made
        assert self.call("/api/next/polls/e2ee/claim", "POST", {})[0] == 404
        data = self.engine("set", create={"new": {"id": "abcdefghijkl", "question": "Q?", "options": ["A", "B"]}})
        assert data["notCreated"]["new"]["properties"] == ["id"]

    def test_claim_then_create_with_sealed_question_and_options(self):
        poll_id = self.claim()
        assert e2ee.members(self.conn(), poll_id) == {"ana"}
        self.make_e2e(poll_id)
        plain = self.engine("set", create={"new": {"id": poll_id, "question": "Where?", "options": options()}})
        assert plain["notCreated"]["new"]["description"] == "plain_rejected"
        mixed = self.engine("set", create={"new": {"id": poll_id, "question": sealed(), "options": [{"id": "opt-aaaa", "label": "Dosa"}, {"id": "opt-bbbb", "label": sealed()}]}})
        assert mixed["notCreated"]["new"]["properties"] == ["options"]
        question = sealed()
        labels = options("opt-1111", "opt-2222", "opt-3333")
        made = self.engine("set", create={"new": {"id": poll_id, "question": question, "options": labels}})["created"]["new"]
        assert made["id"] == poll_id and made["question"] == question and made["e2e"] is True and made["visibility"] == "private"
        assert [option["label"] for option in made["options"]] == [entry["label"] for entry in labels]
        assert [option["id"] for option in made["options"]] == ["opt-1111", "opt-2222", "opt-3333"]
        assert "e2e1" not in made["slug"]
        # Votes work as before (they are plain).
        voted = self.vote(poll_id, "opt-2222")
        assert voted["updated"][poll_id]["myVotes"] == ["opt-2222"]

    def test_public_plain_edits_and_old_routes_are_refused(self):
        made = self.e2e_poll()
        poll_id = made["id"]
        assert self.update(poll_id, visibility="public")["notUpdated"][poll_id]["properties"] == ["visibility"]
        assert self.update(poll_id, question="Readable?")["notUpdated"][poll_id]["description"] == "plain_rejected"
        assert poll_id not in self.update(poll_id, question=sealed())["notUpdated"]
        from aird.plugins.collab import polls_db

        assert polls_db.update_poll(self.conn(), poll_id, "ana", question="Readable?") is None
        # Search leaves it out.
        code, data = self.call("/api/next/polls/search?q=e2e1")
        assert code == 200 and data["hits"] == []

    def test_people_changes_reach_the_key_space(self):
        made = self.e2e_poll()
        poll_id = made["id"]
        self.update(poll_id, people=["ben"])
        members = {row[0] for row in self.conn().execute("SELECT member FROM e2e_space_members WHERE space = ?", (f"poll:{poll_id}",))}
        assert members == {"ana", "ben"}
        self.update(poll_id, people=[])
        members = {row[0] for row in self.conn().execute("SELECT member FROM e2e_space_members WHERE space = ?", (f"poll:{poll_id}",))}
        assert "ben" not in members
        self.engine("set", destroy=[poll_id])
        assert self.conn().execute("SELECT 1 FROM e2e_spaces WHERE space = ?", (f"poll:{poll_id}",)).fetchone() is None

    def test_notifications_name_no_question(self):
        sent: list[dict] = []

        def put(_conn, username, **fields):
            sent.append({"username": username, **fields})
            return {"id": 1}

        with mock.patch("aird.next.notifications.store.put", put):
            made = self.e2e_poll(people=["ben"])
            self.vote(made["id"], "opt-aaaa", user="ben")
        assert not [entry for entry in self.told if entry[0] == made["id"]], "the plain notifier was used"
        kinds = {(entry["username"], entry["kind"]) for entry in sent}
        assert ("ben", "poll.shared") in kinds and ("ana", "poll.votes") in kinds
        assert all(entry["title"] == "A poll" and "e2e1" not in entry["body"] for entry in sent)

    def test_mentions_come_as_a_list(self):
        told: list[dict] = []
        with mock.patch("aird.next.refs.mentions.on_text", lambda _conn, **kwargs: told.append(kwargs) or []):
            made = self.e2e_poll(people=["ben"], mentions=["ben"], refs=[])
        assert told and (told[-1].get("mentions") == ["ben"] or told[-1].get("after") == "@ben")

    def test_old_android_is_told_to_update(self):
        made = self.e2e_poll()
        response = self.fetch(
            "/api/next/polls/get",
            method="POST",
            body=json.dumps({"type": "Poll", "account": "me", "ids": None}),
            headers={"X-Test-User": "ana", "Cookie": f"_xsrf={XSRF}", "X-XSRFToken": XSRF, "User-Agent": "AirdAndroid/3.0.4"},
        )
        found = {record["id"]: record for record in json.loads(response.body)["list"]}
        assert found[made["id"]]["e2e"] == "required-app-update"

    def test_references_open_the_question_field(self):
        from aird.next.refs import sealed as ref_sealed

        assert ref_sealed.title_where(self.conn(), "poll", "abc123") == ("poll:abc123", "question")

    def test_migration_seals_in_place(self):
        from aird.next.polls import handlers

        made = self.make_poll("Where to eat?", ["Dosa", "Pizza"], visibility="private", people=["ben"])
        poll_id = made["id"]
        self.vote(poll_id, made["options"][0]["id"], user="ben")
        self.make_e2e(poll_id)
        conn = self.conn()
        stamp = conn.execute("SELECT updated_at FROM polls WHERE id = ?", (poll_id,)).fetchone()[0]
        labels = [{"id": option["id"], "label": sealed()} for option in made["options"]]
        assert handlers.migrate(conn, "ana", [{"id": poll_id, "ifMatch": "old", "question": sealed(), "options": labels}])["conflicts"]
        assert handlers.migrate(conn, "ana", [{"id": poll_id, "ifMatch": stamp, "question": "Plain", "options": labels}])["refused"] == {poll_id: "plain_rejected"}
        assert handlers.migrate(conn, "ana", [{"id": poll_id, "ifMatch": stamp, "question": sealed(), "options": labels[:1]}])["refused"] == {poll_id: "plain_rejected"}
        assert handlers.migrate(conn, "ben", [{"id": poll_id, "ifMatch": stamp, "question": sealed(), "options": labels}])["refused"] == {poll_id: "not_owner"}
        reply = handlers.migrate(conn, "ana", [{"id": poll_id, "ifMatch": stamp, "question": sealed(), "options": labels}])
        assert reply["done"] == [poll_id]
        row = conn.execute("SELECT question, slug FROM polls WHERE id = ?", (poll_id,)).fetchone()
        assert e2ee.sealed_ok(row["question"]) and "where" not in row["slug"]
        # Votes stay with their options.
        assert conn.execute("SELECT COUNT(*) FROM poll_votes WHERE poll_id = ?", (poll_id,)).fetchone()[0] == 1

    def test_migration_takes_the_records_own_time(self):
        """The record's updatedAt is to the second; the stored time may carry microseconds."""
        from aird.next.polls import handlers, records

        made = self.make_poll("Lunch?", ["Yes", "No"], visibility="private", people=["ben"])
        poll_id = made["id"]
        self.make_e2e(poll_id)
        conn = self.conn()
        conn.execute("UPDATE polls SET updated_at = ? WHERE id = ?", ("2026-12-20T10:11:12.345678+00:00", poll_id))
        conn.commit()
        stamp = records.iso("2026-12-20T10:11:12.345678+00:00")
        assert stamp == "2026-12-20T10:11:12Z"
        labels = [{"id": option["id"], "label": sealed()} for option in made["options"]]
        late = handlers.migrate(conn, "ana", [{"id": poll_id, "ifMatch": "2026-12-20T10:11:11Z", "question": sealed(), "options": labels}])
        assert late["conflicts"] == {poll_id: stamp}
        from aird.next.notifications import store as feed

        feed.ensure_schema(conn)
        conn.execute(
            "INSERT INTO notifications (id, username, kind, group_key, title, body, url, created_at, updated_at) "
            "VALUES ('n1', 'ben', 'k', ?, 'Lunch?', 'Vote now', '', 1, 1)",
            (f"poll:{poll_id}",),
        )
        conn.commit()
        assert handlers.migrate(conn, "ana", [{"id": poll_id, "ifMatch": stamp, "question": sealed(), "options": labels}])["done"] == [poll_id]
        # Moved after its space had a key: the old plain feed item about it goes too.
        assert tuple(conn.execute("SELECT title, body FROM notifications WHERE id = 'n1'").fetchone()) == ("A poll", "Open Aird to read this")

    def test_unsigned_migration_is_refused(self):
        code, _data = self.call("/api/next/polls/e2ee/migrate", "PUT", {"polls": []})
        assert code in (401, 403)
