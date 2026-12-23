"""The daily digest, overdue alerts, reminders to a task's people, the Planner's notification kinds
(docs/planner-api.md §8), and the two tag fixes that came with it."""

from __future__ import annotations

from datetime import timedelta
from unittest import mock

from aird.next.planner import digest, store
from tests.next.planner.support import NOW, PlannerHttpTest


class DigestTest(PlannerHttpTest):
    def setUp(self):
        super().setUp()
        self.mail: list[tuple[str, str, str]] = []
        #: The HTML part of each email, in the same order.
        self.html: list[str] = []

        def send(address: str, subject: str, text: str, html: str | None = None) -> bool:
            self.mail.append((address, subject, text))
            self.html.append(html or "")
            return True

        for patcher in (
            mock.patch.object(digest, "_send_mail", send),
            mock.patch.object(digest, "_address", lambda _conn, name: f"{name}@example.com"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.team, (self.book, self.pack) = self.task("Team", "Book the hall", "Pack the van", participants=["ben"])
        self.change(self.team, self.book, assignees=["ben"], dueAt="2026-12-22T15:00:00+00:00")
        self.change(self.team, self.pack, assignees=["ben"], dueAt="2026-12-21T09:00:00+00:00")

    def digests(self, user: str = "ben") -> list[dict]:
        return [item for item in self.feed(user) if item["kind"] == "planner.digest"]

    def test_sent_once_at_its_time_with_an_email(self):
        conn = self.conn()
        store.put_settings(conn, "ben", {"digestTime": "11:00", "digestEmail": True, "zone": "Europe/Berlin"})
        # 10:00 UTC is 11:00 in Berlin.
        assert digest.send_digests(conn, now=NOW - timedelta(minutes=5)) == 0
        assert digest.send_digests(conn, now=NOW) == 1
        assert digest.send_digests(conn, now=NOW + timedelta(minutes=1)) == 0
        (entry,) = self.digests()
        assert entry["title"] == "Your day: 1 due, 1 overdue" and entry["url"] == "/planner"
        ((address, subject, text),) = self.mail
        assert address == "ben@example.com" and subject == entry["title"]
        assert "Book the hall" in text and "Pack the van" in text and "/planner" in text
        # Overdue first, then today's, with times in ben's zone (15:00 UTC is 16:00 in Berlin).
        assert text.index("Overdue:") < text.index("Due today:")
        assert "- Book the hall · 16:00 · Team" in text and "- Pack the van · Mon 21 Dec, 10:00 · Team" in text
        (html,) = self.html
        assert "Book the hall" in html and "16:00" in html and "Mon 21 Dec, 10:00" in html and "Europe/Berlin" in html

    def test_the_html_escapes_everything_and_links_absolutely(self):
        team, (odd,) = self.task("<Team & co>", '<script>alert("x")</script> & more', participants=["ben"])
        self.change(team, odd, assignees=["ben"], dueDate="2026-12-22")
        conn = self.conn()
        store.put_settings(conn, "ben", {"digestTime": "10:00", "digestEmail": True})
        with mock.patch("aird.services.email_service.public_base_url", lambda: "https://aird.example.com/"):
            assert digest.send_digests(conn, now=NOW) == 1
        ((_address, _subject, text),) = self.mail
        (html,) = self.html
        assert "<script>" not in html and "<Team" not in html
        assert "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; more" in html and "&lt;Team &amp; co&gt;" in html
        assert 'href="https://aird.example.com/planner"' in html and "Open the Planner: https://aird.example.com/planner" in text
        # A day-only task due today shows no time.
        assert '<script>alert("x")</script> & more · <Team & co>' in text

    def test_nothing_due_sends_nothing(self):
        conn = self.conn()
        store.put_settings(conn, "cleo", {"digestTime": "10:00"})
        assert digest.send_digests(conn, now=NOW) == 0
        assert self.digests("cleo") == [] and self.mail == []

    def test_too_late_waits_for_tomorrow(self):
        conn = self.conn()
        store.put_settings(conn, "ben", {"digestTime": "06:00"})
        assert digest.send_digests(conn, now=NOW) == 0

    def test_encrypted_lists_are_counted_not_named(self):
        self.flags_on = {"lists", "planner", "e2ee"}
        from aird.next.keys.schema import ensure_schema

        conn = self.conn()
        ensure_schema(conn)
        conn.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) VALUES (?, 'list', ?, 'e2e', 1, 1, 1, 1)",
            (f"list:{self.team}", self.team),
        )
        conn.commit()
        store.put_settings(conn, "ben", {"digestTime": "10:00", "digestEmail": True})
        assert digest.send_digests(conn, now=NOW) == 1
        (entry,) = self.digests()
        ((_address, _subject, text),) = self.mail
        (html,) = self.html
        assert "Book the hall" not in text and "Book the hall" not in entry["body"]
        assert "2 tasks in 1 encrypted list" in text
        assert "Book the hall" not in html and "Pack the van" not in html and "Team" not in html
        assert "2 tasks in 1 encrypted list." in html and "/planner" in html


