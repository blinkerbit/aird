"""The reader's tags and what they label, for the new web app's Tags screen.

Records (JSON, colours as theme tokens):

``Tag`` (yours)
    ``{id, name, color, people: [username…], counts: {files, polls, lists,
    meetings}, createdAt}``. People on a tag can open and change everything
    you put it on.
``SharedTag`` (someone else's, with you on it)
    ``{id, name, owner, color, counts}``.
``Items``
    ``{tag, files: [{key, path, name, folder, exists, url}], polls|lists|
    meetings: [{key, title, url, exists}]}``: what a tag is on, for its owner
    and the people on it. A linked folder is listed once (not every file
    under it); things the reader may not open are left out; things that are
    gone are listed (``exists: false``) only to the owner, so they can untag
    them.
``AbacItems``
    ``{tag: {name, color}, files: [...], truncated}``: files in the reader's
    own files matching the admin's ABAC rules of that tag name (old links to
    ``/tagged/<name>`` for an ABAC tag).
"""

from __future__ import annotations

import os
import sqlite3
import unicodedata
from collections import defaultdict
from collections.abc import Iterable
from typing import Any
from urllib.parse import quote

from aird.next.tags import colors

NAME_MAX = 64
#: Link kinds (user_tag_links.kind) and the counts / item groups they fill.
GROUPS = {"file": "files", "poll": "polls", "list": "lists", "meet": "meetings"}
#: ABAC matches listed at most.
ABAC_MAX = 2000


