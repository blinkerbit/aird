"""Encrypted storage on the server: sealed manifests, shared folders and guest links (docs/e2ee-format.md §7.3–§7.4).

On disk everything is flat under the owner's home: ``~/.aird-vault/<folderId>/<objectId>.e2e``
(objects are uploaded and downloaded through the existing file routes; the
path guard is builder F's). This module keeps:

``e2e_vault``
    One sealed manifest per folder, with its ``rev`` (409 ``stale_rev`` for a
    stale write), its parent folder id and, for ``root``, the sealed root key.
``e2e_vault_members``
    People an owner shared a folder with: the members of space
    ``vault:<owner>/<folderId>``. Members (and members of a shared parent)
    may read the manifest and the folder's objects; only the owner writes.
``e2e_vault_shares``
    Guest links ``/v/<id>``: which objects (or ``*``), expiry, revoke, opens.
    The key is only ever in the link's ``#fragment``.
"""

from __future__ import annotations

import os
import re
import secrets
from typing import Any

from aird.next.keys import spaces, store, verify, wire
from aird.next.keys.errors import fail, malformed
from aird.next.keys.schema import Rows, dumps, loads, now_ms, ready, write

VAULT_DIR = ".aird-vault"
FOLDER_RE = re.compile(r"^(root|[A-Za-z0-9_-]{22})$")
OBJECT_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
OBJECT_FILE_RE = re.compile(r"^([A-Za-z0-9_-]{22})\.e2e$")
SHARE_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_MEMBERS = 200
MAX_SHARE_OBJECTS = 1000
MAX_ACTIVE_SHARES = 500
MAX_DEPTH = 64


def vault_rel(rel: Any) -> bool:
    """Whether the browse path *rel* is inside Encrypted storage (``.aird-vault/…``, any case)."""
    if not isinstance(rel, str):
        return False
    first = rel.replace("\\", "/").lstrip("/").split("/", 1)[0]
    return first.casefold() == VAULT_DIR


def space_id(owner: str, folder: str) -> str:
    return f"vault:{owner}/{folder}"


def _split(ref_id: str) -> tuple[str, str] | None:
    owner, sep, folder = ref_id.rpartition("/")
    if not sep or not owner or not FOLDER_RE.match(folder):
        return None
    return owner, folder


def _members(conn: Any, ref_id: str) -> set[str]:
    """Space kind ``vault``: the owner and the people they shared the folder with."""
    parts = _split(ref_id)
    if parts is None:
        return set()
    owner, folder = parts
    rows = ready(conn)
    found = {owner}
    found.update(
        str(r["member"])
        for r in rows.execute("SELECT member FROM e2e_vault_members WHERE owner = ? AND folder_id = ?", (owner, folder))
    )
    return found


spaces.register_space_kind("vault", _members)


def check_ids(owner: Any, folder: Any) -> tuple[str, str]:
    if not isinstance(owner, str) or not 0 < len(owner) <= 128 or "/" in owner or any(ord(c) < 32 for c in owner):
        raise fail(404, "not_found")
    if not isinstance(folder, str) or not FOLDER_RE.match(folder):
        raise fail(404, "not_found")
    return owner, folder


# --------------------------------------------------------------------------- disk


def folder_dir(owner: str, folder: str, *, create: bool = False) -> str:
    """``<home>/.aird-vault/<folder>`` of *owner*."""
    from aird.core.user_storage import user_home_for_username

    path = os.path.join(user_home_for_username(owner), VAULT_DIR, folder)
    if create:
        os.makedirs(path, exist_ok=True)
    return path


def object_path(owner: str, folder: str, object_id: str) -> str | None:
    """The object's file if it exists and really is inside *owner*'s ``.aird-vault`` (no links out)."""
    if not FOLDER_RE.match(folder) or not OBJECT_RE.match(object_id):
        return None
    from aird.core.user_storage import user_home_for_username

    home = user_home_for_username(owner)
    try:
        root = os.path.join(os.path.realpath(home), VAULT_DIR)
        real = os.path.realpath(os.path.join(home, VAULT_DIR, folder, object_id + ".e2e"))
    except OSError:
        return None
    if real != os.path.join(root, folder, object_id + ".e2e") or not os.path.isfile(real):
        return None
    return real


