"""New-mail pushes for encrypted mail: the server can't read the body, so it says "Encrypted".

Stalwart stores encrypted mail as PGP/MIME (RFC 3156): ``multipart/encrypted``
with an ``application/pgp-encrypted`` control part. The JMAP ``attachments``
list the push already asks for shows that part, so no extra call is needed.
Mail sent encrypted from another Aird person's browser looks the same.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from aird.next import flags

ENCRYPTED_TEXT = "🔒 Encrypted"
CONTROL_TYPE = "application/pgp-encrypted"


def is_encrypted(email: Mapping[str, Any]) -> bool:
    """Whether *email* (JMAP ``Email/get`` with ``attachments``) is PGP/MIME encrypted."""
    parts = email.get("attachments")
    if not isinstance(parts, list):
        return False
    return any(isinstance(part, Mapping) and str(part.get("type") or "").lower() == CONTROL_TYPE for part in parts)


def preview_for(email: Mapping[str, Any], preview: str) -> str:
    """*preview*, or "🔒 Encrypted" for encrypted mail while the ``e2ee`` flag is on."""
    if flags.enabled("e2ee") and is_encrypted(email):
        return ENCRYPTED_TEXT
    return preview
