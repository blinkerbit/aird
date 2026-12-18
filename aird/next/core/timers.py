"""The timer queue: work due at a time (snooze, send later, reminders, feed refresh).

A package lists handlers for its kinds with ``timer_handlers()`` (and,
optionally, payload checks with ``timer_validators()``; a kind without one can
only be scheduled from server code). Worker 0 runs :func:`run_due` every few
seconds while the ``next_timers`` flag is on. For each due row it calls
``handler(timer)``, where *timer* is a wire-schema ``Timer`` dict, and then:

* the handler returns: the timer is ``done``;
* it raises an exception with a ``due_at_iso`` attribute (:class:`TimerDefer`):
  back to ``pending`` at that time, ``attempts`` unchanged;
* it raises :class:`TimerFailed` (or any exception class of that name): ``failed``;
* anything else: ``attempts + 1`` and a retry with backoff, ``failed`` after
  :data:`MAX_ATTEMPTS`.

Rows stuck in ``running`` (worker 0 restarted mid-run) go back to ``pending``,
so handlers must be safe to run twice. Finished rows are kept for a while for
the record, then deleted.

HTTP (flag ``next_timers``; the person's own timers only):
``GET /api/timers[?kind=]``, ``POST /api/timers {kind, dueAt, payload, key?}``,
``DELETE /api/timers/<id>`` (pending timers only).
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
import sqlite3
import time
import uuid
from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime, timedelta, timezone
from typing import Any

from aird.next import contracts, flags, register
from aird.next.core.http import ApiError, NextJsonHandler

logger = logging.getLogger(__name__)

MAX_ATTEMPTS = 8
BATCH = 50
PARALLEL = 4
RUN_TIMEOUT_S = 120.0
STALE_RUNNING_S = 600.0
#: A kind whose package is missing is retried this often, without counting attempts.
NO_HANDLER_WAIT_S = 600.0
GIVE_UP_AFTER_S = 7 * 86400.0
KEEP_FINISHED_S = 30 * 86400.0
KEEP_FAILED_S = 90 * 86400.0
MAX_PENDING_PER_OWNER = 2000
MAX_PAYLOAD_BYTES = 16 * 1024
KEY_RE = re.compile(r"^[A-Za-z0-9_.:@-]{1,200}$")
ID_RE = re.compile(r"^[a-f0-9]{32}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_timers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    owner TEXT NOT NULL,
    due_at TEXT NOT NULL,
    due_ts REAL NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    dedupe_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    claimed_at REAL
);
CREATE INDEX IF NOT EXISTS next_timers_due ON next_timers (state, due_ts);
CREATE INDEX IF NOT EXISTS next_timers_owner ON next_timers (owner, kind, state);
CREATE UNIQUE INDEX IF NOT EXISTS next_timers_key ON next_timers (kind, owner, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'running');
"""

Handler = Callable[[Mapping[str, Any]], Awaitable[None] | None]
Validator = Callable[[Any], Mapping[str, Any]]


class TimerDefer(Exception):
    """Run the timer again at *due_at* instead of finishing it (not a failure)."""

    def __init__(self, due_at: datetime, reason: str = "") -> None:
        super().__init__(reason or "deferred")
        self.due_at = due_at.astimezone(timezone.utc)

    @property
    def due_at_iso(self) -> str:
        due = self.due_at
        if due.microsecond:
            due = due.replace(microsecond=0) + timedelta(seconds=1)
        return iso(due)


class TimerFailed(Exception):
    """Do not retry: mark the timer failed with this message."""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


def iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_time(value: Any) -> datetime:
    if not isinstance(value, str) or not value or len(value) > 40:
        raise ValueError("expected an ISO 8601 time")
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        raise ValueError("the time needs a zone (use UTC, …Z)")
    return moment.astimezone(timezone.utc)


def known_kinds() -> frozenset[str]:
    return frozenset(contracts.wire_schema()["definitions"]["TimerKind"]["enum"])


