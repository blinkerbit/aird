"""End-to-end helpers builder G's sections share (refs, tags, blinks, meetings, notifications).

Everything here is inert while the ``e2ee`` flag is off: :func:`on` is False,
:func:`space_e2e` is False, and nothing is marked for old apps. The contract is
docs/e2ee-api.md §1.6; what G built is docs/build-notes/e2ee-built-G.md.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

#: What an old Android app gets for an end-to-end item (docs/e2ee-api.md §4).
REQUIRED_APP_UPDATE = "required-app-update"
#: Shown wherever the server needs words for a sealed value it can't read.
LOCKED = "🔒"


def on() -> bool:
    """The ``e2ee`` flag."""
    try:
        from aird.next import keys

        return keys.enabled()
    except Exception:
        return False


def is_sealed(value: Any) -> bool:
    """A sealed field ``e2e1.<e>.<iv>.<ct>`` (format §6.1). False for anything else, flag or not."""
    if not isinstance(value, str) or not value.startswith("e2e1."):
        return False
    from aird.next import keys

    return keys.is_sealed(value)


def space_e2e(conn: Any, space: str) -> bool:
    """Whether *space* is end-to-end now (False while the flag is off or on any failure)."""
    if not on():
        return False
    try:
        from aird.next import keys

        return bool(keys.space_state(conn, space).e2e)
    except Exception:
        logger.debug("e2ee: space state for %s failed", space, exc_info=True)
        return False


def old_android(user_agent: str | None) -> bool:
    """The Android app before end-to-end (``AirdAndroid`` without ``e2ee/1``)."""
    agent = str(user_agent or "")
    return "AirdAndroid" in agent and "e2ee/1" not in agent


def handler_old_android(handler: Any) -> bool:
    try:
        return old_android(handler.request.headers.get("User-Agent"))
    except Exception:
        return False


def mark_for_app(item: dict[str, Any], user_agent: str | None, *, sealed: bool) -> dict[str, Any]:
    """*item* with ``"e2e": "required-app-update"`` for an old app when it holds sealed values."""
    if sealed and old_android(user_agent):
        item["e2e"] = REQUIRED_APP_UPDATE
    return item


def checked_push(raw: Any) -> dict[str, Any] | None:
    """A sealed push from a client (format §8), or None (flag off, absent or invalid)."""
    if raw is None or not on():
        return None
    from aird.next import keys

    return keys.sealed_push(raw)


def usernames(raw: Any, limit: int = 200) -> list[str] | None:
    """An explicit ``mentions`` list from the browser: usernames, deduplicated; None when absent."""
    if raw is None:
        return None
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for value in raw[: limit * 2]:
        if isinstance(value, str):
            name = value.strip().lstrip("@")
            if 0 < len(name) <= 64 and name not in out:
                out.append(name)
        if len(out) >= limit:
            break
    return out


def tokens(raw: Any, limit: int = 200) -> list[str] | None:
    """An explicit ``refs`` list of reference tokens (``$$name``, ``#tag``…); None when absent."""
    if raw is None:
        return None
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for value in raw[: limit * 2]:
        if isinstance(value, str):
            token = value.strip()
            if 1 < len(token) <= 200 and token not in out:
                out.append(token)
        if len(out) >= limit:
            break
    return out
