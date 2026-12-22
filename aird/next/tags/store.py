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

from aird.db.user_tags import SYSTEM_MARK
from aird.next.tags import colors
from aird.next.tags import e2ee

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


def _own_rows(conn: sqlite3.Connection, username: str) -> list[sqlite3.Row]:
    sql = "SELECT id, name, color, created_at FROM user_tags WHERE owner_username = ?"
    try:
        # Automatic tags are listed on their own (aird.next.tags.auto).
        return conn.execute(sql + " AND system_key IS NULL ORDER BY name COLLATE NOCASE, id", (username,)).fetchall()
    except sqlite3.OperationalError:
        return conn.execute(sql + " ORDER BY name COLLATE NOCASE, id", (username,)).fetchall()


def my_tags(conn: sqlite3.Connection, username: str) -> list[dict[str, Any]]:
    from aird.next.tags import groups

    rows = _own_rows(conn, username)
    ids = [int(row[0]) for row in rows]
    counts = _counts(conn, ids)
    people = _people(conn, ids)
    tags = [
        {
            "id": int(row[0]),
            "name": str(row[1]),
            "color": colors.token_of(row[2]),
            "people": people.get(int(row[0]), []),
            "groups": groups.tag_groups(conn, int(row[0]), username),
            "except": groups.tag_except(conn, int(row[0])),
            "counts": counts[int(row[0])],
            "createdAt": _stamp(row[3]),
        }
        for row in rows
    ]
    # Sealed names (end to end): where each opens, and the migration's version.
    spaces = e2ee.spaces_of(conn, [tag["id"] for tag in tags if e2ee.is_sealed(tag["name"])])
    return [e2ee.owner_view(conn, tag, username, spaces) for tag in tags]


def shared_tags(conn: sqlite3.Connection, username: str) -> list[dict[str, Any]]:
    """Other people's tags that *username* is on, directly or through one of their groups."""
    from aird.next.tags.groups import tag_ids_for

    ids = sorted(tag_ids_for(conn, username))
    rows: list[sqlite3.Row] = []
    for start in range(0, len(ids), 500):
        chunk = ids[start : start + 500]
        rows.extend(
            conn.execute(
                f"SELECT id, name, color, owner_username FROM user_tags WHERE id IN ({','.join('?' * len(chunk))}) AND owner_username != ?",
                (*chunk, username),
            ).fetchall()
        )
    rows.sort(key=lambda row: (str(row[3]).casefold(), str(row[1]).casefold()))
    counts = _counts(conn, [int(row[0]) for row in rows])
    tags = [
        {"id": int(row[0]), "name": str(row[1]), "owner": str(row[3]), "color": colors.token_of(row[2]), "counts": counts[int(row[0])]}
        for row in rows
    ]
    # A sealed name only for the people who can open it (its tag:<id> space); the others get fallback words.
    spaces = e2ee.spaces_of(conn, [tag["id"] for tag in tags if e2ee.is_sealed(tag["name"])])
    return [e2ee.member_view(tag, spaces) for tag in tags]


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
    from aird.next.tags import auto

    return {
        "tags": my_tags(conn, username),
        "shared": shared_tags(conn, username),
        "abac": abac_tags(conn),
        "auto": auto.overview(conn, username)["rules"],
    }


# --------------------------------------------------------------------------- writing


def _tag_row(conn: sqlite3.Connection, tag_id: int) -> sqlite3.Row | None:
    return conn.execute("SELECT id, owner_username, name, color FROM user_tags WHERE id = ?", (tag_id,)).fetchone()


def _own(conn: sqlite3.Connection, username: str, tag_id: int) -> sqlite3.Row:
    row = _tag_row(conn, tag_id)
    if row is None or str(row[1]) != username:
        # Someone else's tag and no tag look the same.
        raise TagsError(404, "not_found", "tag")
    return row


def _automatic(conn: sqlite3.Connection, tag_id: int) -> str | None:
    from aird.next.tags import auto

    found = auto.key_of_tag(conn, tag_id)
    return found[1] if found else None


def _name_taken(conn: sqlite3.Connection, username: str, name: str, except_id: int | None = None) -> bool:
    row = conn.execute(
        "SELECT id FROM user_tags WHERE owner_username = ? AND name = ? COLLATE NOCASE AND id != ?",
        (username, name, except_id or 0),
    ).fetchone()
    return row is not None


