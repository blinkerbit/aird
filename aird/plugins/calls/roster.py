"""Who is in each chat call, shared by every worker.

The server has to know this to tell "someone left" from "the call is over": the
same ``call_end`` signal is sent for both. A name is added when its token for the
call is made, so the list can name a person who never got in, but it does not miss
one who did. A call kept open by such a name closes by itself: a browser left
alone in a room hangs up after a few seconds.
"""

from __future__ import annotations

import sqlite3
import time

# Longer than the longest call (24 hours).
_KEEP_S = 26 * 3600


def _ready(conn: sqlite3.Connection) -> None:
    conn.execute(
        """CREATE TABLE IF NOT EXISTS call_roster (
            call_id TEXT NOT NULL,
            username TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            joined_at REAL NOT NULL,
            PRIMARY KEY (call_id, username)
        )"""
    )


def enter(conn: sqlite3.Connection, call_id: str, conversation_id: str, username: str) -> None:
    _ready(conn)
    now = time.time()
    conn.execute("DELETE FROM call_roster WHERE joined_at < ?", (now - _KEEP_S,))
    conn.execute(
        "INSERT OR REPLACE INTO call_roster(call_id, username, conversation_id, joined_at) VALUES(?,?,?,?)",
        (call_id, username, conversation_id, now),
    )
    conn.commit()


def leave(conn: sqlite3.Connection, call_id: str, conversation_id: str, username: str) -> set[str] | None:
    """Take *username* off the list. Returns who is left, or None when they were not on it.

    One transaction, so two people leaving at once on two workers can't each see the other.
    """
    _ready(conn)
    conn.commit()
    conn.execute("BEGIN IMMEDIATE")
    try:
        gone = conn.execute(
            "DELETE FROM call_roster WHERE call_id=? AND conversation_id=? AND username=?",
            (call_id, conversation_id, username),
        ).rowcount
        rows = conn.execute(
            "SELECT username FROM call_roster WHERE call_id=? AND conversation_id=?",
            (call_id, conversation_id),
        ).fetchall()
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {str(row[0]) for row in rows} if gone else None


def close(conn: sqlite3.Connection, call_id: str) -> None:
    _ready(conn)
    conn.execute("DELETE FROM call_roster WHERE call_id=?", (call_id,))
    conn.commit()
