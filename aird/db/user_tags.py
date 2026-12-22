"""Per-user tags: groups for labeling and optional shared read/write access."""

from __future__ import annotations

import logging
import sqlite3
from datetime import datetime, timezone

from aird.utils.tag_display import next_auto_tag_color, normalize_tag_color

logger = logging.getLogger(__name__)


class MemberValidationError(ValueError):
    """A tag member list references a username that does not exist."""


ACCESS_NONE = "none"
ACCESS_READ = "read"
ACCESS_WRITE = "write"
ACCESS_VALUES = frozenset({ACCESS_NONE, ACCESS_READ, ACCESS_WRITE})

KIND_FILE = "file"
KIND_POLL = "poll"
KIND_LIST = "list"
KIND_LIST_GROUP = "list_group"
KIND_MEET = "meet"
LINK_KINDS = frozenset({KIND_FILE, KIND_POLL, KIND_LIST, KIND_LIST_GROUP, KIND_MEET})


#: Automatic tags (aird.next.tags.auto) are user_tags rows with a system_key; their
#: stored names start with this mark, so they never clash with a tag of your own.
SYSTEM_MARK = "✦"

#: Groups on tags and on list / poll / line people, exceptions, and automatic tags
#: (aird.next.tags.groups and aird.next.tags.auto). ``created_by`` is who added a
#: group: a chat group gives access only while that person is still in it.
#: ``title`` is the group's name when it was last seen, for after it's gone.
TAG_TABLES = """
CREATE TABLE IF NOT EXISTS user_tag_groups (
    tag_id INTEGER NOT NULL,
    group_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tag_id, group_id)
);
CREATE INDEX IF NOT EXISTS idx_user_tag_groups_group ON user_tag_groups (group_id);
CREATE TABLE IF NOT EXISTS user_tag_except (
    tag_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (tag_id, username)
);
CREATE INDEX IF NOT EXISTS idx_user_tag_except_user ON user_tag_except (username);
CREATE TABLE IF NOT EXISTS collab_people_groups (
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, item_id, group_id)
);
CREATE INDEX IF NOT EXISTS idx_collab_people_groups_group ON collab_people_groups (group_id);
CREATE TABLE IF NOT EXISTS collab_people_except (
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (kind, item_id, username)
);
CREATE TABLE IF NOT EXISTS tag_group_state (
    place_kind TEXT NOT NULL,
    place_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    members_json TEXT NOT NULL DEFAULT '[]',
    paused INTEGER NOT NULL DEFAULT 0,
    checked_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (place_kind, place_id, group_id)
);
CREATE TABLE IF NOT EXISTS user_tag_auto (
    tag_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    resource_key TEXT NOT NULL,
    origin_json TEXT,
    at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tag_id, kind, resource_key)
);
CREATE INDEX IF NOT EXISTS idx_user_tag_auto_item ON user_tag_auto (kind, resource_key);
CREATE TABLE IF NOT EXISTS user_tag_auto_settings (
    username TEXT NOT NULL,
    key TEXT NOT NULL,
    off INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (username, key)
);
CREATE TABLE IF NOT EXISTS user_tag_auto_removed (
    username TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    resource_key TEXT NOT NULL,
    at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (username, key, kind, resource_key)
);
CREATE TABLE IF NOT EXISTS user_tag_auto_jobs (
    username TEXT NOT NULL,
    stage TEXT NOT NULL,
    cursor TEXT NOT NULL DEFAULT '',
    done INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (username, stage)
);
"""


def ensure_tag_tables(conn: sqlite3.Connection) -> None:
    """Additive tag tables and columns (idempotent; needs ``user_tags`` to exist)."""
    for statement in TAG_TABLES.split(";"):
        if statement.strip():
            conn.execute(statement)
    try:
        cols = {str(row[1]) for row in conn.execute("PRAGMA table_info(user_tags)").fetchall()}
    except sqlite3.Error:
        cols = set()
    if cols and "system_key" not in cols:
        conn.execute("ALTER TABLE user_tags ADD COLUMN system_key TEXT")
    if cols:
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_user_tags_system ON user_tags (owner_username, system_key) "
            "WHERE system_key IS NOT NULL"
        )


def is_system_name(name: str | None) -> bool:
    return str(name or "").strip().startswith(SYSTEM_MARK)