def list_objects(owner: str, folder: str) -> list[dict[str, Any]]:
    """``[{id, size}]`` of the folder's objects (ciphertext sizes), by id."""
    base = folder_dir(owner, folder)
    out: list[dict[str, Any]] = []
    try:
        names = sorted(os.listdir(base))
    except OSError:
        return out
    for name in names:
        found = OBJECT_FILE_RE.match(name)
        if not found:
            continue
        path = object_path(owner, folder, found.group(1))
        if path is None:
            continue
        try:
            out.append({"id": found.group(1), "size": os.path.getsize(path)})
        except OSError:
            continue
    return out


# --------------------------------------------------------------------------- access


def _row(rows: Rows, owner: str, folder: str) -> Any:
    return rows.execute("SELECT * FROM e2e_vault WHERE owner = ? AND folder_id = ?", (owner, folder)).fetchone()


def may_read(conn: Any, viewer: str, owner: str, folder: str) -> bool:
    """The owner, a member of the folder's space, or a member of a shared parent folder."""
    if viewer == owner:
        return True
    rows = ready(conn)
    seen: set[str] = set()
    current: str | None = folder
    while current and current not in seen and len(seen) < MAX_DEPTH:
        seen.add(current)
        if rows.execute(
            "SELECT 1 FROM e2e_vault_members WHERE owner = ? AND folder_id = ? AND member = ?", (owner, current, viewer)
        ).fetchone():
            return True
        row = _row(rows, owner, current)
        current = str(row["parent_id"]) if row is not None and row["parent_id"] else None
    return False


# --------------------------------------------------------------------------- manifests


def get_manifest(conn: Any, viewer: str, owner: str, folder: str) -> dict[str, Any]:
    """``GET /api/keys/vault/<owner>/<folderId>`` → ``{rev, manifest, parent, key?}`` (404 for anyone who may not read it)."""
    owner, folder = check_ids(owner, folder)
    rows = ready(conn)
    if not may_read(rows, viewer, owner, folder):
        raise fail(404, "not_found")
    row = _row(rows, owner, folder)
    if row is None:
        raise fail(404, "not_found")
    out: dict[str, Any] = {"rev": int(row["rev"]), "manifest": loads(row["manifest_json"]), "parent": row["parent_id"] or None}
    if row["key_sealed"]:
        out["key"] = str(row["key_sealed"])
    return out


def put_manifest(conn: Any, caller: str, owner: str, folder: str, body: dict[str, Any]) -> dict[str, Any]:
    """``PUT …`` ``{baseRev, manifest, parent?, key?}`` (owner only) → ``{rev}``; 409 ``stale_rev`` with the current one."""
    owner, folder = check_ids(owner, folder)
    if caller != owner:
        raise fail(403, "forbidden", "owner_only")
    base = verify.integer(body.get("baseRev"), "baseRev", high=1 << 40)
    manifest = verify.sealed_box(body.get("manifest"), "manifest", max_bytes=MAX_MANIFEST_BYTES)
    parent = body.get("parent", ...)
    if parent is not ... and parent is not None:
        if not isinstance(parent, str) or not FOLDER_RE.match(parent) or parent == folder:
            raise malformed("parent")
    if folder == "root" and parent not in (..., None):
        raise malformed("parent")
    key = body.get("key", ...)
    if key is not ... and key is not None and (folder != "root" or not verify.is_sealed(key) or len(key) > 4096):
        raise malformed("key")
    with write(conn) as rows:
        if store.account(rows, owner) is None:
            raise fail(409, "not_on")
        row = _row(rows, owner, folder)
        current = int(row["rev"]) if row is not None else 0
        if base != current:
            extra: dict[str, Any] = {"rev": current}
            if row is not None:
                extra["manifest"] = loads(row["manifest_json"])
            raise fail(409, "stale_rev", folder, **extra)
        now = now_ms()
        rev = current + 1
        if row is None:
            rows.execute(
                "INSERT INTO e2e_vault (owner, folder_id, rev, manifest_json, parent_id, key_sealed, updated_at) VALUES (?,?,?,?,?,?,?)",
                (owner, folder, rev, dumps(manifest), None if parent is ... else parent, None if key is ... else key, now),
            )
        else:
            rows.execute(
                "UPDATE e2e_vault SET rev = ?, manifest_json = ?, parent_id = ?, key_sealed = ?, updated_at = ? "
                "WHERE owner = ? AND folder_id = ?",
                (rev, dumps(manifest), row["parent_id"] if parent is ... else parent,
                 row["key_sealed"] if key is ... else key, now, owner, folder),
            )
    try:
        folder_dir(owner, folder, create=True)
    except OSError:
        pass
    return {"rev": rev}


