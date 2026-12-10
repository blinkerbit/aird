"""States: snapshots, what changed between two of them, and keeping them."""

from __future__ import annotations

import random
import sqlite3

from aird.next.lists import states


def snap(*pairs: tuple[str, str]) -> states.Snapshot:
    return states.snapshot_of([{"id": record_id, "text": text} for record_id, text in pairs])


def replay(old: list[str], removed: list[str], added: list[tuple[str, int]]) -> list[str]:
    """What the engine does with queryChanges: drop the removed ids, insert the added ones by index."""
    gone = set(removed)
    ids = [record_id for record_id in old if record_id not in gone]
    for record_id, index in sorted(added, key=lambda pair: pair[1]):
        ids.insert(index, record_id)
    return ids


def test_state_follows_content_and_order():
    first = snap(("1", "a"), ("2", "b"))
    assert first.state == snap(("1", "a"), ("2", "b")).state
    assert first.state != snap(("2", "b"), ("1", "a")).state
    assert first.state != snap(("1", "a"), ("2", "B")).state
    assert states.Snapshot.from_json(first.to_json()) == first
    assert states.Snapshot.from_json("not json") is None


def test_changes_between():
    old = snap(("1", "a"), ("2", "b"), ("3", "c"))
    new = snap(("1", "a"), ("3", "C"), ("4", "d"))
    diff = states.changes_between(old, new)
    assert (diff.created, diff.updated, diff.destroyed) == (["4"], ["3"], ["2"])


def test_order_changes_moves_only_what_moved():
    diff = states.order_changes(["a", "b", "c", "d", "e"], ["a", "c", "d", "b", "e", "f"])
    assert diff.removed == ["b"]
    assert diff.added == [("b", 3), ("f", 5)]
    assert states.order_changes(["a", "b"], ["a", "b"]) == states.OrderChanges([], [])


def test_order_changes_replay_to_the_new_order():
    rng = random.Random(7)
    for _ in range(400):
        old = [str(n) for n in rng.sample(range(40), rng.randint(0, 25))]
        new = [str(n) for n in rng.sample(range(40), rng.randint(0, 25))]
        diff = states.order_changes(old, new)
        assert replay(old, diff.removed, diff.added) == new


def test_remember_recall_and_prune(tmp_path):
    conn = sqlite3.connect(str(tmp_path / "states.sqlite3"))
    states.ensure_schema(conn)
    first = snap(("1", "a"))
    state = states.remember(conn, "items:x", first, now=1000)
    assert states.recall(conn, "items:x", state) == first
    assert states.recall(conn, "items:y", state) is None
    # Handing the same state out again soon after writes nothing.
    assert states.remember(conn, "items:x", first, now=1500) == state
    assert conn.execute("SELECT made_at FROM next_list_states").fetchone()[0] == 1000
    for n in range(states.KEEP_PER_SCOPE + 5):
        states.remember(conn, "items:x", snap(("1", f"v{n}")), now=2000 + n)
    assert states.recall(conn, "items:x", state) is None
    kept = conn.execute("SELECT COUNT(*) FROM next_list_states WHERE scope = 'items:x'").fetchone()[0]
    assert kept == states.KEEP_PER_SCOPE
    # Old snapshots go after KEEP_SECONDS whatever their number.
    states.remember(conn, "items:x", snap(("1", "late")), now=2000 + states.KEEP_SECONDS + 100)
    assert conn.execute("SELECT COUNT(*) FROM next_list_states WHERE scope = 'items:x'").fetchone()[0] == 1
    states.forget_scope(conn, "items:x")
    assert conn.execute("SELECT COUNT(*) FROM next_list_states").fetchone()[0] == 0