class OverdueTest(PlannerHttpTest):
    def test_once_per_task_and_day(self):
        team, (item_id,) = self.task("Team", "Send the invoice", participants=["ben"])
        self.change(team, item_id, assignees=["ben"], dueAt="2026-12-21T09:00:00+00:00")
        conn = self.conn()
        assert digest.send_overdue(conn, now=NOW) == 1
        assert digest.send_overdue(conn, now=NOW + timedelta(minutes=5)) == 0
        assert self.kinds("ben").count("list.overdue") == 1
        # Due later today is not overdue yet; long-past tasks don't start a flood.
        self.change(team, item_id, dueAt="2026-12-22T09:30:00+00:00")
        assert digest.send_overdue(conn, now=NOW) == 0
        self.change(team, item_id, dueAt="2026-11-01T09:00:00+00:00")
        assert digest.send_overdue(conn, now=NOW) == 0

    def test_not_for_lists_outside_the_preview(self):
        from aird.db.config import save_json_server_config

        save_json_server_config(self.db, "planner_preview", {"people": ["ben"]})
        self.db.commit()
        team, (item_id,) = self.task("Team", "Send the invoice", participants=["ben"])
        self.change(team, item_id, assignees=["ben"], dueAt="2026-12-21T09:00:00+00:00")
        # The list is ana's, and the Planner isn't shown to her yet.
        assert digest.send_overdue(self.conn(), now=NOW) == 0


class RemindersTest(PlannerHttpTest):
    def test_reminders_go_to_the_tasks_people_with_the_planner(self):
        from aird.plugins.collab import reminders

        team, (item_id,) = self.task("Team", "Call the venue", participants=["ben", "cleo"])
        with mock.patch.object(reminders, "is_reminders_enabled", return_value=False):
            assert self.change(team, item_id, assignees=["ben"], remindAt="2026-12-22T09:55:00+00:00").get("error") is None
        # Taken for a Planner list while the reminders flag is off.
        assert self.item(team, item_id)["remindAt"]
        sent: list[dict] = []
        with (
            mock.patch.object(reminders, "is_reminders_enabled", return_value=False),
            mock.patch.object(reminders, "notify_event", lambda _conn, **kwargs: sent.append(kwargs)),
            mock.patch("aird.plugins.collab.lists_db._now", lambda: NOW.isoformat()),
        ):
            fired = reminders.fire_due_reminders()
        assert fired == 1, sent
        assert sent[0]["recipients"] == {"ben"} and sent[0]["item_id"] == item_id

    def test_without_the_planner_reminders_wait_for_their_flag(self):
        from aird.plugins.collab import reminders

        self.flags_on = {"lists"}
        with mock.patch.object(reminders, "is_reminders_enabled", return_value=False):
            assert reminders.fire_due_reminders() == 0


def test_every_planner_kind_is_registered():
    from aird.next.notifications.store import GROUP_OF

    for kind in ("list.assigned", "list.taken", "list.status", "list.comment", "list.overdue", "planner.digest"):
        assert GROUP_OF[kind] == "lists"
    for kind in ("poll.closing", "poll.remind", "poll.decided"):
        assert GROUP_OF[kind] == "polls"


class TagFixesTest(PlannerHttpTest):
    def test_assigned_to_me_counts_assignees_then_line_people(self):
        from aird.next.tags import auto

        team, (assigned, lined) = self.task("Team", "Assigned", "Lined", participants=["ben", "cleo"])
        self.change(team, assigned, assignees=["cleo"], members=["ben"])
        self.change(team, lined, members=["ben"])
        conn = self.conn()
        assert auto._computed(conn, "ben", "assigned-to-me", now=NOW) == {"line": {lined}}
        assert auto._computed(conn, "cleo", "assigned-to-me", now=NOW) == {"line": {assigned}}

    def test_line_links_open_the_line(self):
        from aird.next.tags import store as tag_store

        with open(tag_store.__file__, encoding="utf-8") as source:
            text = source.read()
        assert "&item=" not in text and "&note=" in text


class ReminderTimesTest(PlannerHttpTest):
    def test_reminder_times_wait_for_the_flag_without_the_planner(self):
        from aird.plugins.collab import reminders

        self.flags_on = {"lists"}
        list_id = self.make_list("Errands")["id"]
        (line,) = self.add_items(list_id, "Post the parcel")
        with mock.patch.object(reminders, "is_reminders_enabled", return_value=False):
            self.update_item(list_id, line["id"], remindAt="2026-12-23T09:00:00+00:00")
        assert self.items(list_id)[0]["remindAt"] is None
        with mock.patch.object(reminders, "is_reminders_enabled", return_value=True):
            self.update_item(list_id, line["id"], remindAt="2026-12-23T09:00:00+00:00")
        assert self.items(list_id)[0]["remindAt"]


def test_planner_hooks_register():
    from aird.next import planner

    assert {name for name, _handler in [(r[0], r[1]) for r in planner.routes()]} == {
        r"/api/next/planner/tasks",
        r"/api/next/planner/tasks/([A-Za-z0-9_-]{1,64})",
        r"/api/next/planner/filters",
        r"/api/next/planner/settings",
    }
    (area,) = planner.live_areas()
    assert area.name == "planner" and area.flag == "planner"
    assert {job.name for job in planner.jobs()} == {"planner.digest", "planner.overdue", "planner.prune"}
