"""The Notifications feed: one row per update (or per merged group of updates).

:func:`put` is how every feature adds to it. While an item is unread, updates
with the same ``group`` merge into it; once read, the next update starts a new
item. Items are kept :data:`KEEP_DAYS` days and at most :data:`KEEP_ITEMS` per
person. See docs/blinks-notifications-api.md for the wire format.
"""

from __future__ import annotations

import json
import logging
import secrets
import sqlite3
import time
from datetime import datetime
from typing import Any

logger = logging.getLogger(__name__)

SCHEMA = """
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    kind TEXT NOT NULL,
    group_key TEXT NOT NULL,
    actors_json TEXT NOT NULL DEFAULT '[]',
    count INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    read_at INTEGER,
    sealed_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_updated ON notifications(username, updated_at);
CREATE INDEX IF NOT EXISTS idx_notifications_user_group ON notifications(username, group_key);
"""

KEEP_DAYS = 30
KEEP_ITEMS = 500
PAGE_MAX = 100
KINDS_KEY = "notify.kinds"
MUTED_KEY = "notify.muted"
MAX_MUTED = 500
MODES = ("push", "app", "off")

#: kind -> settings group (``notify.kinds``).
GROUP_OF = {
    "list.changes": "lists",
    "list.reminder": "lists",
    "mention": "mentions",
    "call.missed": "calls",
    "meet.invite": "meetings",
    "meet.started": "meetings",
    "booking": "calendar",
    "share": "shares",
    "poll.votes": "polls",
    "poll.shared": "polls",
    "list.shared": "lists",
    "access.request": "shares",
    "tags.group": "shares",
    # The Planner (docs/planner-api.md §8).
    "list.assigned": "lists",
    "list.taken": "lists",
    "list.status": "lists",
    "list.comment": "lists",
    "list.overdue": "lists",
    "planner.digest": "lists",
    "poll.closing": "polls",
    "poll.remind": "polls",
    "poll.decided": "polls",
}
#: Settings groups that are always in Aird and pushed, and can't be muted (``security``: keys.device, keys.reset).
ALWAYS_ON = frozenset({"security"})
#: filter -> kind prefixes.
FILTERS = {
    "all": (),
    "mentions": ("mention",),
    "lists": ("list.", "planner."),
    "meetings": ("meet.", "call."),
    "calendar": ("booking", "calendar."),
}

def now_ms() -> int:
    return int(time.time() * 1000)


#: Columns added after the table first shipped: (name, declaration).
ADDED_COLUMNS = (
    # A sealed push {v, space, e, iv, ct} (docs/e2ee-format.md §8): the detailed text, opened on the device.
    ("sealed_json", "TEXT"),
)


def _add_columns(conn: sqlite3.Connection) -> None:
    # row[1] works for tuples and sqlite3.Row alike. Don't set row_factory on a
    # cursor: the free-threaded build's ThreadSafeConnection hands out a
    # _LockedCursor, which has no settable attributes.
    have = {row[1] for row in conn.execute("PRAGMA table_info(notifications)").fetchall()}
    for name, declaration in ADDED_COLUMNS:
        if name in have:
            continue
        try:
            conn.execute(f"ALTER TABLE notifications ADD COLUMN {name} {declaration}")
        except sqlite3.OperationalError as exc:  # another worker added it first
            if "duplicate column" not in str(exc).lower():
                raise


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    _add_columns(conn)
    conn.commit()


