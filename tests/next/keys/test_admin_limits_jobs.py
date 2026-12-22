"""Admin settings and people, rate limits, size limits, the jobs and the live topic."""

from __future__ import annotations

from datetime import datetime
from unittest import mock

import pytest

from aird.next import keys
from aird.next.keys import limits, migrations, spaces
from aird.next.keys import upkeep as jobs
from aird.next.keys.errors import KeysError
from aird.next.keys.schema import get_value, ready, set_value
from tests.next.keys.support import KeysHttpTest, space_path, wrap_for


class Admin(KeysHttpTest):
    def admin(self, path, method="GET", body=None, **kw):
        return self.call(path, method, body, user="dee", headers={"X-Test-Role": "admin"}, **kw)

    def test_settings(self):
        assert self.call("/api/admin/keys/settings", expect=403) == {"error": "forbidden", "detail": "admin_only"}
        assert self.admin("/api/admin/keys/settings", expect=200) == {"require": False, "inactiveDays": 180}
        with mock.patch("aird.next.keys.admin_handlers._Admin.audit") as audit:
            got = self.admin("/api/admin/keys/settings", "PUT", {"require": True, "inactiveDays": 30}, expect=200)
        assert got == {"require": True, "inactiveDays": 30}
        audit.assert_called_once_with("e2ee_settings", "require=True, inactive_days=30")
        assert self.call("/api/keys/me")["require"] is True
        self.admin("/api/admin/keys/settings", "PUT", {"inactiveDays": 3}, expect=422)
        self.admin("/api/admin/keys/settings", "PUT", {"inactiveDays": 99999}, expect=422)
        self.admin("/api/admin/keys/settings", "PUT", {"require": "yes"}, expect=422)
        self.call("/api/admin/keys/settings", "PUT", {"require": False}, expect=403)
        assert self.admin("/api/admin/keys/settings")["require"] is True

    def test_people(self):
        self.turn_on("ana")
        people = {p["user"]: p for p in self.admin("/api/admin/keys/people", expect=200)}
        assert set(people) == {"ana", "ben", "cleo", "dee"}, "active people only"
        assert people["ana"]["state"] == "on" and people["ana"]["devices"] == 1 and people["ana"]["createdAt"]
        assert people["ben"] == {"user": "ben", "state": "off", "devices": 0, "lastSeen": None, "createdAt": None}
        assert "keyring" not in str(people) and "wrap" not in str(people)
        self.call("/api/admin/keys/people", expect=403)


class RateLimits(KeysHttpTest):
    def test_writes_per_person(self):
        path = "/api/keys/devices/" + "A" * 22
        self.turn_on("ana")
        self.turn_on("ben")
        limits.LIMITER.clear()
        with mock.patch.dict(limits.LIMITS, {"write": (3, 60.0)}):
            for _ in range(3):
                assert self.raw(path, "PATCH", {"name": "x"}).code == 404
            answer = self.raw(path, "PATCH", {"name": "x"})
            assert answer.code == 429 and float(answer.headers["Retry-After"]) > 0
            assert self.call(path, "PATCH", {"name": "x"}, expect=429)["detail"] == "write"
            # Someone else isn't affected; reads aren't counted.
            assert self.raw(path, "PATCH", {"name": "x"}, user="ben").code == 404
            assert self.raw("/api/keys/me").code == 200

    def test_default_is_about_120_writes_a_minute(self):
        assert limits.LIMITS["write"] == (120, 60.0)
        for _ in range(120):
            limits.check("write", "ana")
        with pytest.raises(KeysError) as caught:
            limits.check("write", "ana")
        assert caught.value.status_code == 429

    def test_migration_puts(self):
        self.turn_on("ana")
        with mock.patch.dict(limits.LIMITS, {"migration": (2, 60.0)}):
            self.call("/api/keys/migrations/chat", "PUT", {"state": "running"}, expect=200)
            self.call("/api/keys/migrations/chat", "PUT", {"state": "running"}, expect=200)
            assert self.call("/api/keys/migrations/chat", "PUT", {"state": "done"}, expect=429)["detail"] == "migration"
        with mock.patch.dict(limits.LIMITS, {"migration_all": (1, 60.0)}):
            limits.LIMITER.clear()
            keys.check_migration_rate("ben")
            with pytest.raises(KeysError):
                keys.check_migration_rate("cleo")

    def test_new_devices_per_hour(self):
        self.turn_on("ana")
        from tests.next.keys.support import Device

        with mock.patch.dict(limits.LIMITS, {"device": (2, 3600.0)}):
            for expect in (200, 200, 429):
                fresh = Device("ana")
                answer = self.call("/api/keys/devices", "POST", {"record": fresh.record}, device=fresh, expect=expect)
            assert answer["detail"] == "device"

    def test_guest_links_per_address(self):
        with mock.patch.dict(limits.LIMITS, {"public": (2, 60.0)}):
            self.raw("/api/public/vault/" + "A" * 22, user=None)
            self.raw("/api/public/vault/" + "A" * 22, user=None)
            assert self.raw("/api/public/vault/" + "A" * 22, user=None).code == 429

    def test_buckets_refill(self):
        limiter = limits.Limiter()
        with mock.patch.dict(limits.LIMITS, {"write": (2, 60.0)}):
            assert limiter.take("write", "a", now=0) == 0 and limiter.take("write", "a", now=0) == 0
            assert limiter.take("write", "a", now=1) > 0
            assert limiter.take("write", "a", now=31) == 0


