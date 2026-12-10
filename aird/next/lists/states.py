"""States for the new web app's list cache: what changed since a state, whoever changed it.

The web engine keeps lists in its cache and asks "what changed since state S"
(``/changes``) and "how did the order change since S" (``/queryChanges``).
Lists are written by many paths (this package, the old Lists page while it
lasts, reminders, events, sharing), and none of them keeps a change log. So a
state is a fingerprint of what a reader sees right now, and the server keeps
the last few snapshots it handed out: for each, every record's digest and the
order of the ids. Changes since S are the difference between S's snapshot and
now. A state that was never handed out, or has been pruned, answers
``cannotCalculateChanges`` and the engine reloads that one list.

Snapshots live in ``next_list_states`` (scope, state). A scope is
``items:<listId>`` for a list's items (the same for every reader) or
``lists:<username>`` / ``groups:<username>`` for one person's index.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_list_states (
    scope TEXT NOT NULL,
    state TEXT NOT NULL,
    made_at INTEGER NOT NULL,
    snapshot TEXT NOT NULL,
    PRIMARY KEY (scope, state)
);
CREATE INDEX IF NOT EXISTS idx_next_list_states_made ON next_list_states(scope, made_at);
"""

#: Snapshots kept per scope, newest first, and how long at most.
KEEP_PER_SCOPE = 24
KEEP_SECONDS = 14 * 24 * 3600
#: A state handed out again after this long counts as new for pruning.
REFRESH_SECONDS = 3600


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)


def digest(record: Mapping[str, Any]) -> str:
    """A short fingerprint of one record as a reader sees it."""
    text = json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)
    return hashlib.blake2b(text.encode("utf-8"), digest_size=6).hexdigest()


@dataclass(frozen=True)
class Snapshot:
    """Records' digests by id, and the ids in the order a reader lists them."""

    digests: dict[str, str]
    order: tuple[str, ...]

    @property
    def state(self) -> str:
        text = "\n".join(f"{record_id}:{self.digests.get(record_id, '')}" for record_id in self.order)
        extra = sorted(set(self.digests) - set(self.order))
        if extra:
            text += "\n" + "\n".join(f"{record_id}:{self.digests[record_id]}" for record_id in extra)
        return hashlib.blake2b(text.encode("utf-8"), digest_size=8).hexdigest()

    def to_json(self) -> str:
        return json.dumps({"d": self.digests, "o": list(self.order)}, separators=(",", ":"))

    @staticmethod
    def from_json(text: str) -> Snapshot | None:
        try:
            raw = json.loads(text)
        except (TypeError, ValueError):
            return None
        if not isinstance(raw, dict) or not isinstance(raw.get("d"), dict) or not isinstance(raw.get("o"), list):
            return None
        return Snapshot({str(k): str(v) for k, v in raw["d"].items()}, tuple(str(i) for i in raw["o"]))


def snapshot_of(records: Sequence[Mapping[str, Any]]) -> Snapshot:
    """The snapshot of *records*, in the order given."""
    digests: dict[str, str] = {}
    order: list[str] = []
    for record in records:
        record_id = str(record["id"])
        if record_id in digests:
            continue
        digests[record_id] = digest(record)
        order.append(record_id)
    return Snapshot(digests, tuple(order))


def remember(conn: sqlite3.Connection, scope: str, snap: Snapshot, *, now: float | None = None) -> str:
    """Keep *snap* so later calls can say what changed since it; returns its state."""
    state = snap.state
    stamp = int(now if now is not None else time.time())
    try:
        row = conn.execute(
            "SELECT made_at FROM next_list_states WHERE scope = ? AND state = ?", (scope, state)
        ).fetchone()
        # Reads are frequent: write only for a new state, or to keep a busy one from being pruned.
        if row is not None and stamp - int(row[0]) < REFRESH_SECONDS:
            return state
        with conn:
            if row is not None:
                conn.execute(
                    "UPDATE next_list_states SET made_at = ? WHERE scope = ? AND state = ?",
                    (stamp, scope, state),
                )
            else:
                conn.execute(
                    "INSERT OR REPLACE INTO next_list_states (scope, state, made_at, snapshot) VALUES (?,?,?,?)",
                    (scope, state, stamp, snap.to_json()),
                )
                _prune(conn, scope, stamp)
    except sqlite3.Error:
        # A busy database costs the reader a reload later, never an answer now.
        pass
    return state


