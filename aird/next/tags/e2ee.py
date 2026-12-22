"""Tag names, end to end (docs/build-notes/e2ee-built-G.md, "Tags").

The rule:

* A **personal tag** (no people, no groups: only its owner uses it) has its name
  sealed in the owner's own space ``self:<owner>``.
* An **access tag** (shared with people or groups) has its own space
  ``tag:<id>``, whose members are the people who may read the name: the owner,
  its people and its groups' members, less its exceptions (the same set that
  may open what it is on). Its name is sealed there once that space is end to
  end; until then (someone on it hasn't turned encryption on) it stays plain,
  so everyone on it can still read it, and the badge says who is missing.
* **Automatic tags** never have sealed names (their names are fixed keys) and
  work on metadata only.

A sealed name is the sealed field (format §6.1) ``tag:<id>:name``. The space it
was sealed in is kept in ``next_tag_names`` (``user_tags`` belongs to another
owner), and every tag answer whose name is sealed says it as ``nameSpace``.
The server never reads, compares, searches or derives anything from a sealed
name: duplicate names are checked on the device, ``#tag`` and ``@@group``
tokens come from the device or are random, and notifications use fallback words.

Everything here is inert while the ``e2ee`` flag is off.
"""

from __future__ import annotations

import hashlib
import logging
import sqlite3
import time
from collections.abc import Iterable
from typing import Any

from aird.next.refs import e2ee as shared

logger = logging.getLogger(__name__)

KIND = "tag"
#: Longest sealed name accepted (a 64-character name in 4-byte characters seals to about 380).
SEALED_MAX = 1024
#: What people who can't open a sealed name are shown instead (never the ciphertext).
FALLBACK_NAME = "🔒 Tag"
#: Fallback words for notifications about a place whose title is sealed.
FALLBACK_PLACE = "it"
FALLBACK_TAG = "a tag"
FALLBACK_GROUP = "the group"
#: A group chat whose title is sealed, in group answers (other sections show the name as it is).
FALLBACK_GROUP_NAME = "🔒 Group"
#: The sealed-field name of a chat's title in ``chat:<id>`` (docs/e2ee-format.md §6.3; builder D's).
CHAT_TITLE_FIELD = "title"
#: Sealed-field names of the titles Tags lists (the sections' own fields; docs/build-notes/e2ee-built-G.md).
TITLE_FIELDS = {"poll": "question", "list": "title", "meet": "title"}
#: Batch size of the migration route.
SEAL_BATCH = 50

SCHEMA = (
    "CREATE TABLE IF NOT EXISTS next_tag_names ("
    " tag_id INTEGER PRIMARY KEY,"
    " space TEXT NOT NULL,"
    " updated_at INTEGER NOT NULL)"
)

on = shared.on
is_sealed = shared.is_sealed


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute(SCHEMA)


def name_field(tag_id: int) -> str:
    return f"tag:{int(tag_id)}:name"


def self_space(owner: str) -> str:
    return f"self:{owner}"


def tag_space(tag_id: int) -> str:
    return f"{KIND}:{int(tag_id)}"


def readable(text: Any, fallback: str) -> str:
    """*text*, or *fallback* when it is sealed (server-made words never quote ciphertext)."""
    value = str(text or "")
    return fallback if is_sealed(value) else value


def version(name: Any) -> str:
    """The migration's If-Match: a short digest of the stored name (changes with every rename)."""
    return hashlib.sha256(str(name or "").encode("utf-8")).hexdigest()[:16]


# --------------------------------------------------------------------------- the space kind


def members(conn: Any, ref_id: str) -> set[str]:
    """Who may hold ``tag:<id>``'s key: everyone who may read the tag's name (its owner included)."""
    if not str(ref_id).isdigit():
        return set()
    from aird.next.tags import groups

    found = groups._tag(conn, int(ref_id))
    if found is None or found[2]:
        return set()
    return groups._tag_members(conn, int(ref_id), 1, frozenset())


def register() -> None:
    """``keys.register_space_kind('tag', …)``; safe to call again."""
    try:
        from aird.next import keys

        keys.register_space_kind(KIND, members)
    except Exception:
        logger.warning("tags: could not register the tag space kind", exc_info=True)


register()


def members_changed(conn: Any, tag_id: int) -> None:
    """After people, groups or exceptions changed (flag on only; never raises)."""
    if not on():
        return
    from aird.next import keys

    keys.members_changed(conn, tag_space(tag_id))


def forget(conn: Any, tag_id: int) -> None:
    """The tag was deleted: drop its space and where its name was sealed (flag on only)."""
    if not on():
        return
    try:
        from aird.next import keys

        keys.forget_space(conn, tag_space(tag_id))
    except Exception:
        logger.warning("tags: forgetting the space of tag %s failed", tag_id, exc_info=True)
    try:
        ensure_schema(conn)
        conn.execute("DELETE FROM next_tag_names WHERE tag_id = ?", (int(tag_id),))
        conn.commit()
    except sqlite3.Error:
        logger.debug("tags: could not forget the name space of %s", tag_id, exc_info=True)