class _Rows:
    """The caller's connection, answering rows by column name without changing its row_factory."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    def execute(self, sql: str, args: Any = ()) -> sqlite3.Cursor:
        cursor = self.conn.cursor()
        cursor.row_factory = sqlite3.Row
        return cursor.execute(sql, args)

    def commit(self) -> None:
        self.conn.commit()


_STATEMENTS = [part.strip() for part in SCHEMA.split(";") if part.strip()]


def _prepared(conn: sqlite3.Connection | _Rows) -> _Rows:
    if isinstance(conn, _Rows):
        return conn
    # execute, not executescript: that would commit the caller's open transaction.
    for statement in _STATEMENTS:
        conn.execute(statement)
    _add_columns(conn)
    return _Rows(conn)


def db() -> sqlite3.Connection | None:
    """A fresh connection to the main database (close it when done)."""
    import aird.constants as constants

    path = getattr(constants, "DB_PATH", None)
    if not path:
        return None
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    ensure_schema(conn)
    return conn


# ---- preferences


def _setting(conn: sqlite3.Connection, username: str, key: str) -> Any:
    from aird.next.core import settings

    try:
        item = settings.get_setting(conn, username, key)
    except Exception:
        return None
    return item["value"] if item else None


def mode(conn: sqlite3.Connection, username: str, kind: str) -> str:
    """``push``, ``app`` or ``off`` for *kind*, from ``notify.kinds`` (missing means push)."""
    group = GROUP_OF.get(kind)
    if group in ALWAYS_ON:
        return "push"
    value = _setting(conn, username, KINDS_KEY)
    if group and isinstance(value, dict) and value.get(group) in MODES:
        return str(value[group])
    return "push"


def muted_groups(conn: sqlite3.Connection, username: str) -> list[str]:
    value = _setting(conn, username, MUTED_KEY)
    if not isinstance(value, list):
        return []
    return [str(group) for group in value if isinstance(group, str) and 0 < len(group) <= 200][:MAX_MUTED]


def set_muted(conn: sqlite3.Connection, username: str, group: str, muted: bool) -> list[str]:
    from aird.next.core import settings

    for _attempt in range(3):
        item = settings.get_setting(conn, username, MUTED_KEY)
        current = [g for g in (item["value"] if item and isinstance(item["value"], list) else []) if isinstance(g, str)]
        wanted = [g for g in current if g != group]
        if muted:
            wanted.append(group)
        try:
            stored = settings.put_setting(conn, username, MUTED_KEY, wanted[-MAX_MUTED:], item["version"] if item else 0)
            return list(stored["value"])
        except settings.Conflict:
            continue
    raise RuntimeError("could not save muted groups")


def quiet_now(conn: sqlite3.Connection, username: str, now: datetime | None = None) -> bool:
    """Whether *username*'s quiet hours (``notify.quiet_hours``) hold pushes back right now."""
    try:
        from aird.next.core.wiring import quiet_hours
        from aird.next.mail.live import in_quiet_hours
    except Exception:
        return False
    try:
        hours = quiet_hours(conn, username)
        return bool(hours) and in_quiet_hours({"quietHours": hours}, now)
    except Exception:
        logger.debug("quiet hours check failed for %s", username, exc_info=True)
        return False


# ---- rows


def _sealed_of(row: sqlite3.Row) -> dict[str, Any] | None:
    try:
        raw = row["sealed_json"]
    except (IndexError, KeyError):
        return None
    if not raw:
        return None
    try:
        from aird.next import keys

        return keys.sealed_push(json.loads(raw))
    except (TypeError, ValueError):
        return None


def _check_sealed(sealed: Any) -> dict[str, Any] | None:
    """*sealed* checked as a sealed push (format §8); None when absent or not one."""
    if sealed is None:
        return None
    from aird.next import keys

    checked = keys.sealed_push(sealed)
    if checked is None:
        logger.info("notifications: dropped a sealed push that isn't one")
    return checked


def _item(row: sqlite3.Row) -> dict[str, Any]:
    try:
        actors = json.loads(row["actors_json"] or "[]")
    except (TypeError, ValueError):
        actors = []
    actors = [str(a) for a in actors if a] if isinstance(actors, list) else []
    sealed = _sealed_of(row)
    item: dict[str, Any] = {
        "id": str(row["id"]),
        "kind": str(row["kind"]),
        "group": str(row["group_key"]),
        "actors": actors[:5],
        "actorCount": len(actors),
        "count": int(row["count"] or 1),
        "title": str(row["title"] or ""),
        "body": str(row["body"] or ""),
        "url": str(row["url"] or ""),
        "createdAt": int(row["created_at"]),
        "updatedAt": int(row["updated_at"]),
        "readAt": int(row["read_at"]) if row["read_at"] is not None else None,
    }
    if sealed is not None:
        item["e2e"] = sealed
    return item


