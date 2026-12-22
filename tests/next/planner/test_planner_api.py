"""My tasks, quick changes, saved filters and settings (docs/planner-api.md §6)."""

from __future__ import annotations

import json

from tests.next.planner.support import PlannerHttpTest


class MyTasksTest(PlannerHttpTest):
    def setUp(self):
        super().setUp()
        self.team, ids = self.task("Team", "Book", "Pack", "Pay", "Call", participants=["ben", "cleo"])
        self.book, self.pack, self.pay, self.call_ = ids
        self.change(self.team, self.book, assignees=["ben"], dueAt="2026-12-22T15:00:00+00:00")
        self.change(self.team, self.pack, assignees=["ben", "cleo"], dueDate="2026-12-28")
        self.change(self.team, self.pay, dueAt="2026-12-20T09:00:00+00:00")
        self.change(self.team, self.call_, members=["ben"])

    def ids(self, data) -> list[str]:
        return [item["id"] for item in data["items"]]

    def test_scopes(self):
        mine = self.planner("tasks", user="ben")
        # Assigned to ben, plus the line with no assignees where ben is a line person; in due order.
        assert self.ids(mine) == [self.book, self.pack, self.call_]
        assert mine["lists"][self.team] == {"id": self.team, "title": "Team", "e2e": False, "role": "editor", "organizer": "ana"}
        assert self.ids(self.planner("tasks?scope=created")) == [self.pay, self.book, self.pack, self.call_]
        assert self.ids(self.planner("tasks?scope=created", user="ben")) == []
        assert self.ids(self.planner("tasks?scope=all", user="cleo")) == [self.pay, self.book, self.pack]
        # The calendar row: ana's own list's unassigned dated task, overdue always in.
        calendar = self.planner("tasks?scope=calendar&from=2026-12-21&to=2026-12-23")
        assert self.ids(calendar) == [self.pay]
        assert self.ids(self.planner("tasks?scope=calendar&from=2026-12-21&to=2026-12-23", user="ben")) == [self.book]

    def test_days_follow_the_zone(self):
        # 15:00 UTC on 22 Dec is already 23 Dec in Auckland.
        assert self.ids(self.planner("tasks?from=2026-12-23&to=2026-12-23&zone=Pacific/Auckland", user="ben")) == [self.book]
        assert self.ids(self.planner("tasks?from=2026-12-22&to=2026-12-22&zone=UTC", user="ben")) == [self.book]
        assert self.planner("tasks?zone=Mars/Base", user="ben", expect=400)["error"] == "bad_request"
        assert self.planner("tasks?scope=everyone", expect=400)["detail"] == "scope"

    def test_done_paging_and_cursor(self):
        self.change(self.team, self.book, done=True)
        assert self.book not in self.ids(self.planner("tasks", user="ben"))
        assert self.book in self.ids(self.planner("tasks?includeDone=1", user="ben"))
        first = self.planner("tasks?limit=1", user="ben")
        assert len(first["items"]) == 1 and first["cursor"]
        second = self.planner(f"tasks?limit=1&cursor={first['cursor']}", user="ben")
        assert self.ids(second) != self.ids(first) and second["cursor"] is None

    def test_quick_change(self):
        record = self.planner(f"tasks/{self.pack}", "POST", {"finish": True}, user="cleo")
        assert record["id"] == self.pack and record["done"] is True
        record = self.planner(f"tasks/{self.pack}", "POST", {"status": "doing"}, user="ben")
        assert record["status"] == "doing"
        assert self.planner(f"tasks/{self.pack}", "POST", {"status": "later"}, user="ben", expect=422)["error"] == "bad_status"
        assert self.planner(f"tasks/{self.pack}", "POST", {"text": "x"}, user="ben", expect=400)["error"] == "bad_request"
        assert self.planner(f"tasks/{self.pack}", "POST", {"take": True}, user="Dee", expect=404)["error"] == "not_found"
        self.engine("set", type="List", account="me", update={self.team: {"roles": {"cleo": "viewer"}}})
        assert self.planner(f"tasks/{self.book}", "POST", {"take": True}, user="cleo", expect=403)["error"] == "not_allowed"

    def test_live_topic(self):
        self.published.clear()
        self.change(self.team, self.book, priority="high")
        topics = {(user, topic, json.dumps(changed)) for user, topic, changed, _a in self.published if topic.startswith("planner:")}
        assert ("ben", "planner:ben", json.dumps({"tasks": self.book})) in topics
        assert ("ana", "planner:ana", json.dumps({"tasks": self.book})) in topics
        from aird.next.planner.live import _authorize

        assert _authorize("ben", "ben") and not _authorize("ben", "ana")

    def test_flag_and_preview(self):
        from aird.db.config import save_json_server_config

        save_json_server_config(self.db, "planner_preview", {"people": ["ana"]})
        self.db.commit()
        assert self.planner("tasks", user="ben", expect=404)["error"] == "disabled"
        self.planner("tasks")
        self.flags_on = {"lists"}
        assert self.planner("tasks", expect=404)["error"] == "disabled"


class FiltersAndSettingsTest(PlannerHttpTest):
    def test_filters(self):
        assert self.planner("filters") == {"filters": []}
        saved = self.planner("filters", "PUT", {"filters": [{"name": "Urgent this week", "query": {"scope": "all", "priority": ["urgent"]}}]})
        (entry,) = saved["filters"]
        assert entry["id"].startswith("f_") and entry["query"] == {"scope": "all", "priority": ["urgent"]}
        assert self.planner("filters", user="ben") == {"filters": []}
        bad = self.planner("filters", "PUT", {"filters": [{"name": "x", "query": {"colour": "red"}}]}, expect=422)
        assert bad["error"] == "bad_filter"

    def test_settings(self):
        assert self.planner("settings") == {"digestTime": None, "digestEmail": False, "zone": "UTC"}
        saved = self.planner("settings", "PUT", {"digestTime": "07:30", "zone": "Europe/Berlin"})
        assert saved == {"digestTime": "07:30", "digestEmail": False, "zone": "Europe/Berlin"}
        assert self.planner("settings", "PUT", {"digestTime": "25:00"}, expect=422)["error"] == "bad_time"
        assert self.planner("settings", "PUT", {"zone": "Nowhere/City"}, expect=422)["error"] == "bad_zone"
        assert self.planner("settings", "PUT", {"colour": 1}, expect=400)["error"] == "bad_request"


class ManyListsTest(PlannerHttpTest):
    def test_tasks_from_more_than_two_hundred_lists(self):
        from aird.plugins.collab import lists_db

        conn = self.conn()
        for n in range(210):
            made = lists_db.create_list(conn, organizer="ben", title=f"L{n}", kind="todo", visibility="private", items=[], participants=["ana"])
            conn.execute(
                "INSERT INTO list_items (id, list_id, text, kind, done, sort_order, created_at, updated_at, due_at) "
                "VALUES (?, ?, 'Task', 'checkbox', 0, 0, '2026-12-01', '2026-12-01', '2026-12-30T09:00:00+00:00')",
                (f"item-{n:05d}", made["id"]),
            )
        conn.commit()
        data = self.planner("tasks?scope=all&limit=500")
        assert len(data["items"]) == 210 and len(data["lists"]) == 210
