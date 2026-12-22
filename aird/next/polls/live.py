"""Live updates for Polls in the new web app (topic ``polls`` on ``/ws/chat``).

A tab that shows Polls follows the topic ``polls``. When a poll changes through
this package (a vote, an edit, a delete), everyone who can open it and follows
the topic gets ``live_state {topic: "polls", accountId: "me", changed: {Poll:
"~…"}}``; the web engine then asks what changed. "Everyone who can open it"
is the organizer, the people on it, members of chats it is pinned to and
people on its tags, plus, for a public poll, everyone who opened Polls lately
(``next_polls_followers``): a public poll is open to every signed-in person,
and telling all of them would wake tabs that will never show it.

Changes made elsewhere (the old Polls page, chat) reach the topic through
:func:`changed_elsewhere`, which ``notify_changed`` in aird.plugins.collab.live
calls; old pages and chat cards get its ``collab_update`` frame.
"""

from __future__ import annotations

import logging
import secrets
import sqlite3
import time
from typing import TYPE_CHECKING

from aird.next import live as next_live
from aird.next.polls import FLAG, PLUGIN, TOPIC, records

if TYPE_CHECKING:
    from aird.next.polls.store import Ctx

logger = logging.getLogger(__name__)

FOLLOWERS_SCHEMA = """
CREATE TABLE IF NOT EXISTS next_polls_followers (
    username TEXT PRIMARY KEY,
    seen_at INTEGER NOT NULL
);
"""
#: People who opened Polls within this long hear about public polls too.
FOLLOW_SECONDS = 3 * 24 * 3600


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(FOLLOWERS_SCHEMA)


def _followed(username: str, _scopes: frozenset[str]) -> None:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return
    try:
        ensure_schema(conn)
        with conn:
            conn.execute(
                "INSERT INTO next_polls_followers (username, seen_at) VALUES (?, ?) "
                "ON CONFLICT(username) DO UPDATE SET seen_at = excluded.seen_at",
                (username, int(time.time())),
            )
    except sqlite3.Error:
        logger.debug("polls: could not note a follower", exc_info=True)
    finally:
        conn.close()


def area() -> next_live.TopicArea:
    return next_live.TopicArea(
        name=TOPIC,
        # Only the unscoped topic: who hears about which poll is decided when publishing.
        authorize=lambda _username, scope: scope is None,
        flag=FLAG,
        plugin=PLUGIN,
        on_subscribe=_followed,
    )


def _followers(conn: sqlite3.Connection) -> set[str]:
    # Read only (startup made the table; none yet means nobody follows): this also runs on old writers' connections.
    try:
        rows = conn.execute(
            "SELECT username FROM next_polls_followers WHERE seen_at >= ?",
            (int(time.time()) - FOLLOW_SECONDS,),
        ).fetchall()
    except sqlite3.Error:
        return set()
    return {str(row[0]) for row in rows if row[0]}


def audience(conn: sqlite3.Connection, poll_id: str, followers: set[str] | None = None) -> set[str]:
    """Usernames that may open *poll_id* and could be looking at it."""
    from aird.plugins.collab.live import audience_names

    row = records.poll_row(conn, poll_id)
    if row is None:
        return set()
    followers = _followers(conn) if followers is None else followers
    names = set(audience_names(conn, "poll", poll_id))
    names.add(str(row["organizer"] or ""))
    for name in followers - names:
        if records.may_view(conn, row, name):
            names.add(name)
    names.discard("")
    return names


def fan_out(conn: sqlite3.Connection, poll_id: str) -> None:
    """The old frame (``collab_update``) for old pages and chat cards; this package publishes the new topics itself."""
    try:
        from aird.plugins.collab.live import notify_changed

        notify_changed(conn, "poll", poll_id, new_topics=False)
    except Exception:
        logger.debug("polls: collab fan-out failed", exc_info=True)


def changed_elsewhere(conn: sqlite3.Connection, poll_id: str) -> None:
    """A poll changed outside this package (the old Polls page, chat): tell whoever could be looking.

    Called by ``notify_changed`` (aird.plugins.collab.live) for old writers. A poll that is
    already gone can't say who could open it, so nobody is told; screens see it gone at their
    next sync.
    """
    try:
        names = audience(conn, poll_id)
        once = {name.casefold(): name for name in sorted(names)}
        if once:
            _publish(set(once.values()))
    except Exception:
        logger.debug("polls: live topics for %s failed", poll_id, exc_info=True)


def _publish(names: set[str]) -> None:
    state = f"~{secrets.token_hex(6)}"
    for name in sorted(names, key=str.casefold):
        next_live.publish_state(name, TOPIC, {records.TYPE_POLL: state}, account_id=records.ME)


def announce(ctx: Ctx) -> None:
    """Tell everyone concerned that this call changed polls (see the module docstring)."""
    if not (ctx.touched or ctx.deleted):
        return
    conn = ctx.conn
    followers = _followers(conn)
    names = {ctx.username, *ctx.also_tell}
    for poll_id in sorted(ctx.touched - ctx.deleted):
        names |= audience(conn, poll_id, followers)
    names.discard("")
    # Case differences name the same person once.
    once: dict[str, str] = {}
    for name in names:
        once.setdefault(name.casefold(), name)
    _publish(set(once.values()))
    for poll_id in sorted(ctx.touched - ctx.deleted):
        fan_out(conn, poll_id)
    from aird.next import flags

    if ctx.refs_changed and flags.enabled("references"):
        # Chips of these polls (a new question, closed, deleted) look again: topic 'refs', followed on every page.
        stamp = secrets.token_hex(6)
        for name in sorted(once.values(), key=str.casefold):
            try:
                next_live.publish_state(name, "refs", {"poll": stamp}, account_id=records.ME)
            except Exception:  # noqa: BLE001
                logger.debug("polls: refs update for %s failed", name, exc_info=True)