def _is_system(conn: sqlite3.Connection, tag_id: int) -> bool:
    try:
        row = conn.execute("SELECT system_key FROM user_tags WHERE id = ?", (int(tag_id),)).fetchone()
    except sqlite3.Error:
        return False
    return bool(row and row[0])


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat() + "Z"


def normalize_access(raw: str | None) -> str:
    v = str(raw or "").strip().lower()
    return v if v in ACCESS_VALUES else ACCESS_NONE


def normalize_members(
    conn: sqlite3.Connection,
    owner_username: str,
    members: list[str] | None,
) -> list[str] | None:
    if members is None:
        return None
    from aird.db.users import get_user_by_username

    owner = (owner_username or "").strip()
    out: list[str] = []
    for raw in members:
        u = str(raw or "").strip()
        if not u or u == owner:
            continue
        if get_user_by_username(conn, u) is None:
            raise MemberValidationError(f"Unknown user: {u}")
        if u not in out:
            out.append(u)
    return out


def normalize_rel_path(rel: str) -> str:
    from aird.core.security import collapse_rel

    collapsed = collapse_rel(rel)
    return "" if collapsed is None else collapsed


def format_tag_display(name: str, owner_username: str, viewer: str | None) -> str:
    owner = (owner_username or "").strip()
    if not owner or not viewer or viewer == owner:
        return name
    return f"{name} ({owner})"


def _without_system(conn: sqlite3.Connection, sql: str, where: str, tail: str, args: tuple) -> list:
    """Run *sql* + *where* + ``AND <system_key IS NULL>`` + *tail*; databases without the column have no system tags."""
    try:
        return conn.execute(f"{sql} {where} AND system_key IS NULL {tail}", args).fetchall()
    except sqlite3.OperationalError:
        return conn.execute(f"{sql} {where} {tail}", args).fetchall()


def list_tags_for_owner(conn: sqlite3.Connection, owner_username: str, *, include_system: bool = False) -> list[dict]:
    """The owner's tags. Automatic tags (``system_key``) only with *include_system*."""
    if conn is None or not owner_username:
        return []
    sql = "SELECT id, owner_username, name, access, color, created_at FROM user_tags"
    try:
        if include_system:
            rows = conn.execute(sql + " WHERE owner_username = ? ORDER BY name", (owner_username,)).fetchall()
        else:
            rows = _without_system(conn, sql, "WHERE owner_username = ?", "ORDER BY name", (owner_username,))
    except sqlite3.Error:
        return []
    out = []
    for row in rows:
        out.append(_tag_row(conn, row))
    return out


def get_tag(conn: sqlite3.Connection, tag_id: int) -> dict | None:
    if conn is None or tag_id is None:
        return None
    try:
        row = conn.execute(
            "SELECT id, owner_username, name, access, color, created_at "
            "FROM user_tags WHERE id = ?",
            (int(tag_id),),
        ).fetchone()
    except sqlite3.Error:
        return None
    if not row:
        return None
    system_key = _system_key(conn, int(_row_get(row, "id", 0)))
    if system_key:
        # Automatic tags carry no people, and can be on thousands of files: no lists here.
        return {
            "id": int(_row_get(row, "id", 0)),
            "owner_username": _row_get(row, "owner_username", 1),
            "name": _row_get(row, "name", 2),
            "display_name": _row_get(row, "name", 2),
            "access": ACCESS_NONE,
            "color": _row_get(row, "color", 4),
            "created_at": _row_get(row, "created_at", 5),
            "members": [],
            "files": [],
            "system_key": system_key,
        }
    return _tag_row(conn, row)


def _system_key(conn: sqlite3.Connection, tag_id: int) -> str | None:
    try:
        row = conn.execute("SELECT system_key FROM user_tags WHERE id = ?", (int(tag_id),)).fetchone()
    except sqlite3.OperationalError:
        return None
    return str(row[0]) if row and row[0] else None


