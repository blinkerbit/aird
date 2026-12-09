"""Signed links for guests, and keyed hashes for rate-limit buckets.

A manage link (reschedule, cancel) and an email-confirmation link carry
``<booking id>.<signature>``. The signature is an HMAC over the booking id, the
link's purpose and a random nonce stored with the booking, so a link can be
revoked by changing the nonce, and a guessed id is useless without it.

The key is derived from Aird's cookie secret (``AIRD_COOKIE_SECRET``, which
``aird.main`` sets in every worker), so links survive restarts and work on every
worker. IP addresses and email addresses in ``booking_rate`` are stored only as
keyed hashes.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import secrets

MANAGE = "manage"
CONFIRM = "confirm"

_TOKEN = re.compile(r"^([A-Za-z0-9_-]{6,40})\.([A-Za-z0-9_-]{32})$")


class NoSigningKey(RuntimeError):
    pass


def _key() -> bytes:
    secret = os.environ.get("AIRD_COOKIE_SECRET", "").strip()
    if len(secret) < 16:
        raise NoSigningKey("AIRD_COOKIE_SECRET is not set")
    return hmac.new(secret.encode("utf-8"), b"aird.booking.v1", hashlib.sha256).digest()


def new_nonce() -> str:
    return secrets.token_urlsafe(12)


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_urlsafe(12)}"


def _signature(purpose: str, booking_id: str, nonce: str) -> str:
    mac = hmac.new(_key(), f"{purpose}\x00{booking_id}\x00{nonce}".encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac[:24]).decode().rstrip("=")


def sign(purpose: str, booking_id: str, nonce: str) -> str:
    return f"{booking_id}.{_signature(purpose, booking_id, nonce)}"


def booking_id_of(token: str) -> str | None:
    """The booking id inside a well-formed token (not yet verified)."""
    match = _TOKEN.match(token or "")
    return match.group(1) if match else None


def verify(purpose: str, token: str, nonce: str | None) -> bool:
    match = _TOKEN.match(token or "")
    if not match or not nonce:
        return False
    return hmac.compare_digest(match.group(2), _signature(purpose, match.group(1), nonce))


def bucket_hash(kind: str, value: str) -> str:
    """A keyed hash of an IP or email address, for rate-limit buckets."""
    mac = hmac.new(_key(), f"rate\x00{kind}\x00{value.strip().lower()}".encode(), hashlib.sha256)
    return mac.hexdigest()[:24]
