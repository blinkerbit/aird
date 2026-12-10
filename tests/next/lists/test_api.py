"""Lists over HTTP: the engine's calls (get, query, changes, queryChanges, set), access, live updates, previews."""

from __future__ import annotations

import random

from aird.plugins.access import PLUGIN_LISTS, SCOPE_NONE, set_assignment
from tests.next.lists.support import ListsHttpTest, now_ms


class GateTest(ListsHttpTest):
    def test_signed_out_flag_off_and_plugin_off(self):
        assert self.call("/api/next/lists/query", "POST", {"type": "List", "account": "me"}, user=None) == (401, {"error": "auth_required"})
        self.flags_on = set()
        code, data = self.call("/api/next/lists/query", "POST", {"type": "List", "account": "me"})
        assert (code, data["error"]) == (404, "disabled")
        self.flags_on = {"lists"}
        set_assignment(self.db, PLUGIN_LISTS, SCOPE_NONE)
        code, data = self.call("/api/next/lists/query", "POST", {"type": "List", "account": "me"})
        assert (code, data["error"]) == (403, "forbidden")

    def test_bad_calls(self):
        assert self.engine("get", type="Nope", account="me", ids=None, expect=400)["detail"] == "unknown_type"
        assert self.engine("get", type="List", account="someone", ids=None, expect=404)["detail"] == "unknown_account"
        assert self.engine("get", type="ListItem", account="no such list", ids=None, expect=404)["detail"] == "unknown_account"
        assert self.engine("get", type="ListItem", account="missing1", ids=None, expect=404)["detail"] == "list"
        too_many = {f"c{n}": {"title": "x"} for n in range(201)}
        assert self.engine("set", type="List", account="me", create=too_many, expect=413)["error"] == "too_large"


