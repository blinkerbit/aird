"""End-to-end lists on the server (docs/build-notes/e2ee-built-E.md): sealed values stored as given, plain refused.

The space ``list:<id>`` is made end-to-end here by writing its ``e2e_spaces``
row (a device would make epoch 1 through the keys routes, tested in
tests/next/keys); everything else goes through the real routes.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
from unittest import mock

import aird.constants as constants
from aird.next.lists import e2ee
from tests.next.lists.support import ListsHttpTest, now_ms


def sealed() -> str:
    """A value that looks sealed (docs/e2ee-format.md §6.1); its content doesn't matter to the server."""
    return f"e2e1.1.{secrets.token_urlsafe(12)}.{secrets.token_urlsafe(24)}"


def push_for(space: str) -> dict:
    return {"v": 1, "space": space, "e": 1, "iv": secrets.token_urlsafe(12), "ct": secrets.token_urlsafe(32)}


class _E2EEBase(ListsHttpTest):
    """Lists and e2ee on; ana, ben and cleo have turned encryption on."""

    def setUp(self):
        super().setUp()
        self.flags_on = {"lists", "e2ee"}
        from aird.next.keys.schema import ensure_schema

        conn = sqlite3.connect(constants.DB_PATH)
        ensure_schema(conn)
        for name in ("ana", "ben", "cleo"):
            conn.execute(
                "INSERT INTO e2e_accounts (username, state, keyring_json, created_at, updated_at) VALUES (?, 'on', '{}', 1, 1)", (name,)
            )
        conn.commit()
        conn.close()

    # --- helpers

    def conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(constants.DB_PATH)
        conn.row_factory = sqlite3.Row
        self.addCleanup(conn.close)
        return conn

    def make_e2e(self, list_id: str) -> None:
        """What epoch 1 does to the space (the device uploads it through the keys routes)."""
        conn = self.conn()
        conn.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) VALUES (?, 'list', ?, 'e2e', 1, 1, 1, 1) "
            "ON CONFLICT(space) DO UPDATE SET state = 'e2e', epoch = 1",
            (f"list:{list_id}", list_id),
        )
        conn.commit()

    def claim(self, user: str = "ana") -> str:
        code, data = self.call("/api/next/lists/e2ee/claim", "POST", {}, user=user)
        assert code == 200, data
        return data["id"]

    def e2e_list(self, user: str = "ana", **props) -> str:
        list_id = self.claim(user)
        self.make_e2e(list_id)
        data = self.engine("set", user=user, type="List", account="me", create={"new": {"id": list_id, "title": sealed(), "visibility": "private", **props}})
        assert not data["notCreated"], data["notCreated"]
        assert data["created"]["new"]["id"] == list_id
        return list_id

    def sealed_lines(self, list_id: str, count: int = 1, user: str = "ana", **props) -> list[dict]:
        create = {f"line-{list_id[:6]}-{n:04d}": {"text": sealed(), "order": f"a{n:04d}", **props} for n in range(count)}
        data = self.engine("set", user=user, type="ListItem", account=list_id, create=create)
        assert not data["notCreated"], data["notCreated"]
        return [data["created"][key] for key in create]