def create_tag(
    conn: sqlite3.Connection,
    *,
    owner_username: str,
    name: str,
    access: str = ACCESS_NONE,
    color: str | None = None,
    members: list[str] | None = None,
) -> dict | None:
    if conn is None or not owner_username or not name:
        return None
    tag_name = name.strip()
    if not tag_name or is_system_name(tag_name):
        # Names with the automatic-tag mark are kept for automatic tags.
        return None
    acc = normalize_access(access)
    hex_color = normalize_tag_color(color) if color else None
    if not hex_color:
        used = [
            r[0]
            for r in conn.execute(
                "SELECT color FROM user_tags WHERE owner_username = ?", (owner_username,)
            ).fetchall()
        ]
        hex_color = next_auto_tag_color(used, tag_name)
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO user_tags (owner_username, name, access, color, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (owner_username, tag_name, acc, hex_color, _utcnow_iso()),
            )
            tag_id = int(cur.lastrowid)
            try:
                cleaned = normalize_members(conn, owner_username, members) if members is not None else []
                _replace_members(conn, tag_id, cleaned or [])
                if cleaned:
                    conn.execute(
                        "UPDATE user_tags SET access = ? WHERE id = ?",
                        (ACCESS_WRITE, tag_id),
                    )
            except MemberValidationError:
                return None
        return get_tag(conn, tag_id)
    except sqlite3.IntegrityError:
        return None
    except sqlite3.Error as exc:
        logger.warning("create_tag failed: %s", exc)
        return None


def update_tag(
    conn: sqlite3.Connection,
    tag_id: int,
    *,
    owner_username: str,
    name: str | None = None,
    access: str | None = None,
    color: str | None = None,
    members: list[str] | None = None,
) -> dict | None:
    row = get_tag(conn, tag_id)
    if not row or row["owner_username"] != owner_username:
        return None
    if row.get("system_key") and (name is not None or access is not None or members):
        # An automatic tag can be recoloured, never renamed or shared.
        return None
    if row.get("system_key"):
        members = None
    updates: list[str] = []
    values: list = []
    if name is not None:
        n = name.strip()
        if not n or is_system_name(n):
            return None
        updates.append("name = ?")
        values.append(n)
    if access is not None:
        updates.append("access = ?")
        values.append(normalize_access(access))
    if color is not None:
        hex_color = normalize_tag_color(color)
        if not hex_color:
            return None
        updates.append("color = ?")
        values.append(hex_color)
    try:
        with conn:
            if updates:
                values.append(int(tag_id))
                conn.execute(
                    f"UPDATE user_tags SET {', '.join(updates)} WHERE id = ?",  # noqa: S608
                    values,
                )
            if members is not None:
                try:
                    cleaned = normalize_members(conn, owner_username, members)
                    _replace_members(conn, tag_id, cleaned or [])
                    shared = bool(cleaned) or _has_groups(conn, tag_id)
                    conn.execute(
                        "UPDATE user_tags SET access = ? WHERE id = ?",
                        (ACCESS_WRITE if shared else ACCESS_NONE, tag_id),
                    )
                except MemberValidationError:
                    return None
        return get_tag(conn, tag_id)
    except sqlite3.IntegrityError:
        return None
    except sqlite3.Error as exc:
        logger.warning("update_tag failed: %s", exc)
        return None


def delete_tag(conn: sqlite3.Connection, tag_id: int, *, owner_username: str) -> bool:
    row = get_tag(conn, tag_id)
    if not row or row["owner_username"] != owner_username or row.get("system_key"):
        # Automatic tags can't be deleted (turn them off in Profile instead).
        return False
    try:
        with conn:
            cur = conn.execute("DELETE FROM user_tags WHERE id = ?", (int(tag_id),))
            forget_tag_rows(conn, int(tag_id))
            return cur.rowcount > 0
    except sqlite3.Error:
        return False


def forget_tag_rows(conn: sqlite3.Connection, tag_id: int) -> None:
    """A deleted tag's groups and exceptions (not committed). Groups that held this tag show as deleted."""
    for table in ("user_tag_groups", "user_tag_except"):
        try:
            conn.execute(f"DELETE FROM {table} WHERE tag_id = ?", (int(tag_id),))  # noqa: S608 - fixed names
        except sqlite3.OperationalError:
            pass
    try:
        conn.execute("DELETE FROM tag_group_state WHERE place_kind = 'tag' AND place_id = ?", (str(int(tag_id)),))
    except sqlite3.OperationalError:
        pass


def _has_groups(conn: sqlite3.Connection, tag_id: int) -> bool:
    try:
        return conn.execute("SELECT 1 FROM user_tag_groups WHERE tag_id = ? LIMIT 1", (int(tag_id),)).fetchone() is not None
    except sqlite3.OperationalError:
        return False