def delete_folder(conn: Any, caller: str, owner: str, folder: str) -> None:
    """``DELETE …`` (owner only), once the folder holds no objects and no subfolders (409 ``not_empty``).

    Removes the manifest, the folder's members, its space and its folder on
    disk, and revokes its guest links.
    """
    owner, folder = check_ids(owner, folder)
    if caller != owner:
        raise fail(403, "forbidden", "owner_only")
    with write(conn) as rows:
        if _row(rows, owner, folder) is None:
            raise fail(404, "not_found")
        children = rows.execute("SELECT COUNT(*) FROM e2e_vault WHERE owner = ? AND parent_id = ?", (owner, folder)).fetchone()[0]
        if int(children) or list_objects(owner, folder):
            raise fail(409, "not_empty", folder)
        now = now_ms()
        rows.execute("DELETE FROM e2e_vault WHERE owner = ? AND folder_id = ?", (owner, folder))
        rows.execute("DELETE FROM e2e_vault_members WHERE owner = ? AND folder_id = ?", (owner, folder))
        rows.execute(
            "UPDATE e2e_vault_shares SET revoked_at = ? WHERE owner = ? AND folder_id = ? AND revoked_at IS NULL", (now, owner, folder)
        )
    spaces.forget_space(conn, space_id(owner, folder))
    path = folder_dir(owner, folder)
    try:
        leftovers = os.listdir(path)
    except OSError:
        return
    for name in leftovers:
        if name == "manifest.e2e" or name.endswith(".tmp"):
            try:
                os.remove(os.path.join(path, name))
            except OSError:
                pass
    try:
        os.rmdir(path)
    except OSError:
        pass


# --------------------------------------------------------------------------- members of a shared folder


def members(conn: Any, viewer: str, owner: str, folder: str) -> dict[str, Any]:
    """``GET …/members`` → ``{owner, members: [user…]}`` (anyone who may read the folder)."""
    owner, folder = check_ids(owner, folder)
    rows = ready(conn)
    if not may_read(rows, viewer, owner, folder):
        raise fail(404, "not_found")
    found = sorted(
        str(r["member"]) for r in rows.execute(
            "SELECT member FROM e2e_vault_members WHERE owner = ? AND folder_id = ? ORDER BY member", (owner, folder))
    )
    return {"owner": owner, "folder": folder, "space": space_id(owner, folder), "members": found}


MAX_SHARED_LISTED = 500


def shared_with(conn: Any, viewer: str) -> list[dict[str, Any]]:
    """``GET /api/keys/vault-shared``: the folders other people shared with *viewer*, newest first.

    Pointers only: ``{owner, folder, space, role:'reader', addedAt, rev, updatedAt}``. The sealed
    box (with its ``fk``) is what ``GET /api/keys/vault/<owner>/<folder>`` already gives members;
    the name is inside it. Subfolders reached through a shared parent aren't listed separately.
    """
    rows = ready(conn)
    found = rows.execute(
        "SELECT m.owner, m.folder_id, m.created_at, v.rev, v.updated_at FROM e2e_vault_members m "
        "JOIN e2e_vault v ON v.owner = m.owner AND v.folder_id = m.folder_id "
        "WHERE m.member = ? AND m.owner != ? ORDER BY m.created_at DESC, m.owner, m.folder_id LIMIT ?",
        (viewer, viewer, MAX_SHARED_LISTED),
    ).fetchall()
    return [
        {
            "owner": str(r["owner"]),
            "folder": str(r["folder_id"]),
            "space": space_id(str(r["owner"]), str(r["folder_id"])),
            "role": "reader",
            "addedAt": int(r["created_at"]),
            "rev": int(r["rev"]),
            "updatedAt": int(r["updated_at"]),
        }
        for r in found
    ]