class ListsTest(ListsHttpTest):
    def test_index_round_trip(self):
        empty = self.engine("query", type="List", account="me", withRecords=True)
        assert empty["ids"] == [] and empty["total"] == 0 and empty["canCalculateChanges"] is True
        made = self.make_list("Groceries", notes="Saturday")
        assert made["title"] == "Groceries" and made["notes"] == "Saturday"
        assert made["mine"] is True and made["kind"] == "todo" and made["visibility"] == "public"
        assert made["progress"] == {"done": 0, "total": 0} and made["groupId"] is None

        found = self.engine("query", type="List", account="me", withRecords=True)
        assert found["ids"] == [made["id"]] and found["records"]["list"][0]["id"] == made["id"]
        since = found["queryState"]
        assert self.engine("changes", type="List", account="me", sinceState=since)["created"] == []

        other = self.make_list("Books")
        changed = self.engine("changes", type="List", account="me", sinceState=since)
        assert changed["created"] == [other["id"]] and changed["oldState"] == since
        moved = self.engine("queryChanges", type="List", account="me", sinceQueryState=since)
        assert moved["added"] == [{"id": other["id"], "index": 0}] and moved["total"] == 2

        renamed = self.engine("set", type="List", account="me", update={made["id"]: {"title": "Food"}})
        assert renamed["updated"][made["id"]]["title"] == "Food"
        bad = self.engine("set", type="List", account="me", update={made["id"]: {"title": " ", "colour": 1}})
        assert sorted(bad["notUpdated"][made["id"]]["properties"]) == ["colour", "title"]

        unknown = self.engine("changes", type="List", account="me", sinceState="0000")
        assert unknown["cannotCalculateChanges"] is True and unknown["newState"]

    def test_sharing_access_and_leaving(self):
        private = self.make_list("Plans", visibility="private", participants=["BEN"])
        assert private["participants"] == ["ben"]
        assert self.engine("get", user="cleo", type="ListItem", account=private["id"], ids=None, expect=404)["detail"] == "list"
        assert self.engine("query", user="cleo", type="List", account="me")["ids"] == []
        assert self.engine("query", user="ben", type="List", account="me")["ids"] == [private["id"]]
        (item,) = self.add_items(private["id"], "Book tickets")

        # Participants edit items; the owner alone changes the list.
        assert self.update_item(private["id"], item["id"], user="ben", text="Book train")["updated"][item["id"]]["text"] == "Book train"
        refused = self.engine("set", user="ben", type="List", account="me", update={private["id"]: {"title": "Mine"}})
        assert refused["notUpdated"][private["id"]]["type"] == "forbidden"
        nobody = self.engine("set", type="List", account="me", update={private["id"]: {"participants": ["nobody"]}})
        assert nobody["notUpdated"][private["id"]]["properties"] == ["participants"]

        self.engine("set", type="List", account="me", update={private["id"]: {"readOnly": True}})
        locked = self.update_item(private["id"], item["id"], user="ben", text="Nope")
        assert locked["notUpdated"][item["id"]]["type"] == "forbidden"
        added = self.engine("set", user="ben", type="ListItem", account=private["id"], create={"x": {"text": "More"}})
        assert added["notCreated"]["x"]["type"] == "forbidden"

        # Ben leaves; the list stays for Ana.
        left = self.engine("set", user="ben", type="List", account="me", destroy=[private["id"]])
        assert left["destroyed"] == [private["id"]]
        assert self.engine("query", user="ben", type="List", account="me")["ids"] == []
        assert self.engine("query", type="List", account="me")["ids"] == [private["id"]]

        # Ana deletes it.
        assert self.engine("set", type="List", account="me", destroy=[private["id"]])["destroyed"] == [private["id"]]
        assert self.engine("get", type="ListItem", account=private["id"], ids=None, expect=404)["detail"] == "list"

    def test_groups(self):
        groceries = self.make_list("Groceries")
        made = self.engine("set", type="ListGroup", account="me", create={"g": {"name": "Home", "participants": ["Dee"]}})
        group = made["created"]["g"]
        assert group["name"] == "Home" and group["mine"] is True and group["participants"] == ["Dee"]
        filed = self.engine("set", type="List", account="me", update={groceries["id"]: {"groupId": group["id"]}})
        assert filed["updated"][groceries["id"]]["groupId"] == group["id"]
        # Dee sees the group (shared with them) but cannot change it.
        dee = self.engine("query", user="Dee", type="ListGroup", account="me", withRecords=True)
        assert dee["ids"] == [group["id"]] and dee["records"]["list"][0]["mine"] is False
        assert self.engine("set", user="Dee", type="ListGroup", account="me", update={group["id"]: {"name": "X"}})["notUpdated"][group["id"]]["type"] == "notFound"
        renamed = self.engine("set", type="ListGroup", account="me", update={group["id"]: {"name": "House", "sortOrder": 3}})
        assert renamed["updated"][group["id"]]["name"] == "House"
        assert self.engine("set", type="ListGroup", account="me", destroy=[group["id"]])["destroyed"] == [group["id"]]
        assert self.engine("get", type="List", account="me", ids=[groceries["id"]])["list"][0]["groupId"] is None