class SizeLimits(KeysHttpTest):
    def test_bodies_over_the_limit(self):
        ana = self.turn_on("ana")
        # A wrap over 2 KB.
        body = {**ana.epoch("self:ana", 1), "wraps": {"ana": wrap_for(ana.current.enc) | {"w": "A" * 3000}}}
        assert self.call(space_path("self:ana", "/epochs"), "POST", body, device=ana.device.id, expect=413)["error"] == "too_large"
        # Too many spaces in a batch.
        assert self.call("/api/keys/spaces/batch", "POST", {"spaces": ["self:ana"] * (spaces.MAX_BATCH + 1)}, expect=413)
        # Request bodies over the handler's cap.
        huge = self.raw("/api/keys/devices", "POST", b'{"x":"' + b"a" * (300 * 1024) + b'"}')
        assert huge.code == 413


class Jobs(KeysHttpTest):
    def test_sweep_notices_membership_changes(self):
        from tests.next.keys import test_spaces

        test_spaces.MEMBERS.clear()
        test_spaces.MEMBERS["s"] = {"ana", "ben"}
        ana = self.turn_on("ana")
        self.turn_on("ben")
        self.call(space_path("tst:s", "/epochs"), "POST",
                  {**ana.epoch("tst:s", 1), "wraps": {u: wrap_for(self.person(u).current.enc) for u in ("ana", "ben")}},
                  device=ana.device.id, expect=200)
        test_spaces.MEMBERS["s"] = {"ana"}
        jobs._cursor["space"] = ""  # noqa: SLF001
        assert jobs.sweep(self.db) >= 1
        assert keys.space_state(self.db, "tst:s").rotate_needed
        assert self.db.execute("SELECT COUNT(*) FROM e2e_wraps WHERE space = 'tst:s' AND member = 'ben'").fetchone()[0] == 0
        test_spaces.MEMBERS.clear()

    def test_sweep_goes_round_robin(self):
        rows = ready(self.db)
        for i in range(5):
            rows.execute(
                "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, rotate_needed, ready, created_at, updated_at) "
                "VALUES (?, 'self', ?, 'plain', 0, 0, 0, 1, 1)", (f"self:u{i}", f"u{i}"),
            )
        self.db.commit()
        jobs._cursor["space"] = ""  # noqa: SLF001
        assert jobs.sweep(self.db, batch=2) == 2 and jobs._cursor["space"] == "self:u1"  # noqa: SLF001
        assert jobs.sweep(self.db, batch=2) == 2
        assert jobs.sweep(self.db, batch=2) == 1 and jobs._cursor["space"] == ""  # noqa: SLF001

    def test_vacuum_only_when_due_and_nothing_running(self):
        self.turn_on("ana")
        at_night = datetime(2026, 12, 20, 3, 45)
        assert jobs.vacuum(self.db, now=datetime(2026, 12, 20, 14, 0))["why"] == "not_due"
        assert jobs.vacuum(self.db, now=at_night)["why"] == "nothing"
        set_value(self.db, "vacuum_last", 0)
        self.call("/api/keys/migrations/chat", "PUT", {"state": "running"}, expect=200)
        assert jobs.vacuum(self.db, now=at_night)["why"] == "running"
        self.call("/api/keys/migrations/chat", "PUT", {"state": "done"}, expect=200)
        mailbox = self.world.root + "/ana-mailbox.sqlite3"
        import sqlite3

        sqlite3.connect(mailbox).close()
        with mock.patch.object(jobs, "_mailbox_path", lambda user: mailbox if user == "ana" else None), \
             mock.patch.object(jobs, "_vacuum_file", return_value=True) as run:
            done = jobs.vacuum(self.db, now=at_night)
        assert done == {"ran": True, "done": ["main", "chat:ana"]}
        assert [c.args[0] for c in run.call_args_list] == [self.world.path, mailbox]
        assert get_value(ready(self.db), "vacuum_last", 0) > 0
        assert jobs.vacuum(self.db, now=at_night)["why"] == "not_due", "once a night"

    def test_vacuum_for_real_on_the_test_database(self):
        assert jobs._vacuum_file(self.world.path) is True  # noqa: SLF001

    def test_a_stale_running_migration_does_not_block_forever(self):
        self.turn_on("ana")
        self.call("/api/keys/migrations/lists", "PUT", {"state": "running"}, expect=200)
        rows = ready(self.db)
        assert migrations.any_running(rows)
        later = int(rows.execute("SELECT updated_at FROM e2e_migrations").fetchone()[0]) + migrations.RUNNING_FRESH_MS + 1
        assert not migrations.any_running(rows, now=later)


class LiveTopic(KeysHttpTest):
    def test_events_go_to_the_people_affected_only(self):
        from tests.next.keys import test_spaces

        test_spaces.MEMBERS.clear()
        test_spaces.MEMBERS["l"] = {"ana", "ben"}
        ana = self.turn_on("ana")
        self.turn_on("ben")
        self.world.published.clear()
        self.call(space_path("tst:l", "/epochs"), "POST",
                  {**ana.epoch("tst:l", 1), "wraps": {u: wrap_for(self.person(u).current.enc) for u in ("ana", "ben")}},
                  device=ana.device.id, expect=200)
        assert {u for u, topic, _ in self.world.published if topic == "keys"} == {"ana", "ben"}
        sent = [(u, changed) for u, topic, changed in self.world.published if topic == "keys"]
        assert sorted(sent, key=str) == [("ana", {"type": "epoch", "space": "tst:l"}), ("ben", {"type": "epoch", "space": "tst:l"})], sent
        test_spaces.MEMBERS.clear()