def _collect(hook: str) -> dict[str, Callable[..., Any]]:
    found: dict[str, Callable[..., Any]] = {}
    for module in register.discover():
        if not hasattr(module, hook):
            continue
        try:
            entries = dict(getattr(module, hook)())
        except Exception:
            logger.exception("aird.next.%s: %s() failed", register.package_name(module), hook)
            continue
        for kind, fn in entries.items():
            if kind in found:
                logger.error("timer kind %s is claimed twice; the second is ignored", kind)
                continue
            found[kind] = fn
    return found


def handlers() -> dict[str, Handler]:
    return _collect("timer_handlers")


def validators() -> dict[str, Validator]:
    return _collect("timer_validators")


def _row(row: Any) -> dict[str, Any]:
    timer: dict[str, Any] = {
        "id": row[0],
        "kind": row[1],
        "owner": row[2],
        "dueAt": row[3],
        "payload": json.loads(row[4]),
        "state": row[5],
        "attempts": int(row[6]),
    }
    if row[7]:
        timer["lastError"] = str(row[7])[:1024]
    return timer


_COLUMNS = "id, kind, owner, due_at, payload_json, state, attempts, last_error"


def get_timer(conn: sqlite3.Connection, timer_id: str) -> dict[str, Any] | None:
    row = conn.execute(f"SELECT {_COLUMNS} FROM next_timers WHERE id = ?", (timer_id,)).fetchone()
    return _row(row) if row else None


def _shared_db() -> sqlite3.Connection | None:
    import aird.constants as constants

    return getattr(constants, "DB_CONN", None)


def schedule(
    conn: sqlite3.Connection | None = None,
    *,
    kind: str,
    owner: str,
    due_at: datetime,
    payload: Mapping[str, Any],
    key: str | None = None,
) -> dict[str, Any]:
    """Add a pending timer. With *key*, an unfinished timer of the same kind, owner and key is replaced.

    Without *conn* it uses Aird's shared connection, so call it on the IO loop
    and outside any transaction of your own (booking does this after its commit).
    """
    if conn is None:
        conn = _shared_db()
        if conn is None:
            raise RuntimeError("the database is not open")
    if due_at.tzinfo is None:
        raise ValueError("due_at needs a time zone")
    if kind not in known_kinds():
        raise ValueError(f"unknown timer kind {kind!r}")
    if not owner:
        raise ValueError("a timer needs an owner")
    if key is not None and not KEY_RE.match(key):
        raise ValueError("bad timer key")
    raw = json.dumps(dict(payload), separators=(",", ":"), ensure_ascii=False)
    if len(raw.encode("utf-8")) > MAX_PAYLOAD_BYTES:
        raise ValueError("payload too large")
    due = due_at.astimezone(timezone.utc)
    now = iso(datetime.now(timezone.utc))
    timer_id = uuid.uuid4().hex
    if key is not None:
        conn.execute(
            "UPDATE next_timers SET state = 'cancelled', updated_at = ? "
            "WHERE kind = ? AND owner = ? AND dedupe_key = ? AND state = 'pending'",
            (now, kind, owner, key),
        )
    else:
        pending = conn.execute(
            "SELECT COUNT(*) FROM next_timers WHERE owner = ? AND state = 'pending'", (owner,)
        ).fetchone()[0]
        if pending >= MAX_PENDING_PER_OWNER:
            raise ValueError("too many pending timers")
    try:
        conn.execute(
            "INSERT INTO next_timers (id, kind, owner, due_at, due_ts, payload_json, state, attempts, "
            "dedupe_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)",
            (timer_id, kind, owner, iso(due), due.timestamp(), raw, key, now, now),
        )
    except sqlite3.IntegrityError:
        conn.rollback()
        raise ValueError("a timer with this key is running now; try again shortly") from None
    conn.commit()
    timer = get_timer(conn, timer_id)
    assert timer is not None
    return timer


def cancel(conn: sqlite3.Connection, timer_id: str, *, owner: str | None = None) -> bool:
    """Cancel a pending timer (only *owner*'s, when given). Returns whether one was cancelled."""
    sql = "UPDATE next_timers SET state = 'cancelled', updated_at = ? WHERE id = ? AND state = 'pending'"
    args: list[Any] = [iso(datetime.now(timezone.utc)), timer_id]
    if owner is not None:
        sql += " AND owner = ?"
        args.append(owner)
    cursor = conn.execute(sql, args)
    conn.commit()
    return cursor.rowcount == 1


