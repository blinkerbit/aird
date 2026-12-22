"""What Files tells the rest of Aird after a file changes, so automatic tags and references follow it.

The file routes (:mod:`aird.handlers.file_op_handlers`) call these once the
change is on disk:

* :func:`written`: a file was uploaded (every upload path ends in
  ``finalize_upload_to_disk``) or saved in the editor. Its type tags
  (``photo``, ``document``, ``large`` …) are worked out again.
* :func:`moved`: renamed or moved in Aird. Its tags follow
  (:func:`aird.next.tags.auto.moved`), and so does every reference to it
  (:func:`aird.next.refs.registry.rename_target`), a folder's contents too. A
  file renamed outside Aird is not seen here, so its references show "Moved or
  deleted" (the web's "Find by name" points them at it again).
* :func:`deleted`: it loses its tags (a folder: everything in it).
* :func:`copied`: the copy gets only what it is (type tags), not where it came
  from (:func:`aird.next.tags.auto.copied`).

Paths are browse paths, as the routes take them: ``Work/a.pdf``, a mount's
``Media/2024/b.jpg`` (an admin's mount or a cloud folder mounted the same way,
which follows the same rules), or ``@ana/Shared/c.txt`` for a file of ana's
that one of her tags lets the person change. That one is ana's item, at
``Shared/c.txt``: tags and references are kept per owner.

Every function opens its own short connection to Aird's database (the routes
run on the IO loop and in upload threads; the worker's shared connection is
never committed from here) and **never raises**: a failure is logged and the
file operation stays done.
"""

from __future__ import annotations

import logging
import os
import sqlite3
from collections.abc import Callable
from typing import Any

logger = logging.getLogger(__name__)


def clean_rel(rel: Any) -> str:
    """A browse path without leading, trailing or doubled slashes ('' when it isn't one)."""
    text = str(rel or "").replace("\\", "/")
    return "/".join(part for part in text.split("/") if part and part != ".")


def owner_path(username: str, rel: Any, *, literal: bool = False) -> tuple[str, str]:
    """(owner, path in the owner's files) for a browse path: ``@ana/x`` is ana's ``x``.

    *literal*: the route resolved the path in the person's own files only
    (uploads, ``/api/bulk``), where ``@ana`` is just a folder's name.
    """
    norm = clean_rel(rel)
    if literal:
        return str(username or ""), norm
    first, _sep, rest = norm.partition("/")
    if first.startswith("@") and len(first) > 1:
        return first[1:].strip(), rest
    return str(username or ""), norm


def _connect() -> sqlite3.Connection | None:
    import aird.constants as constants

    path = getattr(constants, "DB_PATH", None)
    if not path:
        return None
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def _run(name: str, work: Callable[[sqlite3.Connection], Any]) -> bool:
    """Run *work* on a fresh connection; log and swallow any failure."""
    try:
        conn = _connect()
    except Exception:  # noqa: BLE001 - never break the file operation
        logger.warning("files.hooks: %s could not open the database", name, exc_info=True)
        return False
    if conn is None:
        return False
    try:
        work(conn)
        return True
    except Exception:  # noqa: BLE001
        logger.warning("files.hooks: %s failed", name, exc_info=True)
        return False
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


def _tell(conn: sqlite3.Connection, owner: str, path: str) -> None:
    """The owner's tabs, and those of the places a moved file is shared with, resolve their chips again."""
    from aird.next.refs import live, places
    from aird.next.refs.schema import ready

    rows = ready(conn)
    people = {owner}
    for share in rows.execute(
        "SELECT s.place_kind, s.place_id FROM ref_shares s JOIN ref_names n ON n.kind = s.kind AND n.name = s.name "
        "WHERE s.kind = 'file' AND s.owner = ? AND (n.target_id = ? OR substr(n.target_id, 1, ?) = ?) LIMIT 200",
        (owner, path, len(path) + 1, path + "/"),
    ).fetchall():
        people |= places.people_of(rows, str(share[0]), str(share[1]), viewer=owner)
    live.changed(people)


def written(username: str, rel: Any, abs_path: str | None = None, *, literal: bool = False) -> bool:
    """A file was added or rewritten at browse path *rel*: tag what it is. Never raises."""
    owner, path = owner_path(username, rel, literal=literal)
    if not owner or not path:
        return False
    if abs_path is not None and not os.path.isfile(abs_path):
        return False

    def work(conn: sqlite3.Connection) -> None:
        from aird.next.tags import auto

        auto.file_changed(conn, owner, path, abs_path)

    return _run("written", work)


def moved(username: str, old_rel: Any, new_rel: Any) -> bool:
    """*old_rel* is now *new_rel* (a rename or a move in Aird): tags and references follow. Never raises."""
    old_owner, old = owner_path(username, old_rel)
    new_owner, new = owner_path(username, new_rel)
    if not old_owner or not new_owner or not old or not new or (old_owner, old) == (new_owner, new):
        return False
    if old_owner != new_owner:
        # Into someone else's files (through their tag): it left the first person's files.
        return deleted(username, old_rel)

    def work(conn: sqlite3.Connection) -> None:
        from aird.next.refs import registry
        from aird.next.tags import auto

        auto.moved(conn, old_owner, "file", old, new)
        if registry.rename_target(conn, "file", old, new, owner=old_owner):
            # Chips show the file's current name.
            registry.retitle(conn, "file", new, os.path.basename(new), owner=old_owner)
            _tell(conn, old_owner, new)

    return _run("moved", work)


def deleted(username: str, rel: Any, *, literal: bool = False) -> bool:
    """The file (or folder, with everything in it) at *rel* is gone: it loses its tags. Never raises.

    References to it stay and show "Moved or deleted"; nothing is shared from
    a file that isn't there.
    """
    owner, path = owner_path(username, rel, literal=literal)
    if not owner or not path:
        return False

    def work(conn: sqlite3.Connection) -> None:
        from aird.next.tags import auto

        auto.deleted(conn, owner, "file", path)

    return _run("deleted", work)


def copied(username: str, src_rel: Any, dst_rel: Any, abs_dst: str | None = None) -> bool:
    """*src_rel* was copied to *dst_rel*: the copy gets type tags only. Never raises."""
    src_owner, src = owner_path(username, src_rel)
    dst_owner, dst = owner_path(username, dst_rel)
    if not src_owner or not dst_owner or not src or not dst:
        return False

    def work(conn: sqlite3.Connection) -> None:
        from aird.next.tags import auto

        if src_owner == dst_owner:
            auto.copied(conn, dst_owner, src, dst)
        if abs_dst is not None and os.path.isfile(abs_dst):
            # A single file: what it is, worked out afresh (the source may never have been tagged).
            auto.file_changed(conn, dst_owner, dst, abs_dst)

    return _run("copied", work)


def uploaded(username: str, upload_dir: Any, abs_path: str) -> bool:
    """An upload landed at *abs_path* in folder *upload_dir* (resolved in the person's own files). Never raises."""
    try:
        rel = upload_rel(upload_dir, os.path.basename(str(abs_path or "")))
    except Exception:  # noqa: BLE001
        return False
    return written(username, rel, abs_path, literal=True)


def upload_rel(upload_dir: Any, filename: Any) -> str:
    """The browse path an upload lands at: its folder and the file's own name."""
    name = os.path.basename(str(filename or "").replace("\\", "/"))
    folder = clean_rel(upload_dir)
    return f"{folder}/{name}" if folder else name
