"""The Planner's own tables: each person's settings, saved filters, and what was already sent (docs/planner-api.md §6, §8).

``planner_settings``
    ``digestTime`` ('HH:MM' or none), ``digestEmail``, ``zone`` (IANA), and the
    day the last digest went out (in that zone).
``planner_filters``
    The saved filters of My tasks, one JSON list per person.
``planner_overdue_sent``
    "A task is overdue" went to this person for this task and due day.
"""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
import time
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS planner_settings (
    username TEXT PRIMARY KEY,
    digest_time TEXT,
    digest_email INTEGER NOT NULL DEFAULT 0,
    zone TEXT NOT NULL DEFAULT 'UTC',
    last_digest TEXT,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_planner_settings_digest ON planner_settings(digest_time);
CREATE TABLE IF NOT EXISTS planner_filters (
    username TEXT PRIMARY KEY,
    filters_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS planner_overdue_sent (
    item_id TEXT NOT NULL,
    due_day TEXT NOT NULL,
    username TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    PRIMARY KEY (item_id, due_day, username)
);
"""

TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
MAX_FILTERS = 50
NAME_MAX = 80
#: Keys a saved filter's query may hold: the GET parameters of /tasks, plus labels, priority and listIds.
QUERY_KEYS = frozenset({"scope", "from", "to", "zone", "includeDone", "cursor", "limit", "labels", "priority", "listIds"})
SCOPES = ("assigned", "created", "all", "calendar")
DEFAULTS: dict[str, Any] = {"digestTime": None, "digestEmail": False, "zone": "UTC"}


class Invalid(ValueError):
    """A setting or filter that isn't valid; ``code`` is the ApiError code."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)


def _ensure(conn: sqlite3.Connection) -> None:
    for statement in SCHEMA.split(";"):
        if statement.strip():
            conn.execute(statement)


def now_ms() -> int:
    return int(time.time() * 1000)


def valid_zone(name: Any) -> bool:
    if not isinstance(name, str) or not name or len(name) > 64:
        return False
    from zoneinfo import ZoneInfo

    try:
        ZoneInfo(name)
    except Exception:  # noqa: BLE001
        return False
    return True


# --------------------------------------------------------------------------- settings


def settings(conn: sqlite3.Connection | None, username: str) -> dict[str, Any]:
    """``{digestTime, digestEmail, zone}`` (the defaults until they save some)."""
    if conn is None:
        return dict(DEFAULTS)
    try:
        row = conn.execute(
            "SELECT digest_time, digest_email, zone FROM planner_settings WHERE username = ?", (username,)
        ).fetchone()
    except sqlite3.OperationalError:
        return dict(DEFAULTS)
    if row is None:
        return dict(DEFAULTS)
    return {"digestTime": str(row[0]) if row[0] else None, "digestEmail": bool(row[1]), "zone": str(row[2] or "UTC")}


def saved_zone(conn: sqlite3.Connection | None, username: str) -> str | None:
    """The zone *username* saved, or None while they never saved Planner settings.

    The settings GET answers ``zone: null`` then, and the web Planner saves the
    device's zone, so repeats roll and day-only dates fall on the person's own
    calendar instead of UTC's (docs/planner-api.md §8).
    """
    if conn is None or not username:
        return None
    try:
        row = conn.execute("SELECT zone FROM planner_settings WHERE username = ?", (username,)).fetchone()
    except sqlite3.OperationalError:
        return None
    return str(row[0] or "UTC") if row is not None else None


def zone_name(conn: sqlite3.Connection | None, username: str) -> str:
    if conn is None or not username:
        return "UTC"
    return str(settings(conn, username).get("zone") or "UTC")


def put_settings(conn: sqlite3.Connection, username: str, body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise Invalid("bad_request", "expected_object")
    current = settings(conn, username)
    unknown = set(body) - set(DEFAULTS)
    if unknown:
        raise Invalid("bad_request", ",".join(sorted(unknown)))
    digest_time = body.get("digestTime", current["digestTime"])
    digest_email = body.get("digestEmail", current["digestEmail"])
    zone = body.get("zone", current["zone"])
    if zone is None:
        # The GET's "never saved" echoed back: keep what is saved.
        zone = current["zone"]
    if digest_time is not None and not (isinstance(digest_time, str) and TIME_RE.match(digest_time)):
        raise Invalid("bad_time", "digestTime")
    if not isinstance(digest_email, bool):
        raise Invalid("bad_request", "digestEmail")
    if not valid_zone(zone):
        raise Invalid("bad_zone", "zone")
    _ensure(conn)
    conn.execute(
        "INSERT INTO planner_settings (username, digest_time, digest_email, zone, updated_at) VALUES (?,?,?,?,?) "
        "ON CONFLICT(username) DO UPDATE SET digest_time = excluded.digest_time, digest_email = excluded.digest_email, "
        "zone = excluded.zone, updated_at = excluded.updated_at",
        (username, digest_time, 1 if digest_email else 0, zone, now_ms()),
    )
    conn.commit()
    return settings(conn, username)


def digest_people(conn: sqlite3.Connection) -> list[sqlite3.Row | tuple]:
    """(username, digest_time, digest_email, zone, last_digest) of everyone with a digest time."""
    try:
        return conn.execute(
            "SELECT username, digest_time, digest_email, zone, last_digest FROM planner_settings WHERE digest_time IS NOT NULL"
        ).fetchall()
    except sqlite3.OperationalError:
        return []


def mark_digest(conn: sqlite3.Connection, username: str, day: str) -> bool:
    """Claim today's digest for *username* (False when it was already sent)."""
    changed = conn.execute(
        "UPDATE planner_settings SET last_digest = ? WHERE username = ? AND (last_digest IS NULL OR last_digest != ?)",
        (day, username, day),
    ).rowcount
    conn.commit()
    return bool(changed)


# --------------------------------------------------------------------------- filters


def filters(conn: sqlite3.Connection, username: str) -> list[dict[str, Any]]:
    try:
        row = conn.execute("SELECT filters_json FROM planner_filters WHERE username = ?", (username,)).fetchone()
    except sqlite3.OperationalError:
        return []
    if row is None:
        return []
    try:
        value = json.loads(row[0] or "[]")
    except (TypeError, ValueError):
        return []
    return [entry for entry in value if isinstance(entry, dict)] if isinstance(value, list) else []


def _strings(value: Any, limit: int, size: int = 200) -> list[str] | None:
    if not isinstance(value, list) or len(value) > limit or not all(isinstance(v, str) and 0 < len(v) <= size for v in value):
        return None
    return list(dict.fromkeys(value))


def _clean_query(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise Invalid("bad_filter", "query")
    out: dict[str, Any] = {}
    for key, value in raw.items():
        if key not in QUERY_KEYS:
            raise Invalid("bad_filter", key)
        if key == "scope":
            if value not in SCOPES:
                raise Invalid("bad_filter", key)
        elif key in ("from", "to"):
            if value is not None and not (isinstance(value, str) and re.match(r"^\d{4}-\d{2}-\d{2}$", value)):
                raise Invalid("bad_filter", key)
        elif key == "zone":
            if value is not None and not valid_zone(value):
                raise Invalid("bad_filter", key)
        elif key == "includeDone":
            if not isinstance(value, bool) and value not in (0, 1):
                raise Invalid("bad_filter", key)
        elif key == "limit":
            if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 500:
                raise Invalid("bad_filter", key)
        elif key == "cursor":
            if value is not None and not isinstance(value, str):
                raise Invalid("bad_filter", key)
        elif key == "priority":
            from aird.next.lists.tasks import PRIORITIES

            cleaned = _strings(value, len(PRIORITIES), 16)
            if cleaned is None or any(entry not in PRIORITIES for entry in cleaned):
                raise Invalid("bad_filter", key)
            value = cleaned
        else:  # labels, listIds
            cleaned = _strings(value, 200)
            if cleaned is None:
                raise Invalid("bad_filter", key)
            value = cleaned
        out[key] = value
    return out


def put_filters(conn: sqlite3.Connection, username: str, raw: Any) -> list[dict[str, Any]]:
    """Replace *username*'s saved filters (at most :data:`MAX_FILTERS`)."""
    if not isinstance(raw, list):
        raise Invalid("bad_filter", "filters")
    if len(raw) > MAX_FILTERS:
        raise Invalid("too_many", f"at most {MAX_FILTERS}")
    cleaned: list[dict[str, Any]] = []
    ids: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            raise Invalid("bad_filter", "filter")
        filter_id = entry.get("id") or f"f_{secrets.token_hex(6)}"
        name = entry.get("name")
        if not (isinstance(filter_id, str) and re.match(r"^[A-Za-z0-9_-]{1,64}$", filter_id)) or filter_id in ids:
            raise Invalid("bad_filter", "id")
        if not (isinstance(name, str) and name.strip() and len(name) <= NAME_MAX):
            raise Invalid("bad_filter", "name")
        ids.add(filter_id)
        cleaned.append({"id": filter_id, "name": name.strip(), "query": _clean_query(entry.get("query", {}))})
    text = json.dumps(cleaned, separators=(",", ":"), sort_keys=True)
    if len(text) > 64 * 1024:
        raise Invalid("too_large", "filters")
    _ensure(conn)
    conn.execute(
        "INSERT INTO planner_filters (username, filters_json, updated_at) VALUES (?,?,?) "
        "ON CONFLICT(username) DO UPDATE SET filters_json = excluded.filters_json, updated_at = excluded.updated_at",
        (username, text, now_ms()),
    )
    conn.commit()
    return filters(conn, username)


# --------------------------------------------------------------------------- overdue


def overdue_claim(conn: sqlite3.Connection, item_id: str, due_day: str, username: str) -> bool:
    """Note that *username* was told *item_id* is overdue for *due_day* (False when they already were)."""
    _ensure(conn)
    made = conn.execute(
        "INSERT OR IGNORE INTO planner_overdue_sent (item_id, due_day, username, sent_at) VALUES (?,?,?,?)",
        (item_id, due_day, username, now_ms()),
    ).rowcount
    conn.commit()
    return bool(made)


def prune(conn: sqlite3.Connection, keep_days: int = 30) -> None:
    try:
        conn.execute("DELETE FROM planner_overdue_sent WHERE sent_at < ?", (now_ms() - keep_days * 86400 * 1000,))
        conn.commit()
    except sqlite3.OperationalError:
        return
