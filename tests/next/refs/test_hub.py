"""A person's peek as a hub: GET /api/refs/hub/<username> (aird/next/refs/hub.py).

Shared lists and polls are the ones you are both on and may both open;
meetings are the ones you are both in that haven't passed; presence is told
only to people who share a chat; removed accounts say so and nothing else.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

from aird.next.refs import hub
from tests.next.refs.support import RefsHttpTest, make_list, make_meet, make_poll

UIDS = {"ana": 1, "ben": 2, "cleo": 3, "dee": 4, "eve": 5}


def at(hours: float) -> datetime:
    return datetime.now(timezone.utc) + timedelta(hours=hours)


def schedule(db, meet_id: str, start: datetime, end: datetime, *, kind: str = "scheduled") -> None:
    db.execute("UPDATE meets SET starts_at = ?, ends_at = ?, kind = ?, expires_at = ? WHERE id = ?",
               (start.isoformat(), end.isoformat(), kind, (end + timedelta(hours=2)).isoformat(), meet_id))
    db.commit()


class HubTest(RefsHttpTest):
    def setUp(self):
        super().setUp()
        for name, uid in UIDS.items():
            self.db.execute("UPDATE users SET id = ? WHERE username = ?", (uid, name))
        self.db.commit()

    def get(self, name: str, *, user: str = "ana", expect: int = 200):
        return self.call(f"/api/refs/hub/{name}", user=user, expect=expect)


class Person(HubTest):
    def test_signed_out_flag_off_unknown_and_yourself(self):
        self.assertEqual(self.raw("/api/refs/hub/ben", user=None).code, 401)
        self.assertEqual(self.get("nobody", expect=404)["error"], "not_found")
        self.get("ana", expect=404)
        self.world.flags_on.discard("references")
        self.assertEqual(self.get("ben", expect=404)["error"], "disabled")

    def test_name_and_mailbox_address(self):
        from aird.mail.schema import ensure_mail_schema

        ensure_mail_schema(self.db)
        self.db.execute("INSERT INTO mailboxes (username, address, quota_bytes, created_at) VALUES ('ben', 'ben@example.net', 1, 'x')")
        self.db.commit()
        data = self.get("ben")
        self.assertEqual(data["person"]["username"], "ben")
        self.assertEqual(data["person"]["name"], "ben")
        self.assertTrue(data["person"]["active"])
        self.assertEqual(data["person"]["email"], "ben@example.net")
        self.assertNotIn("email", self.get("cleo")["person"], "no mailbox, no address")

    def test_names_ignore_case_but_answer_the_account(self):
        self.assertEqual(self.get("BEN")["person"]["username"], "ben")

    def test_removed_account_says_so_and_nothing_else(self):
        make_list(self.db, people=["eve"])
        data = self.get("eve")
        self.assertEqual(data["person"], {"username": "eve", "name": "eve", "active": False})
        self.assertEqual((data["lists"], data["polls"], data["meetings"]), ([], [], []))

    def test_online_only_for_people_who_share_a_chat(self):
        online_hub = SimpleNamespace(online_user_ids=lambda: {2})
        with mock.patch("aird.plugins.chat.service.get_chat_hub", lambda: online_hub), \
                mock.patch("aird.plugins.chat.db.peer_user_ids_for_presence", lambda viewer: [2] if viewer == "ana" else []):
            self.assertIs(self.get("ben")["person"]["online"], True)
            self.assertNotIn("online", self.get("ben", user="cleo")["person"], "cleo shares no chat with ben")
            self.assertIs(self.get("ben", user="ana")["person"]["online"], True)
        with mock.patch("aird.plugins.chat.service.get_chat_hub", lambda: SimpleNamespace(online_user_ids=lambda: set())), \
                mock.patch("aird.plugins.chat.db.peer_user_ids_for_presence", lambda viewer: [2]):
            self.assertIs(self.get("ben")["person"]["online"], False)

    def test_no_chat_says_nothing_about_presence(self):
        def broken(viewer):
            raise RuntimeError("no mailbox")

        with mock.patch("aird.plugins.chat.db.peer_user_ids_for_presence", broken):
            self.assertNotIn("online", self.get("ben")["person"])


class Lists(HubTest):
    def test_lists_you_are_both_on(self):
        shared = make_list(self.db, title="Groceries", people=["ben"], lines=("Milk", "Eggs"))
        self.db.execute("UPDATE list_items SET done = 1 WHERE id = ?", (shared["items"][0]["id"],))
        self.db.commit()
        make_list(self.db, title="Mine alone")
        theirs = make_list(self.db, owner="ben", title="Ben's trip", people=["ana"])
        data = self.get("ben")
        titles = [item["title"] for item in data["lists"]]
        self.assertCountEqual(titles, ["Groceries", "Ben's trip"])
        groceries = next(item for item in data["lists"] if item["title"] == "Groceries")
        self.assertEqual(groceries, {"id": shared["id"], "slug": shared["slug"], "title": "Groceries",
                                     "url": f"/lists?id={shared['id']}", "done": 1, "total": 2})
        # Both ways round.
        self.assertCountEqual([item["id"] for item in self.get("ana", user="ben")["lists"]], [shared["id"], theirs["id"]])

    def test_a_line_s_people_count_as_on_the_list(self):
        from aird.plugins.collab import lists_db

        made = make_list(self.db, title="Chores", lines=("Bins",))
        lists_db.set_item_members(self.db, made["id"], made["items"][0]["id"], "ana", ["ben"])
        self.assertEqual([item["title"] for item in self.get("ben")["lists"]], ["Chores"])

    def test_never_someone_else_s_private_list(self):
        make_list(self.db, owner="cleo", title="Cleo and Ben", people=["ben"])
        self.assertEqual(self.get("ben")["lists"], [], "ana can't open it, so it isn't shown")

    def test_a_public_list_only_one_of_you_is_on_does_not_count(self):
        make_list(self.db, title="Open to all", private=False)
        self.assertEqual(self.get("ben")["lists"], [])

    def test_lists_off_for_either_person(self):
        make_list(self.db, title="Groceries", people=["ben"])
        with mock.patch("aird.next.refs.places.section_on", lambda conn, section, viewer: not (section == "lists" and viewer == "ben")):
            self.assertEqual(self.get("ben")["lists"], [])
        self.world.flags_on.discard("lists")
        self.assertEqual(self.get("ben")["lists"], [])

    def test_at_most_five(self):
        for n in range(7):
            make_list(self.db, title=f"List {n}", people=["ben"])
        self.assertEqual(len(self.get("ben")["lists"]), hub.MAX_ITEMS)


class Polls(HubTest):
    def test_polls_you_are_both_on_with_closed(self):
        open_poll = make_poll(self.db, question="Trip dates?", people=["ben"])
        closed = make_poll(self.db, owner="ben", question="Pizza?", people=["ana"], closes_at="2020-01-01T00:00:00Z")
        make_poll(self.db, question="Only me?")
        make_poll(self.db, owner="cleo", question="Cleo asks ben", people=["ben"])
        data = {item["title"]: item for item in self.get("ben")["polls"]}
        self.assertEqual(set(data), {"Trip dates?", "Pizza?"})
        self.assertFalse(data["Trip dates?"]["closed"])
        self.assertTrue(data["Pizza?"]["closed"])
        self.assertEqual(data["Pizza?"]["url"], f"/polls?id={closed['id']}")
        self.assertEqual(data["Trip dates?"]["slug"], open_poll["slug"])


class Meetings(HubTest):
    def test_next_meeting_together_soonest_first_and_a_running_call_before_all(self):
        later = make_meet(self.db, title="Planning", people=["ben"])
        schedule(self.db, later["id"], at(48), at(49))
        soon = make_meet(self.db, owner="ben", title="Standup", people=["ana"])
        schedule(self.db, soon["id"], at(2), at(3))
        now = make_meet(self.db, title="Call now", people=["ben"])
        self.db.execute("UPDATE meets SET session_started_at = ? WHERE id = ?", (at(0).isoformat(), now["id"]))
        self.db.commit()
        data = self.get("ben")["meetings"]
        self.assertEqual([item["title"] for item in data], ["Call now", "Standup", "Planning"])
        self.assertTrue(data[0]["live"])
        self.assertEqual(data[1]["url"], f"/meet/{soon['slug']}")
        self.assertEqual(data[1]["state"], "upcoming")

    def test_past_unscheduled_and_other_people_s_meetings_are_left_out(self):
        past = make_meet(self.db, title="Yesterday", people=["ben"])
        schedule(self.db, past["id"], at(-30), at(-29))
        make_meet(self.db, title="Meet now, nobody in it", people=["ben"])
        theirs = make_meet(self.db, owner="cleo", title="Cleo and Ben", people=["ben"])
        schedule(self.db, theirs["id"], at(5), at(6))
        public = make_meet(self.db, owner="cleo", title="Public", private=False, people=["ben"])
        schedule(self.db, public["id"], at(5), at(6))
        ended = make_meet(self.db, title="Ended", people=["ben"])
        schedule(self.db, ended["id"], at(5), at(6))
        self.db.execute("UPDATE meets SET ended_at = ? WHERE id = ?", (at(0).isoformat(), ended["id"]))
        self.db.commit()
        self.assertEqual(self.get("ben")["meetings"], [])

    def test_a_meeting_going_on_now_still_counts(self):
        going = make_meet(self.db, title="Going on", people=["ben"])
        schedule(self.db, going["id"], at(-0.5), at(0.5))
        self.assertEqual([item["title"] for item in self.get("ben")["meetings"]], ["Going on"])

    def test_meetings_off(self):
        soon = make_meet(self.db, title="Soon", people=["ben"])
        schedule(self.db, soon["id"], at(2), at(3))
        self.world.flags_on.discard("meet")
        self.assertEqual(self.get("ben")["meetings"], [])


class Parts(HubTest):
    def test_one_part_failing_leaves_the_others(self):
        make_list(self.db, title="Groceries", people=["ben"])

        def broken(*args, **kwargs):
            raise RuntimeError("polls broke")

        with mock.patch.object(hub, "_polls", broken):
            data = self.get("ben")
        self.assertEqual(data["polls"], [])
        self.assertEqual([item["title"] for item in data["lists"]], ["Groceries"])

    def test_the_route_is_among_the_refs_routes(self):
        from aird.next.refs import routes

        self.assertIn(r"/api/refs/hub/([^/?#]{1,128})", [pattern for pattern, _ in routes()])