class ItemsTest(ListsHttpTest):
    def test_items_round_trip(self):
        groceries = self.make_list()
        list_id = groceries["id"]
        first = self.engine("query", type="ListItem", account=list_id)
        made = self.add_items(list_id, "Milk", "Eggs", "Bread")
        assert [item["text"] for item in made] == ["Milk", "Eggs", "Bread"]
        assert made[0]["id"] == f"item-{list_id[:6]}-0000" and made[0]["kind"] == "checkbox"

        page = self.engine("query", type="ListItem", account=list_id, withRecords=True, limit=2)
        assert page["total"] == 3 and len(page["ids"]) == 2 and len(page["records"]["list"]) == 2
        changed = self.engine("changes", type="ListItem", account=list_id, sinceState=first["queryState"])
        assert sorted(changed["created"]) == sorted(item["id"] for item in made)

        milk, eggs, bread = made
        state = self.engine("query", type="ListItem", account=list_id)["queryState"]
        done = self.update_item(list_id, milk["id"], done=True, editedAt=now_ms(), sent_at=now_ms())
        assert done["updated"][milk["id"]]["done"] is True
        # Bread moves to the top.
        self.update_item(list_id, bread["id"], order="a")
        assert [item["text"] for item in self.items(list_id)] == ["Bread", "Milk", "Eggs"]
        moved = self.engine("queryChanges", type="ListItem", account=list_id, sinceQueryState=state)
        assert moved["removed"] == [bread["id"]] and moved["added"] == [{"id": bread["id"], "index": 0}]
        delta = self.engine("changes", type="ListItem", account=list_id, sinceState=state)
        assert sorted(delta["updated"]) == sorted([milk["id"], bread["id"]])

        indented = self.update_item(list_id, eggs["id"], depth=1, labels=["#shop", "shop", "fresh"], notes="Free range")
        record = indented["updated"][eggs["id"]]
        assert record["depth"] == 1 and record["labels"] == ["shop", "fresh"] and record["notes"] == "Free range"
        bad = self.update_item(list_id, eggs["id"], depth=9, kind="table", order="bad key")
        assert sorted(bad["notUpdated"][eggs["id"]]["properties"]) == ["depth", "kind", "order"]

        gone = self.engine("set", type="ListItem", account=list_id, destroy=[milk["id"], "missing1"])
        assert gone["destroyed"] == [milk["id"]] and gone["notDestroyed"]["missing1"]["type"] == "notFound"
        assert [item["text"] for item in self.items(list_id)] == ["Bread", "Eggs"]
        index = self.engine("get", type="List", account="me", ids=[list_id])["list"][0]
        assert index["itemCount"] == 2 and index["progress"] == {"done": 0, "total": 2}

    def test_due_times_and_kinds(self):
        list_id = self.make_list()["id"]
        (item,) = self.add_items(list_id, "Pay rent")
        due = self.update_item(list_id, item["id"], dueAt="2026-12-20T09:00:00Z")["updated"][item["id"]]
        assert due["dueAt"].startswith("2026-12-20T09:00")
        assert self.engine("get", type="List", account="me", ids=[list_id])["list"][0]["nextDue"].startswith("2026-12-20T09:00")
        assert self.update_item(list_id, item["id"], dueAt="soon")["notUpdated"][item["id"]]["properties"] == ["dueAt"]
        cleared = self.update_item(list_id, item["id"], dueAt=None)["updated"][item["id"]]
        assert cleared["dueAt"] is None
        note = self.update_item(list_id, item["id"], kind="paragraph")["updated"][item["id"]]
        assert note["kind"] == "paragraph" and note["done"] is False

    def test_creates_are_safe_to_retry(self):
        list_id = self.make_list()["id"]
        body = {"type": "ListItem", "account": list_id, "create": {"item-retry-1": {"text": "Once", "order": "m"}}}
        first = self.engine("set", **body)
        again = self.engine("set", **body)
        assert first["created"]["item-retry-1"]["id"] == again["created"]["item-retry-1"]["id"] == "item-retry-1"
        assert [item["text"] for item in self.items(list_id)] == ["Once"]
        other = self.make_list("Other")["id"]
        taken = self.engine("set", type="ListItem", account=other, create={"item-retry-1": {"text": "Twice"}})
        assert taken["notCreated"]["item-retry-1"]["properties"] == ["id"]
        short = self.engine("set", type="ListItem", account=other, create={"x": {"text": "Short id"}})
        assert short["notCreated"]["x"]["properties"] == ["id"]

    def test_order_keys_sort_as_plain_text(self):
        list_id = self.make_list()["id"]
        keys = ["0", "9", "A", "Zz", "a", "a0", "a1", "a10", "a2", "b", "z", "~"]
        shuffled = keys[:]
        random.Random(3).shuffle(shuffled)
        create = {f"item-order-{key_index:03d}": {"text": key, "order": key} for key_index, key in enumerate(shuffled)}
        self.engine("set", type="ListItem", account=list_id, create=create)
        assert [item["order"] for item in self.items(list_id)] == sorted(keys)