def add_member(conn: Any, caller: str, owner: str, folder: str, user: Any) -> dict[str, Any]:
    """``POST …/members`` ``{user}`` (owner only): share the folder; then ``members_changed``."""
    owner, folder = check_ids(owner, folder)
    if caller != owner:
        raise fail(403, "forbidden", "owner_only")
    if not isinstance(user, str) or not 0 < len(user) <= 128 or user == owner:
        raise malformed("user")
    with write(conn) as rows:
        if store.account(rows, owner) is None:
            raise fail(409, "not_on")
        if _row(rows, owner, folder) is None:
            raise fail(404, "not_found")
        if not store.user_exists(rows, user):
            raise fail(404, "not_found", "user")
        count = rows.execute("SELECT COUNT(*) FROM e2e_vault_members WHERE owner = ? AND folder_id = ?", (owner, folder)).fetchone()[0]
        if int(count) >= MAX_MEMBERS:
            raise fail(409, "too_many")
        rows.execute(
            "INSERT OR IGNORE INTO e2e_vault_members (owner, folder_id, member, created_at) VALUES (?, ?, ?, ?)",
            (owner, folder, user, now_ms()),
        )
    spaces.members_changed(conn, space_id(owner, folder))
    return members(conn, owner, owner, folder)


def remove_member(conn: Any, caller: str, owner: str, folder: str, user: str) -> dict[str, Any]:
    """``DELETE …/members/<user>``: the owner removes someone, or a member leaves; then ``members_changed``."""
    owner, folder = check_ids(owner, folder)
    if caller not in (owner, user):
        raise fail(403, "forbidden", "owner_only")
    with write(conn) as rows:
        gone = rows.execute(
            "DELETE FROM e2e_vault_members WHERE owner = ? AND folder_id = ? AND member = ?", (owner, folder, user)
        ).rowcount
    if not gone:
        raise fail(404, "not_found")
    spaces.members_changed(conn, space_id(owner, folder))
    return {"removed": user}


# --------------------------------------------------------------------------- guest links


def _share_public(row: Any) -> dict[str, Any]:
    objects = loads(row["objects_json"], [])
    return {
        "id": str(row["id"]),
        "folderId": str(row["folder_id"]),
        "objects": objects,
        "expiresAt": int(row["expires_at"]) if row["expires_at"] is not None else None,
        "revokedAt": int(row["revoked_at"]) if row["revoked_at"] is not None else None,
        "createdAt": int(row["created_at"]),
        "opens": int(row["opens"] or 0),
    }


def create_share(conn: Any, owner: str, body: dict[str, Any]) -> dict[str, Any]:
    """``POST /api/keys/vault-shares`` ``{folderId, objects: [ids] | '*', expiresAt?}`` → ``{id, share}``."""
    folder = body.get("folderId")
    if not isinstance(folder, str) or not FOLDER_RE.match(folder):
        raise malformed("folderId")
    objects = body.get("objects")
    if objects != "*":
        if not isinstance(objects, list) or not 0 < len(objects) <= MAX_SHARE_OBJECTS:
            raise malformed("objects")
        if any(not isinstance(o, str) or not OBJECT_RE.match(o) for o in objects):
            raise malformed("objects")
        objects = list(dict.fromkeys(objects))
    expires = body.get("expiresAt")
    now = now_ms()
    if expires is not None:
        verify.integer(expires, "expiresAt", low=now + 60_000)
    with write(conn) as rows:
        if store.account(rows, owner) is None:
            raise fail(409, "not_on")
        if _row(rows, owner, folder) is None:
            raise fail(404, "not_found", "folder")
        active = rows.execute(
            "SELECT COUNT(*) FROM e2e_vault_shares WHERE owner = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
            (owner, now),
        ).fetchone()[0]
        if int(active) >= MAX_ACTIVE_SHARES:
            raise fail(409, "too_many")
        share_id = wire.b64u(secrets.token_bytes(16))
        rows.execute(
            "INSERT INTO e2e_vault_shares (id, owner, folder_id, objects_json, expires_at, revoked_at, created_at, opens) "
            "VALUES (?, ?, ?, ?, ?, NULL, ?, 0)",
            (share_id, owner, folder, dumps(objects), expires, now),
        )
        row = rows.execute("SELECT * FROM e2e_vault_shares WHERE id = ?", (share_id,)).fetchone()
    return {"id": share_id, "share": _share_public(row)}


