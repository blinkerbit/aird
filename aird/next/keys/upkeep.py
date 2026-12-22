"""Worker-0 jobs of the keys package (docs/e2ee-api.md §1.5), each behind the ``e2ee`` flag.

``keys.sweep`` (every minute)
    :func:`sweep`: looks again at known spaces, so membership the server
    changed without the section calling ``members_changed`` (tag and org group
    changes, chat follows) still queues grants, drops removed people's wraps
    and updates ``ready``. At most :data:`SWEEP_BATCH` spaces a run, round-robin.
``keys.inactive`` (daily)
    :func:`aird.next.keys.devices.sweep_inactive`.
``keys.vacuum`` (checked every 15 minutes; runs once a night from 03:30 server time)
    :func:`vacuum`: when a migration finished since the last run, or a
    database was marked (:func:`aird.next.keys.vacuum.mark_dirty`: a space's
    first key, a section's migration PUT, chat sealing its history), and no
    migration is running: merges the FTS5 indexes (``optimize``), then
    ``VACUUM`` and ``wal_checkpoint(TRUNCATE)`` of the main database, the chat
    mailboxes (``.aird-chats/mailbox.sqlite3``, found with
    ``aird.plugins.chat.mailbox.mailbox_path_for``) of people whose ``chat…``
    migration finished or that were marked, and any other marked file. Each
    database gets its own connection with a busy timeout; a mark is dropped
    once its database was compacted (or is gone).
"""

from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
import time
from datetime import datetime
from typing import Any

from aird.next.keys import devices, migrations, spaces
from aird.next.keys import vacuum as marks
from aird.next.keys.schema import connect, get_value, now_ms, ready, set_value

logger = logging.getLogger(__name__)

FLAG = "e2ee"
SWEEP_BATCH = 500
VACUUM_AT = (3, 30)
VACUUM_WINDOW_MIN = 90
VACUUM_BUSY_MS = 30_000
#: ``wal_checkpoint(TRUNCATE)`` tries this often while readers hold the log.
CHECKPOINT_TRIES = 3
CHECKPOINT_WAIT_S = 1.0
_cursor = {"space": ""}


def sweep(conn: Any, *, batch: int = SWEEP_BATCH) -> int:
    """Sync up to *batch* known spaces after the last one looked at; returns how many."""
    rows = ready(conn)
    kinds = sorted(spaces.registered())
    if not kinds:
        return 0
    marks = ",".join("?" for _ in kinds)
    found = [
        str(r["space"]) for r in rows.execute(
            f"SELECT space FROM e2e_spaces WHERE kind IN ({marks}) AND space > ? ORDER BY space LIMIT ?",  # noqa: S608
            (*kinds, _cursor["space"], int(batch)),
        )
    ]
    if len(found) < batch:
        _cursor["space"] = ""
    elif found:
        _cursor["space"] = found[-1]
    for space in found:
        try:
            spaces.sync(conn, space)
        except Exception:
            logger.warning("keys.sweep: %s failed", space, exc_info=True)
    return len(found)


def _due(now: datetime, last_ms: int) -> bool:
    start = now.replace(hour=VACUUM_AT[0], minute=VACUUM_AT[1], second=0, microsecond=0)
    if not 0 <= (now - start).total_seconds() < VACUUM_WINDOW_MIN * 60:
        return False
    return last_ms < int(start.timestamp() * 1000)


def _quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _optimize_fts(db: sqlite3.Connection, path: str) -> None:
    """Merge every FTS5 index into one segment, so tokens of deleted or replaced rows leave it."""
    tables = [
        str(row[0]) for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(sql) LIKE 'create virtual table%using fts5%'"
        )
    ]
    for name in tables:
        try:
            db.execute(f"INSERT INTO {_quoted(name)}({_quoted(name)}) VALUES ('optimize')")  # noqa: S608
        except sqlite3.Error:
            logger.warning("keys.vacuum: optimize %s in %s failed", name, path, exc_info=True)


def _checkpoint(db: sqlite3.Connection, path: str) -> None:
    """``wal_checkpoint(TRUNCATE)``, tried again while a reader still holds the log (it then keeps old pages)."""
    for attempt in range(CHECKPOINT_TRIES):
        row = db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if not row or not int(row[0]):
            return
        if attempt + 1 < CHECKPOINT_TRIES:
            time.sleep(CHECKPOINT_WAIT_S)
    logger.warning("keys.vacuum: %s: the write-ahead log is still in use; it is truncated at the next checkpoint", path)