class NewestEditWinsTest(ListsHttpTest):
    def setUp(self):
        super().setUp()
        self.list_id = self.make_list("Shared", visibility="private", participants=["ben"])["id"]
        (self.item,) = self.add_items(self.list_id, "Start")

    def text(self) -> str:
        return self.items(self.list_id)[0]["text"]

    def test_an_older_edit_arriving_late_loses(self):
        now = now_ms()
        self.update_item(self.list_id, self.item["id"], user="ben", text="Ben's", editedAt=now, sent_at=now)
        # Ana typed this offline a minute ago; it reaches the server now.
        late = self.update_item(self.list_id, self.item["id"], text="Ana's", done=True, editedAt=now - 60_000, sent_at=now)
        assert late["updated"][self.item["id"]]["text"] == "Ben's"
        # Fields Ben did not touch still take Ana's change.
        assert late["updated"][self.item["id"]]["done"] is True

    def test_a_slow_device_clock_keeps_its_own_edits(self):
        slow = now_ms() - 10 * 60_000  # ten minutes behind
        self.update_item(self.list_id, self.item["id"], user="ben", text="Ben's", editedAt=now_ms(), sent_at=now_ms())
        self.update_item(self.list_id, self.item["id"], text="A", editedAt=slow, sent_at=slow + 5)
        assert self.text() == "A"
        self.update_item(self.list_id, self.item["id"], text="AB", editedAt=slow + 50, sent_at=slow + 60)
        assert self.text() == "AB"

    def test_future_times_count_as_now(self):
        future = now_ms() + 3_600_000
        self.update_item(self.list_id, self.item["id"], user="ben", text="From the future", editedAt=future)
        self.update_item(self.list_id, self.item["id"], text="Later", editedAt=now_ms() + 1000, sent_at=now_ms())
        assert self.text() == "Later"


class LiveTest(ListsHttpTest):
    def test_changes_reach_everyone_who_can_open_the_list(self):
        shared = self.make_list("Shared", visibility="private", participants=["Dee"])
        hidden = self.make_list("Mine only", visibility="private")
        self.published.clear()
        self.fanned.clear()
        self.add_items(shared["id"], "One")
        item_frames = {(name, account) for name, _topic, changed, account in self.published if "ListItem" in changed}
        assert item_frames == {("ana", shared["id"]), ("Dee", shared["id"])}
        index_frames = {name for name, _topic, changed, account in self.published if account == "me" and "List" in changed}
        assert index_frames == {"ana", "Dee"}
        assert all(topic == "lists" for _name, topic, _changed, _account in self.published)
        assert ("list", shared["id"]) in self.fanned
        # Old pages get the old frame; the new topics went out above, so not a second time.
        assert self.fanned_new_topics and not any(self.fanned_new_topics)

        # The item state sent is the state a reader then gets.
        state = next(changed["ListItem"] for name, _t, changed, account in self.published if name == "Dee" and account == shared["id"])
        assert self.engine("query", user="Dee", type="ListItem", account=shared["id"])["queryState"] == state

        self.published.clear()
        self.add_items(hidden["id"], "Secret")
        assert {name for name, *_rest in self.published} == {"ana"}

        # Someone removed from a list hears that their index changed.
        self.published.clear()
        self.engine("set", type="List", account="me", update={shared["id"]: {"participants": []}})
        assert any(name == "Dee" and account == "me" for name, _t, _c, account in self.published)


    def test_old_writers_reach_the_same_people(self):
        from aird.next.lists import live
        from aird.plugins.collab.schema import collab_conn

        shared = self.make_list("Shared", visibility="private", participants=["Dee"])
        self.add_items(shared["id"], "One")
        self.published.clear()
        # What notify_changed calls after the old page, chat or a reminder changed a list.
        conn = collab_conn()
        try:
            live.changed_elsewhere(conn, shared["id"])
            live.changed_elsewhere(conn, "no-such-list")
        finally:
            conn.close()
        item_frames = {(name, account) for name, _t, changed, account in self.published if "ListItem" in changed}
        assert item_frames == {("ana", shared["id"]), ("Dee", shared["id"])}
        index_frames = {name for name, _t, changed, account in self.published if account == "me" and "List" in changed}
        assert index_frames == {"ana", "Dee"}
        state = next(changed["ListItem"] for name, _t, changed, _account in self.published if name == "Dee" and "ListItem" in changed)
        assert self.engine("query", user="Dee", type="ListItem", account=shared["id"])["queryState"] == state

    def test_a_deleted_list_reaches_everyone_who_could_open_it(self):
        from aird.next.lists import live

        shared = self.make_list("Shared", visibility="private", participants=["Dee"])
        public = self.make_list("Everyone's", visibility="public")
        # cleo has Lists open somewhere: she can see the public list in her index.
        live._followed("cleo", frozenset())
        self.published.clear()
        self.fanned.clear()
        self.engine("set", type="List", account="me", destroy=[shared["id"], public["id"]])
        told = {name for name, _t, changed, account in self.published if account == "me" and "List" in changed}
        assert told == {"ana", "Dee", "cleo"}


