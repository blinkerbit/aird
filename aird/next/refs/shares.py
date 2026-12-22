"""Read-only copies of someone's own email, event, file or contact for the people of a place.

A share belongs to its owner and follows one place (``ref_shares.place_kind``
and ``place_id``, see :mod:`aird.next.refs.places`): whoever may open the place
may open the share. It goes when the last reference to the item in that place
goes (:func:`drop_unused`), when the place is deleted (:func:`drop_place`) or
when the owner deletes it. "Allow" on an access request makes one for a single
person (place ``person``).

Snapshots (docs/references-api.md, ``POST /api/refs/shares``):

* mail ``{from, to, cc, date, subject, html, text, attachments: [{name, size, type}]}``
  (``html`` already sanitised by the sender's browser; viewers show it the way
  they show received mail). Attachments up to :data:`MAX_COPY_BYTES` are
  copied when their bytes are sent; bigger ones are listed with
  ``ownerOnly: true`` and never copied.
* event ``{title, start, end, timeZone, location, description, attendees}``.
* contact ``{name, emails, phones, org, title, note}``.
* file ``{path, name, size}``: never copied; the owner's file is served while
  it is there.

Copies live under the owner's home in ``.aird-refs/<shareId>/`` (one folder
per person in single-user mode) and count toward the owner's storage quota,
the snapshot itself included.

End-to-end (flag ``e2ee``): a copy for a place that is end-to-end (a chat,
list, poll or meeting whose space is ``e2e``) must be sealed to the place's
key, ``{e2e, files?, start?, movedFrom?}`` (:mod:`aird.next.refs.sealed`); a
plain one is refused (422 ``plain_rejected``). It is stored as given, its
attachments' bytes are the browser's ciphertext, and :func:`public` says where
it opens (``space``, ``field``). A sealed copy is never reused for another
place (it opens only with its own place's key), so a new place needs a
snapshot of its own.
"""

from __future__ import annotations

import json
import logging
import os
import secrets
import shutil
import sqlite3
from typing import Any

from aird.next import flags
from aird.next.refs import kinds, places, registry, sealed, uses
from aird.next.refs.schema import Rows, now_ms, ready

logger = logging.getLogger(__name__)

MB = 1024 * 1024
#: Attachments bigger than this are linked to the original (owner only), never copied.
MAX_COPY_BYTES = 25 * MB
MAX_SNAPSHOT_BYTES = 3 * MB
MAX_ATTACHMENTS = 100
FOLDER = ".aird-refs"
ID_PREFIX = "sh_"


