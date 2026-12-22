"""Device-signed requests (docs/e2ee-format.md §3.0): a session cookie alone never changes keys.

Every ``POST``, ``PUT``, ``PATCH`` and ``DELETE`` under ``/api/keys/`` carries::

    X-Aird-Device: <deviceId>
    X-Aird-Device-Sig: <ts>.<b64u Ed25519 signature>
    signed bytes = L("req|" + METHOD + "|" + pathAndQuery + "|" + ts + "|" + b64u(SHA-256(body bytes)))

* ``ts`` is milliseconds, written in decimal; the signed text uses the header's
  digits exactly as sent.
* ``pathAndQuery`` is the request target as sent (``request.uri``: percent-encoding
  kept, so ``/api/keys/spaces/self%3Aana/epochs``).
* The body bytes are the raw request body (empty for a DELETE without one).

:func:`check` refuses with ``401 {"error":"bad_device_sig","detail":…}``:
``missing`` (no or unreadable header), ``device`` (no ``X-Aird-Device``),
``unknown_device``, ``stale`` (more than :data:`SKEW_MS` off), ``signature``
(doesn't verify) or ``replay`` (the same device and signature within
:data:`REPLAY_MS`). The replay cache is in memory, one per process.
"""

from __future__ import annotations

import re
import threading
import time
from typing import Any

from aird.next.keys import verify, wire
from aird.next.keys.errors import KeysError

HEADER = "X-Aird-Device-Sig"
SKEW_MS = 5 * 60 * 1000
REPLAY_MS = 10 * 60 * 1000
MAX_REMEMBERED = 200_000
_HEADER_RE = re.compile(r"^(\d{1,16})\.([A-Za-z0-9_-]{86})$")


def bad(detail: str) -> KeysError:
    return KeysError(401, "bad_device_sig", detail)


def message(method: str, path_and_query: str, ts: str, body: bytes) -> bytes:
    """The bytes a device signs for one request."""
    body_hash = wire.b64u(wire.sha256(body or b""))
    return wire.label(f"req|{method.upper()}|{path_and_query}|{ts}|{body_hash}")


def header_value(signing_key: Any, method: str, path_and_query: str, body: bytes, *, ts: int | None = None) -> str:
    """``<ts>.<sig>`` for *signing_key* (an Ed25519 private key); what clients send. Used by tests and tools."""
    stamp = str(int(time.time() * 1000) if ts is None else int(ts))
    return f"{stamp}.{wire.b64u(signing_key.sign(message(method, path_and_query, stamp, body)))}"


class ReplayCache:
    """(device, signature) pairs seen in the last :data:`REPLAY_MS`."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._seen: dict[tuple[str, str], float] = {}

    def first_time(self, device_id: str, signature: str, *, now: float | None = None) -> bool:
        """Remember the pair; False if it was already there."""
        current = time.monotonic() if now is None else now
        key = (device_id, signature)
        with self._lock:
            until = self._seen.get(key)
            if until is not None and until > current:
                return False
            self._seen[key] = current + REPLAY_MS / 1000
            if len(self._seen) > MAX_REMEMBERED:
                self._prune(current)
            return True

    def _prune(self, current: float) -> None:
        for key, until in list(self._seen.items()):
            if until <= current:
                del self._seen[key]

    def clear(self) -> None:
        with self._lock:
            self._seen.clear()


REPLAYS = ReplayCache()


def check(*, method: str, path_and_query: str, body: bytes, header: str | None, device_id: str, ed_pk: str,
          now_ms: int | None = None) -> None:
    """Refuse (401 ``bad_device_sig``) unless *header* is a fresh, first-time signature by *ed_pk*."""
    found = _HEADER_RE.match((header or "").strip())
    if not found:
        raise bad("missing")
    stamp, signature = found.group(1), found.group(2)
    current = int(time.time() * 1000) if now_ms is None else now_ms
    if abs(current - int(stamp)) > SKEW_MS:
        raise bad("stale")
    try:
        raw_sig = wire.unb64u(signature)
        public = wire.unb64u(ed_pk)
    except ValueError:
        raise bad("signature") from None
    if len(raw_sig) != verify.ED_SIG or len(public) != verify.ED_PK:
        raise bad("signature")
    if not verify.ed_verify(public, raw_sig, message(method, path_and_query, stamp, body)):
        raise bad("signature")
    if not REPLAYS.first_time(device_id, signature):
        raise bad("replay")