# --------------------------------------------------------------------------- where a name was sealed


def spaces_of(conn: sqlite3.Connection, tag_ids: Iterable[int]) -> dict[int, str]:
    ids = sorted({int(t) for t in tag_ids})
    out: dict[int, str] = {}
    if not ids:
        return out
    try:
        ensure_schema(conn)
        for start in range(0, len(ids), 400):
            chunk = ids[start : start + 400]
            marks = ",".join("?" * len(chunk))
            for row in conn.execute(f"SELECT tag_id, space FROM next_tag_names WHERE tag_id IN ({marks})", tuple(chunk)):
                out[int(row[0])] = str(row[1])
    except sqlite3.Error:
        logger.debug("tags: could not read name spaces", exc_info=True)
    return out


def space_of(conn: sqlite3.Connection, tag_id: int, owner: str) -> str:
    """The space *tag_id*'s sealed name opens with (its owner's ``self:`` when nothing was recorded)."""
    return spaces_of(conn, [tag_id]).get(int(tag_id)) or self_space(owner)


def remember(conn: sqlite3.Connection, tag_id: int, space: str | None) -> None:
    """Record (or, for a plain name, clear) where *tag_id*'s name was sealed. Commits."""
    ensure_schema(conn)
    if space:
        conn.execute(
            "INSERT INTO next_tag_names (tag_id, space, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(tag_id) DO UPDATE SET space = excluded.space, updated_at = excluded.updated_at",
            (int(tag_id), space, int(time.time() * 1000)),
        )
    else:
        conn.execute("DELETE FROM next_tag_names WHERE tag_id = ?", (int(tag_id),))
    conn.commit()


def is_shared(conn: sqlite3.Connection, tag_id: int) -> bool:
    """Whether the tag has people or groups (an access tag)."""
    rows = conn.execute("SELECT 1 FROM user_tag_members WHERE tag_id = ? LIMIT 1", (int(tag_id),)).fetchone()
    if rows is not None:
        return True
    try:
        return conn.execute("SELECT 1 FROM user_tag_groups WHERE tag_id = ? LIMIT 1", (int(tag_id),)).fetchone() is not None
    except sqlite3.OperationalError:
        return False


# --------------------------------------------------------------------------- checking a written name


