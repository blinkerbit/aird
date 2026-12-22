"""Old plain titles blanked once a place turns end to end (aird.next.refs.blank, called by keys at epoch 1)."""

from __future__ import annotations

import sqlite3
from unittest import mock

from aird.next.refs import blank


def _db() -> sqlite3.Connection:
    from aird.next.notifications import store as feed
    from aird.next.refs import schema

    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    feed.ensure_schema(conn)
    schema.ensure_schema(conn)
    conn.execute("CREATE TABLE IF NOT EXISTS list_items (id TEXT PRIMARY KEY, list_id TEXT)")
    conn.executemany("INSERT INTO list_items (id, list_id) VALUES (?, ?)", [("it_1", "L_1"), ("it_2", "L_2")])
    return conn


def _note(conn, nid, group, title, body="Body words", sealed=None):
    conn.execute(
        "INSERT INTO notifications (id, username, kind, group_key, title, body, url, created_at, updated_at, sealed_json) "
        "VALUES (?, 'ana', 'k', ?, ?, ?, '', 1, 1, ?)",
        (nid, group, title, body, sealed),
    )


def _use(conn, place_kind, place_id, title, name="abc"):
    conn.execute(
        "INSERT INTO ref_uses (kind, name, place_kind, place_id, place_title, author, at) VALUES ('list', ?, ?, ?, ?, 'ana', 1)",
        (name, place_kind, place_id, title),
    )


def _notes(conn):
    return {r["id"]: (r["title"], r["body"]) for r in conn.execute("SELECT id, title, body FROM notifications")}


def _titles(conn):
    return {(r["place_kind"], r["place_id"]): r["place_title"] for r in conn.execute("SELECT * FROM ref_uses")}


def test_a_list_turning_end_to_end_blanks_its_old_copies_only():
    conn = _db()
    _note(conn, "n1", "list:L_1", "Groceries is due")
    _note(conn, "n2", "list:L_1:reminder", "Groceries")
    _note(conn, "n3", "mention:lists.list:L_1", "Ana mentioned you in Groceries")
    _note(conn, "n4", "mention:lists.item:it_1", "Ana mentioned you in Milk")
    _note(conn, "n5", "list:L_1", "A list", "Sealed one", sealed='{"v":1}')
    _note(conn, "n6", "list:L_10", "Another list")  # a longer id with the same start
    _note(conn, "n7", "list:L_2", "Other list")
    _note(conn, "n8", "mention:lists.item:it_2", "Other line")
    _use(conn, "lists.list", "L_1", "Groceries")
    _use(conn, "lists.item", "it_1", "Milk")
    _use(conn, "lists.item", "it_2", "Bread")
    _use(conn, "lists.list", "L_1", "e2e1.1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB", name="def")

    counts = blank.space_turned_e2e(conn, "list:L_1")

    notes = _notes(conn)
    for nid in ("n1", "n2", "n3", "n4"):
        assert notes[nid] == ("A list", "Open Aird to read this")
    assert notes["n5"] == ("A list", "Sealed one")
    assert notes["n6"] == ("Another list", "Body words")
    assert notes["n7"] == ("Other list", "Body words")
    assert notes["n8"] == ("Other line", "Body words")
    titles = {(r["place_kind"], r["place_id"], r["name"]): r["place_title"] for r in conn.execute("SELECT * FROM ref_uses")}
    assert titles[("lists.list", "L_1", "abc")] == ""
    assert titles[("lists.item", "it_1", "abc")] == ""
    assert titles[("lists.item", "it_2", "abc")] == "Bread"
    assert titles[("lists.list", "L_1", "def")].startswith("e2e1.")
    assert counts == {"notifications": 4, "uses": 2}
    # Again: nothing more to do.
    assert blank.space_turned_e2e(conn, "list:L_1") == {"notifications": 4, "uses": 0}


def test_chats_polls_and_meetings():
    conn = _db()
    _note(conn, "c1", "mention:chat.conversation:C_1/m9", "Ana mentioned you in Team")
    _note(conn, "c2", "call:C_1", "Team call")
    _note(conn, "c3", "mention:chat.conversation:C_12/m1", "Other chat")
    _note(conn, "p1", "poll:P1", "Lunch?")
    _note(conn, "m1", "meet:M1:invite", "Board meeting")
    _use(conn, "chat.conversation", "C_1/m9", "Team")
    _use(conn, "chat.conversation", "C_12/m1", "Other")
    _use(conn, "polls.poll", "P1", "Lunch?")
    _use(conn, "meet.room", "M1", "Board meeting")

    blank.space_turned_e2e(conn, "chat:C_1")
    blank.space_turned_e2e(conn, "poll:P1")
    blank.space_turned_e2e(conn, "meet:M1")

    notes = _notes(conn)
    assert notes["c1"] == notes["c2"] == ("A chat", "Open Aird to read this")
    assert notes["c3"] == ("Other chat", "Body words")
    assert notes["p1"] == ("A poll", "Open Aird to read this")
    assert notes["m1"] == ("Aird meeting", "Open Aird to read this")
    titles = _titles(conn)
    assert titles[("chat.conversation", "C_1/m9")] == "" and titles[("chat.conversation", "C_12/m1")] == "Other"
    assert titles[("polls.poll", "P1")] == "" and titles[("meet.room", "M1")] == ""