def _vacuum_file(path: str) -> bool:
    try:
        db = sqlite3.connect(path, timeout=VACUUM_BUSY_MS / 1000, isolation_level=None)
    except sqlite3.Error:
        logger.warning("keys.vacuum: could not open %s", path, exc_info=True)
        return False
    try:
        db.execute(f"PRAGMA busy_timeout = {VACUUM_BUSY_MS}")
        _optimize_fts(db, path)
        db.execute("VACUUM")
        _checkpoint(db, path)
        return True
    except sqlite3.Error:
        logger.warning("keys.vacuum: %s failed", path, exc_info=True)
        return False
    finally:
        db.close()


def _mailbox_path(username: str) -> str | None:
    try:
        from aird.plugins.chat.mailbox import mailbox_path_for
    except ImportError:
        return None
    try:
        path = mailbox_path_for(username)
    except Exception:  # noqa: BLE001
        return None
    return path if os.path.isfile(path) else None


def _path_of(store: str) -> str | None:
    """The file behind a store name (:mod:`aird.next.keys.vacuum`), or None when there is none (any more)."""
    if store == marks.MAIN:
        import aird.constants as constants

        path = getattr(constants, "DB_PATH", None)
        return str(path) if path else None
    if store.startswith(marks.CHAT):
        return _mailbox_path(store[len(marks.CHAT):])
    return store if os.path.isfile(store) else None


def _targets(finished: list[tuple[str, str]], marked: dict[str, int]) -> list[tuple[str, str, list[str]]]:
    """``(label, path, marks)`` to compact: the main database first, then the rest by name; one entry per file."""
    stores = set(marked)
    if finished:
        stores.add(marks.MAIN)
    stores |= {f"{marks.CHAT}{user}" for user, section in finished if section.startswith("chat")}
    ordered = sorted(stores, key=lambda name: (name != marks.MAIN, os.path.isabs(name), name))
    by_path: dict[str, tuple[str, list[str]]] = {}
    for store in ordered:
        path = _path_of(store)
        if not path:
            continue
        key = os.path.realpath(path)
        label, names = by_path.setdefault(key, (store if not os.path.isabs(store) else f"file:{store}", []))
        names.append(store)
    return [(label, path, names) for path, (label, names) in by_path.items()]


def vacuum(conn: Any, *, now: datetime | None = None, force: bool = False) -> dict[str, Any]:
    """One ``keys.vacuum`` check (see the module docstring). Returns what it did, for logs and tests."""
    rows = ready(conn)
    current = now or datetime.now()
    last = int(get_value(rows, "vacuum_last", 0) or 0)
    if not force and not _due(current, last):
        return {"ran": False, "why": "not_due"}
    if migrations.any_running(rows):
        return {"ran": False, "why": "running"}
    started = now_ms()
    finished = migrations.finished_since(rows, last)
    marked = marks.dirty(rows)
    if not finished and not marked:
        set_value(rows, "vacuum_last", started)
        return {"ran": False, "why": "nothing"}
    done: list[str] = []
    kept_before = started - marks.GRACE_MS
    targets = _targets(finished, marked)
    reached = {name for _label, _path, names in targets for name in names}
    for label, path, names in targets:
        if not _vacuum_file(path):
            continue
        done.append(label)
        for name in names:
            if name in marked:
                marks.clear(rows, name, before=kept_before)
    # Marks of databases that are gone (a deleted mailbox, a moved file) have nothing left to compact.
    for name in set(marked) - reached:
        marks.clear(rows, name, before=kept_before)
    set_value(rows, "vacuum_last", started)
    logger.info("keys.vacuum: %s", ", ".join(done) or "nothing")
    return {"ran": True, "done": done}


def _on_own_connection(work: Any) -> Any:
    conn = connect()
    if conn is None:
        return None
    try:
        return work(conn)
    finally:
        conn.close()


async def _off_loop(work: Any) -> Any:
    return await asyncio.get_running_loop().run_in_executor(None, _on_own_connection, work)


async def run_sweep() -> None:
    started = time.monotonic()
    count = await _off_loop(sweep)
    if count:
        logger.debug("keys.sweep: %s spaces in %.2fs", count, time.monotonic() - started)


async def run_inactive() -> None:
    await _off_loop(devices.sweep_inactive)


async def run_vacuum() -> None:
    await _off_loop(vacuum)


def jobs() -> list[Any]:
    from aird.next.jobs import Job

    return [
        Job(name="keys.sweep", flag=FLAG, interval_s=60, run=run_sweep, first_delay_s=75),
        Job(name="keys.inactive", flag=FLAG, interval_s=86_400, run=run_inactive, first_delay_s=900),
        Job(name="keys.vacuum", flag=FLAG, interval_s=900, run=run_vacuum, first_delay_s=600),
    ]