class NameRefused(Exception):
    """(status, code, detail) for the tags store to answer with."""

    def __init__(self, status: int, code: str, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.code = code
        self.detail = detail


def allowed_spaces(owner: str, tag_id: int | None) -> set[str]:
    return {self_space(owner)} | ({tag_space(tag_id)} if tag_id else set())


def check_sealed(conn: sqlite3.Connection, owner: str, tag_id: int | None, name: str, name_space: Any) -> str:
    """A sealed name's space (``self:<owner>`` or ``tag:<id>``, end to end now), or NameRefused."""
    if len(name) > SEALED_MAX:
        raise NameRefused(400, "bad_request", "name")
    if not isinstance(name_space, str) or name_space not in allowed_spaces(owner, tag_id):
        raise NameRefused(400, "bad_request", "nameSpace")
    if not shared.space_e2e(conn, name_space):
        raise NameRefused(409, "not_e2e", "nameSpace")
    return name_space


def check_plain(conn: sqlite3.Connection, owner: str, tag_id: int | None, *, shared_after: bool) -> None:
    """Refuse a plain name where the tag's name space is end to end (422 ``plain_rejected``).

    That space is ``tag:<id>`` for an access tag and ``self:<owner>`` for a
    personal one (or a new tag, which has no id yet).
    """
    if not on():
        return
    from aird.next import keys

    target = tag_space(tag_id) if tag_id and shared_after else self_space(owner)
    keys.require_sealed(conn, target, {"name": "plain"})


# --------------------------------------------------------------------------- answers


def owner_view(conn: sqlite3.Connection, tag: dict[str, Any], owner: str, spaces: dict[int, str]) -> dict[str, Any]:
    """The owner's ``Tag``: ``nameSpace`` for a sealed name, ``nameReseal`` when people on it can't open it, ``version``."""
    if not on() and not is_sealed(tag.get("name")):
        return tag
    tag_id = int(tag["id"])
    if is_sealed(tag.get("name")):
        where = spaces.get(tag_id) or self_space(owner)
        tag["nameSpace"] = where
        if where != tag_space(tag_id) and (tag.get("people") or tag.get("groups")):
            # Shared, but sealed where only the owner can open it: the owner's device seals it again.
            tag["nameReseal"] = True
    if on():
        tag["version"] = version(tag.get("name"))
    return tag


def member_view(tag: dict[str, Any], spaces: dict[int, str]) -> dict[str, Any]:
    """Someone else's tag for a person on it: the sealed name with ``nameSpace`` when they can open it, else the fallback."""
    if not is_sealed(tag.get("name")):
        return tag
    tag_id = int(tag["id"])
    where = spaces.get(tag_id)
    if where == tag_space(tag_id):
        tag["nameSpace"] = where
    else:
        tag["name"] = FALLBACK_NAME
        tag["nameLocked"] = True
    return tag


def name_for(conn: sqlite3.Connection, tag_id: int, owner: str, name: str, viewer: str) -> dict[str, Any]:
    """``{name, nameSpace?}`` or ``{name: fallback, nameLocked: true}`` for *viewer*."""
    if not is_sealed(name):
        return {"name": name}
    where = space_of(conn, tag_id, owner)
    if viewer == owner or where == tag_space(tag_id):
        return {"name": name, "nameSpace": where}
    return {"name": FALLBACK_NAME, "nameLocked": True}


def group_name(conn: sqlite3.Connection, tag_id: int, owner: str, name: str, viewer: str) -> dict[str, Any]:
    """A group entry's name: readable fallback in ``name`` (other sections show it as is), the sealed one in ``sealedName``."""
    if not is_sealed(name):
        return {"name": name}
    where = space_of(conn, tag_id, owner)
    out: dict[str, Any] = {"name": FALLBACK_NAME}
    if viewer == owner or where == tag_space(tag_id):
        out.update(sealedName=name, nameSpace=where, nameField=name_field(tag_id))
    return out


def title_space(kind: str, key: str, title: str) -> dict[str, Any]:
    """``titleSpace`` / ``titleField`` beside a sealed poll, list or meeting title."""
    if not is_sealed(title) or kind not in TITLE_FIELDS:
        return {}
    return {"titleSpace": f"{kind}:{key}", "titleField": TITLE_FIELDS[kind]}


def clean_origin(origin: Any) -> Any:
    """An automatic tag's origin without sealed words (auto tags work on metadata only)."""
    if not isinstance(origin, dict):
        return origin
    return {name: value for name, value in origin.items() if not is_sealed(value)}


def for_app(item: dict[str, Any], user_agent: str | None) -> dict[str, Any]:
    """``"e2e": "required-app-update"`` for an old Android app when *item*'s name is sealed."""
    sealed = bool(item.get("nameSpace") or item.get("nameLocked") or item.get("sealedName"))
    return shared.mark_for_app(item, user_agent, sealed=sealed)


# --------------------------------------------------------------------------- the migration


def seal_batch(conn: sqlite3.Connection, owner: str, body: Any) -> dict[str, Any]:
    """``POST /api/next/tags/seal`` ``{tags: [{id, name, nameSpace, version}]}`` (at most 50).

    Each tag must be the caller's, not automatic, with its current name's
    ``version`` (else it is ``stale``: renamed since it was read). The new
    name must be sealed in an allowed, end-to-end space. Already sealed tags
    count as ``skipped``, so running it again is safe.
    """
    from aird.next import keys

    items = body.get("tags") if isinstance(body, dict) else None
    if not isinstance(items, list) or not items or len(items) > SEAL_BATCH:
        raise NameRefused(400, "bad_request", "tags")
    keys.check_migration_rate(owner)
    sealed: list[int] = []
    stale: list[int] = []
    skipped: list[int] = []
    refused: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict) or isinstance(item.get("id"), bool) or not isinstance(item.get("id"), int):
            raise NameRefused(400, "bad_request", "tags")
        tag_id = int(item["id"])
        try:
            row = conn.execute("SELECT owner_username, name, system_key FROM user_tags WHERE id = ?", (tag_id,)).fetchone()
        except sqlite3.OperationalError:
            row = conn.execute("SELECT owner_username, name, NULL FROM user_tags WHERE id = ?", (tag_id,)).fetchone()
        if row is None or str(row[0]) != owner or row[2]:
            refused.append({"id": tag_id, "error": "not_found"})
            continue
        current = str(row[1] or "")
        if is_sealed(current):
            skipped.append(tag_id)
            continue
        if item.get("version") != version(current):
            stale.append(tag_id)
            continue
        name = item.get("name")
        if not isinstance(name, str) or not is_sealed(name):
            refused.append({"id": tag_id, "error": "name"})
            continue
        try:
            where = check_sealed(conn, owner, tag_id, name, item.get("nameSpace"))
        except NameRefused as exc:
            refused.append({"id": tag_id, "error": exc.detail if exc.code == "bad_request" else exc.code})
            continue
        with conn:
            changed = conn.execute(
                "UPDATE user_tags SET name = ? WHERE id = ? AND owner_username = ? AND name = ?", (name, tag_id, owner, current)
            ).rowcount
        if not changed:
            stale.append(tag_id)
            continue
        remember(conn, tag_id, where)
        sealed.append(tag_id)
    return {"sealed": sealed, "stale": stale, "skipped": skipped, "refused": refused}