def _safe_url(url: str) -> str:
    url = str(url or "")
    return url if url.startswith("/") and not url.startswith("//") else ""


def base_group(group: str) -> str:
    """``list:abc`` of ``list:abc:remind``: what muting goes by."""
    kind, _sep, rest = group.partition(":")
    return f"{kind}:{rest.split(':', 1)[0]}" if rest else group


def put(
    conn: sqlite3.Connection,
    username: str,
    *,
    kind: str,
    group: str,
    title: str,
    body: str = "",
    url: str = "",
    actors: list[str] | None = None,
    count: int = 1,
    replace: bool = False,
    push: bool = False,
    many: str = "",
    sealed: dict | None = None,
) -> dict[str, Any] | None:
    """Add an update to *username*'s feed, merging it into an unread item of *group*.

    With *replace*, the item's count and body become these (list alerts, which
    are recomputed each time); otherwise the count adds up. With *push*, the
    person also gets the toast frame and, if their settings and quiet hours
    allow, a device push. *many* (``"{n} new votes"``) is the body once the
    item holds more than one update. Returns the item, or None when the kind
    is off.

    *sealed* is a sealed push ``{v, space, e, iv, ct}`` (docs/e2ee-format.md §8)
    holding the detailed ``{title, body, url?}`` for an end-to-end place. It is
    checked with ``keys.sealed_push`` (an invalid one is dropped), stored with
    the item and put into the Web Push payload as ``e2e``; *title* and *body*
    are then the general fallback ("Aird", "A list reminder is due").
    """
    try:
        return _put(conn, username, kind=kind, group=group, title=title, body=body, url=url,
                    actors=actors or [], count=count, replace=replace, push=push, many=many,
                    sealed=_check_sealed(sealed))
    except Exception:
        logger.warning("notifications: could not store %s for %s", kind, username, exc_info=True)
        return None


def _put(conn: sqlite3.Connection, username: str, *, kind: str, group: str, title: str, body: str, url: str,
         actors: list[str], count: int, replace: bool, push: bool, many: str = "",
         sealed: dict[str, Any] | None = None) -> dict[str, Any] | None:
    conn = _prepared(conn)
    username = str(username or "").strip()
    if not username or kind not in GROUP_OF:
        return None
    how = mode(conn, username, kind)
    if how == "off":
        return None
    now = now_ms()
    url = _safe_url(url)
    sealed_json = json.dumps(sealed, separators=(",", ":"), sort_keys=True) if sealed else None
    actors = [a for a in dict.fromkeys(str(a).strip() for a in actors) if a and a.casefold() != username.casefold()]
    row = conn.execute(
        "SELECT * FROM notifications WHERE username = ? AND group_key = ? AND read_at IS NULL "
        "ORDER BY updated_at DESC LIMIT 1",
        (username, group),
    ).fetchone()
    if row is not None:
        try:
            old = json.loads(row["actors_json"] or "[]")
        except (TypeError, ValueError):
            old = []
        merged = list(dict.fromkeys(actors + [str(a) for a in old if a]))
        if replace:
            merged = actors or merged
        total = max(1, count) if replace else int(row["count"] or 1) + max(1, count)
        if many and total > 1:
            body = many.format(n=total)
        # The newest update's sealed text replaces the older one (or clears it, with plain text).
        conn.execute(
            "UPDATE notifications SET kind = ?, actors_json = ?, count = ?, title = ?, body = ?, url = ?, updated_at = ?, "
            "sealed_json = ? WHERE id = ?",
            (kind, json.dumps(merged[:50]), total, title[:256], body[:1024], url, now, sealed_json, row["id"]),
        )
        item_id = str(row["id"])
    else:
        item_id = "n_" + secrets.token_hex(8)
        conn.execute(
            "INSERT INTO notifications (id, username, kind, group_key, actors_json, count, title, body, url, created_at, "
            "updated_at, sealed_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (item_id, username, kind, group, json.dumps(actors[:50]), max(1, count), title[:256], body[:1024], url, now,
             now, sealed_json),
        )
    _prune_person(conn, username, now)
    conn.commit()
    stored = conn.execute("SELECT * FROM notifications WHERE id = ?", (item_id,)).fetchone()
    item = _item(stored) if stored is not None else None
    from aird.next.notifications import live

    live.changed(username)
    always = GROUP_OF.get(kind) in ALWAYS_ON
    if push and item is not None and (always or base_group(group) not in muted_groups(conn, username)):
        _alert(conn, username, item, device=how == "push" and not quiet_now(conn, username))
    return item


