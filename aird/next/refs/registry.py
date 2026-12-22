"""Short names for things that have none of their own: groups, list lines, emails, events, files, contacts.

A minted name is ``slugify(title)`` plus ``-`` and 4 random hex characters
(``invoice-march-dec19-ab12``, see :mod:`aird.plugins.collab.slugs`). Lists,
polls and meetings keep their slugs, people their usernames and tags their
names, so they are never minted.

Personal kinds (mail, event, file, contact) are minted per owner: the same
email referenced twice by its owner keeps one name, and only that owner opens
it (others through a share). Groups and lines are minted once for everyone.

A sealed title (``e2e1.…``, end-to-end encryption) is stored as given and the
name is random (``k7f3qz-ab12``), never made from the title: the server can't
read it, and a name must not leak it. Tags whose names are sealed get a random
name the same way (kind ``tag``, one name per tag for everyone), since their
token can't be made from the name either (see :mod:`aird.next.refs.sealed`).
"""

from __future__ import annotations

import json
import secrets
import sqlite3
from typing import Any

from aird.next.refs import kinds, sealed
from aird.next.refs.schema import now_ms, ready

TITLE_MAX = 300
_RANDOM = "abcdefghijklmnopqrstuvwxyz0123456789"


class RegistryError(ValueError):
    pass


def _owner_key(kind: str, owner: str) -> str:
    return "" if kind in kinds.SHARED_NAMES or kind == kinds.TAG else str(owner or "")


def random_name() -> str:
    """A name that says nothing about its item: a letter, then five letters or digits (``k7f3qz``)."""
    return secrets.choice(_RANDOM[:26]) + "".join(secrets.choice(_RANDOM) for _ in range(5))


def _clean(title: Any) -> str:
    return sealed.clean_title(title, TITLE_MAX)


def mint(conn: Any, *, kind: str, target_id: str, account_id: str | None = None, owner: str, title: str) -> str:
    """The short name of *target_id*; made on first use. Raises :class:`RegistryError`.

    With a sealed *title* the name is random (:func:`random_name`); a tag is minted only then.
    """
    is_sealed = sealed.is_sealed(str(title or "").strip())
    if kind not in kinds.MINTED and not (kind == kinds.TAG and is_sealed):
        raise RegistryError("kind")
    target = str(target_id or "")
    if not target or len(target) > 4096 or any(ord(ch) < 32 for ch in target):
        raise RegistryError("id")
    owner = _owner_key(kind, owner)
    if kind in kinds.PERSONAL and not owner:
        raise RegistryError("owner")
    account = str(account_id or "")[:256]
    clean_title = _clean(title)
    rows = ready(conn)
    found = rows.execute(
        "SELECT name, title FROM ref_names WHERE kind = ? AND target_id = ? AND owner = ? AND account_id = ? "
        "ORDER BY created_at LIMIT 1",
        (kind, target, owner, account),
    ).fetchone()
    if found is not None:
        if clean_title and clean_title != found["title"]:
            rows.execute("UPDATE ref_names SET title = ? WHERE kind = ? AND name = ?", (clean_title, kind, found["name"]))
            rows.commit()
        return str(found["name"])
    from aird.plugins.collab.slugs import slugify

    base = slugify(clean_title or kind) if not is_sealed else ""
    for _attempt in range(12):
        name = f"{base}-{secrets.token_hex(2)}" if base else f"{random_name()}-{secrets.token_hex(2)}"
        if not kinds.SHORT_RE.fullmatch(name):
            name = f"{kind}-{secrets.token_hex(2)}"
        try:
            rows.execute(
                "INSERT INTO ref_names (kind, name, target_id, account_id, owner, title, created_at) VALUES (?,?,?,?,?,?,?)",
                (kind, name, target, account, owner, clean_title, now_ms()),
            )
        except sqlite3.IntegrityError:
            continue
        rows.commit()
        return name
    raise RegistryError("no_name")


def lookup(conn: Any, kind: str, name: str) -> sqlite3.Row | None:
    """The ``ref_names`` row of (*kind*, *name*), or None."""
    if not isinstance(name, str) or not name:
        return None
    return ready(conn).execute("SELECT * FROM ref_names WHERE kind = ? AND name = ?", (kind, name)).fetchone()


def name_for(conn: Any, kind: str, target_id: str, owner: str = "") -> str | None:
    """The name already minted for *target_id* (by *owner* for personal kinds), or None. Never mints."""
    row = ready(conn).execute(
        "SELECT name FROM ref_names WHERE kind = ? AND target_id = ? AND owner = ? ORDER BY created_at LIMIT 1",
        (kind, str(target_id), _owner_key(kind, owner)),
    ).fetchone()
    return str(row["name"]) if row else None


def rename_target(conn: Any, kind: str, old_id: str, new_id: str, *, owner: str | None = None) -> int:
    """A file (or folder) moved in Aird: every name minted for it, or for anything under it, follows.

    *owner* limits it to one person's names (paths are per person). Shared
    copies of a file (``ref_shares`` snapshots ``{path}``) follow too. Returns
    how many names moved.
    """
    old, new = str(old_id or "").strip("/"), str(new_id or "").strip("/")
    if not old or not new or old == new:
        return 0
    rows = ready(conn)
    sql = (
        "SELECT kind, name, target_id, owner FROM ref_names WHERE kind = ? "
        "AND (target_id = ? OR substr(target_id, 1, ?) = ?)"
    )
    args: list[Any] = [kind, old, len(old) + 1, old + "/"]
    if owner is not None:
        sql += " AND owner = ?"
        args.append(owner)
    moved = 0
    for row in rows.execute(sql, args).fetchall():
        target = str(row["target_id"])
        fresh = new + target[len(old) :]
        rows.execute("UPDATE ref_names SET target_id = ? WHERE kind = ? AND name = ?", (fresh, row["kind"], row["name"]))
        for share in rows.execute(
            "SELECT id, snapshot_json FROM ref_shares WHERE kind = ? AND name = ? AND owner = ?",
            (row["kind"], row["name"], row["owner"]),
        ).fetchall():
            try:
                snap = json.loads(share["snapshot_json"] or "{}")
            except ValueError:
                continue
            if isinstance(snap, dict) and "path" in snap:
                snap["path"] = fresh
                rows.execute("UPDATE ref_shares SET snapshot_json = ? WHERE id = ?", (json.dumps(snap), share["id"]))
        moved += 1
    rows.commit()
    return moved


def retitle(conn: Any, kind: str, target_id: str, title: str, *, owner: str | None = None) -> int:
    """The item's title changed: chips that read their title from the registry show the new one (sealed ones as given)."""
    clean = _clean(title)
    if not clean:
        return 0
    rows = ready(conn)
    sql = "UPDATE ref_names SET title = ? WHERE kind = ? AND target_id = ?"
    args: list[Any] = [clean, kind, str(target_id)]
    if owner is not None:
        sql += " AND owner = ?"
        args.append(_owner_key(kind, owner))
    changed = rows.execute(sql, args).rowcount
    rows.commit()
    return int(changed or 0)