class NudgeTest(ListsHttpTest):
    def test_nudge_sends_states_only_for_lists_you_can_open(self):
        mine = self.make_list("Mine", visibility="private")
        theirs = self.make_list("Theirs", user="ben", visibility="private")
        self.published.clear()
        reply = self.engine("nudge", ids=[mine["id"], theirs["id"], mine["id"]])
        assert reply == {"nudged": [mine["id"]]}
        assert [(name, account, sorted(changed)) for name, _t, changed, account in self.published] == [
            ("ana", mine["id"], ["ListItem"]),
            ("ana", "me", ["List"]),
        ]
        state = self.published[0][2]["ListItem"]
        assert self.engine("query", type="ListItem", account=mine["id"])["queryState"] == state
        assert self.engine("nudge", ids=[], expect=400)["detail"] == "ids"


class FindTest(ListsHttpTest):
    def test_find_an_items_list(self):
        list_id = self.make_list("Hidden", visibility="private")["id"]
        (item,) = self.add_items(list_id, "Somewhere")
        assert self.call(f"/api/next/lists/find?item={item['id']}") == (200, {"listId": list_id, "itemId": item["id"]})
        assert self.call(f"/api/next/lists/find?item={item['id']}", user="ben")[0] == 404
        assert self.call("/api/next/lists/find?item=missing-item")[0] == 404
        assert self.call("/api/next/lists/find?item=a")[0] == 400


class SearchTest(ListsHttpTest):
    def test_search_lists_and_lines(self):
        groceries = self.make_list("Groceries", visibility="private")
        self.add_items(groceries["id"], "Oat milk", "100% juice")
        self.make_list("Milk run", user="ben", visibility="private")
        code, data = self.call("/api/next/lists/search?q=MILK")
        assert code == 200
        assert [(hit["kind"], hit["title"]) for hit in data["hits"]] == [("item", "Oat milk")]
        assert data["hits"][0]["listTitle"] == "Groceries" and data["hits"][0]["listId"] == groceries["id"]
        assert [hit["title"] for hit in self.call("/api/next/lists/search?q=groc")[1]["hits"]] == ["Groceries"]
        assert [hit["title"] for hit in self.call("/api/next/lists/search?q=0%25")[1]["hits"]] == ["100% juice"]
        assert self.call("/api/next/lists/search?q=m")[1] == {"hits": []}


class PreviewTest(ListsHttpTest):
    def test_preview(self):
        list_id = self.make_list("Trip", visibility="private")["id"]
        self.engine(
            "set",
            type="ListItem",
            account=list_id,
            create={
                "item-trip-01": {"text": "Pack", "order": "a"},
                "item-trip-02": {"text": "Socks", "order": "b", "depth": 1, "done": True},
                "item-trip-03": {"text": "Leave", "order": "c"},
            },
        )
        code, data = self.call(f"/api/next/lists/{list_id}/preview")
        assert code == 200 and data["title"] == "Trip" and data["openPath"] == f"/lists?id={list_id}"
        assert [(row["text"], row["depth"], row["done"]) for row in data["items"]] == [("Pack", 0, False), ("Socks", 1, True), ("Leave", 0, False)]
        code, data = self.call(f"/api/next/lists/{list_id}/preview?item=item-trip-01")
        assert [row["text"] for row in data["items"]] == ["Pack", "Socks"] and data["openPath"].endswith("&note=item-trip-01")
        assert self.call(f"/api/next/lists/{list_id}/preview", user="cleo")[0] == 404
        assert self.call(f"/api/next/lists/{list_id}/preview", user=None)[0] == 401