def _checked(conn: sqlite3.Connection, username: str, body: dict[str, Any], *, creating: bool, tag_id: int | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if "name" in body or creating:
        raw = body.get("name")
        if e2ee.on() and isinstance(raw, str) and e2ee.is_sealed(raw):
            # End to end: stored as given. Duplicates are checked on the device (sealed names never match here).
            try:
                out["nameSpace"] = e2ee.check_sealed(conn, username, tag_id, raw, body.get("nameSpace"))
            except e2ee.NameRefused as exc:
                raise TagsError(exc.status, exc.code, exc.detail) from None
            out["name"] = raw
        else:
            name = _clean_name(raw)
            if name is None or name.startswith(SYSTEM_MARK):
                raise TagsError(400, "bad_request", "name")
            if _name_taken(conn, username, name, tag_id):
                raise TagsError(409, "conflict", "name")
            out["name"] = name
            if e2ee.on():
                out["nameSpace"] = None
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
    for field in ("groups", "except"):
        if field in body:
            value = body.get(field)
            if not isinstance(value, list) or len(value) > 500 or not all(isinstance(item, str) for item in value):
                raise TagsError(400, "bad_request", field)
            out[field] = value
    if out.get("nameSpace", "") is None:
        # A plain name where the tag's name space is end to end: 422 plain_rejected.
        e2ee.check_plain(conn, username, tag_id, shared_after=_shared_after(conn, tag_id, out))
    return out


def _shared_after(conn: sqlite3.Connection, tag_id: int | None, fields: dict[str, Any]) -> bool:
    """Whether the tag has people or groups once *fields* are saved."""
    if "members" in fields or not tag_id:
        people = bool(fields.get("members"))
    else:
        people = bool(_people(conn, [tag_id]).get(tag_id))
    if "groups" in fields or not tag_id:
        grouped = bool(fields.get("groups"))
    else:
        try:
            grouped = conn.execute("SELECT 1 FROM user_tag_groups WHERE tag_id = ? LIMIT 1", (tag_id,)).fetchone() is not None
        except sqlite3.OperationalError:
            grouped = False
    return people or grouped


def _after_save(conn: sqlite3.Connection, tag_id: int, fields: dict[str, Any], *, created: bool) -> None:
    """Where a new name was sealed, and the tag space's members (flag on only)."""
    if not e2ee.on():
        return
    if "nameSpace" in fields:
        e2ee.remember(conn, tag_id, fields["nameSpace"])
    if created and not (fields.get("members") or fields.get("groups")):
        return
    if created or any(name in fields for name in ("members", "groups", "except")):
        e2ee.members_changed(conn, tag_id)


def _save_groups(conn: sqlite3.Connection, username: str, tag_id: int, fields: dict[str, Any]) -> None:
    from aird.next.tags import groups

    if "groups" not in fields and "except" not in fields:
        return
    wanted = fields["groups"] if "groups" in fields else [g["id"] for g in groups.tag_groups(conn, tag_id, username)]
    try:
        groups.set_tag_groups(conn, username, tag_id, wanted, fields.get("except"))
    except groups.GroupError as exc:
        raise TagsError(400, "bad_request", exc.field) from None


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
    try:
        _save_groups(conn, username, int(made["id"]), fields)
    except TagsError:
        # A tag with groups it may not have isn't made at all.
        user_tags_db.delete_tag(conn, int(made["id"]), owner_username=username)
        raise
    _after_save(conn, int(made["id"]), fields, created=True)
    return _mine(conn, username, int(made["id"]))


def _mine(conn: sqlite3.Connection, username: str, tag_id: int) -> dict[str, Any]:
    for tag in my_tags(conn, username):
        if tag["id"] == tag_id:
            return tag
    raise TagsError(404, "not_found", "tag")


def update(conn: sqlite3.Connection, username: str, tag_id: int, body: dict[str, Any]) -> dict[str, Any]:
    from aird.db import user_tags as user_tags_db

    _own(conn, username, tag_id)
    key = _automatic(conn, tag_id)
    if key is not None:
        # An automatic tag can be recoloured, never renamed or shared.
        if set(body) - {"color"}:
            raise TagsError(400, "bad_request", "automatic")
        stored = colors.hex_of(body.get("color")) if "color" in body else None
        if "color" in body and stored is None:
            raise TagsError(400, "bad_request", "color")
        if stored:
            with conn:
                conn.execute("UPDATE user_tags SET color = ? WHERE id = ?", (stored, tag_id))
        from aird.next.tags import auto

        return auto.rule_view(conn, username, key)
    fields = _checked(conn, username, body, creating=False, tag_id=tag_id)
    plain = {name: value for name, value in fields.items() if name not in ("groups", "except", "nameSpace")}
    if "except" in fields:
        # An exception wins over being on the tag yourself.
        dropped = {str(n).casefold() for n in fields["except"]}
        if "members" in plain:
            plain["members"] = [n for n in plain["members"] if str(n).strip().casefold() not in dropped]
    if plain:
        try:
            done = user_tags_db.update_tag(conn, tag_id, owner_username=username, **plain)
        except user_tags_db.MemberValidationError:
            done = None
        if done is None:
            raise TagsError(400, "bad_request", "people" if "members" in plain else "tag")
    _save_groups(conn, username, tag_id, fields)
    _after_save(conn, tag_id, fields, created=False)
    return _mine(conn, username, tag_id)


def delete(conn: sqlite3.Connection, username: str, tag_id: int) -> None:
    """Delete the tag; it comes off everything, and its people lose what it shared."""
    from aird.db import user_tags as user_tags_db

    _own(conn, username, tag_id)
    if _automatic(conn, tag_id) is not None:
        # Automatic tags are turned off in Profile, never deleted.
        raise TagsError(400, "bad_request", "automatic")
    with conn:
        conn.execute("DELETE FROM user_tag_links WHERE tag_id = ?", (tag_id,))
        conn.execute("DELETE FROM user_tag_members WHERE tag_id = ?", (tag_id,))
        conn.execute("DELETE FROM user_tags WHERE id = ? AND owner_username = ?", (tag_id, username))
        user_tags_db.forget_tag_rows(conn, tag_id)
    e2ee.forget(conn, tag_id)


def untag(conn: sqlite3.Connection, username: str, tag_id: int, kind: Any, key: Any) -> None:
    from aird.db import user_tags as user_tags_db

    _own(conn, username, tag_id)
    automatic = _automatic(conn, tag_id)
    if automatic is not None:
        from aird.next.tags import auto

        if kind not in auto.KINDS or not isinstance(key, str) or not key.strip():
            raise TagsError(400, "bad_request", "item")
        # Taken off by hand: it stays off that item.
        if not any(entry["key"] == key.strip() or entry["key"] == auto._norm(str(kind), key) for entry in auto.matches(conn, username, automatic).get(str(kind), [])):
            raise TagsError(404, "not_found", "item")
        auto.remove_by_hand(conn, username, automatic, str(kind), key)
        return
    if kind not in GROUPS or not isinstance(key, str) or not key.strip():
        raise TagsError(400, "bad_request", "item")
    if not user_tags_db.remove_link(conn, tag_id, owner_username=username, kind=str(kind), resource_key=key):
        raise TagsError(404, "not_found", "item")


def put_back(conn: sqlite3.Connection, username: str, tag_id: int, kind: Any, key: Any) -> None:
    """"Put the automatic tag back" on an item it was taken off by hand."""
    from aird.next.tags import auto

    _own(conn, username, tag_id)
    automatic = _automatic(conn, tag_id)
    if automatic is None or kind not in auto.KINDS or not isinstance(key, str) or not key.strip():
        raise TagsError(400, "bad_request", "item")
    if not auto.put_back(conn, username, automatic, str(kind), key):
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
    text = str(row[title] or "")
    # A sealed title goes as it is, with the space and field that open it on the device.
    return {"key": key, "title": text, "url": _collab_url(kind, key, row), "exists": True, **e2ee.title_space(kind, key, text)}


def items(conn: sqlite3.Connection, reader: str, tag_id: int) -> dict[str, Any]:
    from aird.next.tags.groups import includes

    row = _tag_row(conn, tag_id)
    owner = str(row[1]) if row is not None else ""
    # Its owner, and people on it directly or through one of their groups.
    on_it = row is not None and (owner == reader or bool(includes(conn, reader, {tag_id})))
    if not on_it:
        raise TagsError(404, "not_found", "tag")
    assert row is not None
    automatic = _automatic(conn, tag_id)
    if automatic is not None:
        return auto_items(conn, reader, tag_id, automatic, row)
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
    tag: dict[str, Any] = {"id": tag_id, **e2ee.name_for(conn, tag_id, owner, str(row[2]), reader), "owner": owner, "mine": owner == reader, "color": colors.token_of(row[3])}
    if owner == reader:
        tag["people"] = _people(conn, [tag_id]).get(tag_id, [])
    return {"tag": tag, **out}


def _line_item(conn: sqlite3.Connection, key: str) -> dict[str, Any] | None:
    try:
        row = conn.execute(
            "SELECT i.text, i.list_id, i.due_at, i.done, l.title FROM list_items i JOIN collab_lists l ON l.id = i.list_id WHERE i.id = ?", (key,)
        ).fetchone()
    except sqlite3.Error:
        row = None
    if row is None:
        return None
    out: dict[str, Any] = {
        "key": key,
        "title": str(row[0] or ""),
        "list": str(row[4] or ""),
        # Lists opens a line from ``note`` (as line references and alerts link it).
        "url": f"/lists?id={quote(str(row[1]), safe='')}&note={quote(key, safe='')}",
        "due": str(row[2] or "") or None,
        "done": bool(row[3]),
        "exists": True,
    }
    if e2ee.is_sealed(out["title"]):
        out.update(titleSpace=f"list:{row[1]}", titleField=f"item:{key}:text")
    if e2ee.is_sealed(out["list"]):
        out.update(listSpace=f"list:{row[1]}", listField=e2ee.TITLE_FIELDS["list"])
    return out


def _origin_item(key: str, origin: dict[str, Any] | None) -> dict[str, Any]:
    url = str((origin or {}).get("url") or "")
    return {"key": key, "title": str((origin or {}).get("title") or ""), "url": url if url.startswith("/") and not url.startswith("//") else "", "exists": True}


def auto_items(conn: sqlite3.Connection, reader: str, tag_id: int, key: str, row: sqlite3.Row) -> dict[str, Any]:
    """What an automatic tag is on (only its owner sees it): files, lists, polls, meetings, lines, mail and events, with origins."""
    from aird.next.tags import auto

    found = auto.matches(conn, reader, key)
    out: dict[str, Any] = {group: [] for group in GROUPS.values()}
    out.update(lines=[], mail=[], events=[])
    root = _files_root(reader)
    for kind, entries in found.items():
        for entry in entries:
            value = str(entry["key"])
            shown: dict[str, Any] | None
            if kind == "file":
                if value.startswith("@"):
                    # Someone else's file you can open (shared-with-me).
                    owner_name, _sep, path = value[1:].partition("/")
                    shown = _file_item(_files_root(owner_name), path, owner_name, reader) if owner_name and path else None
                    if shown is not None:
                        shown["key"] = value
                else:
                    shown = _file_item(root, value, reader, reader)
                if shown is None or not shown["exists"]:
                    continue
                group = "files"
            elif kind in ("poll", "list", "meet"):
                shown = _collab_item(conn, kind, value, reader, reader)
                if shown is None or not shown["exists"]:
                    continue
                group = GROUPS[kind]
            elif kind == "line":
                shown = _line_item(conn, value)
                if shown is None:
                    continue
                group = "lines"
            else:
                shown = _origin_item(value, entry.get("origin"))
                group = "mail" if kind == "mail" else "events"
            # Origins keep metadata only: a sealed title (an end-to-end chat's) is left out.
            shown["origin"] = e2ee.clean_origin(entry.get("origin"))
            shown["at"] = entry.get("at")
            out[group].append(shown)
    out["files"].sort(key=lambda item: (not item["folder"], item["path"].casefold()))
    for group in ("polls", "lists", "meetings", "lines", "mail", "events"):
        out[group].sort(key=lambda item: str(item.get("title") or "").casefold())
    removed = []
    try:
        removed = [
            {"kind": str(r[0]), "key": str(r[1])}
            for r in conn.execute(
                "SELECT kind, resource_key FROM user_tag_auto_removed WHERE username = ? AND key = ? ORDER BY at DESC LIMIT 200", (reader, key)
            ).fetchall()
        ]
    except sqlite3.OperationalError:
        pass
    tag = {"id": tag_id, "name": str(row[2]), "owner": reader, "mine": True, "color": colors.token_of(row[3]), "auto": key}
    return {"tag": tag, **out, "removed": removed}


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