class ShareError(Exception):
    """(HTTP status, ApiError code, detail)."""

    def __init__(self, status: int, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.status = status
        self.code = code
        self.detail = detail


def _quota_on() -> bool:
    return flags.enabled("storage_quotas")


# --------------------------------------------------------------------------- snapshots


def _text(value: Any, limit: int) -> str:
    return value[:limit] if isinstance(value, str) else ""


def _people(value: Any, limit: int = 500) -> list[Any]:
    out: list[Any] = []
    if not isinstance(value, list):
        return out
    for item in value[:limit]:
        if isinstance(item, str):
            out.append(item[:320])
        elif isinstance(item, dict):
            person = {k: _text(item.get(k), 320) for k in ("name", "email", "username", "status") if isinstance(item.get(k), str)}
            if person:
                out.append(person)
    return out


def _strings(value: Any, limit: int, size: int) -> list[str]:
    return [v[:size] for v in value[:limit] if isinstance(v, str)] if isinstance(value, list) else []


def _attachments(value: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not isinstance(value, list):
        return out
    for item in value[:MAX_ATTACHMENTS]:
        if not isinstance(item, dict):
            continue
        size = item.get("size")
        size = int(size) if isinstance(size, (int, float)) and size >= 0 else 0
        entry: dict[str, Any] = {
            "name": _text(item.get("name"), 255) or "attachment",
            "size": size,
            "type": _text(item.get("type"), 128) or "application/octet-stream",
        }
        if size > MAX_COPY_BYTES:
            entry["ownerOnly"] = True
        out.append(entry)
    return out


def _clean_any(kind: str, raw: Any) -> dict[str, Any]:
    """A sealed snapshot as given (:func:`aird.next.refs.sealed.clean_sealed_snapshot`), else :func:`clean_snapshot`."""
    if isinstance(raw, dict) and "e2e" in raw:
        found = sealed.clean_sealed_snapshot(kind, raw)
        if found is None:
            raise ShareError(400, "bad_request", "snapshot")
        return found
    return clean_snapshot(kind, raw)


def clean_snapshot(kind: str, raw: Any) -> dict[str, Any]:
    """The snapshot kept for *kind*: known fields only, each within its limit. Raises :class:`ShareError`."""
    if not isinstance(raw, dict):
        raise ShareError(400, "bad_request", "snapshot")
    if kind == kinds.MAIL:
        snap = {
            "from": _people(raw.get("from"), 20),
            "to": _people(raw.get("to")),
            "cc": _people(raw.get("cc")),
            "date": _text(raw.get("date"), 64),
            "subject": _text(raw.get("subject"), 998),
            "html": _text(raw.get("html"), int(1.5 * MB)),
            "text": _text(raw.get("text"), 1 * MB),
            "attachments": _attachments(raw.get("attachments")),
        }
    elif kind == kinds.EVENT:
        snap = {
            "title": _text(raw.get("title"), 500),
            "start": _text(raw.get("start"), 64),
            "end": _text(raw.get("end"), 64),
            "timeZone": _text(raw.get("timeZone"), 64),
            "location": _text(raw.get("location"), 1000),
            "description": _text(raw.get("description"), 64 * 1024),
            "attendees": _people(raw.get("attendees")),
        }
        # Only when there is one, so an unchanged copy stays equal: where it was
        # before it moved ("Moved to Thu"), and that it's all day.
        if _text(raw.get("movedFrom"), 64):
            snap["movedFrom"] = _text(raw.get("movedFrom"), 64)
        if raw.get("allDay") is True:
            snap["allDay"] = True
    elif kind == kinds.CONTACT:
        snap = {
            "name": _text(raw.get("name"), 300),
            "emails": _strings(raw.get("emails"), 50, 320),
            "phones": _strings(raw.get("phones"), 50, 64),
            "org": _text(raw.get("org"), 300),
            "title": _text(raw.get("title"), 300),
            "note": _text(raw.get("note"), 8 * 1024),
        }
    else:
        raise ShareError(400, "bad_request", "kind")
    if len(json.dumps(snap, ensure_ascii=False).encode("utf-8")) > MAX_SNAPSHOT_BYTES:
        raise ShareError(413, "too_large", "snapshot")
    return snap


# --------------------------------------------------------------------------- where copies live


def _home(username: str) -> str:
    from aird.core.user_storage import ensure_user_home_layout, user_home_for_username

    home = user_home_for_username(username)
    ensure_user_home_layout(home)
    return home


def folder_rel(username: str, share_id: str) -> str:
    import aird.constants as constants
    from aird.core.security import sanitize_username_for_folder

    if constants.MULTI_USER:
        return f"{FOLDER}/{share_id}"
    return f"{FOLDER}/{sanitize_username_for_folder(username) or 'user'}/{share_id}"


def abs_dir(username: str, rel: str) -> str:
    """The share's folder; ValueError for anything outside the owner's ``.aird-refs``."""
    clean = (rel or "").replace("\\", "/").strip("/")
    parts = clean.split("/")
    if not clean or ".." in parts or parts[0] != FOLDER:
        raise ValueError("not a refs path")
    home = os.path.realpath(_home(username))
    path = os.path.realpath(os.path.join(home, *parts))
    if not path.startswith(home + os.sep):
        raise ValueError("path escapes the home")
    return path


def _vault_path(rel_path: str) -> bool:
    from aird.core.user_storage import is_vault_rel

    return is_vault_rel(str(rel_path or "").replace("\\", "/").strip("/"))


def owner_file(owner: str, rel_path: str, conn: Any = None) -> str | None:
    """The owner's own file at *rel_path*, or None when it isn't there.

    The path is as Files shows it: in their Files root, or in a folder an admin
    mounted for them (needs *conn* to know the mounts).
    """
    from aird.core.browse_paths import mounts_for_username, resolve_rel
    from aird.core.bulk.paths import user_root_for_username

    clean = str(rel_path or "").replace("\\", "/").strip("/")
    if not clean or clean.startswith("@") or ".." in clean.split("/"):
        return None
    if _vault_path(clean):
        return None  # Encrypted storage: only ciphertext, never shared as a file
    try:
        mounts = mounts_for_username(conn, owner) if conn is not None else []
    except Exception:  # noqa: BLE001 - no mounts known: the Files root alone
        mounts = []
    full, _confine = resolve_rel(os.path.abspath(user_root_for_username(owner)), clean, mounts)
    if not full or not os.path.isfile(full):
        return None
    return full


# --------------------------------------------------------------------------- rows


def new_id() -> str:
    return ID_PREFIX + secrets.token_hex(10)


def get(conn: Any, share_id: str) -> sqlite3.Row | None:
    return ready(conn).execute("SELECT * FROM ref_shares WHERE id = ?", (str(share_id),)).fetchone()


def snapshot_of(row: sqlite3.Row) -> dict[str, Any]:
    try:
        value = json.loads(row["snapshot_json"] or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def may_see(conn: Any, viewer: str, row: sqlite3.Row | None) -> bool:
    if row is None or not viewer:
        return False
    if str(row["owner"]) == viewer:
        return True
    return places.may_view(ready(conn), viewer, str(row["place_kind"]), str(row["place_id"]))


def for_viewer(conn: Any, viewer: str, kind: str, name: str) -> sqlite3.Row | None:
    """A share of (kind, name) that *viewer* (not its owner) may open, newest first."""
    rows = ready(conn)
    for row in rows.execute(
        "SELECT * FROM ref_shares WHERE kind = ? AND name = ? ORDER BY created_at DESC LIMIT 50", (kind, name)
    ).fetchall():
        if str(row["owner"]) != viewer and may_see(rows, viewer, row):
            return row
    return None


def latest_snapshot(conn: Any, kind: str, name: str, *, plain: bool = False) -> dict[str, Any] | None:
    """The newest copy's snapshot; with *plain*, the newest one that isn't sealed (to copy for another place)."""
    rows = ready(conn).execute(
        "SELECT snapshot_json FROM ref_shares WHERE kind = ? AND name = ? ORDER BY created_at DESC LIMIT 20", (kind, name)
    ).fetchall()
    for row in rows:
        snap = snapshot_of(row)
        if not plain or not sealed.is_sealed_snapshot(snap):
            return snap
    return None


def public(row: sqlite3.Row, conn: Any = None) -> dict[str, Any]:
    """The share as the API answers it; a sealed one adds ``space`` and ``field`` (where its snapshot opens)."""
    snap = snapshot_of(row)
    out: dict[str, Any] = {
        "id": str(row["id"]),
        "kind": str(row["kind"]),
        "name": str(row["name"]),
        "owner": str(row["owner"]),
        "place": {"kind": str(row["place_kind"]), "id": str(row["place_id"])},
        "createdAt": int(row["created_at"]),
        "snapshot": snap,
    }
    if sealed.is_sealed_snapshot(snap):
        space = sealed.place_space(ready(conn), str(row["place_kind"]), str(row["place_id"])) if conn is not None else None
        if space is None:
            space = f"{sealed.PLACE_SPACES.get(str(row['place_kind']), '')}:{row['place_id']}"
        out["space"] = space
        out["field"] = sealed.share_field(str(row["kind"]), str(row["name"]))
    return out


def _charge(conn: Rows, owner: str, nbytes: int) -> None:
    if nbytes <= 0:
        return
    from aird.db.quota import reserve_user_bytes

    if not reserve_user_bytes(conn.conn, owner, nbytes, enforce=_quota_on()):
        raise ShareError(413, "quota_exceeded")


def _refund(conn: Rows, owner: str, nbytes: int) -> None:
    if nbytes > 0:
        from aird.db.quota import update_user_used_bytes

        update_user_used_bytes(conn.conn, owner, -nbytes)


def create(
    conn: Any,
    *,
    owner: str,
    kind: str,
    name: str,
    place_kind: str,
    place_id: str,
    snapshot: Any = None,
    check_place: bool = True,
) -> sqlite3.Row:
    """Share the owner's (kind, name) with a place. The same item and place twice gives the same share.

    Raises :class:`ShareError`: 404 when the name isn't the owner's (looks the
    same as no such name), 403 when the owner can't open the place, 400/413
    for snapshots.
    """
    rows = ready(conn)
    if kind not in kinds.PERSONAL:
        raise ShareError(400, "bad_request", "kind")
    entry = registry.lookup(rows, kind, name)
    if entry is None or str(entry["owner"]) != owner:
        raise ShareError(404, "not_found")
    if not places.known(place_kind):
        raise ShareError(400, "bad_request", "place")
    place_kind, place_id = places.root(place_kind, str(place_id or ""))
    if not place_id or len(place_id) > 512:
        raise ShareError(400, "bad_request", "place")
    if check_place and not places.may_view(rows, owner, place_kind, place_id):
        raise ShareError(403, "forbidden", "place")
    existing = rows.execute(
        "SELECT * FROM ref_shares WHERE kind = ? AND name = ? AND owner = ? AND place_kind = ? AND place_id = ?",
        (kind, name, owner, place_kind, place_id),
    ).fetchone()
    if existing is not None:
        return existing
    space = sealed.place_space(rows, place_kind, place_id)
    e2e_place = sealed.space_e2e(rows, space)
    if kind == kinds.FILE:
        # Ordinary Files stay readable (docs/e2ee-plan.md): the copy is only where the file is.
        path = str(entry["target_id"])
        if _vault_path(path):
            raise ShareError(403, "vault_refused", "file")
        full = owner_file(owner, path, rows)
        if full is None:
            raise ShareError(404, "not_found", "file")
        snap: dict[str, Any] = {"path": path, "name": os.path.basename(path), "size": os.path.getsize(full)}
    else:
        if snapshot is None:
            # A sealed copy opens only with its own place's key: never reused.
            snapshot = None if e2e_place else latest_snapshot(rows, kind, name, plain=True)
            if snapshot is None:
                raise ShareError(409, "conflict", "snapshot_needed")
        if e2e_place:
            sealed.require_sealed_snapshot(rows, str(space), snapshot)
        elif space is None and sealed.is_sealed_snapshot(snapshot):
            raise ShareError(400, "bad_request", "snapshot")  # nobody there holds a key to open it
        snap = _clean_any(kind, snapshot) if sealed.e2ee.on() else clean_snapshot(kind, snapshot)
    share_id = new_id()
    body = json.dumps(snap, separators=(",", ":"), ensure_ascii=False)
    counted = len(body.encode("utf-8")) if kind != kinds.FILE else 0
    _charge(rows, owner, counted)
    try:
        rows.execute(
            "INSERT INTO ref_shares (id, kind, name, owner, place_kind, place_id, snapshot_json, blob_dir, bytes, created_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?)",
            (share_id, kind, name, owner, place_kind, place_id, body, folder_rel(owner, share_id), counted, now_ms()),
        )
        rows.commit()
    except BaseException:
        _refund(rows, owner, counted)
        raise
    fresh = get(rows, share_id)
    assert fresh is not None
    from aird.next.refs import live

    live.changed(places.people_of(rows, place_kind, place_id, viewer=owner) - {owner})
    return fresh


def store_file(conn: Any, row: sqlite3.Row, index: int, data: bytes) -> dict[str, Any]:
    """Copy attachment *index* of a mail share. Raises :class:`ShareError`. Returns the attachment entry."""
    rows = ready(conn)
    if str(row["kind"]) != kinds.MAIL:
        raise ShareError(400, "bad_request", "kind")
    snap = snapshot_of(row)
    files = snap.get("files" if sealed.is_sealed_snapshot(snap) else "attachments") or []
    if not isinstance(index, int) or not 0 <= index < len(files):
        raise ShareError(404, "not_found", "attachment")
    entry = files[index]
    if entry.get("ownerOnly") or len(data) > MAX_COPY_BYTES:
        raise ShareError(413, "too_large", "attachment")
    owner = str(row["owner"])
    try:
        folder = abs_dir(owner, str(row["blob_dir"]))
    except ValueError:
        raise ShareError(500, "internal") from None
    target = os.path.join(folder, str(index))
    before = os.path.getsize(target) if os.path.isfile(target) else 0
    _charge(rows, owner, len(data))
    try:
        os.makedirs(folder, exist_ok=True)
        part = target + ".part"
        with open(part, "wb") as handle:
            handle.write(data)
        os.replace(part, target)
    except OSError:
        _refund(rows, owner, len(data))
        logger.warning("refs: could not store attachment %s of %s", index, row["id"], exc_info=True)
        raise ShareError(503, "unavailable", "storage") from None
    _refund(rows, owner, before)
    entry["size"] = len(data)
    entry["stored"] = True
    body = json.dumps(snap, separators=(",", ":"), ensure_ascii=False)
    rows.execute(
        "UPDATE ref_shares SET snapshot_json = ?, bytes = bytes + ? WHERE id = ?",
        (body, len(data) - before, row["id"]),
    )
    rows.commit()
    return entry


def file_to_serve(row: sqlite3.Row, index: int, viewer: str, conn: Any = None) -> tuple[str, str, str] | None:
    """(path, content type, file name) of a share's file *index* for *viewer*, or None."""
    snap = snapshot_of(row)
    owner = str(row["owner"])
    if str(row["kind"]) == kinds.FILE:
        if index != 0:
            return None
        full = owner_file(owner, str(snap.get("path") or ""), conn)
        if full is None:
            return None
        import mimetypes

        name = os.path.basename(full)
        return full, mimetypes.guess_type(name)[0] or "application/octet-stream", name
    locked = sealed.is_sealed_snapshot(snap)
    files = snap.get("files" if locked else "attachments") or []
    if not 0 <= index < len(files):
        return None
    entry = files[index]
    if entry.get("ownerOnly") and viewer != owner:
        return None
    if not entry.get("stored"):
        return None
    try:
        path = os.path.join(abs_dir(owner, str(row["blob_dir"])), str(index))
    except ValueError:
        return None
    if not os.path.isfile(path):
        return None
    if locked:
        # Ciphertext the browser opens; its name and type are inside the sealed snapshot.
        return path, "application/octet-stream", f"attachment-{index}.e2e"
    return path, str(entry.get("type") or "application/octet-stream"), str(entry.get("name") or "attachment")


def delete(conn: Any, row: sqlite3.Row) -> bool:
    """Remove a share: its row, its copied files and the storage they held."""
    rows = ready(conn)
    gone = rows.execute("DELETE FROM ref_shares WHERE id = ?", (row["id"],)).rowcount
    rows.commit()
    if not gone:
        return False
    owner = str(row["owner"])
    try:
        folder = abs_dir(owner, str(row["blob_dir"]))
        if os.path.isdir(folder):
            shutil.rmtree(folder, ignore_errors=True)
    except (ValueError, OSError):
        logger.warning("refs: could not delete the files of share %s", row["id"], exc_info=True)
    _refund(rows, owner, int(row["bytes"] or 0))
    from aird.next.refs import live

    live.changed(places.people_of(rows, str(row["place_kind"]), str(row["place_id"]), viewer=owner) | {owner})
    return True


def _candidate_places(conn: Rows, place_kind: str, place_id: str) -> list[tuple[str, str]]:
    found = [places.root(place_kind, place_id)]
    if place_kind == places.LINE:
        line = places.line_row(conn, place_id)
        if line is not None:
            found.append((places.LIST, str(line["list_id"])))
    return found


def drop_unused(conn: Any, removed: list[tuple[str, str]], place_kind: str, place_id: str) -> int:
    """References to these personal items left this place: drop shares no reference holds up any more."""
    if not removed:
        return 0
    rows = ready(conn)
    dropped = 0
    for kind, name in removed:
        for share_place_kind, share_place_id in _candidate_places(rows, place_kind, place_id):
            for share in rows.execute(
                "SELECT * FROM ref_shares WHERE kind = ? AND name = ? AND place_kind = ? AND place_id = ?",
                (kind, name, share_place_kind, share_place_id),
            ).fetchall():
                if uses.uses_in_scope(rows, kind, name, share_place_kind, share_place_id) == 0 and delete(rows, share):
                    dropped += 1
    return dropped


def drop_place(conn: Any, place_kind: str, place_id: str) -> int:
    """The place is gone: every share that followed it goes."""
    rows = ready(conn)
    dropped = 0
    for share in rows.execute(
        "SELECT * FROM ref_shares WHERE place_kind = ? AND place_id = ?", (place_kind, str(place_id))
    ).fetchall():
        if delete(rows, share):
            dropped += 1
    return dropped
