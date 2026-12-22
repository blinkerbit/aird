"""Request caps for the keys routes, so a burst can't hold SQLite's single writer.

In-memory token buckets, per worker process (Aird runs a few workers, so the
real cap is this times their number; that is fine for its purpose, which is
to keep one person, or one guest link, from flooding the writer). Nothing is
written to the database to count.

:data:`LIMITS` (count per window in seconds):

``write``      120 a minute per person: every POST/PUT/PATCH/DELETE on ``/api/keys/*``.
``migration``  60 a minute per person, and ``migration_all`` 600 a minute for
               everyone together: ``PUT /api/keys/migrations/<section>``. Sections'
               own migration PUTs call :func:`check_migration` too (docs/build-notes/e2ee-built-A.md).
``device``     10 new pending devices an hour per person.
``kit``        5 recovery-kit emails an hour per person.
``public``     300 a minute per address: the signed-out guest-link routes.
"""

from __future__ import annotations

import threading
import time

from aird.next.keys.errors import KeysError

LIMITS: dict[str, tuple[int, float]] = {
    "write": (120, 60.0),
    "migration": (60, 60.0),
    "migration_all": (600, 60.0),
    "device": (10, 3600.0),
    "kit": (5, 3600.0),
    "public": (300, 60.0),
}
MAX_BUCKETS = 20_000


class Limiter:
    """Token buckets keyed by ``kind:who``: ``count`` tokens, refilled evenly over ``window`` seconds."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str, tuple[float, float]] = {}

    def take(self, kind: str, who: str, *, now: float | None = None) -> float:
        """Use one token; 0.0 if allowed, else the seconds until one is back."""
        count, window = LIMITS[kind]
        rate = count / window
        current = time.monotonic() if now is None else now
        key = f"{kind}:{who}"
        with self._lock:
            tokens, at = self._buckets.get(key, (float(count), current))
            tokens = min(float(count), tokens + (current - at) * rate)
            if tokens < 1.0:
                self._buckets[key] = (tokens, current)
                return (1.0 - tokens) / rate
            self._buckets[key] = (tokens - 1.0, current)
            if len(self._buckets) > MAX_BUCKETS:
                self._prune(current)
            return 0.0

    def _prune(self, current: float) -> None:
        for key, (tokens, at) in list(self._buckets.items()):
            count, window = LIMITS.get(key.split(":", 1)[0], (1, 1.0))
            if tokens + (current - at) * count / window >= count:
                del self._buckets[key]

    def clear(self) -> None:
        with self._lock:
            self._buckets.clear()


LIMITER = Limiter()


def check(kind: str, who: str) -> None:
    """Raise 429 ``rate_limited`` (with ``Retry-After``) when *who* is over the *kind* limit."""
    wait = LIMITER.take(kind, who)
    if wait > 0:
        raise _limited(kind, wait)


def _limited(kind: str, wait: float) -> KeysError:
    return KeysError(429, "rate_limited", kind, retry_after=round(max(wait, 0.1), 1))


def check_migration(username: str) -> None:
    """For migration PUTs (this package's and the sections'): per person, then everyone together."""
    check("migration", username)
    check("migration_all", "*")
