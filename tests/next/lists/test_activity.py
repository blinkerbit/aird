"""Who changed what in a list: the net change per person, unread counts, alerts, Notifications."""

from __future__ import annotations

import sqlite3
from unittest import mock

import aird.constants as constants
from aird.plugins.collab import list_activity
from tests.next.lists.support import ListsHttpTest, now_ms


class ActivityTest(ListsHttpTest):
    def setUp(self):
        super().setUp()
        #: (username, kind, push, socket preview) of every deliver() call.
        self.delivered: list[tuple[str, str, bool, str]] = []

        def deliver(*, username, user_id, kind, socket_payload, push_payload, push=True, **_rest):
            self.delivered.append((username, kind, push, (socket_payload or {}).get("preview", "")))
            return "id"

        patcher = mock.patch("aird.notifications.engine.deliver", deliver)
        patcher.start()
        self.addCleanup(patcher.stop)
        from aird.next.core import settings

        conn = sqlite3.connect(constants.DB_PATH)
        settings.ensure_schema(conn)
        conn.close()

    def get_app(self):
        import tornado.web

        from aird.next.lists import routes as list_routes
        from aird.next.notifications.handlers import routes as feed_routes
        from tests.next.lists.support import _TestAuth

        table = [
            (pattern, type(handler.__name__, (_TestAuth, handler), {}))
            for pattern, handler in list_routes() + feed_routes()
        ]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    # --- helpers

    def shared_list(self, *texts: str):
        made = self.make_list("Groceries", visibility="private", participants=["ben", "cleo"])
        items = self.add_items(made["id"], *texts)
        ids = {text: item["id"] for text, item in zip(texts, items)}
        return made["id"], ids

    def seen(self, list_id: str, user: str):
        return self.engine("seen", user=user, listId=list_id)

    def activity(self, list_id: str, user: str):
        code, data = self.call(f"/api/next/lists/activity?list={list_id}", user=user)
        assert code == 200, data
        return data

    def unread(self, user: str):
        code, data = self.call("/api/next/lists/unread", user=user)
        assert code == 200, data
        return data

    def remove(self, list_id: str, item_id: str, user: str = "ana"):
        self.engine("set", user=user, type="ListItem", account=list_id, destroy=[item_id])

    def conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(constants.DB_PATH)
        conn.row_factory = sqlite3.Row
        self.addCleanup(conn.close)
        return conn

    # --- the net change

    def test_net_change_hides_churn_and_counts_real_changes(self):
        list_id, ids = self.shared_list("Milk", "Eggs", "Bread", "Jam", "Rice")
        self.seen(list_id, "ben")

        self.update_item(list_id, ids["Milk"], done=True)
        self.update_item(list_id, ids["Eggs"], done=True)
        self.update_item(list_id, ids["Eggs"], done=False)  # check then uncheck: nothing
        self.update_item(list_id, ids["Bread"], text="Brown bread")
        self.update_item(list_id, ids["Jam"], text="Jelly")
        self.update_item(list_id, ids["Jam"], text="Jam")  # back to the old text: nothing
        self.remove(list_id, ids["Rice"])
        tea = self.engine("set", type="ListItem", account=list_id, create={"item-tea-0001": {"text": "Tea", "order": "z0"}})["created"]["item-tea-0001"]["id"]
        coffee = self.engine("set", type="ListItem", account=list_id, create={"item-cof-0001": {"text": "Coffee", "order": "z1"}})["created"]["item-cof-0001"]["id"]
        self.remove(list_id, coffee)  # added and removed before ben looked: never shown
        self.update_item(list_id, ids["Bread"], user="cleo", done=True)

        seen = self.activity(list_id, "ben")
        marks = {mark["itemId"]: mark for mark in seen["marks"]}
        assert set(marks) == {ids["Milk"], ids["Bread"], tea}
        assert marks[ids["Milk"]]["change"] == "checked" and marks[ids["Milk"]]["by"] == "ana"
        assert marks[ids["Bread"]]["change"] == "edited" and marks[ids["Bread"]]["before"] == "Bread"
        assert marks[ids["Bread"]]["by"] == "cleo"  # the last person who changed it
        assert marks[tea]["change"] == "added"
        assert [entry["itemId"] for entry in seen["removed"]] == [ids["Rice"]]
        assert seen["removed"][0]["by"] == "ana" and seen["removed"][0]["item"]["text"] == "Rice"
        assert seen["changes"] == 4
        assert {person["username"] for person in seen["people"]} >= {"ana", "cleo"}
        # The history keeps everything, including the churn.
        actions = [entry["action"] for entry in seen["entries"] if entry["itemId"] == ids["Eggs"]]
        assert actions == ["uncheck", "check", "add"]

        assert self.unread("ben") == {"total": 4, "lists": [{"id": list_id, "count": 4}]}
        after = self.seen(list_id, "ben")
        assert after["unread"] == {"total": 0}
        assert self.activity(list_id, "ben")["changes"] == 0

    def test_your_own_changes_never_count(self):
        list_id, ids = self.shared_list("Milk")
        self.seen(list_id, "ben")
        self.update_item(list_id, ids["Milk"], user="cleo", done=True)
        assert self.activity(list_id, "ben")["changes"] == 1
        self.update_item(list_id, ids["Milk"], user="ben", done=False)
        assert self.activity(list_id, "ben")["changes"] == 0
        self.update_item(list_id, ids["Milk"], user="ben", text="Oat milk")
        assert self.activity(list_id, "ben")["changes"] == 0
        assert self.unread("ben")["total"] == 0

    def test_counting_starts_when_you_get_the_list(self):
        made = self.make_list("Trip", visibility="private", participants=["ben"])
        assert self.activity(made["id"], "ben")["changes"] == 0
        self.add_items(made["id"], "Tickets")
        mark = self.activity(made["id"], "ben")["marks"]
        assert [(m["change"], m["by"]) for m in mark] == [("added", "ana")]

    def test_a_member_who_never_looked_starts_just_before_the_first_change(self):
        list_id, ids = self.shared_list("Milk")
        conn = self.conn()
        conn.execute("DELETE FROM list_seen WHERE username = 'ben'")
        conn.commit()
        assert self.activity(list_id, "ben")["seenAt"] is None
        self.update_item(list_id, ids["Milk"], done=True)
        list_activity.after_change(conn, list_id)
        seen = self.activity(list_id, "ben")
        assert seen["seenAt"] is not None and seen["changes"] == 1

    def test_strangers_and_bad_ids(self):
        list_id, _ids = self.shared_list("Milk")
        assert self.call(f"/api/next/lists/activity?list={list_id}", user="Dee")[0] == 404
        assert self.call("/api/next/lists/activity?list=../x", user="ben")[0] == 400
        assert self.engine("seen", user="Dee", listId=list_id, expect=404)["error"] == "not_found"

    # --- alerts

    def test_alert_waits_for_a_pause_then_tells_the_net_change(self):
        list_id, ids = self.shared_list("Milk", "Eggs", "Rice")
        for name in ("ben", "cleo"):
            self.seen(list_id, name)
        self.update_item(list_id, ids["Milk"], done=True)
        self.update_item(list_id, ids["Eggs"], done=True)
        self.engine("set", type="ListItem", account=list_id, create={"item-bread-01": {"text": "Bread", "order": "z1"}})
        self.remove(list_id, ids["Rice"])
        conn = self.conn()
        assert list_activity.send_due_alerts(conn, now=now_ms() + 30_000) == 0  # still waiting
        assert list_activity.send_due_alerts(conn, now=now_ms() + list_activity.QUIET_MS + 1000) == 2

        code, feed = self.call("/api/next/notifications", user="ben")
        assert code == 200 and feed["unread"] == 1
        item = feed["items"][0]
        assert item["kind"] == "list.changes" and item["group"] == f"list:{list_id}"
        assert item["body"] == "ana checked Milk and Eggs, added Bread and removed Rice"
        assert item["count"] == 4 and item["actors"] == ["ana"] and item["url"] == f"/lists?id={list_id}"
        assert ("ben", "collab", True, item["body"]) in self.delivered

        # Opening the list marks it read.
        self.seen(list_id, "ben")
        assert self.call("/api/next/notifications/unread", user="ben")[1] == {"unread": 0}

    def test_check_then_uncheck_sends_nothing_and_takes_back_an_alert(self):
        list_id, ids = self.shared_list("Milk")
        self.seen(list_id, "ben")
        self.update_item(list_id, ids["Milk"], done=True)
        conn = self.conn()
        later = now_ms() + list_activity.LONGEST_MS + 1000
        list_activity.send_due_alerts(conn, now=later)
        assert self.call("/api/next/notifications/unread", user="ben")[1] == {"unread": 1}
        self.update_item(list_id, ids["Milk"], done=False)
        list_activity.send_due_alerts(conn, now=later + list_activity.LONGEST_MS)
        assert self.call("/api/next/notifications/unread", user="ben")[1] == {"unread": 0}

    def test_several_people_make_one_summary(self):
        list_id, ids = self.shared_list("Milk", "Eggs", "Jam")
        self.seen(list_id, "ben")
        self.update_item(list_id, ids["Milk"], done=True)
        self.update_item(list_id, ids["Eggs"], user="cleo", done=True)
        self.update_item(list_id, ids["Jam"], user="cleo", text="Jelly")
        list_activity.send_due_alerts(self.conn(), now=now_ms() + list_activity.LONGEST_MS + 1000)
        item = self.call("/api/next/notifications", user="ben")[1]["items"][0]
        assert item["body"] in ("cleo and ana made 3 changes", "ana and cleo made 3 changes")
        assert sorted(item["actors"]) == ["ana", "cleo"] and item["actorCount"] == 2

    def test_lists_setting_and_mute(self):
        from aird.next.core.settings import put_setting

        list_id, ids = self.shared_list("Milk", "Eggs")
        self.seen(list_id, "ben")
        self.seen(list_id, "cleo")
        conn = self.conn()
        put_setting(conn, "ben", "notify.kinds", {"lists": "app"}, 0)
        muted = self.call("/api/next/notifications/mute", "POST", {"group": f"list:{list_id}", "muted": True}, user="cleo")
        assert muted == (200, {"groups": [f"list:{list_id}"]})
        self.delivered.clear()  # the "shared with you" alerts
        self.update_item(list_id, ids["Milk"], done=True)
        list_activity.send_due_alerts(conn, now=now_ms() + list_activity.LONGEST_MS + 1000)
        pushes = {(name, push) for name, _kind, push, _preview in self.delivered}
        assert ("ben", False) in pushes  # in Aird only: the toast, no device push
        assert not any(name == "cleo" for name, *_rest in self.delivered)  # muted: no toast, no push
        assert self.call("/api/next/notifications/unread", user="cleo")[1] == {"unread": 1}  # still listed
        put_setting(conn, "ben", "notify.kinds", {"lists": "off"}, 1)
        self.update_item(list_id, ids["Eggs"], done=True)
        self.delivered.clear()
        self.call("/api/next/notifications/read", "POST", {"all": True}, user="ben")
        list_activity.send_due_alerts(conn, now=now_ms() + 2 * list_activity.LONGEST_MS)
        assert self.call("/api/next/notifications/unread", user="ben")[1] == {"unread": 0}

    def test_sharing_a_list_tells_the_new_people(self):
        made = self.make_list("Trip", visibility="private", participants=["ben"])
        feed = self.call("/api/next/notifications", user="ben")[1]
        assert [(item["kind"], item["body"], item["actors"]) for item in feed["items"]] == [("list.shared", "Shared with you", ["ana"])]
        self.engine("set", type="List", account="me", update={made["id"]: {"participants": ["ben", "cleo"]}})
        assert self.call("/api/next/notifications", user="cleo")[1]["items"][0]["kind"] == "list.shared"
        assert self.call("/api/next/notifications/unread", user="ben")[1] == {"unread": 1}  # told once