def _prune_person(conn: sqlite3.Connection, username: str, now: int) -> None:
    conn.execute(
        "DELETE FROM notifications WHERE username = ? AND updated_at < ?",
        (username, now - KEEP_DAYS * 86400 * 1000),
    )
    conn.execute(
        "DELETE FROM notifications WHERE username = ? AND id NOT IN "
        "(SELECT id FROM notifications WHERE username = ? ORDER BY updated_at DESC LIMIT ?)",
        (username, username, KEEP_ITEMS),
    )


def _alert(conn: sqlite3.Connection, username: str, item: dict[str, Any], *, device: bool) -> None:
    """The toast frame in open tabs and, with *device*, a push (tag per group, so newer replaces older)."""
    try:
        from aird.notifications.engine import deliver
        from aird.plugins.chat import db as chat_db

        uid = chat_db.resolve_user_id(conn, username)
        if not uid:
            return
        group = item["group"]
        collab_kind, _sep, collab_id = group.partition(":")
        text = item["body"] or item["title"]
        tag = f"aird-n-{group}"
        push_payload: dict[str, Any] = {
            "title": item["title"],
            "body": text,
            "sender": item["title"],
            "preview": text,
            "conversation_id": "",
            "url": item["url"],
            "tag": tag,
            "kind": "collab",
        }
        socket_payload: dict[str, Any] = {
            "type": "chat_notify",
            "kind": "collab",
            "conversation_id": "",
            "sender": item["title"],
            "preview": text,
            "title": item["title"],
            "url": item["url"],
            "collab_kind": collab_kind,
            "collab_id": collab_id,
            "notification_id": item["id"],
        }
        if item.get("e2e"):
            # Opened on the device (sw-e2ee-push.js, the toast); title/body stay the general fallback.
            push_payload["e2e"] = item["e2e"]
            socket_payload["e2e"] = item["e2e"]
        deliver(
            username=username,
            user_id=int(uid),
            kind="collab",
            socket_payload=socket_payload,
            push_payload=push_payload,
            push=device,
        )
    except Exception:
        logger.warning("notifications: alert for %s failed", username, exc_info=True)


def take_back(conn: sqlite3.Connection, username: str, group: str, *, kind: str | None = None) -> bool:
    """Remove *username*'s unread item for *group* (its update turned out to be nothing)."""
    try:
        conn = _prepared(conn)
        sql = "DELETE FROM notifications WHERE username = ? AND group_key = ? AND read_at IS NULL"
        args: list[Any] = [username, group]
        if kind:
            sql += " AND kind = ?"
            args.append(kind)
        gone = conn.execute(sql, args).rowcount
        conn.commit()
    except sqlite3.Error:
        logger.debug("notifications: take back failed", exc_info=True)
        return False
    if gone:
        from aird.next.notifications import live

        live.changed(username)
    return bool(gone)


