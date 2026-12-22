"""Marks for the nightly VACUUM (aird.next.keys.vacuum), what marks them, and the job compacting what was marked."""

from __future__ import annotations

import os
import sqlite3
from datetime import datetime
from unittest import mock

from aird.next import keys
from aird.next.keys import spaces
from aird.next.keys import upkeep as jobs
from aird.next.keys import vacuum as marks
from aird.next.keys.schema import get_value, ready, set_value
from tests.next.keys import test_spaces
from tests.next.keys.support import KeysHttpTest, space_path, wrap_for

AT_NIGHT = datetime(2026, 12, 20, 3, 45)
NIGHT_MS = int(AT_NIGHT.timestamp() * 1000)
WORD = b"persimmon5521"


class Marks(KeysHttpTest):
    def setUp(self):
        super().setUp()
        test_spaces.MEMBERS.clear()

    def dirty(self):
        return marks.dirty(self.db)

    def first_key(self, space, *users):
        who = self.person(users[0])
        body = {**who.epoch(space, 1), "wraps": {u: wrap_for(self.person(u).current.enc) for u in users}}
        self.call(space_path(space, "/epochs"), "POST", body, user=users[0], device=who.device.id, expect=200)

    def test_the_main_database_by_default_with_the_newest_time(self):
        with mock.patch.object(marks, "now_ms", return_value=1000):
            keys.mark_dirty()
        with mock.patch.object(marks, "now_ms", return_value=2000):
            marks.mark_dirty("main", conn=self.db)
        assert self.dirty() == {"main": 2000}

    def test_store_names(self):
        box = os.path.join(self.world.tmp, "x", "..", "box.sqlite3")
        marks.mark_dirty("chat:ana", box, "relative.sqlite3", "", "chat:", "chat:../ana", "nope")
        assert set(self.dirty()) == {"chat:ana", os.path.join(self.world.tmp, "box.sqlite3")}
        marks.mark_dirty("relative.sqlite3")
        assert set(self.dirty()) == {"chat:ana", os.path.join(self.world.tmp, "box.sqlite3")}, "nothing valid: nothing marked"

    def test_nothing_with_the_flag_off(self):
        self.world.flags_on.discard("e2ee")
        keys.mark_dirty()
        keys.check_migration_rate("ana")
        assert self.dirty() == {}

    def test_never_raises(self):
        with mock.patch.object(marks, "connect", side_effect=sqlite3.OperationalError("database is locked")):
            keys.mark_dirty()
        with mock.patch.object(marks, "_mark", side_effect=sqlite3.OperationalError("database is locked")):
            keys.mark_dirty(conn=self.db)
        assert self.dirty() == {}

    def test_a_sections_migration_put_marks_the_main_database(self):
        keys.check_migration_rate("ana")
        assert set(self.dirty()) == {"main"}

    def test_a_spaces_first_key_marks_where_its_words_were(self):
        self.turn_on("ana")
        self.turn_on("ben")
        # Sealed from the start: the person's own space.
        self.first_key("self:ana", "ana")
        assert self.dirty() == {}
        test_spaces.MEMBERS["m"] = {"ana", "ben"}
        self.first_key("tst:m", "ana", "ben")
        assert set(self.dirty()) == {"main"}
        marks.clear(self.db, "main", before=10**15)
        # Later epochs don't: what was readable went at the first.
        who = self.person("ana")
        body = {**who.epoch("tst:m", 2), "wraps": {u: wrap_for(self.person(u).current.enc) for u in ("ana", "ben")}}
        self.call(space_path("tst:m", "/epochs"), "POST", body, device=who.device.id, expect=200)
        assert self.dirty() == {}

    def test_a_chats_first_key_marks_its_members_mailboxes(self):
        previous = spaces._kinds.get("chat")  # noqa: SLF001 - the chat package may have registered the real one
        keys.register_space_kind("chat", lambda conn, cid: test_spaces.MEMBERS.get(cid, set()))
        try:
            self.turn_on("ana")
            self.turn_on("ben")
            test_spaces.MEMBERS["c1"] = {"ana", "ben"}
            self.first_key("chat:c1", "ana", "ben")
            assert set(self.dirty()) == {"main", "chat:ana", "chat:ben"}
        finally:
            if previous is None:
                spaces._kinds.pop("chat", None)  # noqa: SLF001
            else:
                spaces._kinds["chat"] = previous  # noqa: SLF001


