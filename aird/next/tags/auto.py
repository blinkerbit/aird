"""Automatic tags (system tags): tags Aird puts on things by itself.

They are real tags (``user_tags`` rows with a ``system_key``, one per person
and key, made when first needed), so they show in Tags and in ``tag:`` / ``#``
search, but they never give access: they can't have people or groups.
Each person's automatic tags are their own. Their stored names start with ✦
(:data:`aird.db.user_tags.SYSTEM_MARK`), so a tag of your own called
``chat-attachment`` stays yours and separate; screens show the translated name
of the fixed key (web ``tags.auto.name.<key>``), search uses the key.

Storage:

``user_tag_auto(tag_id, kind, resource_key, origin_json, at)``
    What the rule says: this item has the tag, and where it came from (an
    EntityRef-like ``origin``, for "From chat Family"). Kept while the tag is
    switched off, so switching it on again puts it back on past items too.
``user_tag_links``
    The links shown, for the kinds that table holds (file, list, poll, meet):
    what the rule says, less what is switched off or taken off by hand.
``user_tag_auto_settings(username, key, off)``
    Your switches. The admin's off switch is the server setting
    ``tags.auto.off`` (``{"keys": [...]}``), for everyone.
``user_tag_auto_removed(username, key, kind, resource_key)``
    Taken off one item by hand: it stays off ("Put the automatic tag back").

History tags (``history=True``) stay once true: :func:`remove` leaves them.
State tags follow the current state; the ones that would be heavy to store
(:data:`COMPUTED`) are worked out when read.

The API other code calls never raises: :func:`apply`, :func:`remove`,
:func:`moved`, :func:`deleted`, :func:`copied`, :func:`file_changed`.
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import time
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import quote

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Rule:
    key: str
    #: What it goes on: file, list, poll, meet, line, mail, event.
    kinds: tuple[str, ...]
    #: Stays once true (removing the cause keeps it).
    history: bool
    #: Web message key of its name (``tags.auto.name.<key>``); ``tags.auto.about.<key>`` says what it means.
    label_key: str
    #: Worked out when read, never stored.
    computed: bool = False


def _rule(key: str, kinds: tuple[str, ...], *, history: bool = False, computed: bool = False) -> Rule:
    return Rule(key, kinds, history, f"tags.auto.name.{key}", computed)


RULES: dict[str, Rule] = {
    rule.key: rule
    for rule in (
        _rule("chat-attachment", ("file",), history=True),
        _rule("email-attachment", ("file",), history=True),
        _rule("voice-note", ("file",), history=True),
        _rule("photo", ("file",)),
        _rule("screenshot", ("file",)),
        _rule("video", ("file",)),
        _rule("document", ("file",)),
        _rule("large", ("file",)),
        _rule("shared", ("file", "list", "poll"), computed=True),
        _rule("shared-with-me", ("file", "list", "poll"), computed=True),
        _rule("from-chat", ("list", "poll", "meet"), history=True),
        _rule("assigned-to-me", ("line",), computed=True),
        _rule("mentions-me", ("mail", "line", "poll")),
        _rule("overdue", ("line",), computed=True),
        _rule("due-this-week", ("line",), computed=True),
        _rule("newsletter", ("mail",), history=True),
        _rule("invite", ("mail",), history=True),
        _rule("booking", ("event",), history=True),
    )
}
COMPUTED = frozenset(key for key, rule in RULES.items() if rule.computed)
KINDS = ("file", "list", "poll", "meet", "line", "mail", "event")
#: Kinds user_tag_links holds (shown by the existing tag code).
LINKABLE = frozenset({"file", "list", "poll", "meet"})
#: What a copy of a file keeps: what it is, not where it came from.
TYPE_KEYS = ("photo", "screenshot", "video", "document", "large")
LARGE_BYTES = 100 * 1024 * 1024
ADMIN_KEY = "tags.auto.off"
HIDE_SETTING = "tags.auto.hide"
DEFAULT_COLOR = "#737373"
#: The past-items job does at most this many items a run (a run a minute).
BATCH = 300

_PHOTO_EXT = frozenset({".jpg", ".jpeg", ".heic", ".heif", ".png", ".webp", ".tif", ".tiff", ".dng", ".avif"})
_VIDEO_EXT = frozenset({".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".3gp", ".wmv", ".mpg", ".mpeg"})
_DOC_EXT = frozenset(
    {".pdf", ".doc", ".docx", ".odt", ".rtf", ".txt", ".md", ".xls", ".xlsx", ".ods", ".csv", ".ppt", ".pptx", ".odp", ".pages", ".numbers", ".key", ".epub"}
)


def mail_keyword(key: str) -> str:
    """The mail keyword an automatic tag is stored as on mail (``$aird-newsletter``)."""
    return f"$aird-{key}"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _ensure(conn: sqlite3.Connection) -> None:
    from aird.db.user_tags import ensure_tag_tables

    ensure_tag_tables(conn)


def _norm(kind: str, resource_key: Any) -> str:
    if kind == "file":
        from aird.db.user_tags import normalize_rel_path

        return normalize_rel_path(str(resource_key or ""))
    return str(resource_key or "").strip()[:512]


def _quietly(name: str, work: Any, default: Any = False) -> Any:
    """Run *work* on behalf of other code: log and swallow every failure."""
    try:
        return work()
    except Exception:
        logger.warning("tags.auto: %s failed", name, exc_info=True)
        return default


def _commit_if(conn: sqlite3.Connection, started: bool) -> None:
    """Commit only work this module started (never a caller's open transaction)."""
    if not started:
        conn.commit()


# --------------------------------------------------------------------------- switches


_admin_cache: dict[str, tuple[float, frozenset[str]]] = {}
#: How long the admin's switch is remembered (other workers see a change this late at most).
ADMIN_TTL_S = 5.0


def _db_path(conn: sqlite3.Connection) -> str:
    try:
        row = conn.execute("PRAGMA database_list").fetchone()
    except sqlite3.Error:
        return ""
    return str(row[2] or "") if row else ""


def admin_off(conn: sqlite3.Connection) -> set[str]:
    """Keys the admin turned off for everyone (remembered a few seconds)."""
    path = _db_path(conn)
    hit = _admin_cache.get(path)
    if path and hit and hit[0] > time.monotonic():
        return set(hit[1])
    try:
        from aird.db.config import load_json_server_config

        keys = load_json_server_config(conn, ADMIN_KEY).get("keys") or []
    except Exception:
        return set()
    found = frozenset(str(key) for key in keys if str(key) in RULES)
    if path:
        _admin_cache[path] = (time.monotonic() + ADMIN_TTL_S, found)
    return set(found)


def user_off(conn: sqlite3.Connection, username: str) -> set[str]:
    try:
        rows = conn.execute("SELECT key FROM user_tag_auto_settings WHERE username = ? AND off = 1", (username,)).fetchall()
    except sqlite3.OperationalError:
        return set()
    return {str(row[0]) for row in rows}


def active(conn: sqlite3.Connection, username: str, key: str) -> bool:
    """Whether *key* is on for *username* (neither they nor the admin turned it off)."""
    return key in RULES and key not in admin_off(conn) and key not in user_off(conn, username)


def hidden(conn: sqlite3.Connection, username: str) -> bool:
    """"Hide automatic tags": kept out of sight on items (they still work in search and Tags)."""
    try:
        from aird.next.core.settings import get_setting

        item = get_setting(conn, username, HIDE_SETTING)
    except sqlite3.Error:
        return False
    return bool(item and item.get("value") is True)


def system_tag_id(conn: sqlite3.Connection, username: str, key: str, *, create: bool = True) -> int | None:
    """The person's tag row for *key* (made with access ``none`` when first needed)."""
    from aird.db.user_tags import SYSTEM_MARK, _utcnow_iso

    try:
        row = conn.execute("SELECT id FROM user_tags WHERE owner_username = ? AND system_key = ?", (username, key)).fetchone()
    except sqlite3.OperationalError:
        if not create:
            return None
        _ensure(conn)
        row = None
    if row is not None:
        return int(row[0])
    if not create or key not in RULES or not username:
        return None
    for attempt in range(5):
        name = SYSTEM_MARK + key + (f" {attempt + 1}" if attempt else "")
        try:
            cur = conn.execute(
                "INSERT INTO user_tags (owner_username, name, access, color, created_at, system_key) VALUES (?, ?, 'none', ?, ?, ?)",
                (username, name, DEFAULT_COLOR, _utcnow_iso(), key),
            )
            return int(cur.lastrowid)
        except sqlite3.IntegrityError:
            row = conn.execute("SELECT id FROM user_tags WHERE owner_username = ? AND system_key = ?", (username, key)).fetchone()
            if row is not None:
                return int(row[0])
    return None


def _system_ids(conn: sqlite3.Connection, username: str) -> dict[str, int]:
    try:
        rows = conn.execute("SELECT system_key, id FROM user_tags WHERE owner_username = ? AND system_key IS NOT NULL", (username,)).fetchall()
    except sqlite3.OperationalError:
        return {}
    return {str(row[0]): int(row[1]) for row in rows if str(row[0]) in RULES}


def _removed(conn: sqlite3.Connection, username: str, key: str, kind: str, resource_key: str) -> bool:
    try:
        return (
            conn.execute(
                "SELECT 1 FROM user_tag_auto_removed WHERE username = ? AND key = ? AND kind = ? AND resource_key = ?",
                (username, key, kind, resource_key),
            ).fetchone()
            is not None
        )
    except sqlite3.OperationalError:
        return False


def _restore_links(conn: sqlite3.Connection, username: str, key: str) -> None:
    """Show again everything the rule says, less what was taken off by hand."""
    tag_id = system_tag_id(conn, username, key, create=False)
    if tag_id is None:
        return
    conn.execute(
        f"""INSERT OR IGNORE INTO user_tag_links (tag_id, kind, resource_key)
            SELECT a.tag_id, a.kind, a.resource_key FROM user_tag_auto a
            WHERE a.tag_id = ? AND a.kind IN ({",".join("?" * len(LINKABLE))})
              AND NOT EXISTS (SELECT 1 FROM user_tag_auto_removed r
                              WHERE r.username = ? AND r.key = ? AND r.kind = a.kind AND r.resource_key = a.resource_key)""",
        (tag_id, *sorted(LINKABLE), username, key),
    )


def _drop_links(conn: sqlite3.Connection, tag_id: int) -> None:
    conn.execute("DELETE FROM user_tag_links WHERE tag_id = ?", (tag_id,))


def set_off(conn: sqlite3.Connection, username: str, key: str, off: bool) -> dict[str, Any]:
    """Turn one automatic tag off (it comes off everything and no new ones show) or on again (past items too)."""
    if key not in RULES:
        raise KeyError(key)
    _ensure(conn)
    with conn:
        conn.execute(
            "INSERT INTO user_tag_auto_settings (username, key, off) VALUES (?, ?, ?) "
            "ON CONFLICT(username, key) DO UPDATE SET off = excluded.off",
            (username, key, 1 if off else 0),
        )
        tag_id = system_tag_id(conn, username, key, create=False)
        if tag_id is not None:
            if off:
                _drop_links(conn, tag_id)
            elif key not in admin_off(conn):
                _restore_links(conn, username, key)
    return rule_view(conn, username, key)


def set_admin_off(conn: sqlite3.Connection, keys: Iterable[str]) -> set[str]:
    """The admin's off switch, for everyone. Turning a key off takes it off everything; on puts it back."""
    from aird.db.config import save_json_server_config

    wanted = {str(key) for key in keys}
    unknown = wanted - set(RULES)
    if unknown:
        raise KeyError(sorted(unknown)[0])
    _ensure(conn)
    _admin_cache.clear()
    before = admin_off(conn)
    save_json_server_config(conn, ADMIN_KEY, {"keys": sorted(wanted)})
    _admin_cache.clear()
    with conn:
        for key in wanted - before:
            conn.execute("DELETE FROM user_tag_links WHERE tag_id IN (SELECT id FROM user_tags WHERE system_key = ?)", (key,))
        for key in before - wanted:
            for (owner,) in conn.execute("SELECT owner_username FROM user_tags WHERE system_key = ?", (key,)).fetchall():
                if key not in user_off(conn, str(owner)):
                    _restore_links(conn, str(owner), key)
    return admin_off(conn)


# --------------------------------------------------------------------------- what other code calls


def _clean_origin(origin: Any) -> str | None:
    if not isinstance(origin, dict) or not origin:
        return None
    from aird.next.tags.e2ee import is_sealed

    keep: dict[str, Any] = {}
    for name in ("kind", "id", "accountId", "title", "url", "messageId", "at", "name"):
        value = origin.get(name)
        if is_sealed(value):
            # Metadata only: an end-to-end place's sealed title stays out (cut, it couldn't be opened anyway).
            continue
        if isinstance(value, (str, int, float)) and not isinstance(value, bool):
            keep[name] = value if not isinstance(value, str) else value[:300]
    url = keep.get("url")
    if isinstance(url, str) and not (url.startswith("/") and not url.startswith("//")):
        keep.pop("url")
    return json.dumps(keep) if keep else None


def _apply(conn: sqlite3.Connection, username: str, key: str, kind: str, resource_key: str, origin: Any) -> bool:
    rule = RULES.get(key)
    name = str(username or "").strip()
    if rule is None or rule.computed or kind not in rule.kinds or not name:
        return False
    item = _norm(kind, resource_key)
    if not item or key in admin_off(conn):
        return False
    started = conn.in_transaction
    tag_id = system_tag_id(conn, name, key)
    if tag_id is None:
        return False
    stored = _clean_origin(origin)
    conn.execute(
        """INSERT INTO user_tag_auto (tag_id, kind, resource_key, origin_json, at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(tag_id, kind, resource_key) DO UPDATE SET origin_json = COALESCE(user_tag_auto.origin_json, excluded.origin_json)""",
        (tag_id, kind, item, stored, _now_ms()),
    )
    if kind in LINKABLE and key not in user_off(conn, name) and not _removed(conn, name, key, kind, item):
        conn.execute("INSERT OR IGNORE INTO user_tag_links (tag_id, kind, resource_key) VALUES (?, ?, ?)", (tag_id, kind, item))
    _commit_if(conn, started)
    return True


def apply(conn: sqlite3.Connection, username: str, key: str, kind: str, resource_key: str, origin: dict | None = None) -> bool:
    """The rule *key* now holds for *username*'s item. Never raises; returns whether it was recorded.

    *origin* is an EntityRef-like dict (``{"kind": "chat.conversation", "id":
    …, "title": "Family"}``) shown as "From chat Family". The first origin is
    kept. Switched off by the person: recorded but not shown (switching on
    shows it). Switched off by the admin: nothing. Taken off by hand: stays off.
    """
    return bool(_quietly("apply", lambda: _apply(conn, username, key, kind, resource_key, origin)))


def _remove(conn: sqlite3.Connection, username: str, key: str, kind: str, resource_key: str) -> bool:
    rule = RULES.get(key)
    if rule is None or rule.history or rule.computed:
        return False
    item = _norm(kind, resource_key)
    tag_id = system_tag_id(conn, username, key, create=False)
    if tag_id is None or not item:
        return False
    started = conn.in_transaction
    cur = conn.execute("DELETE FROM user_tag_auto WHERE tag_id = ? AND kind = ? AND resource_key = ?", (tag_id, kind, item))
    conn.execute("DELETE FROM user_tag_links WHERE tag_id = ? AND kind = ? AND resource_key = ?", (tag_id, kind, item))
    _commit_if(conn, started)
    return cur.rowcount > 0


def remove(conn: sqlite3.Connection, username: str, key: str, kind: str, resource_key: str) -> bool:
    """A state rule stopped holding (a share stopped, a line got done). History tags stay. Never raises."""
    return bool(_quietly("remove", lambda: _remove(conn, username, key, kind, resource_key)))


def _under(kind: str, key: str) -> tuple[str, tuple[str, ...]]:
    """SQL and arguments matching *key* (and, for a file, everything under it as a folder)."""
    if kind == "file":
        return "(resource_key = ? OR substr(resource_key, 1, ?) = ?)", (key, len(key) + 1, key + "/")
    return "resource_key = ?", (key,)


def _moved(conn: sqlite3.Connection, username: str, kind: str, old_key: str, new_key: str) -> bool:
    old, new = _norm(kind, old_key), _norm(kind, new_key)
    if not old or not new or old == new or kind not in KINDS:
        return False
    started = conn.in_transaction
    where, args = _under(kind, old)

    def rename(value: str) -> str:
        return new + value[len(old) :] if kind == "file" else new

    own = "SELECT id FROM user_tags WHERE owner_username = ?"
    # Every tag of the person on it follows: their own tags and the automatic ones.
    for table, cols in (("user_tag_links", "tag_id, kind"), ("user_tag_auto", "tag_id, kind, origin_json, at")):
        try:
            rows = conn.execute(f"SELECT {cols}, resource_key FROM {table} WHERE kind = ? AND {where} AND tag_id IN ({own})", (kind, *args, username)).fetchall()  # noqa: S608
        except sqlite3.OperationalError:
            continue
        for row in rows:
            moved_to = rename(str(row[-1]))
            if table == "user_tag_links":
                conn.execute("INSERT OR IGNORE INTO user_tag_links (tag_id, kind, resource_key) VALUES (?, ?, ?)", (row[0], kind, moved_to))
            else:
                conn.execute(
                    "INSERT OR IGNORE INTO user_tag_auto (tag_id, kind, resource_key, origin_json, at) VALUES (?, ?, ?, ?, ?)",
                    (row[0], kind, moved_to, row[2], row[3]),
                )
            conn.execute(f"DELETE FROM {table} WHERE tag_id = ? AND kind = ? AND resource_key = ?", (row[0], kind, row[-1]))  # noqa: S608
    try:
        for key, value in conn.execute(
            f"SELECT key, resource_key FROM user_tag_auto_removed WHERE username = ? AND kind = ? AND {where}", (username, kind, *args)
        ).fetchall():
            conn.execute(
                "INSERT OR IGNORE INTO user_tag_auto_removed (username, key, kind, resource_key, at) VALUES (?, ?, ?, ?, ?)",
                (username, key, kind, rename(str(value)), _now_ms()),
            )
            conn.execute(
                "DELETE FROM user_tag_auto_removed WHERE username = ? AND key = ? AND kind = ? AND resource_key = ?", (username, key, kind, value)
            )
    except sqlite3.OperationalError:
        pass
    _commit_if(conn, started)
    return True


def moved(conn: sqlite3.Connection, username: str, kind: str, old_key: str, new_key: str) -> bool:
    """*username*'s item was renamed or moved in Aird (a folder: everything in it): its tags follow. Never raises."""
    return bool(_quietly("moved", lambda: _moved(conn, username, kind, old_key, new_key)))


def _deleted(conn: sqlite3.Connection, username: str, kind: str, resource_key: str) -> bool:
    item = _norm(kind, resource_key)
    if not item or kind not in KINDS:
        return False
    started = conn.in_transaction
    where, args = _under(kind, item)
    own = "SELECT id FROM user_tags WHERE owner_username = ?"
    for table in ("user_tag_links", "user_tag_auto"):
        try:
            conn.execute(f"DELETE FROM {table} WHERE kind = ? AND {where} AND tag_id IN ({own})", (kind, *args, username))  # noqa: S608
        except sqlite3.OperationalError:
            pass
    try:
        conn.execute(f"DELETE FROM user_tag_auto_removed WHERE username = ? AND kind = ? AND {where}", (username, kind, *args))  # noqa: S608
    except sqlite3.OperationalError:
        pass
    _commit_if(conn, started)
    return True


def deleted(conn: sqlite3.Connection, username: str, kind: str, resource_key: str) -> bool:
    """*username*'s item is gone (a folder: everything in it): it loses its tags. Never raises."""
    return bool(_quietly("deleted", lambda: _deleted(conn, username, kind, resource_key)))


def _copied(conn: sqlite3.Connection, username: str, src: str, dst: str) -> bool:
    old, new = _norm("file", src), _norm("file", dst)
    if not old or not new or old == new:
        return False
    ids = _system_ids(conn, username)
    where, args = _under("file", old)
    for key in TYPE_KEYS:
        tag_id = ids.get(key)
        if tag_id is None:
            continue
        for (value,) in conn.execute(
            f"SELECT resource_key FROM user_tag_auto WHERE tag_id = ? AND kind = 'file' AND {where}", (tag_id, *args)  # noqa: S608
        ).fetchall():
            _apply(conn, username, key, "file", new + str(value)[len(old) :], None)
    return True


def copied(conn: sqlite3.Connection, username: str, src: str, dst: str) -> bool:
    """A file (or folder) was copied in Files: the copy gets only what it is (photo, document, …), not history tags. Never raises."""
    return bool(_quietly("copied", lambda: _copied(conn, username, src, dst)))


# --------------------------------------------------------------------------- what a file is


def _camera(path: str) -> bool | None:
    """Whether a picture carries camera details (EXIF make, model or time taken); None when unreadable."""
    try:
        from PIL import Image

        with Image.open(path) as picture:
            exif = picture.getexif()
            if not exif:
                return False
            if exif.get(0x010F) or exif.get(0x0110):
                return True
            try:
                sub = exif.get_ifd(0x8769)
            except Exception:
                sub = {}
            return bool(sub.get(0x9003) or sub.get(0x829A))
    except Exception:
        return None


def file_kinds(name: str, abs_path: str | None = None, size: int | None = None) -> set[str]:
    """The type keys (photo, screenshot, video, document, voice-note, large) a file has."""
    from aird.plugins.chat.files import is_voice_filename

    base = os.path.basename(name or "")
    ext = os.path.splitext(base)[1].lower()
    out: set[str] = set()
    if is_voice_filename(base):
        out.add("voice-note")
    elif ext in _VIDEO_EXT:
        out.add("video")
    elif ext in _DOC_EXT:
        out.add("document")
    elif ext in _PHOTO_EXT:
        camera = _camera(abs_path) if abs_path else None
        lower = base.lower()
        if camera:
            out.add("photo")
        elif "screenshot" in lower or "screen shot" in lower or "screen_shot" in lower or (camera is False and ext == ".png"):
            # A screenshot carries no camera details; other pictures without them aren't guessed.
            out.add("screenshot")
    if size is None and abs_path:
        try:
            size = os.path.getsize(abs_path)
        except OSError:
            size = None
    if size is not None and size > LARGE_BYTES:
        out.add("large")
    return out


def _file_changed(conn: sqlite3.Connection, username: str, rel_path: str, abs_path: str | None) -> bool:
    rel = _norm("file", rel_path)
    if not rel:
        return False
    if abs_path is None:
        from aird.core.security import join_path

        abs_path = join_path(_files_root(username), rel)
    if not os.path.isfile(abs_path):
        return False
    found = file_kinds(rel, abs_path)
    for key in ("photo", "screenshot", "video", "document", "large", "voice-note"):
        if key in found:
            _apply(conn, username, key, "file", rel, None)
        elif key != "voice-note":
            _remove(conn, username, key, "file", rel)
    return True


def file_changed(conn: sqlite3.Connection, username: str, rel_path: str, abs_path: str | None = None) -> bool:
    """A file was added or rewritten in *username*'s Files: tag what it is and whether it is large. Never raises."""
    return bool(_quietly("file_changed", lambda: _file_changed(conn, username, rel_path, abs_path)))


def _files_root(username: str) -> str:
    from aird.core.bulk.paths import user_root_for_username

    return os.path.abspath(user_root_for_username(username))


# --------------------------------------------------------------------------- by hand


def remove_by_hand(conn: sqlite3.Connection, username: str, key: str, kind: str, resource_key: str) -> bool:
    """Taken off one item by hand: it stays off that item (the item's menu offers to put it back)."""
    if key not in RULES:
        return False
    item = _norm(kind, resource_key)
    if not item:
        return False
    _ensure(conn)
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO user_tag_auto_removed (username, key, kind, resource_key, at) VALUES (?, ?, ?, ?, ?)",
            (username, key, kind, item, _now_ms()),
        )
        tag_id = system_tag_id(conn, username, key, create=False)
        if tag_id is not None:
            conn.execute("DELETE FROM user_tag_links WHERE tag_id = ? AND kind = ? AND resource_key = ?", (tag_id, kind, item))
    return True


