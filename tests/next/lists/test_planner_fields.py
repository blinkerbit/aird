"""The Planner's line fields over /api/next/lists/set (docs/planner-api.md §2, §3)."""

from __future__ import annotations

from datetime import datetime, timezone
from unittest import mock

from tests.next.planner.support import PlannerE2EETest, PlannerHttpTest


class LineFieldsTest(PlannerHttpTest):
    def test_defaults_and_round_trip(self):
        list_id, (item_id,) = self.task()
        item = self.item(list_id, item_id)
        assert item["status"] == "todo" and item["priority"] == "none" and item["assignees"] == []
        assert item["startAt"] is None and item["dueDate"] is None and item["repeat"] is None
        assert item["blockedBy"] == [] and item["commentCount"] == 0 and item["allMustFinish"] is False
        changed = self.change(
            list_id, item_id, status="doing", priority="high", startAt="2026-12-23T08:00:00+00:00", dueDate="2026-12-24", repeat="FREQ=WEEKLY;BYDAY=TH"
        )
        assert "error" not in changed, changed
        item = self.item(list_id, item_id)
        assert item["status"] == "doing" and item["priority"] == "high" and item["done"] is False
        assert item["dueDate"] == "2026-12-24" and item["dueAt"].startswith("2026-12-24T09:00")
        assert item["repeat"] == "FREQ=WEEKLY;BYDAY=TH" and item["startAt"].startswith("2026-12-23T08:00")
        # The calendar hook ran for the dated task.
        assert item_id in self.calendar

    def test_flag_off_refuses_the_new_fields_and_hides_them(self):
        list_id, (item_id,) = self.task()
        self.flags_on = {"lists"}
        error = self.change(list_id, item_id, status="doing")["error"]
        assert error["type"] == "invalidProperties" and error["properties"] == ["status"]
        assert "status" not in self.item(list_id, item_id)

    def test_bad_values_report_the_contract_codes(self):
        list_id, (item_id,) = self.task()
        for patch, code in (
            ({"status": "later"}, "bad_status"),
            ({"priority": "max"}, "bad_priority"),
            ({"repeat": "FREQ=HOURLY"}, "bad_repeat"),
            ({"dueDate": "24/12/2026"}, "bad_date"),
            ({"repeat": "FREQ=DAILY"}, "repeat_needs_due"),
        ):
            error = self.change(list_id, item_id, **patch)["error"]
            assert error["description"] == code, (patch, error)

    def test_done_and_status_are_one_thing(self):
        list_id, (item_id,) = self.task()
        self.change(list_id, item_id, status="done")
        assert self.item(list_id, item_id)["done"] is True
        self.change(list_id, item_id, done=False)
        assert self.item(list_id, item_id)["status"] == "todo"
        self.change(list_id, item_id, done=True)
        assert self.item(list_id, item_id)["status"] == "done"
        self.change(list_id, item_id, status="blocked")
        item = self.item(list_id, item_id)
        assert item["done"] is False and item["status"] == "blocked"
        self.change(list_id, item_id, done=False, status="doing")
        assert self.item(list_id, item_id)["status"] == "doing"

    def test_due_at_alone_clears_due_date_and_no_due_clears_repeat(self):
        list_id, (item_id,) = self.task()
        self.change(list_id, item_id, dueDate="2026-12-24", repeat="FREQ=DAILY")
        self.change(list_id, item_id, dueAt="2026-12-24T15:30:00+00:00")
        item = self.item(list_id, item_id)
        assert item["dueDate"] is None and item["repeat"] == "FREQ=DAILY"
        self.change(list_id, item_id, dueAt=None)
        item = self.item(list_id, item_id)
        assert item["dueAt"] is None and item["repeat"] is None

    def test_a_reminder_at_the_due_time_moves_with_the_task(self):
        # Staging: a task moved in the calendar or My tasks kept ringing on its old day.
        list_id, (item_id,) = self.task()
        self.change(list_id, item_id, dueAt="2026-12-25T17:00:00+00:00")
        assert self.item(list_id, item_id)["remindAt"].startswith("2026-12-25T17:00")
        self.change(list_id, item_id, dueAt="2026-12-28T17:00:00+00:00")
        assert self.item(list_id, item_id)["remindAt"].startswith("2026-12-28T17:00")
        # A day-only move does the same (09:00 that day).
        self.change(list_id, item_id, dueDate="2026-12-29")
        assert self.item(list_id, item_id)["remindAt"].startswith("2026-12-29T09:00")
        # A reminder set apart from the due time stays where it was put.
        self.change(list_id, item_id, remindAt="2026-12-27T08:00:00+00:00")
        self.change(list_id, item_id, dueAt="2026-12-30T17:00:00+00:00")
        assert self.item(list_id, item_id)["remindAt"].startswith("2026-12-27T08:00")

    def test_due_date_uses_the_setters_zone(self):
        from aird.next.planner import store

        store.put_settings(self.conn(), "ana", {"zone": "Asia/Kolkata"})
        list_id, (item_id,) = self.task()
        self.change(list_id, item_id, dueDate="2026-12-24")
        # 09:00 in Kolkata is 03:30 UTC.
        assert self.item(list_id, item_id)["dueAt"].startswith("2026-12-24T03:30")

    def test_repeat_rolls_forward_and_skips_past_dates(self):
        list_id, (item_id,) = self.task()
        self.change(list_id, item_id, dueAt="2026-12-15T09:00:00+00:00", repeat="FREQ=WEEKLY", remindAt="2026-12-15T08:00:00+00:00")
        self.change(list_id, item_id, done=True)
        item = self.item(list_id, item_id)
        # 15 Dec done on 22 Dec: the next date that isn't before today is today; the reminder moves with it.
        assert item["done"] is False and item["status"] == "todo"
        assert item["dueAt"].startswith("2026-12-22T09:00"), item["dueAt"]
        assert item["remindAt"].startswith("2026-12-22T08:00"), item["remindAt"]
        conn = self.conn()
        entry = conn.execute("SELECT * FROM list_activity WHERE list_id = ? AND action = 'repeat-done'", (list_id,)).fetchone()
        assert entry is not None

    def test_repeat_with_count_stops(self):
        list_id, (item_id,) = self.task()
        self.change(list_id, item_id, dueAt="2026-12-22T09:00:00+00:00", repeat="FREQ=DAILY;COUNT=2")
        self.change(list_id, item_id, done=True)
        item = self.item(list_id, item_id)
        assert item["done"] is False and item["dueAt"].startswith("2026-12-23T09:00")
        self.change(list_id, item_id, done=True)
        item = self.item(list_id, item_id)
        assert item["done"] is True

    def test_repeat_until_stops_after_its_last_day_in_the_setters_zone(self):
        # "every day until jan 31" from the web: UNTIL is the end of 31 Jan in Kolkata, 18:29:59 UTC.
        from aird.next.planner import store

        store.put_settings(self.conn(), "ana", {"zone": "Asia/Kolkata"})
        list_id, (item_id,) = self.task()
        # Due at 20:00 there (14:30 UTC): 31 Jan's 20:00 is still before the end of 31 Jan there.
        self.change(list_id, item_id, dueAt="2027-01-30T14:30:00+00:00", repeat="FREQ=DAILY;UNTIL=20270131T182959Z")
        self.now = datetime(2027, 1, 30, 15, 0, tzinfo=timezone.utc)
        self.change(list_id, item_id, done=True)
        item = self.item(list_id, item_id)
        assert item["done"] is False and item["dueAt"].startswith("2027-01-31T14:30"), item["dueAt"]
        # Done on the last day: the series is over, so the task stays done.
        self.now = datetime(2027, 1, 31, 15, 0, tzinfo=timezone.utc)
        self.change(list_id, item_id, done=True)
        item = self.item(list_id, item_id)
        assert item["done"] is True and item["status"] == "done" and item["dueAt"].startswith("2027-01-31T14:30")

    def test_repeat_until_a_day_counts_that_whole_day(self):
        list_id, (item_id,) = self.task()
        self.change(list_id, item_id, dueDate="2026-12-22", repeat="FREQ=DAILY;UNTIL=20261223")
        self.change(list_id, item_id, done=True)
        assert self.item(list_id, item_id)["dueDate"] == "2026-12-23"
        self.now = datetime(2026, 12, 23, 10, 0, tzinfo=timezone.utc)
        self.change(list_id, item_id, done=True)
        assert self.item(list_id, item_id)["done"] is True

    def test_dependencies(self):
        list_id, ids = self.task("Trip", "Book", "Pack", "Go")
        other_id, (elsewhere,) = self.task("Other", "Elsewhere")
        assert self.change(list_id, ids[2], blockedBy=[ids[0], ids[1]]).get("error") is None
        assert self.item(list_id, ids[2])["blockedBy"] == sorted([ids[0], ids[1]])
        assert self.change(list_id, ids[0], blockedBy=[ids[0]])["error"]["description"] == "bad_dependency"
        assert self.change(list_id, ids[0], blockedBy=[ids[2]])["error"]["description"] == "bad_dependency"
        assert self.change(list_id, ids[0], blockedBy=[elsewhere])["error"]["description"] == "bad_dependency"
        # Deleting a line takes it out of others' blockers.
        self.engine("set", type="ListItem", account=list_id, destroy=[ids[0]])
        assert self.item(list_id, ids[2])["blockedBy"] == [ids[1]]
        assert other_id

    def test_subtasks_count_nested_checkboxes(self):
        made = self.make_list("Moves")
        list_id = made["id"]
        create = {
            "parent-0001": {"text": "Move", "order": "a0"},
            "child-00001": {"text": "Boxes", "order": "a1", "depth": 1, "done": True},
            "child-00002": {"text": "Van", "order": "a2", "depth": 1},
            "child-00003": {"text": "Note", "order": "a3", "depth": 1, "kind": "text"},
            "next-000001": {"text": "Later", "order": "a4"},
        }
        self.engine("set", type="ListItem", account=list_id, create=create)
        by_text = {item["text"]: item for item in self.items(list_id)}
        assert by_text["Move"]["subtasks"] == {"done": 1, "total": 2}
        assert by_text["Later"]["subtasks"] is None and by_text["Boxes"]["subtasks"] is None