class E2EEListsTest(_E2EEBase):
    # --- flag off

    def test_flag_off_changes_nothing(self):
        self.flags_on = {"lists"}
        made = self.make_list("Groceries")
        assert "e2e" not in made
        self.add_items(made["id"], "Milk")
        assert self.call("/api/next/lists/e2ee/claim", "POST", {})[0] == 404
        tables = {row[0] for row in self.conn().execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        assert not {"next_e2e_claims", "next_e2e_pushes", "next_e2e_mentions"} & tables
        # An id in a create is still refused without the flag.
        data = self.engine("set", type="List", account="me", create={"new": {"id": "abcdefghijkl", "title": "X"}})
        assert data["notCreated"]["new"]["properties"] == ["id"]

    def test_plain_lists_keep_working_with_the_flag_on(self):
        made = self.make_list("Groceries", visibility="public")
        assert made["e2e"] is False
        self.add_items(made["id"], "Milk")
        hits = self.call("/api/next/lists/search?q=milk")[1]
        assert hits and hits["hits"]

    # --- making one

    def test_claim_then_create_an_end_to_end_list(self):
        list_id = self.claim()
        # Until the list exists its space is just the person who claimed it (epoch 1 can be made).
        assert e2ee.members(self.conn(), list_id) == {"ana"}
        self.make_e2e(list_id)
        refused = self.engine("set", type="List", account="me", create={"new": {"id": list_id, "title": "Plain title"}})
        assert refused["notCreated"]["new"]["description"] == "plain_rejected"
        title = sealed()
        made = self.engine("set", type="List", account="me", create={"new": {"id": list_id, "title": title, "notes": sealed()}})["created"]["new"]
        assert made["id"] == list_id and made["title"] == title and made["e2e"] is True and made["visibility"] == "private"
        # Its short name is random: nothing of the title.
        assert made["slug"] and "e2e1" not in made["slug"]
        assert self.conn().execute("SELECT 1 FROM next_e2e_claims WHERE id = ?", (list_id,)).fetchone() is None

    def test_someone_elses_claim_or_a_plain_space_is_refused(self):
        list_id = self.claim("ana")
        self.make_e2e(list_id)
        data = self.engine("set", user="ben", type="List", account="me", create={"new": {"id": list_id, "title": sealed()}})
        assert data["notCreated"]["new"]["description"] == "claim"
        other = self.claim("ana")
        data = self.engine("set", type="List", account="me", create={"new": {"id": other, "title": sealed()}})
        assert data["notCreated"]["new"]["description"] == "not_e2e"

    def test_public_and_server_copies_are_refused(self):
        list_id = self.claim()
        self.make_e2e(list_id)
        data = self.engine("set", type="List", account="me", create={"new": {"id": list_id, "title": sealed(), "visibility": "public"}})
        assert data["notCreated"]["new"]["properties"] == ["visibility"]
        list_id = self.e2e_list()
        data = self.engine("set", type="List", account="me", update={list_id: {"visibility": "public"}})
        assert data["notUpdated"][list_id]["properties"] == ["visibility"]
        data = self.engine("set", type="List", account="me", update={list_id: {"title": "Readable"}})
        assert data["notUpdated"][list_id]["description"] == "plain_rejected"
        # The server can't copy what it can't read: the device copies an end-to-end list.
        data = self.engine("set", type="List", account="me", create={"copy": {"title": "Copy", "copyOf": list_id}})
        assert data["notCreated"]["copy"]["properties"] == ["copyOf"]

    # --- lines

    def test_lines_take_sealed_values_only_and_keep_them_whole(self):
        list_id = self.e2e_list()
        code, data = self.call(
            "/api/next/lists/set", "POST", {"type": "ListItem", "account": list_id, "create": {"x-000001": {"text": "Milk", "order": "a0"}}}
        )
        assert code == 422 and data["error"] == "plain_rejected"
        long_text = "e2e1.1." + "A" * 16 + "." + "B" * 12_000
        made = self.sealed_lines(list_id, notes=sealed(), labels=[sealed()])
        item_id = made[0]["id"]
        self.update_item(list_id, item_id, text=long_text)
        item = next(entry for entry in self.items(list_id) if entry["id"] == item_id)
        assert item["text"] == long_text and len(item["labels"]) == 1 and e2ee.sealed_ok(item["labels"][0])
        # The op log and the activity hold the sealed values only.
        conn = self.conn()
        for row in conn.execute("SELECT payload_json FROM list_ops WHERE list_id = ?", (list_id,)):
            payload = json.loads(row[0] or "{}")
            for key in ("content", "text"):
                if payload.get(key):
                    assert e2ee.sealed_ok(payload[key]), payload
        texts = [row[0] for row in conn.execute("SELECT text FROM list_activity WHERE list_id = ? AND item_id = ?", (list_id, item_id))]
        # Kept whole (a clipped sealed value couldn't be opened).
        assert texts and all(text == "" or e2ee.sealed_ok(text) for text in texts) and long_text in texts
        # Search leaves it out; the device searches it.
        assert self.call("/api/next/lists/search?q=e2e1")[1]["hits"] == []

    def test_newest_edit_wins_on_sealed_values(self):
        list_id = self.e2e_list(participants=["ben"])
        item_id = self.sealed_lines(list_id)[0]["id"]
        now = now_ms()
        newer, older = sealed(), sealed()
        self.update_item(list_id, item_id, user="ben", text=newer, editedAt=now, sent_at=now)
        self.update_item(list_id, item_id, text=older, editedAt=now - 60_000, sent_at=now)
        item = next(entry for entry in self.items(list_id) if entry["id"] == item_id)
        assert item["text"] == newer

    def test_mentions_and_refs_come_as_lists(self):
        list_id = self.e2e_list(participants=["ben"])
        told: list[dict] = []

        def on_text(_conn, **kwargs):
            told.append(kwargs)
            return []

        with mock.patch("aird.next.refs.mentions.on_text", on_text):
            item_id = self.sealed_lines(list_id, mentions=["ben"], refs=[])[0]["id"]
            self.update_item(list_id, item_id, text=sealed(), mentions=["ben", "cleo"])
        assert told, "mentions were not passed on"
        last = told[-1]
        # Nothing is read from the sealed text: the names come from the device.
        if "mentions" in last:
            assert last["mentions"] == ["ben", "cleo"] and last["before_mentions"] == ["ben"]
        else:
            assert last["after"] == "@ben @cleo" and last["before"] == "@ben"
        assert last["excerpt"] == "" and last["place_title"] == ""

    # --- people and keys

    def test_membership_changes_reach_the_key_space(self):
        list_id = self.e2e_list()
        self.engine("set", type="List", account="me", update={list_id: {"participants": ["ben"]}})
        members = {row[0] for row in self.conn().execute("SELECT member FROM e2e_space_members WHERE space = ?", (f"list:{list_id}",))}
        assert members == {"ana", "ben"}
        calls: list[str] = []
        with mock.patch("aird.next.keys.members_changed", lambda _conn, space: calls.append(space)):
            item_id = self.sealed_lines(list_id)[0]["id"]
            self.update_item(list_id, item_id, members=["cleo"])
        assert f"list:{list_id}" in calls
        self.engine("set", type="List", account="me", update={list_id: {"participants": []}})
        members = {row[0] for row in self.conn().execute("SELECT member FROM e2e_space_members WHERE space = ?", (f"list:{list_id}",))}
        assert "ben" not in members

    def test_deleting_forgets_the_space(self):
        list_id = self.e2e_list()
        self.engine("set", type="List", account="me", destroy=[list_id])
        assert self.conn().execute("SELECT 1 FROM e2e_spaces WHERE space = ?", (f"list:{list_id}",)).fetchone() is None

    # --- what the server says without the text

    def test_old_android_is_told_to_update(self):
        list_id = self.e2e_list()
        self.sealed_lines(list_id)
        plain = self.make_list("Plain")

        def get(agent: str, type_: str, account: str):
            response = self.fetch(
                "/api/next/lists/get",
                method="POST",
                body=json.dumps({"type": type_, "account": account, "ids": None}),
                headers={"X-Test-User": "ana", "Cookie": "_xsrf=0123456789abcdef0123456789abcdef", "X-XSRFToken": "0123456789abcdef0123456789abcdef", "User-Agent": agent},
            )
            return json.loads(response.body)

        old = {record["id"]: record for record in get("AirdAndroid/3.0.4", "List", "me")["list"]}
        assert old[list_id]["e2e"] == e2ee.REQUIRED_APP_UPDATE and old[plain["id"]]["e2e"] is False
        assert all(item["e2e"] == e2ee.REQUIRED_APP_UPDATE for item in get("AirdAndroid/3.0.4", "ListItem", list_id)["list"])
        new = {record["id"]: record for record in get("AirdAndroid/3.1.0 e2ee/1", "List", "me")["list"]}
        assert new[list_id]["e2e"] is True

    def test_preview_sends_people_to_the_app(self):
        list_id = self.e2e_list()
        code, data = self.call(f"/api/next/lists/{list_id}/preview")
        assert code == 409 and data["error"] == "e2e"

    def test_calendar_copies_and_invites_carry_no_text(self):
        list_id = self.e2e_list()
        from aird.plugins.collab import lists_db

        conn = self.conn()
        assert lists_db.invite_text(conn, list_id, "", "", "https://example.test/x").startswith(e2ee.INVITE_TEXT)
        assert lists_db._out_title(conn, list_id, sealed()) == e2ee.CALENDAR_TITLE
        saved: list[dict] = []
        with mock.patch("aird.mail.bridge._enabled", lambda: True), mock.patch(
            "aird.mail.bridge.save_event", lambda *args, **kwargs: saved.append(kwargs) or "uid"
        ), mock.patch("aird.mail.bridge.mailbox_address", lambda *_a, **_k: "ana@example.test"), mock.patch(
            "aird.mail.bridge.remove_source", lambda *_a, **_k: None
        ):
            item_id = self.sealed_lines(list_id, dueAt="2026-12-24T10:00:00Z")[0]["id"]
            saved.clear()
            e2ee.sync_calendar(conn, "ana", item_id)
        assert saved, "no calendar copy"
        for event in saved:
            assert event.get("title") == e2ee.CALENDAR_TITLE and "e2e1" not in json.dumps(event)

    # --- reminders and alerts

    def test_a_due_reminder_sends_the_sealed_push_with_general_words(self):
        list_id = self.e2e_list(participants=["ben"])
        space = f"list:{list_id}"
        remind = push_for(space)
        item_id = self.sealed_lines(list_id, remindPush=remind)[0]["id"]
        sent: list[dict] = []

        def put(_conn, username, **fields):
            sent.append({"username": username, **fields})
            return {"id": 1}

        from aird.plugins.collab import reminders

        with mock.patch("aird.next.notifications.store.put", put), mock.patch(
            "aird.next.notifications.store.mode", lambda *_a: "push"
        ), mock.patch.object(reminders, "is_reminders_enabled", lambda: True), mock.patch(
            "aird.plugins.collab.lists_db.claim_due_reminders", lambda _conn: [{"list_id": list_id, "item_id": item_id, "text": "ignored"}]
        ), mock.patch("aird.plugins.collab.reminders.notify_event") as plain:
            assert reminders.fire_due_reminders() == 1
        plain.assert_not_called()
        assert {entry["username"] for entry in sent} == {"ana", "ben"}
        for entry in sent:
            assert entry["title"] == "Aird" and entry["body"] == "A list reminder is due"
            assert entry["sealed"]["ct"] == remind["ct"] and entry["kind"] == "list.reminder" and entry["push"] is True

    def test_a_push_for_another_space_is_not_kept(self):
        list_id = self.e2e_list()
        item_id = self.sealed_lines(list_id, remindPush=push_for("list:someoneelse"))[0]["id"]
        assert e2ee.push_of(self.conn(), e2ee.KIND, item_id, "remind") is None
        self.update_item(list_id, item_id, remindPush=push_for(f"list:{list_id}"))
        assert e2ee.push_of(self.conn(), e2ee.KIND, item_id, "remind") is not None
        self.update_item(list_id, item_id, remindPush=None)
        assert e2ee.push_of(self.conn(), e2ee.KIND, item_id, "remind") is None

    def test_change_alert_names_no_title(self):
        from aird.next.core import settings
        from aird.plugins.collab import list_activity

        settings.ensure_schema(self.conn())
        list_id = self.e2e_list(participants=["ben"])
        self.engine("seen", user="ben", listId=list_id)
        alert = push_for(f"list:{list_id}")
        item_id = self.sealed_lines(list_id)[0]["id"]
        self.update_item(list_id, item_id, done=True, push=alert)
        sent: list[dict] = []

        def put(_conn, username, **fields):
            sent.append({"username": username, **fields})
            return {"id": 1}

        with mock.patch("aird.next.notifications.store.put", put):
            list_activity.send_due_alerts(self.conn(), now=now_ms() + list_activity.LONGEST_MS + 1000)
        assert sent, "no alert"
        for entry in sent:
            assert entry["title"] == "Aird" and entry["body"].endswith("changed a list")
            assert entry["sealed"]["ct"] == alert["ct"]


class SealedMigrationTest(_E2EEBase):
    """``migrate`` (the signed route's work; the signature itself is checked by the keys package)."""

    def test_unsigned_migration_is_refused(self):
        code, _data = self.call("/api/next/lists/e2ee/migrate", "PUT", {"lists": []})
        assert code in (401, 403)

    def test_moves_lines_then_the_list_and_drops_the_plain_copies(self):
        from aird.next.lists import e2ee_handlers

        made = self.make_list("Groceries", visibility="private", participants=["ben"])
        list_id = made["id"]
        lines = self.add_items(list_id, "Milk", "Eggs")
        self.update_item(list_id, lines[0]["id"], text="Oat milk")
        self.make_e2e(list_id)
        conn = self.conn()
        stamps = {row["id"]: row["updated_at"] for row in conn.execute("SELECT id, updated_at FROM list_items WHERE list_id = ?", (list_id,))}
        first, second = (line["id"] for line in lines)
        reply = e2ee_handlers.migrate(
            conn,
            "ana",
            lists=[],
            items=[
                {"listId": list_id, "id": first, "ifMatch": stamps[first], "text": sealed(), "labels": []},
                {"listId": list_id, "id": second, "ifMatch": "stale", "text": sealed()},
            ],
            events=[],
        )
        assert reply["done"]["items"] == [first] and second in reply["conflicts"]
        # A plain value is refused, and someone else's list too.
        assert e2ee_handlers.migrate(conn, "ana", lists=[], items=[{"listId": list_id, "id": second, "ifMatch": stamps[second], "text": "Eggs"}], events=[])["refused"] == {second: "plain_rejected"}
        assert e2ee_handlers.migrate(conn, "ben", lists=[], items=[{"listId": list_id, "id": second, "ifMatch": stamps[second], "text": sealed()}], events=[])["refused"] == {second: "not_owner"}
        # Resuming: the line left over goes now, then the list.
        e2ee_handlers.migrate(conn, "ana", lists=[], items=[{"listId": list_id, "id": second, "ifMatch": stamps[second], "text": sealed()}], events=[])
        updated = conn.execute("SELECT updated_at FROM collab_lists WHERE id = ?", (list_id,)).fetchone()[0]
        old_slug = conn.execute("SELECT slug FROM collab_lists WHERE id = ?", (list_id,)).fetchone()[0]
        from aird.next.notifications import store as feed

        feed.ensure_schema(conn)
        conn.execute(
            "INSERT INTO notifications (id, username, kind, group_key, title, body, url, created_at, updated_at) "
            "VALUES ('n1', 'ben', 'k', ?, 'Groceries', 'Oat milk is due', '', 1, 1)",
            (f"list:{list_id}:remind",),
        )
        conn.commit()
        reply = e2ee_handlers.migrate(conn, "ana", lists=[{"id": list_id, "ifMatch": updated, "title": sealed(), "notes": ""}], items=[], events=[])
        assert reply["done"]["lists"] == [list_id]
        # Moved after its space had a key: the old plain feed item about it goes too.
        assert tuple(conn.execute("SELECT title, body FROM notifications WHERE id = 'n1'").fetchone()) == ("A list", "Open Aird to read this")
        row = conn.execute("SELECT title, slug FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
        assert e2ee.sealed_ok(row["title"]) and row["slug"] != old_slug and "groceries" not in row["slug"]
        assert conn.execute("SELECT COUNT(*) FROM list_ops WHERE list_id = ?", (list_id,)).fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM list_activity WHERE list_id = ?", (list_id,)).fetchone()[0] == 0
        texts = [row[0] for row in conn.execute("SELECT text FROM list_items WHERE list_id = ?", (list_id,))]
        assert all(e2ee.sealed_ok(text) for text in texts)

    def test_random_short_names(self):
        from aird.plugins.collab.slugs import clean_slug

        names = {clean_slug("", sealed()) for _ in range(5)}
        assert len(names) > 1 and all("e2e1" not in name for name in names)
        assert clean_slug("", "Groceries").startswith("groceries-")
