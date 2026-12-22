"""Live updates for Lists in the new web app (topic ``lists`` on ``/ws/chat``).

A tab that shows Lists follows the topic ``lists``. When a list changes through
this package, everyone who can open it and follows the topic gets
``live_state {topic: "lists", accountId: <listId>, changed: {ListItem: <state>}}``
and ``{accountId: "me", changed: {List: …}}`` (their index changed); the web
engine then asks what changed. Group changes send ``ListGroup`` the same way.

Changes made elsewhere (the old Lists page, events, reminders) reach the same
topics through :func:`changed_elsewhere`, which ``notify_changed`` in
aird.plugins.collab.live calls; old pages and chat cards get its
``collab_update`` frame.
"""

from __future__ import annotations

import logging
import secrets
import sqlite3
import time
from typing import TYPE_CHECKING

from aird.next import live as next_live
from aird.next.lists import FLAG, PLUGIN, TOPIC, records, states

if TYPE_CHECKING:
    from aird.next.lists.store import Ctx

logger = logging.getLogger(__name__)

FOLLOWERS_SCHEMA = """
CREATE TABLE IF NOT EXISTS next_lists_followers (
    username TEXT PRIMARY KEY,
    seen_at INTEGER NOT NULL
);
"""
#: People who opened Lists within this long are told about public lists too.
FOLLOW_SECONDS = 3 * 24 * 3600


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(FOLLOWERS_SCHEMA)


def _db() -> sqlite3.Connection | None:
    from aird.plugins.collab.schema import collab_conn

    return collab_conn()


def _followed(username: str, _scopes: frozenset[str]) -> None:
    conn = _db()
    if conn is None:
        return
    try:
        ensure_schema(conn)
        with conn:
            conn.execute(
                "INSERT INTO next_lists_followers (username, seen_at) VALUES (?, ?) "
                "ON CONFLICT(username) DO UPDATE SET seen_at = excluded.seen_at",
                (username, int(time.time())),
            )
    except sqlite3.Error:
        logger.debug("lists: could not note a follower", exc_info=True)
    finally:
        conn.close()


def area() -> next_live.TopicArea:
    return next_live.TopicArea(
        name=TOPIC,
        # Only the unscoped topic: which lists a person hears about is decided when publishing.
        authorize=lambda _username, scope: scope is None,
        flag=FLAG,
        plugin=PLUGIN,
        on_subscribe=_followed,
    )


def _followers(conn: sqlite3.Connection) -> set[str]:
    # Read only (startup made the table; none yet means nobody follows): this also runs on old writers' connections.
    try:
        rows = conn.execute(
            "SELECT username FROM next_lists_followers WHERE seen_at >= ?",
            (int(time.time()) - FOLLOW_SECONDS,),
        ).fetchall()
    except sqlite3.Error:
        return set()
    return {str(row[0]) for row in rows if row[0]}


def _audience(conn: sqlite3.Connection, list_id: str, followers: set[str]) -> set[str]:
    """Usernames that may open *list_id* and could be looking at it."""
    from aird.plugins.collab.live import audience_names

    row = records.list_row(conn, list_id)
    if row is None:
        return set()
    names = set(audience_names(conn, "list", list_id))
    names.add(str(row["organizer"] or ""))
    for name in followers - names:
        if records.may_view(conn, row, name):
            names.add(name)
    names.discard("")
    return names


def could_be_looking(conn: sqlite3.Connection, list_id: str) -> set[str]:
    """Everyone who may open *list_id* and could be looking at it. Ask before deleting it: afterwards, nobody may."""
    return _audience(conn, list_id, _followers(conn))


