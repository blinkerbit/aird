"""Which databases the nightly ``keys.vacuum`` job compacts: those where readable words were replaced by sealed ones.

SQLite keeps deleted and overwritten text in free pages, in FTS index segments
and in the write-ahead log until ``VACUUM`` and ``wal_checkpoint(TRUNCATE)``
run. Whatever makes a space end-to-end, or replaces readable rows with their
sealed form, says so here::

    from aird.next.keys import vacuum
    vacuum.mark_dirty()                        # the main database
    vacuum.mark_dirty("chat:ana", "chat:ben")  # those people's chat mailboxes
    vacuum.mark_dirty(box.path)                # any SQLite file, by absolute path

(``keys.mark_dirty`` is the same function). Call it after your own
transaction has committed; pass ``conn=`` (a connection to the main database)
only when no transaction of yours is open on it, since the mark commits. It
is one small upsert into ``e2e_vacuum``, never raises, and does nothing while
the ``e2ee`` flag is off.

The job (:func:`aird.next.keys.upkeep.vacuum`, worker 0) compacts each marked
database once, at night, at most once a night, and only when something is
marked or a migration finished. A mark made in the :data:`GRACE_MS` before a
run stays for the next night too, since whoever marked may still be writing.

This package marks by itself: the first key of a space (epoch 1; the main
database, plus the members' chat mailboxes for ``chat:`` spaces) and every
section's migration PUT that gets past ``keys.check_migration_rate``.
"""

from __future__ import annotations

import logging
import os
from typing import Any

from aird.next.keys.schema import connect, now_ms, ready, write

logger = logging.getLogger(__name__)

FLAG = "e2ee"
#: The main database (``aird.constants.DB_PATH``).
MAIN = "main"
#: ``chat:<username>``: that person's chat mailbox (``aird.plugins.chat.mailbox.mailbox_path_for``).
CHAT = "chat:"
#: Marks this recent when a run starts stay marked for the next night.
GRACE_MS = 5 * 60 * 1000
MAX_STORE_CHARS = 1024


def store_name(store: Any) -> str | None:
    """*store* as it is kept (``main``, ``chat:<user>`` or a normalised absolute path), or None when it is neither."""
    text = str(store or "").strip()
    if not text or len(text) > MAX_STORE_CHARS:
        return None
    if text == MAIN:
        return MAIN
    if text.startswith(CHAT) and len(text) > len(CHAT) and "/" not in text and "\\" not in text:
        return text
    if os.path.isabs(text):
        return os.path.normpath(text)
    return None


def mark_dirty(*stores: str, conn: Any = None) -> None:
    """Note that *stores* (default: the main database) held readable words that are now sealed. Never raises."""
    names = {name for name in (store_name(store) for store in stores) if name} if stores else {MAIN}
    if not names:
        logger.warning("keys.vacuum: nothing to mark in %r", stores)
        return
    try:
        from aird.next import flags

        if not flags.enabled(FLAG):
            return
        if conn is not None:
            _mark(conn, names)
            return
        own = connect()
        if own is None:
            return
        try:
            _mark(own, names)
        finally:
            own.close()
    except Exception:  # noqa: BLE001 - a lost mark only delays the compaction until the next one
        logger.warning("keys.vacuum: could not mark %s", ", ".join(sorted(names)), exc_info=True)


def _mark(conn: Any, names: set[str]) -> None:
    now = now_ms()
    with write(conn) as rows:
        rows.executemany(
            "INSERT INTO e2e_vacuum (store, marked_at) VALUES (?, ?) "
            "ON CONFLICT(store) DO UPDATE SET marked_at = excluded.marked_at",
            [(name, now) for name in sorted(names)],
        )


def dirty(conn: Any) -> dict[str, int]:
    """Every marked store and when it was last marked (ms)."""
    return {str(r["store"]): int(r["marked_at"]) for r in ready(conn).execute("SELECT store, marked_at FROM e2e_vacuum")}


def clear(conn: Any, store: str, *, before: int) -> None:
    """Drop *store*'s mark unless it was marked after *before* (ms)."""
    with write(conn) as rows:
        rows.execute("DELETE FROM e2e_vacuum WHERE store = ? AND marked_at <= ?", (store, int(before)))