def _prune(conn: sqlite3.Connection, scope: str, now: int) -> None:
    conn.execute(
        "DELETE FROM next_list_states WHERE scope = ? AND made_at < ?",
        (scope, now - KEEP_SECONDS),
    )
    conn.execute(
        """DELETE FROM next_list_states WHERE scope = ? AND state NOT IN (
               SELECT state FROM next_list_states WHERE scope = ? ORDER BY made_at DESC LIMIT ?)""",
        (scope, scope, KEEP_PER_SCOPE),
    )


def recall(conn: sqlite3.Connection, scope: str, state: str) -> Snapshot | None:
    try:
        row = conn.execute(
            "SELECT snapshot FROM next_list_states WHERE scope = ? AND state = ?",
            (scope, state),
        ).fetchone()
    except sqlite3.Error:
        return None
    return Snapshot.from_json(row[0]) if row else None


def forget_scope(conn: sqlite3.Connection, scope: str) -> None:
    try:
        with conn:
            conn.execute("DELETE FROM next_list_states WHERE scope = ?", (scope,))
    except sqlite3.Error:
        pass


@dataclass(frozen=True)
class Changes:
    created: list[str]
    updated: list[str]
    destroyed: list[str]


def changes_between(old: Snapshot, new: Snapshot) -> Changes:
    created = [record_id for record_id in new.order if record_id not in old.digests]
    created += sorted(set(new.digests) - set(new.order) - set(old.digests))
    updated = [record_id for record_id in new.order if record_id in old.digests and old.digests[record_id] != new.digests[record_id]]
    destroyed = [record_id for record_id in old.order if record_id not in new.digests]
    destroyed += sorted(set(old.digests) - set(old.order) - set(new.digests))
    return Changes(created, updated, destroyed)


def _longest_kept(sequence: list[int]) -> set[int]:
    """Indexes (into *sequence*) of one longest increasing subsequence."""
    tails: list[int] = []
    tail_at: list[int] = []
    previous = [-1] * len(sequence)
    import bisect

    for index, value in enumerate(sequence):
        spot = bisect.bisect_left(tails, value)
        if spot == len(tails):
            tails.append(value)
            tail_at.append(index)
        else:
            tails[spot] = value
            tail_at[spot] = index
        previous[index] = tail_at[spot - 1] if spot > 0 else -1
    kept: set[int] = set()
    cursor = tail_at[-1] if tail_at else -1
    while cursor >= 0:
        kept.add(cursor)
        cursor = previous[cursor]
    return kept


@dataclass(frozen=True)
class OrderChanges:
    removed: list[str]
    #: (id, index in the new order), by index.
    added: list[tuple[str, int]]


def order_changes(old: Sequence[str], new: Sequence[str]) -> OrderChanges:
    """JMAP queryChanges between two orders: ids that left or moved, and where they are now.

    Ids that kept their relative order stay put; everything else is removed and
    added back at its new index (moved ids appear in both lists).
    """
    old_index = {record_id: index for index, record_id in enumerate(old)}
    shared = [record_id for record_id in new if record_id in old_index]
    kept_positions = _longest_kept([old_index[record_id] for record_id in shared])
    stay = {shared[index] for index in kept_positions}
    new_set = set(new)
    removed = [record_id for record_id in old if record_id not in new_set or record_id not in stay]
    added = [(record_id, index) for index, record_id in enumerate(new) if record_id not in stay]
    return OrderChanges(removed, added)


def all_ids(records: Iterable[Mapping[str, Any]]) -> list[str]:
    return [str(record["id"]) for record in records]