def put_back(conn: sqlite3.Connection, username: str, key: str, kind: str, resource_key: str) -> bool:
    """"Put the automatic tag back" on an item it was taken off by hand. Only where the rule holds."""
    if key not in RULES:
        return False
    item = _norm(kind, resource_key)
    if not item:
        return False
    _ensure(conn)
    with conn:
        conn.execute(
            "DELETE FROM user_tag_auto_removed WHERE username = ? AND key = ? AND kind = ? AND resource_key = ?", (username, key, kind, item)
        )
        if RULES[key].computed:
            return item in _computed(conn, username, key).get(kind, set())
        tag_id = system_tag_id(conn, username, key, create=False)
        if tag_id is None:
            return False
        holds = conn.execute("SELECT 1 FROM user_tag_auto WHERE tag_id = ? AND kind = ? AND resource_key = ?", (tag_id, kind, item)).fetchone()
        if holds is None:
            return False
        if kind in LINKABLE and active(conn, username, key):
            conn.execute("INSERT OR IGNORE INTO user_tag_links (tag_id, kind, resource_key) VALUES (?, ?, ?)", (tag_id, kind, item))
    return True


def removed_on(conn: sqlite3.Connection, username: str, kind: str, resource_key: str) -> list[str]:
    """Automatic tags taken off this item by hand (for its "Put the automatic tag back")."""
    try:
        rows = conn.execute(
            "SELECT key FROM user_tag_auto_removed WHERE username = ? AND kind = ? AND resource_key = ? ORDER BY key",
            (username, kind, _norm(kind, resource_key)),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    return [str(row[0]) for row in rows if str(row[0]) in RULES]


# --------------------------------------------------------------------------- state tags, worked out when read


def _json_list(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(item) for item in raw]
    try:
        value = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    return [str(item) for item in value] if isinstance(value, list) else []


def _shared_files(conn: sqlite3.Connection, username: str) -> set[str]:
    out: set[str] = set()
    try:
        from aird.core.share_root import creator_folder_username_from_share_field
        from aird.db.shares import get_all_shares

        for share in get_all_shares(conn).values():
            if creator_folder_username_from_share_field(share.get("created_by")) != username:
                continue
            if str(share.get("share_type") or "static") == "tag":
                continue
            out |= {_norm("file", path) for path in share.get("paths") or [] if _norm("file", path)}
    except Exception:
        logger.debug("tags.auto: shares unreadable", exc_info=True)
    # Files on one of your tags that has people or groups.
    try:
        rows = conn.execute(
            """SELECT l.resource_key FROM user_tag_links l JOIN user_tags ut ON ut.id = l.tag_id
               WHERE ut.owner_username = ? AND l.kind = 'file' AND ut.system_key IS NULL AND ut.access != 'none'""",
            (username,),
        ).fetchall()
        out |= {_norm("file", row[0]) for row in rows if row[0]}
    except sqlite3.OperationalError:
        pass
    return out


def _shared_with_me_files(conn: sqlite3.Connection, username: str) -> set[str]:
    out: set[str] = set()
    try:
        from aird.db.user_tags import list_granted_files

        out |= {str(entry["browse_path"]) for entry in list_granted_files(conn, username)}
    except Exception:
        logger.debug("tags.auto: tag grants unreadable", exc_info=True)
    try:
        from aird.core.share_root import creator_folder_username_from_share_field
        from aird.db.shares import get_all_shares

        for share in get_all_shares(conn).values():
            owner = creator_folder_username_from_share_field(share.get("created_by"))
            people = set(_json_list(share.get("allowed_users"))) | set(_json_list(share.get("modify_users")))
            if owner and owner != username and username in people:
                out |= {f"@{owner}/{_norm('file', path)}" for path in share.get("paths") or [] if _norm("file", path)}
    except Exception:
        logger.debug("tags.auto: shares unreadable", exc_info=True)
    return out


_COLLAB = {"list": ("collab_lists", "list_participants", "list_id"), "poll": ("polls", "poll_participants", "poll_id")}


def _shared_collab(conn: sqlite3.Connection, username: str, kind: str, *, mine: bool) -> set[str]:
    """Your lists/polls others can open (*mine*), or others' you can open because you were let in (not merely public)."""
    table, part, col = _COLLAB[kind]
    out: set[str] = set()
    try:
        if mine:
            rows = conn.execute(
                f"""SELECT p.id FROM {table} p WHERE p.organizer = ? AND (
                      lower(coalesce(p.visibility, '')) != 'private'
                      OR EXISTS (SELECT 1 FROM {part} x WHERE x.{col} = p.id AND x.username != p.organizer))""",  # noqa: S608
                (username,),
            ).fetchall()
            out |= {str(row[0]) for row in rows}
            for (item_id,) in conn.execute(
                """SELECT l.resource_key FROM user_tag_links l JOIN user_tags ut ON ut.id = l.tag_id
                   WHERE ut.owner_username = ? AND l.kind = ? AND ut.system_key IS NULL AND ut.access != 'none'""",
                (username, kind),
            ).fetchall():
                out.add(str(item_id))
            for sql in (
                "SELECT c.item_id FROM collab_chat_access c WHERE c.kind = ?",
                "SELECT g.item_id FROM collab_people_groups g WHERE g.kind = ?",
            ):
                try:
                    ids = {str(row[0]) for row in conn.execute(sql, (kind,)).fetchall()}
                except sqlite3.OperationalError:
                    continue
                if ids:
                    owned = conn.execute(f"SELECT id FROM {table} WHERE organizer = ?", (username,)).fetchall()  # noqa: S608
                    out |= ids & {str(row[0]) for row in owned}
            return out
        rows = conn.execute(
            f"SELECT x.{col} FROM {part} x JOIN {table} p ON p.id = x.{col} WHERE x.username = ? AND p.organizer != ?",  # noqa: S608
            (username, username),
        ).fetchall()
        out |= {str(row[0]) for row in rows}
        from aird.next.tags.groups import people_item_ids, tag_ids_for

        tags = sorted(tag_ids_for(conn, username))
        if tags:
            for start in range(0, len(tags), 400):
                chunk = tags[start : start + 400]
                out |= {
                    str(row[0])
                    for row in conn.execute(
                        f"SELECT resource_key FROM user_tag_links WHERE kind = ? AND tag_id IN ({','.join('?' * len(chunk))})", (kind, *chunk)
                    ).fetchall()
                }
        out |= people_item_ids(conn, kind, username)
        try:
            from aird.plugins.collab import chat_access

            out |= chat_access.live_item_ids(conn, kind, username)
        except Exception:
            pass
        if out:
            ids = sorted(out)
            owned: set[str] = set()
            for start in range(0, len(ids), 400):
                chunk = ids[start : start + 400]
                owned |= {
                    str(row[0])
                    for row in conn.execute(f"SELECT id FROM {table} WHERE organizer = ? AND id IN ({','.join('?' * len(chunk))})", (username, *chunk)).fetchall()  # noqa: S608
                }
            out -= owned
    except sqlite3.OperationalError:
        return out
    return out


def _lines(conn: sqlite3.Connection, username: str) -> list[sqlite3.Row | tuple]:
    """Open lines that are *username*'s: in lists they own, or ones they're on."""
    try:
        return conn.execute(
            """SELECT i.id, i.due_at, i.done FROM list_items i JOIN collab_lists l ON l.id = i.list_id
               WHERE (l.organizer = ? OR EXISTS (SELECT 1 FROM list_item_members m WHERE m.item_id = i.id AND m.username = ?))""",
            (username, username),
        ).fetchall()
    except sqlite3.OperationalError:
        return []


def _due(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        when = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=timezone.utc)


def _computed(conn: sqlite3.Connection, username: str, key: str, now: datetime | None = None) -> dict[str, set[str]]:
    """{kind: keys} a state tag is on right now."""
    if key == "shared":
        return {"file": _shared_files(conn, username), "list": _shared_collab(conn, username, "list", mine=True), "poll": _shared_collab(conn, username, "poll", mine=True)}
    if key == "shared-with-me":
        return {
            "file": _shared_with_me_files(conn, username),
            "list": _shared_collab(conn, username, "list", mine=False),
            "poll": _shared_collab(conn, username, "poll", mine=False),
        }
    if key == "assigned-to-me":
        # Tasks with assignees count their assignees (docs/planner-api.md §3); lines without any count
        # their line people, as before assignees existed.
        try:
            assigned = {
                str(row[0])
                for row in conn.execute(
                    "SELECT a.item_id FROM list_item_assignees a JOIN list_items i ON i.id = a.item_id "
                    "WHERE a.username = ? COLLATE NOCASE AND i.done = 0",
                    (username,),
                ).fetchall()
            }
        except sqlite3.OperationalError:
            assigned = set()
        try:
            rows = conn.execute(
                "SELECT m.item_id FROM list_item_members m JOIN list_items i ON i.id = m.item_id WHERE m.username = ? AND i.done = 0", (username,)
            ).fetchall()
        except sqlite3.OperationalError:
            rows = []
        from aird.next.tags.groups import people_item_ids

        lines = {str(row[0]) for row in rows} | people_item_ids(conn, "line", username)
        if lines:
            ids = sorted(lines)
            for start in range(0, len(ids), 400):
                chunk = ids[start : start + 400]
                try:
                    lines -= {
                        str(r[0])
                        for r in conn.execute(f"SELECT DISTINCT item_id FROM list_item_assignees WHERE item_id IN ({','.join('?' * len(chunk))})", chunk).fetchall()  # noqa: S608
                    }
                except sqlite3.OperationalError:
                    break
        lines |= assigned
        if lines:
            done = set()
            ids = sorted(lines)
            for start in range(0, len(ids), 400):
                chunk = ids[start : start + 400]
                done |= {str(r[0]) for r in conn.execute(f"SELECT id FROM list_items WHERE done != 0 AND id IN ({','.join('?' * len(chunk))})", chunk).fetchall()}
            lines -= done
        return {"line": lines}
    if key in ("overdue", "due-this-week"):
        moment = now or datetime.now(timezone.utc)
        week = moment + timedelta(days=7)
        out: set[str] = set()
        for row in _lines(conn, username):
            due = _due(row[1])
            if due is None or row[2]:
                continue
            if key == "overdue" and due < moment:
                out.add(str(row[0]))
            elif key == "due-this-week" and moment <= due <= week:
                out.add(str(row[0]))
        return {"line": out}
    return {}


def state_tags_for(conn: sqlite3.Connection, username: str, kind: str, keys: Iterable[str]) -> dict[str, list[str]]:
    """Automatic tags (stored and worked out) on each of *keys*: ``{resource_key: [rule key…]}``, for a section's items.

    Leaves out tags switched off or taken off by hand. Callers showing items
    should skip them when :func:`hidden` says so.
    """
    wanted = {_norm(kind, key): str(key) for key in keys if _norm(kind, key)}
    out: dict[str, list[str]] = {original: [] for original in wanted.values()}
    if not wanted:
        return out
    off = admin_off(conn) | user_off(conn, username)
    removed = _removed_keys(conn, username, kind)
    ids = {tag_id: key for key, tag_id in _system_ids(conn, username).items()}
    if ids:
        items = sorted(wanted)
        for start in range(0, len(items), 400):
            chunk = items[start : start + 400]
            for tag_id, value in conn.execute(
                f"SELECT tag_id, resource_key FROM user_tag_auto WHERE kind = ? AND resource_key IN ({','.join('?' * len(chunk))})",
                (kind, *chunk),
            ).fetchall():
                key = ids.get(int(tag_id))
                if key and key not in off and (key, str(value)) not in removed:
                    out[wanted[str(value)]].append(key)
    for key in sorted(COMPUTED - off):
        if kind not in RULES[key].kinds:
            continue
        holds = _computed(conn, username, key).get(kind, set())
        for value, original in wanted.items():
            if value in holds and (key, value) not in removed:
                out[original].append(key)
    return {key: sorted(set(found)) for key, found in out.items()}


def _removed_keys(conn: sqlite3.Connection, username: str, kind: str) -> set[tuple[str, str]]:
    try:
        rows = conn.execute("SELECT key, resource_key FROM user_tag_auto_removed WHERE username = ? AND kind = ?", (username, kind)).fetchall()
    except sqlite3.OperationalError:
        return set()
    return {(str(row[0]), str(row[1])) for row in rows}


# --------------------------------------------------------------------------- reading


def matches(conn: sqlite3.Connection, username: str, key: str) -> dict[str, list[dict[str, Any]]]:
    """What automatic tag *key* is on for *username* now: ``{kind: [{key, origin, at}]}`` (for Tags and ``tag:`` search)."""
    rule = RULES.get(key)
    if rule is None or key in admin_off(conn) or key in user_off(conn, username):
        return {}
    try:
        gone = {
            (str(row[0]), str(row[1]))
            for row in conn.execute("SELECT kind, resource_key FROM user_tag_auto_removed WHERE username = ? AND key = ?", (username, key)).fetchall()
        }
    except sqlite3.OperationalError:
        gone = set()
    out: dict[str, list[dict[str, Any]]] = {}
    if rule.computed:
        for kind, values in _computed(conn, username, key).items():
            out[kind] = [{"key": value, "origin": None, "at": None} for value in sorted(values) if (kind, value) not in gone]
        return out
    tag_id = system_tag_id(conn, username, key, create=False)
    if tag_id is None:
        return {}
    for kind, value, origin, at in conn.execute(
        "SELECT kind, resource_key, origin_json, at FROM user_tag_auto WHERE tag_id = ? ORDER BY at DESC, resource_key", (tag_id,)
    ).fetchall():
        if (str(kind), str(value)) in gone:
            continue
        try:
            parsed = json.loads(origin) if origin else None
        except (TypeError, ValueError):
            parsed = None
        out.setdefault(str(kind), []).append({"key": str(value), "origin": parsed, "at": int(at or 0) or None})
    return out


def count(conn: sqlite3.Connection, username: str, key: str) -> int:
    """How many items have it (as shown: less what's taken off by hand)."""
    rule = RULES.get(key)
    if rule is None:
        return 0
    if rule.computed:
        return sum(len(found) for found in matches(conn, username, key).values()) if active(conn, username, key) else 0
    tag_id = system_tag_id(conn, username, key, create=False)
    if tag_id is None:
        return 0
    try:
        row = conn.execute(
            """SELECT COUNT(*) FROM user_tag_auto a WHERE a.tag_id = ? AND NOT EXISTS (
                 SELECT 1 FROM user_tag_auto_removed r WHERE r.username = ? AND r.key = ? AND r.kind = a.kind AND r.resource_key = a.resource_key)""",
            (tag_id, username, key),
        ).fetchone()
    except sqlite3.OperationalError:
        return 0
    return int(row[0]) if row else 0


def rule_view(conn: sqlite3.Connection, username: str, key: str) -> dict[str, Any]:
    """One automatic tag for the settings page and the Tags rail."""
    from aird.next.tags import colors

    rule = RULES[key]
    tag_id = system_tag_id(conn, username, key, create=False)
    color = DEFAULT_COLOR
    if tag_id is not None:
        row = conn.execute("SELECT color FROM user_tags WHERE id = ?", (tag_id,)).fetchone()
        color = str(row[0]) if row and row[0] else DEFAULT_COLOR
    by_admin = key in admin_off(conn)
    mine_off = key in user_off(conn, username)
    on = not by_admin and not mine_off
    return {
        "key": key,
        "label": rule.label_key,
        "kinds": list(rule.kinds),
        "history": rule.history,
        "computed": rule.computed,
        "on": on,
        "adminOff": by_admin,
        "count": count(conn, username, key) if on else 0,
        "color": colors.token_of(color),
        "tagId": tag_id,
    }


def overview(conn: sqlite3.Connection, username: str) -> dict[str, Any]:
    """Every automatic tag with its meaning key, count and switch, and "Hide automatic tags".

    A worked-out tag that is on something gets its tag row here, so Tags can open it.
    """
    rules = []
    for key in RULES:
        view = rule_view(conn, username, key)
        if view["tagId"] is None and view["count"] and RULES[key].computed:
            view["tagId"] = tag_of_key(conn, username, key)
        rules.append(view)
    return {"rules": rules, "hidden": hidden(conn, username)}


def tag_of_key(conn: sqlite3.Connection, username: str, key: str) -> int | None:
    """The tag id to show *key* under (made if needed, so state tags can be opened in Tags)."""
    if key not in RULES:
        return None
    _ensure(conn)
    with conn:
        return system_tag_id(conn, username, key)


def key_of_tag(conn: sqlite3.Connection, tag_id: int) -> tuple[str, str] | None:
    """(owner, key) of an automatic tag row, or None for any other tag."""
    try:
        row = conn.execute("SELECT owner_username, system_key FROM user_tags WHERE id = ?", (int(tag_id),)).fetchone()
    except sqlite3.OperationalError:
        return None
    if row is None or not row[1] or str(row[1]) not in RULES:
        return None
    return str(row[0]), str(row[1])


# --------------------------------------------------------------------------- the past-items job


def _stage_state(conn: sqlite3.Connection, username: str, stage: str) -> tuple[str, bool]:
    row = conn.execute("SELECT cursor, done FROM user_tag_auto_jobs WHERE username = ? AND stage = ?", (username, stage)).fetchone()
    return (str(row[0] or ""), bool(row[1])) if row else ("", False)


def _save_stage(conn: sqlite3.Connection, username: str, stage: str, cursor: str, done: bool) -> None:
    conn.execute(
        """INSERT INTO user_tag_auto_jobs (username, stage, cursor, done, at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(username, stage) DO UPDATE SET cursor = excluded.cursor, done = excluded.done, at = excluded.at""",
        (username, stage, cursor, 1 if done else 0, _now_ms()),
    )
    conn.commit()


def _chat_stage(conn: sqlite3.Connection, username: str, cursor: str, budget: int) -> tuple[str, bool, int]:
    """Chat attachments from the chat records: what you sent from Files, and what you saved into Files."""
    from aird.plugins.chat.files import attachment_entries, is_voice_filename

    from aird.next.tags.groups import _chat_on

    try:
        from aird.plugins.chat.mailbox import mailbox_path_for
    except ImportError:
        return cursor, True, 0
    if not _chat_on() or not os.path.exists(mailbox_path_for(username)):
        return cursor, True, 0
    from aird.constants import CHAT_STORE_FOLDER
    from aird.plugins.chat.mailbox import mailbox

    after_at, _sep, after_id = cursor.partition("\n")
    with mailbox(username) as box:
        rows = box.conn.execute(
            """SELECT m.id, m.conversation_id, m.sender_username, m.metadata_json, m.created_at, c.title, c.kind
               FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
               WHERE m.metadata_json IS NOT NULL AND m.metadata_json != '' AND (m.created_at > ? OR (m.created_at = ? AND m.id > ?))
               ORDER BY m.created_at, m.id LIMIT ?""",
            (after_at, after_at, after_id, budget),
        ).fetchall()
    used = 0
    for message_id, conv, sender, raw, created, title, conv_kind in rows:
        used += 1
        cursor = f"{created}\n{message_id}"
        try:
            meta = json.loads(raw or "{}")
        except (TypeError, ValueError):
            continue
        origin = {"kind": "chat.conversation", "id": str(conv), "title": str(title or ("Group" if conv_kind == "group" else "")), "messageId": str(message_id), "url": f"/chat?c={quote(str(conv), safe='')}" + (f"&m={quote(str(message_id), safe='')}" if message_id else "")}
        for entry in attachment_entries(meta if isinstance(meta, dict) else {}):
            paths = []
            owner_rel = str(entry.get("owner_rel") or "")
            if str(entry.get("owner_username") or sender) == username and owner_rel and not owner_rel.startswith(f"{CHAT_STORE_FOLDER}/"):
                paths.append(owner_rel)
            if entry.get("saved_rel"):
                paths.append(str(entry["saved_rel"]))
            for path in paths:
                _apply(conn, username, "chat-attachment", "file", path, origin)
                if is_voice_filename(str(entry.get("original_name") or path)):
                    _apply(conn, username, "voice-note", "file", path, origin)
    return cursor, len(rows) < budget, used


def _walk(root: str, start: str, cursor: tuple[str, ...]) -> Iterable[tuple[tuple[str, ...], str]]:
    """Files under *start* (path parts, absolute path), in sorted order, after *cursor*; hidden folders skipped."""
    base = os.path.join(root, *start.split("/")) if start else root

    def walk(folder: str, parts: tuple[str, ...]) -> Iterable[tuple[tuple[str, ...], str]]:
        try:
            entries = sorted(os.scandir(folder), key=lambda entry: entry.name)
        except OSError:
            return
        for entry in entries:
            if entry.name.startswith("."):
                continue
            here = parts + (entry.name,)
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir():
                    # Skip folders wholly before the cursor.
                    if cursor and here < cursor[: len(here)]:
                        continue
                    yield from walk(entry.path, here)
                elif entry.is_file() and (not cursor or here > cursor):
                    yield here, entry.path
            except OSError:
                continue

    prefix = tuple(part for part in start.split("/") if part)
    yield from walk(base, prefix)


def _files_stage(conn: sqlite3.Connection, username: str, cursor: str, budget: int, *, folder: str = "") -> tuple[str, bool, int]:
    root = _files_root(username)
    if not os.path.isdir(os.path.join(root, *folder.split("/")) if folder else root):
        return cursor, True, 0
    after = tuple(part for part in cursor.split("/") if part)
    used = 0
    for parts, path in _walk(root, folder, after):
        rel = "/".join(parts)
        if folder:
            _apply(conn, username, "email-attachment", "file", rel, {"kind": "files.folder", "id": folder, "title": folder})
        else:
            for key in file_kinds(rel, path):
                _apply(conn, username, key, "file", rel, None)
        used += 1
        cursor = rel
        if used >= budget:
            return cursor, False, used
    return cursor, True, used


def backfill(conn: sqlite3.Connection, *, budget: int = BATCH) -> int:
    """Tag past items, a few hundred per call: chat attachments, files in "Mail attachments", file types and large files."""
    from aird.next.mail.files import DEFAULT_FOLDER

    _ensure(conn)
    off = admin_off(conn)
    stages = [
        ("chat", None if {"chat-attachment", "voice-note"} <= off else _chat_stage),
        ("mail", None if "email-attachment" in off else (lambda c, u, cur, b: _files_stage(c, u, cur, b, folder=DEFAULT_FOLDER))),
        ("files", None if set(TYPE_KEYS) <= off else _files_stage),
    ]
    try:
        users = [str(row[0]) for row in conn.execute("SELECT username FROM users WHERE COALESCE(active, 1) = 1 ORDER BY username").fetchall()]
    except sqlite3.Error:
        return 0
    done_rows = {(str(row[0]), str(row[1])) for row in conn.execute("SELECT username, stage FROM user_tag_auto_jobs WHERE done = 1").fetchall()}
    left = budget
    for username in users:
        for stage, work in stages:
            if left <= 0:
                return budget - left
            if (username, stage) in done_rows:
                continue
            if work is None:
                continue
            cursor, _done = _stage_state(conn, username, stage)
            try:
                cursor, finished, used = work(conn, username, cursor, left)
            except Exception:
                logger.warning("tags.auto: past %s items of %s failed; skipping", stage, username, exc_info=True)
                finished, used = True, 1
            conn.commit()
            _save_stage(conn, username, stage, cursor, finished)
            left -= max(used, 1)
    return budget - left


def run_backfill() -> None:
    """Job ``tags.auto.backfill``: :func:`backfill` on its own connection."""
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return
    try:
        backfill(conn)
    finally:
        conn.close()
