"""The Planner settings' zone: null until saved, so the web saves the device's (docs/planner-api.md §8),
and a repeat rolls on the saved zone's calendar."""

from __future__ import annotations

from tests.next.planner.support import PlannerHttpTest


class SettingsZoneTest(PlannerHttpTest):
    def test_zone_is_null_until_saved_then_kept(self):
        assert self.planner("settings") == {"digestTime": None, "digestEmail": False, "zone": None}
        saved = self.planner("settings", "PUT", {"zone": "Australia/Sydney"})
        assert saved["zone"] == "Australia/Sydney"
        assert self.planner("settings")["zone"] == "Australia/Sydney"
        # The GET's null echoed back keeps the saved zone.
        again = self.planner("settings", "PUT", {"digestTime": "08:00", "digestEmail": False, "zone": None})
        assert again["zone"] == "Australia/Sydney" and again["digestTime"] == "08:00"
        assert self.planner("settings", user="ben")["zone"] is None

    def test_a_bad_zone_is_refused(self):
        code, data = self.call("/api/next/planner/settings", "PUT", {"zone": "Mars/Base"})
        assert code == 422 and "bad_zone" in str(data), data

    def test_a_weekly_repeat_rolls_on_the_saved_zones_calendar(self):
        # Monday 28 December 09:00 in Sydney is Sunday 27 December 22:00 UTC.
        list_id, (item_id,) = self.task("Work", "Review")
        self.change(list_id, item_id, dueAt="2026-12-27T22:00:00+00:00", repeat="FREQ=WEEKLY;BYDAY=MO")
        self.planner("settings", "PUT", {"zone": "Australia/Sydney"})
        item = self.change(list_id, item_id, done=True)
        # The next Monday 09:00 in Sydney (4 January), not Tuesday 29 December.
        assert item["done"] is False and item["dueAt"].startswith("2027-01-03T22:00"), item