class TagsError(Exception):
    """An answer for the whole call: (HTTP status, ApiError code, detail)."""

    def __init__(self, status: int, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.status = status
        self.code = code
        self.detail = detail


def _clean_name(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    name = " ".join(value.split())
    if not name or len(name) > NAME_MAX or any(unicodedata.category(ch).startswith("C") for ch in name):
        return None
    return name


def _counts(conn: sqlite3.Connection, tag_ids: Iterable[int]) -> dict[int, dict[str, int]]:
    ids = list(tag_ids)
    found: dict[int, dict[str, int]] = {tag_id: dict.fromkeys(GROUPS.values(), 0) for tag_id in ids}
    for start in range(0, len(ids), 500):
        chunk = ids[start : start + 500]
        marks = ",".join("?" * len(chunk))
        for row in conn.execute(
            f"SELECT tag_id, kind, COUNT(*) FROM user_tag_links WHERE tag_id IN ({marks}) GROUP BY tag_id, kind", tuple(chunk)
        ).fetchall():
            group = GROUPS.get(str(row[1]))
            if group:
                found[int(row[0])][group] = int(row[2])
    return found


def _people(conn: sqlite3.Connection, tag_ids: Iterable[int]) -> dict[int, list[str]]:
    found: dict[int, list[str]] = defaultdict(list)
    ids = list(tag_ids)
    for start in range(0, len(ids), 500):
        chunk = ids[start : start + 500]
        marks = ",".join("?" * len(chunk))
        for row in conn.execute(f"SELECT tag_id, username FROM user_tag_members WHERE tag_id IN ({marks})", tuple(chunk)).fetchall():
            found[int(row[0])].append(str(row[1]))
    return {tag_id: sorted(names, key=str.casefold) for tag_id, names in found.items()}


def _stamp(value: Any) -> str:
    text = str(value or "")
    # Old rows were written as "…+00:00Z".
    return text[:-1] if text.endswith("+00:00Z") else text


def my_tags(conn: sqlite3.Connection, username: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT id, name, color, created_at FROM user_tags WHERE owner_username = ? ORDER BY name COLLATE NOCASE, id",
        (username,),
    ).fetchall()
    ids = [int(row[0]) for row in rows]
    counts = _counts(conn, ids)
    people = _people(conn, ids)
    return [
        {
            "id": int(row[0]),
            "name": str(row[1]),
            "color": colors.token_of(row[2]),
            "people": people.get(int(row[0]), []),
            "counts": counts[int(row[0])],
            "createdAt": _stamp(row[3]),
        }
        for row in rows
    ]


def shared_tags(conn: sqlite3.Connection, username: str) -> list[dict[str, Any]]:
    """Other people's tags that *username* is on."""
    rows = conn.execute(
        """SELECT ut.id, ut.name, ut.color, ut.owner_username FROM user_tags ut
           JOIN user_tag_members m ON m.tag_id = ut.id
           WHERE m.username = ? AND ut.owner_username != ?
           ORDER BY ut.owner_username COLLATE NOCASE, ut.name COLLATE NOCASE""",
        (username, username),
    ).fetchall()
    counts = _counts(conn, [int(row[0]) for row in rows])
    return [
        {"id": int(row[0]), "name": str(row[1]), "owner": str(row[3]), "color": colors.token_of(row[2]), "counts": counts[int(row[0])]}
        for row in rows
    ]


def abac_tags(conn: sqlite3.Connection) -> list[dict[str, str]]:
    """The admin's ABAC tag names (no rules), for links to them."""
    from aird.db.resource_tags import list_resource_tags
    from aird.db.tag_colors import get_tag_colors_map

    stored = get_tag_colors_map(conn) or {}
    names = sorted({str(rule.get("tag") or "") for rule in list_resource_tags(conn)} - {""}, key=str.casefold)
    return [{"name": name, "color": colors.token_of(stored.get(name))} for name in names]


def overview(conn: sqlite3.Connection, username: str) -> dict[str, Any]:
    from aird.mail.actions import promote_library_tags

    # Tags used on received Library items become the person's tags (as the old Tags page does).
    try:
        promote_library_tags(conn, username)
    except Exception:  # noqa: BLE001 - a Library problem never hides the tags
        pass
    return {"tags": my_tags(conn, username), "shared": shared_tags(conn, username), "abac": abac_tags(conn)}


# --------------------------------------------------------------------------- writing


def _tag_row(conn: sqlite3.Connection, tag_id: int) -> sqlite3.Row | None:
    return conn.execute("SELECT id, owner_username, name, color FROM user_tags WHERE id = ?", (tag_id,)).fetchone()


def _own(conn: sqlite3.Connection, username: str, tag_id: int) -> sqlite3.Row:
    row = _tag_row(conn, tag_id)
    if row is None or str(row[1]) != username:
        # Someone else's tag and no tag look the same.
        raise TagsError(404, "not_found", "tag")
    return row


def _name_taken(conn: sqlite3.Connection, username: str, name: str, except_id: int | None = None) -> bool:
    row = conn.execute(
        "SELECT id FROM user_tags WHERE owner_username = ? AND name = ? COLLATE NOCASE AND id != ?",
        (username, name, except_id or 0),
    ).fetchone()
    return row is not None


def _checked(conn: sqlite3.Connection, username: str, body: dict[str, Any], *, creating: bool, tag_id: int | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if "name" in body or creating:
        name = _clean_name(body.get("name"))
        if name is None:
            raise TagsError(400, "bad_request", "name")
        if _name_taken(conn, username, name, tag_id):
            raise TagsError(409, "conflict", "name")
        out["name"] = name
    if "color" in body:
        stored = colors.hex_of(body.get("color"))
        if stored is None:
            raise TagsError(400, "bad_request", "color")
        out["color"] = stored
    if "people" in body:
        people = body.get("people")
        if not isinstance(people, list) or len(people) > 200 or not all(isinstance(name, str) for name in people):
            raise TagsError(400, "bad_request", "people")
        out["members"] = people
    return out


def create(conn: sqlite3.Connection, username: str, body: dict[str, Any]) -> dict[str, Any]:
    from aird.db import user_tags as user_tags_db

    fields = _checked(conn, username, body, creating=True)
    try:
        made = user_tags_db.create_tag(
            conn, owner_username=username, name=fields["name"], color=fields.get("color"), members=fields.get("members")
        )
    except user_tags_db.MemberValidationError:
        made = None
    if not made:
        raise TagsError(400, "bad_request", "people" if fields.get("members") else "name")
    return _mine(conn, username, int(made["id"]))


def _mine(conn: sqlite3.Connection, username: str, tag_id: int) -> dict[str, Any]:
    for tag in my_tags(conn, username):
        if tag["id"] == tag_id:
            return tag
    raise TagsError(404, "not_found", "tag")


def update(conn: sqlite3.Connection, username: str, tag_id: int, body: dict[str, Any]) -> dict[str, Any]:
    from aird.db import user_tags as user_tags_db

    _own(conn, username, tag_id)
    fields = _checked(conn, username, body, creating=False, tag_id=tag_id)
    if fields:
        try:
            done = user_tags_db.update_tag(conn, tag_id, owner_username=username, **fields)
        except user_tags_db.MemberValidationError:
            done = None
        if done is None:
            raise TagsError(400, "bad_request", "people" if "members" in fields else "tag")
    return _mine(conn, username, tag_id)


def delete(conn: sqlite3.Connection, username: str, tag_id: int) -> None:
    """Delete the tag; it comes off everything, and its people lose what it shared."""
    _own(conn, username, tag_id)
    with conn:
        conn.execute("DELETE FROM user_tag_links WHERE tag_id = ?", (tag_id,))
        conn.execute("DELETE FROM user_tag_members WHERE tag_id = ?", (tag_id,))
        conn.execute("DELETE FROM user_tags WHERE id = ? AND owner_username = ?", (tag_id, username))


def untag(conn: sqlite3.Connection, username: str, tag_id: int, kind: Any, key: Any) -> None:
    from aird.db import user_tags as user_tags_db

    _own(conn, username, tag_id)
    if kind not in GROUPS or not isinstance(key, str) or not key.strip():
        raise TagsError(400, "bad_request", "item")
    if not user_tags_db.remove_link(conn, tag_id, owner_username=username, kind=str(kind), resource_key=key):
        raise TagsError(404, "not_found", "item")


# --------------------------------------------------------------------------- items


def _files_root(username: str) -> str:
    from aird.core.bulk.paths import user_root_for_username

    return os.path.abspath(user_root_for_username(username))


def _file_url(path: str, owner: str, reader: str) -> str:
    where = path if owner == reader else f"@{owner}/{path}"
    return "/files/" + quote(where, safe="/@")


def _file_item(root: str, key: str, owner: str, reader: str) -> dict[str, Any]:
    from aird.core.security import is_within_root, join_path

    path = key.strip("/")
    full = join_path(root, path)
    inside = is_within_root(full, root)
    folder = inside and os.path.isdir(full)
    exists = inside and (folder or os.path.isfile(full))
    return {
        "key": key,
        "path": path,
        "name": os.path.basename(path) or path,
        "folder": folder,
        "exists": exists,
        "url": _file_url(path + ("/" if folder else ""), owner, reader),
    }


_TABLES = {
    "poll": ("polls", "question"),
    "list": ("collab_lists", "title"),
    "meet": ("meets", "title"),
}


def _may_see(conn: sqlite3.Connection, kind: str, row: sqlite3.Row, reader: str) -> bool:
    try:
        if kind == "poll":
            from aird.next.polls import records as polls

            return polls.may_view(conn, row, reader)
        if kind == "list":
            from aird.next.lists import records as lists

            return lists.may_view(conn, row, reader)
        from aird.plugins.collab import meet_db

        return bool(meet_db._user_may_view(conn, row, reader))
    except Exception:  # noqa: BLE001 - when in doubt, don't show it
        return False


def _collab_url(kind: str, key: str, row: sqlite3.Row | None) -> str:
    if kind == "poll":
        return f"/polls?id={quote(key, safe='')}"
    if kind == "list":
        return f"/lists?id={quote(key, safe='')}"
    slug = str(row["slug"] or "") if row is not None and "slug" in row.keys() else ""
    return f"/meet/{quote(slug, safe='')}" if slug else f"/meet#{quote(key, safe='')}"


def _collab_item(conn: sqlite3.Connection, kind: str, key: str, reader: str, owner: str) -> dict[str, Any] | None:
    table, title = _TABLES[kind]
    try:
        row = conn.execute(f"SELECT * FROM {table} WHERE id = ?", (key,)).fetchone()  # noqa: S608 - fixed table names
    except sqlite3.Error:
        row = None
    if row is None:
        # Gone: only its owner hears, so they can untag it.
        return {"key": key, "title": "", "url": "", "exists": False} if reader == owner else None
    if not _may_see(conn, kind, row, reader):
        return None
    return {"key": key, "title": str(row[title] or ""), "url": _collab_url(kind, key, row), "exists": True}


def items(conn: sqlite3.Connection, reader: str, tag_id: int) -> dict[str, Any]:
    row = _tag_row(conn, tag_id)
    owner = str(row[1]) if row is not None else ""
    on_it = row is not None and (
        owner == reader
        or conn.execute("SELECT 1 FROM user_tag_members WHERE tag_id = ? AND username = ?", (tag_id, reader)).fetchone() is not None
    )
    if not on_it:
        raise TagsError(404, "not_found", "tag")
    assert row is not None
    links = conn.execute(
        "SELECT kind, resource_key FROM user_tag_links WHERE tag_id = ? ORDER BY kind, resource_key", (tag_id,)
    ).fetchall()
    out: dict[str, Any] = {group: [] for group in GROUPS.values()}
    root = _files_root(owner)
    for link in links:
        kind, key = str(link[0]), str(link[1] or "")
        group = GROUPS.get(kind)
        if not group or not key:
            continue
        if kind == "file":
            entry = _file_item(root, key, owner, reader)
            if entry["exists"] or owner == reader:
                out[group].append(entry)
            continue
        found = _collab_item(conn, kind, key, reader, owner)
        if found is not None:
            out[group].append(found)
    out["files"].sort(key=lambda entry: (not entry["folder"], entry["path"].casefold()))
    for group in ("polls", "lists", "meetings"):
        out[group].sort(key=lambda entry: (not entry["exists"], entry["title"].casefold()))
    tag: dict[str, Any] = {"id": tag_id, "name": str(row[2]), "owner": owner, "mine": owner == reader, "color": colors.token_of(row[3])}
    if owner == reader:
        tag["people"] = _people(conn, [tag_id]).get(tag_id, [])
    return {"tag": tag, **out}


def abac_items(conn: sqlite3.Connection, reader: str, name: str) -> dict[str, Any]:
    from aird.core.file_operations import get_files_by_tag_patterns
    from aird.db.resource_tags import list_resource_tags
    from aird.db.tag_colors import get_tag_colors_map

    patterns = [str(rule["glob_pattern"]) for rule in list_resource_tags(conn) if rule.get("tag") == name]
    if not patterns:
        raise TagsError(404, "not_found", "tag")
    root = _files_root(reader)
    found = get_files_by_tag_patterns(patterns, root, max_files=ABAC_MAX + 1)
    files = [_file_item(root, path, reader, reader) for path in found[:ABAC_MAX]]
    files.sort(key=lambda entry: (not entry["folder"], entry["path"].casefold()))
    color = colors.token_of((get_tag_colors_map(conn) or {}).get(name))
    return {"tag": {"name": name, "color": color, "abac": True}, "files": files, "truncated": len(found) > ABAC_MAX}