def unread_count(conn: sqlite3.Connection, username: str) -> int:
    conn = _prepared(conn)
    row = conn.execute(
        "SELECT COUNT(*) FROM notifications WHERE username = ? AND read_at IS NULL", (username,)
    ).fetchone()
    return int(row[0] or 0)


def _cursor(value: str) -> tuple[int, str] | None:
    left, sep, right = str(value or "").partition("_")
    if not sep or not left.isdigit():
        return None
    return int(left), right


def page(conn: sqlite3.Connection, username: str, *, filter_: str = "all", before: str = "", limit: int = 50) -> dict[str, Any]:
    conn = _prepared(conn)
    prefixes = FILTERS.get(filter_)
    if prefixes is None:
        raise ValueError("filter")
    limit = max(1, min(PAGE_MAX, int(limit)))
    sql = "SELECT * FROM notifications WHERE username = ? AND updated_at >= ?"
    args: list[Any] = [username, now_ms() - KEEP_DAYS * 86400 * 1000]
    if prefixes:
        sql += " AND (" + " OR ".join("kind LIKE ?" for _ in prefixes) + ")"
        args += [prefix + "%" for prefix in prefixes]
    mark = _cursor(before) if before else None
    if before and mark is None:
        raise ValueError("before")
    if mark is not None:
        sql += " AND (updated_at < ? OR (updated_at = ? AND id < ?))"
        args += [mark[0], mark[0], mark[1]]
    sql += " ORDER BY updated_at DESC, id DESC LIMIT ?"
    args.append(limit + 1)
    rows = conn.execute(sql, args).fetchall()
    items = [_item(row) for row in rows[:limit]]
    following = None
    if len(rows) > limit and items:
        last = items[-1]
        following = f"{last['updatedAt']}_{last['id']}"
    return {"items": items, "unread": unread_count(conn, username), "next": following}


def mark_read(conn: sqlite3.Connection, username: str, *, ids: list[str] | None = None, group: str = "", everything: bool = False) -> int:
    conn = _prepared(conn)
    now = now_ms()
    if everything:
        changed = conn.execute(
            "UPDATE notifications SET read_at = ? WHERE username = ? AND read_at IS NULL", (now, username)
        ).rowcount
    elif group:
        # The group and its parts (list:abc also reads list:abc:shared and list:abc:remind:…).
        changed = conn.execute(
            "UPDATE notifications SET read_at = ? WHERE username = ? AND read_at IS NULL "
            "AND (group_key = ? OR substr(group_key, 1, ?) = ?)",
            (now, username, group, len(group) + 1, group + ":"),
        ).rowcount
    else:
        wanted = [str(i) for i in (ids or []) if isinstance(i, str)][:PAGE_MAX]
        changed = 0
        for item_id in wanted:
            changed += conn.execute(
                "UPDATE notifications SET read_at = ? WHERE username = ? AND id = ? AND read_at IS NULL",
                (now, username, item_id),
            ).rowcount
    conn.commit()
    if changed:
        from aird.next.notifications import live

        live.changed(username)
    return unread_count(conn, username)


def prune(conn: sqlite3.Connection) -> None:
    conn = _prepared(conn)
    conn.execute("DELETE FROM notifications WHERE updated_at < ?", (now_ms() - KEEP_DAYS * 86400 * 1000,))
    conn.commit()


def put_new(username: str, *, sealed: dict | None = None, **fields: Any) -> dict[str, Any] | None:
    """:func:`put` on its own connection, for callers that have none at hand. Never raises.

    *sealed* is as for :func:`put` (a sealed push, the fallback in *title*/*body*).
    """
    conn = None
    try:
        conn = db()
        if conn is None:
            return None
        return put(conn, username, sealed=sealed, **fields)
    except Exception:
        logger.warning("notifications: put for %s failed", username, exc_info=True)
        return None
    finally:
        if conn is not None:
            conn.close()
