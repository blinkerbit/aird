"""Small pieces the admin endpoints share: times, numbers, people, the user service."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from aird.next.core.http import ApiError

#: Sign-ins with an access token, not an account (as aird.next.account.api).
TOKEN_USERNAMES = frozenset({"token_user", "admin_token", "token_authenticated", "admin_token_authenticated"})
_CONTROL = re.compile(r"[\x00-\x08\x0e-\x1f]")
_OFFSET_Z = re.compile(r"[+-]\d\d:\d\dZ$")


def stamp(value: Any) -> str | None:
    """A stored time as ISO 8601 UTC with an offset ("2026-12-10T09:15:02+00:00"), or None.

    Aird's tables hold several forms: aware UTC with a stray trailing "Z"
    ("…+00:00Z", which browsers can't parse), naive local time from
    ``datetime.now().isoformat()`` ("…T09:15:02.123"), and SQLite's naive UTC
    ("2026-12-10 09:15:02"). Text that is not a time comes back unchanged.
    """
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(float(value), timezone.utc).isoformat(timespec="seconds")
    text = str(value).strip()
    if not text:
        return None
    if _OFFSET_Z.search(text):
        text = text[:-1]
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return text
    if moment.tzinfo is None:
        # "YYYY-MM-DD HH:MM:SS" is SQLite's CURRENT_TIMESTAMP (UTC); "…T…" is datetime.now() (local).
        moment = moment.replace(tzinfo=timezone.utc) if " " in text else moment.astimezone()
    return moment.astimezone(timezone.utc).isoformat(timespec="seconds")


def text(value: Any, limit: int | None = None) -> str:
    """A body field as clean text: control characters become spaces, outer spaces go."""
    cleaned = _CONTROL.sub(" ", value if isinstance(value, str) else "").strip()
    if limit is not None and len(cleaned) > limit:
        raise ApiError(400, "bad_request", "too_long")
    return cleaned


def flag(value: Any) -> bool:
    """A body field as a yes/no (JSON booleans; "on"/"true"/1 also count)."""
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "on", "yes"}
    return bool(value)


def whole(value: Any, field: str, *, low: int, high: int, default: int | None = None) -> int:
    """A body field as a whole number in [low, high]; 400 ``number_invalid:<field>`` otherwise."""
    if value is None and default is not None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ApiError(400, "bad_request", f"number_invalid:{field}")
    try:
        number = int(str(value).strip())
    except ValueError:
        raise ApiError(400, "bad_request", f"number_invalid:{field}") from None
    if number < low or number > high:
        raise ApiError(400, "bad_request", f"number_range:{field}")
    return number


def query_int(handler: Any, name: str, default: int, *, low: int, high: int) -> int:
    """A query argument as a whole number, clamped to [low, high]; 400 when not a number."""
    raw = handler.get_query_argument(name, "")
    if raw == "":
        return default
    try:
        number = int(raw)
    except ValueError:
        raise ApiError(400, "bad_request", f"number_invalid:{name}") from None
    return max(low, min(high, number))


def user_service(handler: Any) -> Any:
    service = handler.get_service("user_service")
    if service is None:
        from aird.services.user_service import UserService

        service = UserService()
    return service


def config_service(handler: Any) -> Any:
    service = handler.get_service("config_service")
    if service is None:
        from aird.services.config_service import ConfigService

        service = ConfigService()
    return service


def usernames(conn: Any) -> list[str]:
    """Every account's username, sorted the way people read them."""
    rows = conn.execute("SELECT username FROM users").fetchall()
    return sorted((str(row[0]) for row in rows if row[0]), key=str.casefold)


def ldap_on(handler: Any) -> bool:
    """LDAP sign-in is configured (the old admin pages' ldap_enabled)."""
    return handler.settings.get("ldap_server") is not None