def add_link(
    conn: sqlite3.Connection,
    tag_id: int,
    *,
    owner_username: str,
    kind: str,
    resource_key: str,
) -> bool:
    tag = get_tag(conn, tag_id)
    if not tag or tag["owner_username"] != owner_username:
        return False
    k = str(kind or "").strip().lower()
    if k not in LINK_KINDS:
        return False
    key = normalize_rel_path(resource_key) if k == KIND_FILE else str(resource_key or "").strip()
    if not key:
        return False
    if tag.get("system_key"):
        # Only "Put the automatic tag back" on something the rule tagged.
        from aird.next.tags import auto

        return auto.put_back(conn, owner_username, str(tag["system_key"]), k, key)
    try:
        with conn:
            conn.execute(
                "INSERT OR IGNORE INTO user_tag_links (tag_id, kind, resource_key) VALUES (?,?,?)",
                (int(tag_id), k, key),
            )
        return True
    except sqlite3.Error:
        return False


def remove_link(
    conn: sqlite3.Connection,
    tag_id: int,
    *,
    owner_username: str,
    kind: str,
    resource_key: str,
) -> bool:
    tag = get_tag(conn, tag_id)
    if not tag or tag["owner_username"] != owner_username:
        return False
    k = str(kind or "").strip().lower()
    key = normalize_rel_path(resource_key) if k == KIND_FILE else str(resource_key or "").strip()
    if tag.get("system_key"):
        # Taken off by hand: it stays off that item.
        from aird.next.tags import auto

        return auto.remove_by_hand(conn, owner_username, str(tag["system_key"]), k, key)
    try:
        with conn:
            cur = conn.execute(
                "DELETE FROM user_tag_links WHERE tag_id = ? AND kind = ? AND resource_key = ?",
                (int(tag_id), k, key),
            )
            return cur.rowcount > 0
    except sqlite3.Error:
        return False


def tags_for_file(
    conn: sqlite3.Connection,
    owner_username: str,
    rel_path: str,
    *,
    viewer: str | None = None,
) -> list[dict]:
    """Tags linked to a file path (exact or folder ancestor) for display."""
    return file_tag_matcher(conn, owner_username, viewer=viewer)(rel_path)


def file_tag_matcher(
    conn: sqlite3.Connection,
    owner_username: str,
    *,
    viewer: str | None = None,
):
    """tags_for_file for many paths (a folder listing): reads the owner's links once.

    Returns a function from a path to its tags (exact or folder ancestor), sorted
    by name.
    """
    if conn is None or not owner_username:
        return lambda _rel_path: []
    try:
        # Automatic tags are shown by their own sections (aird.next.tags.auto), not here.
        rows = _without_system(
            conn,
            """
            SELECT ut.id, ut.owner_username, ut.name, ut.access, ut.color, ut.created_at,
                   l.resource_key
            FROM user_tags ut
            JOIN user_tag_links l ON l.tag_id = ut.id
            """,
            "WHERE ut.owner_username = ? AND l.kind = 'file'",
            "",
            (owner_username,),
        )
    except sqlite3.Error:
        return lambda _rel_path: []
    # id, owner_username, name, access, color, created_at, resource_key
    links = [
        (normalize_rel_path(str(_row_get(row, "resource_key", 6) or "")), row) for row in rows
    ]
    links = [(pattern, row) for pattern, row in links if pattern]
    shown: dict[int, dict] = {}

    def tags(rel_path: str) -> list[dict]:
        rel = normalize_rel_path(rel_path)
        matched: dict[int, dict] = {}
        for pattern, row in links:
            if rel == pattern or (rel and rel.startswith(pattern + "/")):
                tid = int(_row_get(row, "id", 0))
                if tid not in matched:
                    if tid not in shown:
                        shown[tid] = _tag_row_from_cols(conn, row, viewer)
                    matched[tid] = shown[tid]
        return sorted(matched.values(), key=lambda t: t["name"])

    return tags


def tag_ids_for_file(conn: sqlite3.Connection, owner_username: str, rel_path: str) -> list[int]:
    return [t["id"] for t in tags_for_file(conn, owner_username, rel_path)]


