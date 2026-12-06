"""One-time codes for backup email and password reset."""

from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone

from aird.mail.settings import mail_secret

OTP_TTL = timedelta(minutes=10)
RESEND_GAP = timedelta(seconds=60)
MAX_ATTEMPTS = 5


def new_code() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


def hash_code(username: str, code: str) -> str:
    pepper = (mail_secret() or "aird-mail-otp").encode()
    message = f"{(username or '').strip().lower()}:{(code or '').strip()}".encode()
    return hmac.new(pepper, message, hashlib.sha256).hexdigest()


def codes_match(username: str, code: str, stored: str) -> bool:
    if not stored or not (code or "").strip():
        return False
    return hmac.compare_digest(hash_code(username, code), stored)


def stamp(now: datetime | None = None) -> str:
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return current.astimezone(timezone.utc).isoformat()


def parse_stamp(value: str) -> datetime | None:
    text = (value or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def expires_at(now: datetime | None = None) -> str:
    current = parse_stamp(stamp(now)) or datetime.now(timezone.utc)
    return stamp(current + OTP_TTL)


def too_soon(sent_at: str, now: datetime | None = None) -> bool:
    sent = parse_stamp(sent_at)
    if sent is None:
        return False
    current = parse_stamp(stamp(now)) or datetime.now(timezone.utc)
    return current - sent < RESEND_GAP


def expired(expires: str, now: datetime | None = None) -> bool:
    end = parse_stamp(expires)
    if end is None:
        return True
    current = parse_stamp(stamp(now)) or datetime.now(timezone.utc)
    return current > end