def list_shares(conn: Any, owner: str, folder: str | None = None) -> list[dict[str, Any]]:
    """``GET /api/keys/vault-shares[?folderId=]``: the owner's links, newest first."""
    sql = "SELECT * FROM e2e_vault_shares WHERE owner = ?"
    args: list[Any] = [owner]
    if folder:
        sql += " AND folder_id = ?"
        args.append(folder)
    sql += " ORDER BY created_at DESC, id LIMIT 1000"
    return [_share_public(r) for r in ready(conn).execute(sql, args)]


def revoke_share(conn: Any, owner: str, share_id: str) -> dict[str, Any]:
    """``DELETE /api/keys/vault-shares/<id>``: the link stops working (410 ``revoked``); the record stays."""
    with write(conn) as rows:
        row = rows.execute("SELECT * FROM e2e_vault_shares WHERE id = ? AND owner = ?", (share_id, owner)).fetchone()
        if row is None:
            raise fail(404, "not_found")
        if row["revoked_at"] is None:
            rows.execute("UPDATE e2e_vault_shares SET revoked_at = ? WHERE id = ?", (now_ms(), share_id))
        row = rows.execute("SELECT * FROM e2e_vault_shares WHERE id = ?", (share_id,)).fetchone()
    return _share_public(row)


def open_share(conn: Any, share_id: str) -> Any:
    """The link's row, or 404 ``not_found`` / 410 ``revoked`` / 410 ``expired``."""
    if not isinstance(share_id, str) or not SHARE_RE.match(share_id):
        raise fail(404, "not_found")
    rows = ready(conn)
    row = rows.execute("SELECT * FROM e2e_vault_shares WHERE id = ?", (share_id,)).fetchone()
    if row is None or not store.user_exists(rows, str(row["owner"])):
        raise fail(404, "not_found")
    if row["revoked_at"] is not None:
        raise fail(410, "revoked")
    if row["expires_at"] is not None and int(row["expires_at"]) <= now_ms():
        raise fail(410, "expired")
    return row


def public_listing(conn: Any, share_id: str) -> dict[str, Any]:
    """``GET /api/public/vault/<id>`` → ``{objects: [{id, size}], manifest?}`` (the manifest only for ``*``)."""
    row = open_share(conn, share_id)
    owner, folder = str(row["owner"]), str(row["folder_id"])
    wanted = loads(row["objects_json"], [])
    with write(conn) as rows:
        rows.execute("UPDATE e2e_vault_shares SET opens = opens + 1 WHERE id = ?", (share_id,))
    if wanted == "*":
        out: dict[str, Any] = {"objects": list_objects(owner, folder)}
        found = _row(ready(conn), owner, folder)
        if found is not None:
            out["manifest"] = {"rev": int(found["rev"]), "manifest": loads(found["manifest_json"])}
        return out
    objects = []
    for object_id in wanted if isinstance(wanted, list) else []:
        path = object_path(owner, folder, str(object_id))
        if path is not None:
            objects.append({"id": str(object_id), "size": os.path.getsize(path)})
    return {"objects": objects}


def public_object(conn: Any, share_id: str, object_id: str) -> str:
    """The file a guest link may serve for *object_id* (404 when it isn't in the link or isn't there)."""
    row = open_share(conn, share_id)
    wanted = loads(row["objects_json"], [])
    if not OBJECT_RE.match(object_id or "") or (wanted != "*" and object_id not in (wanted or [])):
        raise fail(404, "not_found")
    path = object_path(str(row["owner"]), str(row["folder_id"]), object_id)
    if path is None:
        raise fail(404, "not_found")
    return path


def member_object(conn: Any, viewer: str, owner: str, folder: str, object_id: str) -> str:
    """An object of a folder *viewer* may read (owner, member, or member of a shared parent)."""
    owner, folder = check_ids(owner, folder)
    if not may_read(conn, viewer, owner, folder):
        raise fail(404, "not_found")
    path = object_path(owner, folder, object_id)
    if path is None:
        raise fail(404, "not_found")
    return path