def test_other_spaces_and_missing_tables_are_left_alone():
    conn = sqlite3.connect(":memory:")
    assert blank.space_turned_e2e(conn, "list:L_1") == {"notifications": 0, "uses": 0}
    for space in ("self:ana", "tag:4", "blink:abc", "list:", "nonsense"):
        assert blank.space_turned_e2e(_db(), space) == {"notifications": 0, "uses": 0}


def test_queued_pushes_about_the_place_get_the_fallback_words_too():
    import json

    conn = _db()
    conn.execute(
        "CREATE TABLE notify_outbox (id TEXT PRIMARY KEY, username TEXT, kind TEXT, payload TEXT, created_at REAL, "
        "expire_at REAL, push_after REAL, pushed_at REAL, attempts INTEGER DEFAULT 0, push_ttl INTEGER)"
    )

    def push(pid, tag, **extra):
        body = {"title": "Guava picnic day?", "body": "Vote now", "sender": "Guava picnic day?", "preview": "Vote now", "tag": tag, **extra}
        conn.execute("INSERT INTO notify_outbox (id, username, kind, payload, created_at, expire_at, push_after, push_ttl) VALUES (?, 'ana', 'collab', ?, 1, 2, 1, 60)", (pid, json.dumps(body)))

    push("o1", "aird-n-poll:P1")
    push("o2", "aird-n-poll:P2")
    push("o3", "aird-n-poll:P1", e2e={"e": 1})
    push("o4", "aird-n-list:L_1:remind")
    push("o5", "aird-n-mention:lists.item:it_1")
    blank.space_turned_e2e(conn, "poll:P1")
    blank.space_turned_e2e(conn, "list:L_1")
    got = {r["id"]: json.loads(r["payload"]) for r in conn.execute("SELECT id, payload FROM notify_outbox")}
    for pid, words in (("o1", "A poll"), ("o4", "A list"), ("o5", "A list")):
        assert (got[pid]["title"], got[pid]["body"], got[pid]["sender"], got[pid]["preview"]) == (words, "Open Aird to read this", words, "Open Aird to read this")
        assert got[pid]["tag"].startswith("aird-n-")
    assert got["o2"]["title"] == "Guava picnic day?"
    # Sent sealed: its fallback words stay as written, and its sealed part too.
    assert got["o3"]["title"] == "Guava picnic day?" and got["o3"]["e2e"] == {"e": 1}


def test_items_moved_later_blank_their_own_old_copies():
    """A poll or list sealed after its space already had a key (moved later by its owner)."""
    conn = _db()
    _note(conn, "p1", "poll:P1", "Guava picnic day?", "Vote now")
    _note(conn, "p2", "poll:P2", "Other poll", "Vote now")
    _note(conn, "l1", "list:L_1:remind", "Groceries", "Milk is due")
    blank.items_moved(conn, "poll", ["P1", "", "P1"])
    blank.items_moved(conn, "list", {"L_1"})
    notes = _notes(conn)
    assert notes["p1"] == ("A poll", "Open Aird to read this")
    assert notes["l1"] == ("A list", "Open Aird to read this")
    assert notes["p2"] == ("Other poll", "Vote now")
    # Never raises, even without the tables.
    blank.items_moved(sqlite3.connect(":memory:"), "poll", ["P9"])


def test_keys_calls_it_when_a_space_gets_its_first_key():
    from aird.next.keys import spaces

    with mock.patch("aird.next.refs.blank.space_turned_e2e") as hook, mock.patch("aird.next.keys.vacuum.mark_dirty") as dirty:
        spaces._turned_e2e("conn", "list:L_1", "list", {"ana"})
    hook.assert_called_once_with("conn", "list:L_1")
    dirty.assert_called_once()
    # A failure never breaks the key write.
    with mock.patch("aird.next.refs.blank.space_turned_e2e", side_effect=RuntimeError("boom")), mock.patch("aird.next.keys.vacuum.mark_dirty"):
        spaces._turned_e2e("conn", "list:L_1", "list", {"ana"})


from tests.next.keys.support import KeysHttpTest, space_path, wrap_for  # noqa: E402


class FirstKeyTest(KeysHttpTest):
    def make_epoch(self, space, user, epoch):
        who = self.person(user)
        body = {**who.epoch(space, epoch), "wraps": {user: wrap_for(who.current.enc)}}
        return self.call(space_path(space, "/epochs"), "POST", body, user=user, device=who.device.id, expect=200)

    def test_only_the_first_epoch_blanks(self):
        self.turn_on("ana")
        with mock.patch("aird.next.refs.blank.space_turned_e2e") as hook:
            self.make_epoch("self:ana", "ana", 1)
            self.make_epoch("self:ana", "ana", 2)
        assert [call.args[1] for call in hook.call_args_list] == ["self:ana"]