def timers_for(conn: sqlite3.Connection, owner: str, kind: str | None = None) -> list[dict[str, Any]]:
    """*owner*'s pending, running and failed timers, soonest first."""
    sql = f"SELECT {_COLUMNS} FROM next_timers WHERE owner = ? AND state IN ('pending', 'running', 'failed')"
    args: list[Any] = [owner]
    if kind:
        sql += " AND kind = ?"
        args.append(kind)
    rows = conn.execute(sql + " ORDER BY due_ts LIMIT 500", args).fetchall()
    return [_row(row) for row in rows]


# ------------------------------------------------------------------------- running


def _backoff_s(attempts: int) -> float:
    return float(min(30 * 2 ** max(0, attempts - 1), 3600))


def _finish(conn: sqlite3.Connection, timer_id: str, **values: Any) -> None:
    values["updated_at"] = iso(datetime.now(timezone.utc))
    values["claimed_at"] = None
    columns = ", ".join(f"{name} = ?" for name in values)
    conn.execute(f"UPDATE next_timers SET {columns} WHERE id = ?", (*values.values(), timer_id))
    conn.commit()


def _settle(conn: sqlite3.Connection, timer: dict[str, Any], error: Exception | None) -> str:
    """Record how a run ended; returns the new state."""
    timer_id = timer["id"]
    if error is None:
        _finish(conn, timer_id, state="done", last_error=None)
        return "done"
    due_iso = getattr(error, "due_at_iso", None)
    if isinstance(due_iso, str):
        due = parse_time(due_iso)
        _finish(conn, timer_id, state="pending", due_at=iso(due), due_ts=due.timestamp(), last_error=str(error)[:1024] or None)
        return "pending"
    message = (str(error) or type(error).__name__)[:1024]
    if type(error).__name__ == "TimerFailed":
        _finish(conn, timer_id, state="failed", last_error=message)
        return "failed"
    attempts = int(timer["attempts"]) + 1
    if attempts >= MAX_ATTEMPTS:
        _finish(conn, timer_id, state="failed", attempts=attempts, last_error=message)
        return "failed"
    retry = time.time() + _backoff_s(attempts)
    _finish(
        conn,
        timer_id,
        state="pending",
        attempts=attempts,
        last_error=message,
        due_ts=retry,
        due_at=iso(datetime.fromtimestamp(retry, timezone.utc)),
    )
    return "pending"


async def _run_one(conn: sqlite3.Connection, timer: dict[str, Any], handler: Handler | None, now: float) -> str:
    if handler is None:
        late = now - parse_time(timer["dueAt"]).timestamp()
        if late > GIVE_UP_AFTER_S:
            _finish(conn, timer["id"], state="failed", last_error="no handler for this kind")
            return "failed"
        wait = datetime.fromtimestamp(now, timezone.utc) + timedelta(seconds=NO_HANDLER_WAIT_S)
        _finish(conn, timer["id"], state="pending", due_at=iso(wait), due_ts=wait.timestamp(), last_error="no handler for this kind yet")
        return "pending"
    error: Exception | None = None
    try:
        result = handler(timer)
        if inspect.isawaitable(result):
            await asyncio.wait_for(result, RUN_TIMEOUT_S)
    except Exception as caught:  # noqa: BLE001 - every failure is recorded on the row
        error = caught
        if type(caught).__name__ not in ("TimerDefer", "TimerFailed"):
            logger.warning("timer %s (%s) failed", timer["id"], timer["kind"], exc_info=True)
    return _settle(conn, timer, error)


def _reclaim_stale(conn: sqlite3.Connection, now: float) -> None:
    conn.execute(
        "UPDATE next_timers SET state = 'pending', claimed_at = NULL WHERE state = 'running' AND claimed_at < ?",
        (now - STALE_RUNNING_S,),
    )
    conn.commit()