class AssigneesTest(PlannerHttpTest):
    def shared(self, *texts: str, **props):
        return self.task("Team", *(texts or ("Book tickets",)), participants=["ben", "cleo"], **props)

    def test_assign_take_drop_and_alerts(self):
        list_id, (item_id,) = self.shared()
        assert self.change(list_id, item_id, assignees=["ben"]).get("error") is None
        assert [person["user"] for person in self.item(list_id, item_id)["assignees"]] == ["ben"]
        assert "list.assigned" in self.kinds("ben")
        self.change(list_id, item_id, user="cleo", take=True)
        assert sorted(person["user"] for person in self.item(list_id, item_id)["assignees"]) == ["ben", "cleo"]
        # The creator (ana) hears that cleo took it.
        assert "list.taken" in self.kinds("ana")
        self.change(list_id, item_id, user="ben", drop=True)
        assert [person["user"] for person in self.item(list_id, item_id)["assignees"]] == ["cleo"]

    def test_assignees_merge_per_person(self):
        list_id, (item_id,) = self.shared()
        self.change(list_id, item_id, assignees=["ben"])
        # cleo takes it after ana's old view of the list (ben only) is sent again: cleo's take stands.
        self.change(list_id, item_id, user="cleo", take=True)
        old = int(datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
        self.change(list_id, item_id, assignees=["ben"], editedAt=old)
        assert sorted(person["user"] for person in self.item(list_id, item_id)["assignees"]) == ["ben", "cleo"]

    def test_all_must_finish(self):
        list_id, (item_id,) = self.shared()
        self.change(list_id, item_id, assignees=["ben", "cleo"], allMustFinish=True)
        self.change(list_id, item_id, user="ben", finish=True)
        item = self.item(list_id, item_id)
        assert item["done"] is False
        assert [p["user"] for p in item["assignees"] if p["doneAt"]] == ["ben"]
        self.change(list_id, item_id, user="cleo", finish=True)
        assert self.item(list_id, item_id)["done"] is True
        self.change(list_id, item_id, user="cleo", finish=False)
        assert self.item(list_id, item_id)["done"] is False
        # An editor's tick finishes it for everyone.
        self.change(list_id, item_id, done=True)
        item = self.item(list_id, item_id)
        assert item["done"] is True and all(person["doneAt"] for person in item["assignees"])
        self.change(list_id, item_id, done=False)
        assert not any(person["doneAt"] for person in self.item(list_id, item_id)["assignees"])

    def test_outsider_becomes_a_line_person(self):
        list_id, (item_id,) = self.task("Mine")
        assert self.change(list_id, item_id, assignees=["Dee"]).get("error") is None
        item = self.item(list_id, item_id)
        assert [p["user"] for p in item["assignees"]] == ["Dee"] and "Dee" in item["members"]
        # Dee sees the list now (her line).
        assert any(item["id"] == item_id for item in self.items(list_id, user="Dee"))

    def test_status_alert_goes_to_the_tasks_people(self):
        list_id, (item_id,) = self.shared()
        self.change(list_id, item_id, assignees=["ben"])
        self.change(list_id, item_id, user="ben", status="doing")
        assert "list.status" in self.kinds("ana")
        assert "list.status" not in self.kinds("ben")

    def test_removed_people_leave_the_assignees(self):
        list_id, (item_id,) = self.shared()
        self.change(list_id, item_id, assignees=["ben", "cleo"])
        self.engine("set", type="List", account="me", update={list_id: {"participants": ["cleo"]}})
        assert [p["user"] for p in self.item(list_id, item_id)["assignees"]] == ["cleo"]

    def test_copies_keep_task_fields_but_not_finishes(self):
        list_id, (item_id,) = self.shared()
        self.change(list_id, item_id, assignees=["ben"], priority="urgent", allMustFinish=True)
        self.change(list_id, item_id, user="ben", finish=True)
        copy = self.make_list("Team again", copyOf=list_id, participants=["ben"])
        (line,) = self.items(copy["id"])
        assert line["priority"] == "urgent" and line["allMustFinish"] is True
        assert line["assignees"] == [{"user": "ben", "doneAt": None}]


class RolesTest(PlannerHttpTest):
    def test_roles_shape_the_permissions(self):
        list_id, (item_id,) = self.task("Team", participants=["ben", "cleo"])
        self.engine("set", type="List", account="me", update={list_id: {"roles": {"ben": "commenter", "cleo": "viewer", "Dee": "editor"}}})
        mine = self.engine("get", type="List", account="me", ids=[list_id])["list"][0]
        assert mine["role"] == "owner" and mine["roles"] == {"ben": "commenter", "cleo": "viewer", "Dee": "editor"}
        theirs = self.engine("get", user="ben", type="List", account="me", ids=[list_id])["list"][0]
        assert theirs["role"] == "commenter" and "roles" not in theirs
        # Dee was added as a participant.
        assert self.engine("get", user="Dee", type="List", account="me", ids=[list_id])["list"][0]["role"] == "editor"
        # A commenter takes, ticks their own task, but doesn't edit text.
        assert self.change(list_id, item_id, user="ben", text="Nope")["error"]["type"] == "forbidden"
        assert self.change(list_id, item_id, user="ben", take=True).get("error") is None
        assert self.change(list_id, item_id, user="ben", done=True).get("error") is None
        assert self.item(list_id, item_id)["done"] is True
        # A viewer does nothing.
        assert self.change(list_id, item_id, user="cleo", take=True)["error"]["type"] == "forbidden"
        # Only the owner sets roles.
        data = self.engine("set", user="Dee", type="List", account="me", update={list_id: {"roles": {"ben": "editor"}}})
        assert data["notUpdated"][list_id]["type"] == "forbidden"

    def test_view_and_template_and_hidden_titles(self):
        list_id, _ = self.task("Team", participants=["ben"])
        data = self.engine("set", user="ben", type="List", account="me", update={list_id: {"view": "board"}})
        assert list_id in data["updated"], data
        data = self.engine("set", user="ben", type="List", account="me", update={list_id: {"isTemplate": True}})
        assert data["notUpdated"][list_id]["type"] == "forbidden"
        self.engine("set", type="List", account="me", update={list_id: {"isTemplate": True, "hideCalendarTitles": True}})
        record = self.engine("get", type="List", account="me", ids=[list_id])["list"][0]
        assert record["view"] == "board" and record["isTemplate"] is True and record["hideCalendarTitles"] is True
        bad = self.engine("set", type="List", account="me", update={list_id: {"view": "gantt"}})
        assert bad["notUpdated"][list_id]["type"] == "invalidProperties"


class VisibleListsTest(PlannerHttpTest):
    def test_more_than_two_hundred_lists(self):
        from aird.next.lists import records
        from aird.plugins.collab import lists_db

        conn = self.conn()
        for n in range(205):
            lists_db.create_list(conn, organizer="ben", title=f"L{n}", kind="todo", visibility="private", items=[], participants=["ana"])
        assert len(records.visible_list_rows(conn, "ana")) == 205
        assert records.visible_list_rows(conn, "cleo") == []


class CalendarTest(PlannerHttpTest):
    def test_calendar_hooks_follow_task_changes(self):
        list_id, (item_id,) = self.task("Team", participants=["ben"])
        for patch in ({"dueDate": "2026-12-24"}, {"assignees": ["ben"]}, {"status": "doing"}, {"text": "Book the 9:40"}):
            self.calendar.clear()
            self.change(list_id, item_id, **patch)
            assert item_id in self.calendar, patch
        self.calendar.clear()
        self.change(list_id, item_id, user="ben", drop=True)
        assert item_id in self.calendar
        # The list's title and hidden titles re-send its dated tasks.
        with mock.patch("aird.mail.bridge.on_list_tasks") as resend:
            self.engine("set", type="List", account="me", update={list_id: {"title": "Team trip"}})
            self.engine("set", type="List", account="me", update={list_id: {"hideCalendarTitles": True}})
        assert [call.args[1] for call in resend.call_args_list] == [list_id, list_id]

    def test_old_routes_carry_the_fields(self):
        from aird.plugins.collab import lists_db

        list_id, (item_id,) = self.task("Team", participants=["ben"])
        self.change(list_id, item_id, assignees=["ben"], priority="high", dueDate="2026-12-24")
        detail = lists_db.list_detail(self.conn(), list_id, "ana")
        (item,) = [entry for entry in detail["items"] if entry["id"] == item_id]
        assert item["priority"] == "high" and item["due_date"] == "2026-12-24" and item["status"] == "todo"
        assert item["assignees"] == [{"user": "ben", "done_at": None}]
        self.flags_on = {"lists"}
        (item,) = [entry for entry in lists_db.list_detail(self.conn(), list_id, "ana")["items"] if entry["id"] == item_id]
        assert "priority" not in item


class SealedCalendarTitleTest(PlannerE2EETest):
    def test_kept_for_calendars_never_sent_back(self):
        list_id, item_id = self.e2e_list()
        assert self.change(list_id, item_id, dueDate="2026-12-24", calendarTitle="Dentist").get("error") is None
        conn = self.conn()
        assert conn.execute("SELECT calendar_title FROM list_items WHERE id = ?", (item_id,)).fetchone()[0] == "Dentist"
        assert "calendarTitle" not in self.item(list_id, item_id)
        self.change(list_id, item_id, dueAt=None)
        assert conn.execute("SELECT calendar_title FROM list_items WHERE id = ?", (item_id,)).fetchone()[0] is None
        self.change(list_id, item_id, dueDate="2026-12-24", calendarTitle="Dentist")
        self.engine("set", type="List", account="me", update={list_id: {"hideCalendarTitles": True}})
        assert conn.execute("SELECT calendar_title FROM list_items WHERE id = ?", (item_id,)).fetchone()[0] is None
        # While titles are hidden, none is kept.
        self.change(list_id, item_id, calendarTitle="Dentist")
        assert conn.execute("SELECT calendar_title FROM list_items WHERE id = ?", (item_id,)).fetchone()[0] is None

    def test_plain_lists_ignore_it(self):
        # As the other end-to-end-only fields: taken, not kept (the line's own text is the title there).
        list_id, (item_id,) = self.task()
        assert self.change(list_id, item_id, dueDate="2026-12-24", calendarTitle="Dentist").get("error") is None
        assert self.conn().execute("SELECT calendar_title FROM list_items WHERE id = ?", (item_id,)).fetchone()[0] is None