def list_granted_files(conn: sqlite3.Connection, viewer_username: str) -> list[dict]:
    """Files a viewer can reach via someone else's access tags."""
    if conn is None or not viewer_username:
        return []
    from aird.next.tags.groups import tag_ids_for

    # People on a tag directly or through one of their groups (aird.next.tags.groups).
    ids = sorted(tag_ids_for(conn, viewer_username))
    if not ids:
        return []
    try:
        rows = []
        for start in range(0, len(ids), 500):
            chunk = ids[start : start + 500]
            rows.extend(
                conn.execute(
                    f"""
                    SELECT ut.owner_username, ut.name, ut.access, ut.color, ut.id AS tag_id,
                           l.resource_key
                    FROM user_tags ut
                    JOIN user_tag_links l ON l.tag_id = ut.id
                    WHERE ut.id IN ({",".join("?" * len(chunk))}) AND l.kind = 'file'
                    """,  # noqa: S608 - placeholders only
                    tuple(chunk),
                ).fetchall()
            )
        rows.sort(key=lambda row: (str(_row_get(row, "owner_username", 0) or ""), str(_row_get(row, "resource_key", 5) or "")))
    except sqlite3.Error:
        return []
    out = []
    for row in rows:
        # owner_username, name, access, color, tag_id, resource_key
        owner = str(_row_get(row, "owner_username", 0) or "")
        name = str(_row_get(row, "name", 1) or "")
        access = ACCESS_WRITE
        color = _row_get(row, "color", 3)
        tag_id = int(_row_get(row, "tag_id", 4))
        path = str(_row_get(row, "resource_key", 5) or "")
        out.append(
            {
                "owner_username": owner,
                "path": path,
                "browse_path": f"@{owner}/{path}",
                "access": access,
                "tag_id": tag_id,
                "tag_name": format_tag_display(name, owner, viewer_username),
                "color": color,
            }
        )
    return out


def _replace_members(conn: sqlite3.Connection, tag_id: int, members: list[str]) -> None:
    conn.execute("DELETE FROM user_tag_members WHERE tag_id = ?", (int(tag_id),))
    for raw in members:
        u = str(raw or "").strip()
        if u:
            conn.execute(
                "INSERT OR IGNORE INTO user_tag_members (tag_id, username) VALUES (?,?)",
                (int(tag_id), u),
            )


def _row_get(row, key: str, index: int):
    """Read a column from sqlite3.Row or a plain tuple result."""
    try:
        return row[key]
    except (TypeError, KeyError, IndexError):
        return row[index]


def _tag_row(conn: sqlite3.Connection, row) -> dict:
    return _tag_row_from_cols(conn, row, None)


def sealed_name_fields(conn: sqlite3.Connection, tag_id: int, owner: str, name: str, viewer: str | None) -> dict:
    """End to end: for a sealed tag name, ``{name, nameSpace, nameField}`` (who may open it) or
    ``{name: "🔒 Tag", nameLocked}``, plus a readable ``display_name``; ``{}`` for a plain name.

    Sealed names never match by name (``get_user_tag_by_name``); clients open them on the device
    (docs/build-notes/e2ee-built-G.md "Tags").
    """
    from aird.next.tags import e2ee as tags_e2ee

    if not tags_e2ee.is_sealed(name):
        return {}
    shown = tags_e2ee.name_for(conn, tag_id, owner, name, viewer or owner)
    if shown.get("nameSpace"):
        shown["nameField"] = tags_e2ee.name_field(tag_id)
    return {**shown, "display_name": tags_e2ee.FALLBACK_NAME}


def _tag_row_from_cols(conn: sqlite3.Connection, row, viewer: str | None) -> dict:
    # SELECT id, owner_username, name, access, color, created_at
    tag_id = int(_row_get(row, "id", 0))
    members = [
        str(r[0])
        for r in conn.execute(
            "SELECT username FROM user_tag_members WHERE tag_id = ? ORDER BY username",
            (tag_id,),
        ).fetchall()
    ]
    owner = _row_get(row, "owner_username", 1)
    name = _row_get(row, "name", 2)
    try:
        file_paths = [
            str(r[0])
            for r in conn.execute(
                "SELECT resource_key FROM user_tag_links WHERE tag_id = ? AND kind = ? ORDER BY resource_key",
                (tag_id, KIND_FILE),
            ).fetchall()
        ]
    except sqlite3.Error:
        file_paths = []
    return {
        "id": tag_id,
        "owner_username": owner,
        "name": name,
        "display_name": format_tag_display(name, owner, viewer),
        "access": _row_get(row, "access", 3),
        "color": _row_get(row, "color", 4),
        "created_at": _row_get(row, "created_at", 5),
        "members": members,
        "files": file_paths,
        **sealed_name_fields(conn, tag_id, str(owner or ""), str(name or ""), viewer),
    }