class Job(KeysHttpTest):
    def mark(self, *stores, at):
        with mock.patch.object(marks, "now_ms", return_value=at):
            marks.mark_dirty(*stores)

    def run_job(self, *, at=NIGHT_MS, ok=True, mailbox=None):
        with mock.patch.object(jobs, "now_ms", return_value=at), \
             mock.patch.object(jobs, "_mailbox_path", lambda user: mailbox if user == "ana" else None), \
             mock.patch.object(jobs, "_vacuum_file", return_value=ok) as run:
            done = jobs.vacuum(self.db, now=AT_NIGHT)
        return done, [c.args[0] for c in run.call_args_list]

    def test_marks_alone_are_enough_and_are_cleared(self):
        mailbox = os.path.join(self.world.tmp, "ana-mailbox.sqlite3")
        sqlite3.connect(mailbox).close()
        self.mark("main", "chat:ana", "chat:ghost", at=NIGHT_MS - 3_600_000)
        done, ran = self.run_job(mailbox=mailbox)
        assert done == {"ran": True, "done": ["main", "chat:ana"]}
        assert ran == [self.world.path, mailbox]
        assert marks.dirty(self.db) == {}, "compacted, or gone (chat:ghost has no mailbox)"
        assert get_value(ready(self.db), "vacuum_last", 0) == NIGHT_MS
        self.mark("main", at=NIGHT_MS + 1)
        assert jobs.vacuum(self.db, now=AT_NIGHT)["why"] == "not_due", "at most once a night"
        assert set(marks.dirty(self.db)) == {"main"}, "a mark after the run waits for the next night"

    def test_nothing_marked_nothing_done(self):
        done, ran = self.run_job()
        assert done == {"ran": False, "why": "nothing"} and ran == []

    def test_a_mark_just_before_the_run_stays_for_the_next_night(self):
        self.mark("main", at=NIGHT_MS - 60_000)
        done, ran = self.run_job()
        assert done["done"] == ["main"] and ran == [self.world.path]
        assert marks.dirty(self.db) == {"main": NIGHT_MS - 60_000}

    def test_a_failed_vacuum_keeps_the_mark(self):
        self.mark("main", at=NIGHT_MS - 3_600_000)
        done, _ran = self.run_job(ok=False)
        assert done == {"ran": True, "done": []}
        assert set(marks.dirty(self.db)) == {"main"}

    def test_one_vacuum_per_file(self):
        mailbox = os.path.join(self.world.tmp, "ana-mailbox.sqlite3")
        sqlite3.connect(mailbox).close()
        self.mark("chat:ana", mailbox, at=NIGHT_MS - 3_600_000)
        done, ran = self.run_job(mailbox=mailbox)
        assert done["done"] == ["chat:ana"] and ran == [mailbox]
        assert marks.dirty(self.db) == {}

    def test_a_running_migration_still_holds_it_back(self):
        self.turn_on("ana")
        self.call("/api/keys/migrations/lists", "PUT", {"state": "running"}, expect=200)
        self.mark("main", at=NIGHT_MS - 3_600_000)
        assert jobs.vacuum(self.db, now=AT_NIGHT)["why"] == "running"
        assert set(marks.dirty(self.db)) == {"main"}

    def test_the_words_leave_the_file_its_fts_index_and_its_log(self):
        """A real mailbox-like file: plain rows replaced by sealed ones, marked, compacted at night."""
        path = os.path.join(self.world.tmp, "box.sqlite3")
        # An app connection stays open (idle) the whole time, as the chat pool's does.
        app = sqlite3.connect(path, isolation_level=None)
        app.execute("PRAGMA journal_mode=WAL")
        app.execute("CREATE TABLE messages (id TEXT PRIMARY KEY, body TEXT)")
        app.execute("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, body)")
        app.execute("BEGIN")
        for i in range(300):
            body = f"persimmon5521 is the word {i}"
            app.execute("INSERT INTO messages VALUES (?, ?)", (f"m{i}", body))
            app.execute("INSERT INTO messages_fts VALUES (?, ?)", (f"m{i}", body))
        app.execute("COMMIT")
        app.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        # The plain history is sealed: rows replaced, the search index loses them.
        app.execute("BEGIN")
        app.execute("UPDATE messages SET body = 'e2e1.1.' || id")
        app.execute("DELETE FROM messages_fts")
        app.execute("COMMIT")

        def on_disk() -> bytes:
            data = b""
            for name in (path, path + "-wal"):
                if os.path.exists(name):
                    with open(name, "rb") as handle:
                        data += handle.read()
            return data

        try:
            assert WORD in on_disk(), "SQLite keeps the old words until VACUUM"
            assert jobs.vacuum(self.db, now=AT_NIGHT) == {"ran": False, "why": "nothing"}
            assert WORD in on_disk()
            set_value(self.db, "vacuum_last", 0)
            keys.mark_dirty(path)
            done = jobs.vacuum(self.db, now=AT_NIGHT)
            assert done == {"ran": True, "done": [f"file:{path}"]}
            assert WORD not in on_disk()
            assert not os.path.exists(path + "-wal") or os.path.getsize(path + "-wal") == 0
            assert app.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 300
        finally:
            app.close()

    def test_a_reader_holding_the_log_is_waited_for_then_logged(self):
        path = os.path.join(self.world.tmp, "busy.sqlite3")
        db = sqlite3.connect(path, isolation_level=None)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE t (x)")
        db.close()
        answers = iter([(1, 5, 2), (0, 0, 0)])
        real = sqlite3.connect

        class Wrapped:
            def __init__(self, inner):
                self.inner = inner

            def execute(self, sql, *args):
                if sql.startswith("PRAGMA wal_checkpoint"):
                    answer = next(answers)
                    return mock.Mock(fetchone=lambda: answer)
                return self.inner.execute(sql, *args)

            def close(self):
                self.inner.close()

        with mock.patch.object(jobs.sqlite3, "connect", lambda *a, **kw: Wrapped(real(*a, **kw))), \
             mock.patch.object(jobs.time, "sleep") as slept:
            assert jobs._vacuum_file(path) is True  # noqa: SLF001
        assert slept.call_count == 1