def announce(ctx: Ctx) -> None:
    """Tell everyone concerned what this call changed (see the module docstring)."""
    if not (ctx.touched or ctx.touched_groups):
        return
    conn = ctx.conn
    followers = _followers(conn)
    nonce = secrets.token_hex(6)
    #: casefolded name -> (name as given, types to announce)
    index: dict[str, tuple[str, set[str]]] = {}

    def tell_index(name: str, *types: str) -> None:
        if name:
            index.setdefault(name.casefold(), (name, set()))[1].update(types)

    for list_id in sorted(ctx.touched):
        people = _audience(conn, list_id, followers)
        if records.list_row(conn, list_id) is not None:
            state = states.remember(conn, f"items:{list_id}", states.snapshot_of(records.items(conn, list_id)))
            for name in people:
                next_live.publish_state(name, TOPIC, {records.TYPE_ITEM: state}, account_id=list_id)
        for name in people:
            tell_index(name, records.TYPE_LIST)

    for group_id in sorted(ctx.touched_groups):
        from aird.plugins.collab import lists_db

        row = lists_db._group_row(conn, group_id)
        if row is not None:
            tell_index(str(row["owner_username"] or ""), records.TYPE_GROUP, records.TYPE_LIST)
            for name in lists_db._group_participants(conn, group_id):
                tell_index(name, records.TYPE_GROUP, records.TYPE_LIST)

    tell_index(ctx.username, records.TYPE_LIST, *([records.TYPE_GROUP] if ctx.touched_groups else []))
    for name in ctx.also_tell:
        tell_index(name, records.TYPE_LIST, records.TYPE_GROUP)

    for name, types in index.values():
        next_live.publish_state(name, TOPIC, {kind: f"~{nonce}" for kind in sorted(types)}, account_id=records.ME)
    _refs_changed(ctx, followers)
    _tasks_changed(ctx)
    for list_id in ctx.touched:
        # Old pages and chat cards; the new topics went out above.
        try:
            from aird.plugins.collab.live import notify_changed

            notify_changed(conn, "list", list_id, new_topics=False)
        except Exception:
            logger.debug("lists: collab fan-out failed", exc_info=True)


def _tasks_changed(ctx: Ctx) -> None:
    """My tasks (topic ``planner:<username>``) of everyone who can see the changed lines (docs/planner-api.md §6)."""
    if not ctx.tasks_touched:
        return
    try:
        from aird.next.planner import live as planner_live

        for list_id, item_ids in sorted(ctx.tasks_touched.items()):
            planner_live.tasks_changed(ctx.conn, list_id, item_ids, also=ctx.also_tell)
    except Exception:  # noqa: BLE001
        logger.debug("lists: planner live update failed", exc_info=True)


def _refs_changed(ctx: Ctx, followers: set[str]) -> None:
    """Chips of lists and lines whose progress, title or existence changed: their people's tabs resolve them again.

    Topic ``refs`` (followed on every page), ``changed: {list, line}``; the
    frame carries no data (see :mod:`aird.next.refs.live`).
    """
    from aird.next import flags

    if not ctx.refs_changed or not flags.enabled("references"):
        return
    people: set[str] = set(ctx.refs_people)
    for list_id in sorted(ctx.refs_changed):
        people |= _audience(ctx.conn, list_id, followers)
    people.discard("")
    stamp = secrets.token_hex(6)
    for name in sorted(people):
        try:
            next_live.publish_state(name, "refs", {"list": stamp, "line": stamp}, account_id=records.ME)
        except Exception:  # noqa: BLE001
            logger.debug("lists: refs update for %s failed", name, exc_info=True)


def changed_elsewhere(conn: sqlite3.Connection, list_id: str) -> None:
    """A list changed outside this package (the old Lists page, chat, reminders): tell whoever could be looking.

    Called by ``notify_changed`` (aird.plugins.collab.live) for old writers. It sends what
    :func:`announce` sends for one list: the list's item state, and a new index state. A list
    that is already gone can't say who could open it, so nobody is told; screens see it gone at
    their next sync.
    """
    try:
        people = _audience(conn, list_id, _followers(conn))
        if not people:
            return
        once = {name.casefold(): name for name in sorted(people)}
        # The state a reader then gets. Not remembered here: this is the old writer's connection,
        # and the reader's own call remembers it.
        state = states.snapshot_of(records.items(conn, list_id)).state
        index = f"~{secrets.token_hex(6)}"
        for name in once.values():
            next_live.publish_state(name, TOPIC, {records.TYPE_ITEM: state}, account_id=list_id)
            next_live.publish_state(name, TOPIC, {records.TYPE_LIST: index}, account_id=records.ME)
        from aird.next.planner import live as planner_live

        # Which lines changed isn't known here: My tasks fetch again.
        planner_live.tasks_changed(conn, list_id)
    except Exception:
        logger.debug("lists: live topics for %s failed", list_id, exc_info=True)


def nudge(ctx: Ctx, list_ids: list[str]) -> list[str]:
    """Send *ctx.username* the current item state of each list they may open, and a new index state."""
    conn = ctx.conn
    sent: list[str] = []
    for list_id in dict.fromkeys(list_ids):
        row = records.list_row(conn, list_id)
        if not records.may_view(conn, row, ctx.username):
            continue
        state = states.remember(conn, f"items:{list_id}", states.snapshot_of(records.items(conn, list_id)))
        next_live.publish_state(ctx.username, TOPIC, {records.TYPE_ITEM: state}, account_id=list_id)
        sent.append(list_id)
    next_live.publish_state(ctx.username, TOPIC, {records.TYPE_LIST: f"~{secrets.token_hex(6)}"}, account_id=records.ME)
    return sent
