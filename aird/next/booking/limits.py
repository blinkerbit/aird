"""Rate limits for the public booking API, shared by every worker through SQLite.

Each limit is a fixed window (``count`` uses per ``window_s`` seconds) on a
bucket such as one IP address, one booking page or one recipient address. A
request is checked against all of its limits in one write transaction: if any
is full, nothing is counted and the caller gets how long to wait.
"""

from __future__ import annotations

import sqlite3
import time
from collections.abc import Iterable
from dataclasses import dataclass

from aird.next.booking import db, tokens

HOUR = 3600
DAY = 86400

#: (count, window seconds) per bucket kind. Generous for people, tight for scripts.
LIMITS: dict[str, tuple[tuple[int, int], ...]] = {
    # Reading free times calls the host's mail server (cached for a few seconds).
    "slots_ip": ((120, 600), (600, DAY)),
    # New bookings.
    "book_ip": ((6, HOUR), (20, DAY)),
    "book_page": ((30, HOUR), (150, DAY)),
    "book_email": ((3, HOUR), (6, DAY)),
    # Reschedule, cancel and confirm.
    "manage_ip": ((30, HOUR), (100, DAY)),
    "manage_booking": ((10, HOUR), (20, DAY)),
    # Every booking email to one address (reminders excepted).
    "mail_to": ((6, HOUR), (12, DAY)),
}

#: Open bookings (holding a future slot) one guest address may have.
MAX_OPEN_PER_GUEST_PER_HOST = 3
MAX_OPEN_PER_GUEST = 10
#: How many times one booking may be moved.
MAX_RESCHEDULES = 5


@dataclass(frozen=True)
class Limit:
    bucket: str
    count: int
    window_s: int


def limits_for(kind: str, key: str, *, hashed: bool = True) -> list[Limit]:
    """The limits of *kind* on one bucket; *key* is hashed unless it is already an id."""
    name = tokens.bucket_hash(kind, key) if hashed else key
    return [Limit(f"{kind}:{name}", count, window) for count, window in LIMITS[kind]]


def consume(conn: sqlite3.Connection, limits: Iterable[Limit], *, now: float | None = None) -> float | None:
    """Count one use on every limit, or none when one is full.

    Returns None when the request may go ahead, otherwise the seconds until the
    fullest window resets.
    """
    current = time.time() if now is None else now
    wanted = list(limits)
    if not wanted:
        return None
    wait = 0.0
    with db.write(conn):
        for limit in wanted:
            start = int(current // limit.window_s) * limit.window_s
            row = conn.execute(
                "SELECT count FROM booking_rate WHERE bucket = ? AND window_s = ? AND window_start = ?",
                (limit.bucket, limit.window_s, start),
            ).fetchone()
            if row is not None and int(row[0]) >= limit.count:
                wait = max(wait, start + limit.window_s - current)
        if wait > 0:
            return wait
        for limit in wanted:
            start = int(current // limit.window_s) * limit.window_s
            conn.execute(
                "INSERT INTO booking_rate (bucket, window_s, window_start, count) VALUES (?, ?, ?, 1) "
                "ON CONFLICT(bucket, window_s, window_start) DO UPDATE SET count = count + 1",
                (limit.bucket, limit.window_s, start),
            )
    return None


def prune(conn: sqlite3.Connection, *, now: float | None = None) -> int:
    """Drop windows that ended more than a day ago."""
    current = time.time() if now is None else now
    with db.write(conn):
        cursor = conn.execute(
            "DELETE FROM booking_rate WHERE window_start + window_s < ?", (int(current) - DAY,)
        )
    return cursor.rowcount or 0