def _claim(conn: sqlite3.Connection, now: float) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_COLUMNS} FROM next_timers WHERE state = 'pending' AND due_ts <= ? ORDER BY due_ts LIMIT ?",
        (now, BATCH),
    ).fetchall()
    claimed = []
    for row in rows:
        cursor = conn.execute(
            "UPDATE next_timers SET state = 'running', claimed_at = ? WHERE id = ? AND state = 'pending'",
            (now, row[0]),
        )
        if cursor.rowcount == 1:
            timer = _row(row)
            timer["state"] = "running"
            claimed.append(timer)
    conn.commit()
    return claimed


_last_cleanup = 0.0


def _cleanup(conn: sqlite3.Connection, now: float) -> None:
    global _last_cleanup
    if now - _last_cleanup < 3600:
        return
    _last_cleanup = now
    conn.execute(
        "DELETE FROM next_timers WHERE (state IN ('done', 'cancelled') AND due_ts < ?) OR (state = 'failed' AND due_ts < ?)",
        (now - KEEP_FINISHED_S, now - KEEP_FAILED_S),
    )
    conn.commit()


async def run_due(conn: sqlite3.Connection | None = None, *, now: float | None = None) -> dict[str, int]:
    """Run every due timer once. Returns how many ended in each state."""
    if conn is None:
        conn = _shared_db()
        if conn is None:
            return {}
    ensure_schema(conn)
    moment = time.time() if now is None else now
    _reclaim_stale(conn, moment)
    _cleanup(conn, moment)
    due = _claim(conn, moment)
    if not due:
        return {}
    table = handlers()
    gate = asyncio.Semaphore(PARALLEL)
    tally: dict[str, int] = {}

    async def one(timer: dict[str, Any]) -> None:
        async with gate:
            state = await _run_one(conn, timer, table.get(timer["kind"]), moment)
        tally[state] = tally.get(state, 0) + 1

    await asyncio.gather(*(one(timer) for timer in due))
    return tally


def jobs() -> list:
    from aird.next.jobs import Job

    return [Job(name="next.timers", flag=flags.NEXT_TIMERS, interval_s=10, run=run_due, first_delay_s=15)]


# ---------------------------------------------------------------------------- HTTP


def _plugin_for(kind: str) -> str | None:
    from aird.plugins.access import catalog

    area = kind.split(".", 1)[0]
    return area if any(item["id"] == area for item in catalog()) else None


class TimersHandler(NextJsonHandler):
    flag = flags.NEXT_TIMERS
    max_body_bytes = MAX_PAYLOAD_BYTES + 1024

    def get(self) -> None:
        kind = self.get_query_argument("kind", "") or None
        if kind is not None and kind not in known_kinds():
            raise ApiError(400, "bad_request", "unknown_kind")
        self.send_json({"items": timers_for(self.db_conn, self.username, kind)})

    def post(self) -> None:
        body = self.json_body()
        kind = body.get("kind")
        if not isinstance(kind, str) or kind not in known_kinds():
            raise ApiError(400, "bad_request", "unknown_kind")
        plugin = _plugin_for(kind)
        if plugin:
            from aird.next.shell import plugin_on

            if not plugin_on(plugin, self.username, self.db_conn):
                raise ApiError(403, "forbidden", "plugin_not_allowed")
        check = validators().get(kind)
        if check is None:
            raise ApiError(400, "bad_request", "kind_not_schedulable")
        key = body.get("key")
        if key is not None and (not isinstance(key, str) or not KEY_RE.match(key)):
            raise ApiError(400, "bad_request", "bad_key")
        try:
            due = parse_time(body.get("dueAt"))
            payload = dict(check(body.get("payload")))
            timer = schedule(self.db_conn, kind=kind, owner=self.username, due_at=due, payload=payload, key=key)
        except ValueError as problem:
            raise ApiError(400, "bad_request", str(problem)[:200]) from None
        self.send_json(timer, status=201)


class TimerHandler(NextJsonHandler):
    flag = flags.NEXT_TIMERS

    def delete(self, timer_id: str) -> None:
        if not ID_RE.match(timer_id):
            raise ApiError(404, "not_found")
        timer = get_timer(self.db_conn, timer_id)
        if timer is None or timer["owner"] != self.username:
            raise ApiError(404, "not_found")
        if not cancel(self.db_conn, timer_id, owner=self.username):
            raise ApiError(409, "conflict", "not_pending")
        self.set_status(204)
        self.finish()
