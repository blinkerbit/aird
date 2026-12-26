"""Hanging up: who hears that the call ended (aird/plugins/calls/roster.py)."""

import sqlite3

import pytest

from aird.plugins.calls import notify, roster

IDS = {"ann": 1, "ben": 2, "cat": 3, "dan": 4}


class Wire:
    """A chat with these members, and what each of them was sent."""

    def __init__(self, monkeypatch, tmp_path, *names):
        self.heard = []
        self.pushed = []
        members = [{"username": n, "user_id": IDS[n]} for n in names]
        monkeypatch.setattr("aird.constants.DB_PATH", str(tmp_path / "calls.sqlite3"))
        monkeypatch.setattr(notify, "get_chat_hub", lambda: self)
        monkeypatch.setattr(notify.chat_db, "members_of", lambda *_: members)
        monkeypatch.setattr(notify.chat_db, "member_user_ids", lambda *_: [m["user_id"] for m in members])
        monkeypatch.setattr(notify, "deliver", lambda **_: None)
        monkeypatch.setattr(notify, "drop_pending_calls", lambda *_: None)
        monkeypatch.setattr(notify, "push_now", lambda name, payload, ttl=0: self.pushed.append((name, payload["type"])))
        monkeypatch.setattr(notify, "_arm_ring_timeout", lambda *_: None)
        monkeypatch.setattr(notify, "_leave_missed_notes", lambda *_: None)

    def broadcast_user_ids(self, ids, payload, exclude_user_id=None):
        names = {v: k for k, v in IDS.items()}
        self.heard += [(names[i], payload["type"]) for i in ids if i != exclude_user_id]

    def ring(self, caller, call="k"):
        notify.note_joined(call, "c", caller)
        notify.dispatch_call_invite(
            conversation_id="c", caller_username=caller, caller_id=IDS[caller], mode="video", room="r", call_id=call
        )

    def signal(self, who, kind, call="k"):
        notify.dispatch_call_signal(
            username=who, conversation_id="c", actor_id=IDS[who], signal_type=kind, extra={"call_id": call}
        )

    def answer(self, who, call="k"):
        notify.note_joined(call, "c", who)
        self.signal(who, "call_accept", call)

    def hang_up(self, who, call="k"):
        self.heard.clear()
        self.pushed.clear()
        self.signal(who, "call_end", call)
        return {name for name, kind in self.heard if kind == "call_end"}


@pytest.fixture
def chat(monkeypatch, tmp_path):
    return lambda *names: Wire(monkeypatch, tmp_path, *names)


def test_one_of_three_leaves_and_the_other_two_stay(chat):
    wire = chat("ann", "ben", "cat")
    wire.ring("ann")
    wire.answer("ben")
    wire.answer("cat")
    assert wire.hang_up("ben") == {"ben"}
    assert wire.pushed == []
    # Now two are in it: when one of them goes, it is over.
    assert wire.hang_up("ann") == {"ann", "ben", "cat"}


def test_the_caller_can_leave_an_answered_group_call(chat):
    wire = chat("ann", "ben", "cat")
    wire.ring("ann")
    wire.answer("ben")
    wire.answer("cat")
    assert wire.hang_up("ann") == {"ann"}


def test_someone_who_leaves_can_come_back(chat):
    wire = chat("ann", "ben", "cat")
    wire.ring("ann")
    wire.answer("ben")
    wire.answer("cat")
    wire.hang_up("ben")
    wire.answer("ben")
    assert wire.hang_up("cat") == {"cat"}


def test_a_call_waits_for_a_person_who_is_still_being_rung(chat):
    wire = chat("ann", "ben", "cat")
    wire.ring("ann")
    wire.answer("ben")
    assert wire.hang_up("ben") == {"ben"}
    assert notify.peek_call_ring("cat")["call_id"] == "k"


def test_a_ring_for_another_call_does_not_keep_this_one_open(chat):
    wire = chat("ann", "ben", "cat")
    wire.ring("ann")
    wire.answer("ben")
    wire.ring("dan", call="other")
    assert wire.hang_up("ben") == {"ann", "ben", "cat"}


def test_a_caller_who_gives_up_stops_every_ring(chat):
    wire = chat("ann", "ben", "cat")
    wire.ring("ann")
    assert wire.hang_up("ann") == {"ann", "ben", "cat"}
    assert notify.peek_call_ring("ben") is None and notify.peek_call_ring("cat") is None
    assert {name for name, _ in wire.pushed} == {"ben", "cat"}
    assert notify.call_status("k") == "ended"


def test_two_people_end_the_call_for_both(chat):
    for who in ("ann", "ben"):
        wire = chat("ann", "ben")
        wire.ring("ann", call=who)
        wire.answer("ben", call=who)
        assert wire.hang_up(who, call=who) == {"ann", "ben"}


def test_a_hang_up_the_list_does_not_know_ends_the_call_as_before(chat):
    wire = chat("ann", "ben", "cat")
    assert wire.hang_up("ann", call="unknown") == {"ann", "ben", "cat"}
    assert wire.hang_up("ann", call="") == {"ann", "ben", "cat"}


def test_the_list_is_kept_per_chat_and_forgets_old_calls(tmp_path, monkeypatch):
    conn = sqlite3.connect(tmp_path / "r.sqlite3")
    roster.enter(conn, "k", "c", "ann")
    roster.enter(conn, "k", "c", "ben")
    assert roster.leave(conn, "k", "another chat", "ann") is None
    assert roster.leave(conn, "k", "c", "ann") == {"ben"}
    assert roster.leave(conn, "k", "c", "ann") is None
    later = roster.time.time() + 27 * 3600
    monkeypatch.setattr(roster.time, "time", lambda: later)
    roster.enter(conn, "new", "c", "cat")
    assert roster.leave(conn, "k", "c", "ben") is None
