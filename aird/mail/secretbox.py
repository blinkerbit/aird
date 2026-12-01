"""Encrypt service secrets with AIRD_MAIL_SECRET (or AIRD_JWT_SECRET)."""

from __future__ import annotations

import base64
import hashlib

from cryptography.fernet import Fernet, InvalidToken

from aird.mail.settings import mail_secret


def _fernet() -> Fernet | None:
    raw = mail_secret()
    if len(raw) < 16:
        return None
    key = base64.urlsafe_b64encode(hashlib.sha256(raw.encode()).digest())
    return Fernet(key)


def seal(text: str) -> str:
    box = _fernet()
    if box is None or not text:
        return ""
    return box.encrypt(text.encode()).decode()


def open_secret(token: str) -> str:
    box = _fernet()
    if box is None or not token:
        return ""
    try:
        return box.decrypt(token.encode()).decode()
    except (InvalidToken, ValueError):
        return ""
