"""References and end-to-end encryption: sealed titles, where they open, fallback words, sealed shares.

Everything here is inert while the ``e2ee`` flag is off: no value is sealed
then (sections only seal with the flag on), and :func:`space_e2e` is False.
What builder G built is docs/build-notes/e2ee-built-G.md ("References").

**Sealed titles.** A list, poll or meeting title, a line's text, a tag's name
(and, in principle, a registry title) may be a sealed field ``e2e1.…``
(docs/e2ee-format.md §6.1). The server stores it as given and never reads it.
An answer that carries a sealed title says where it opens, beside it::

    {..., "title": "e2e1.3.…", "space": "list:abc", "field": "title"}

and the device opens it with ``space(space).open(field, title)``. Answers the
viewer couldn't open anyway (``hidden``, ``gone``, or a sealed title in someone
else's ``self:`` space) carry ``title: ""`` instead. Text the server writes
itself (notifications, ``plain_text``) uses :func:`fallback` words, never the
ciphertext.

**Where titles open** (:func:`title_where`), the field names the sections seal with:

========= ======================== ===========================
kind      space                    field
========= ======================== ===========================
list      ``list:<listId>``        ``title``
line      ``list:<listId>``        ``item:<itemId>:text``
poll      ``poll:<pollId>``        ``question`` (:data:`POLL_FIELD`)
meet      ``meet:<meetId>``        ``title``
tag       the tag's ``nameSpace``  ``tag:<tagId>:name``
          (``aird.next.tags.e2ee
          .space_of``: ``tag:<id>``
          or ``self:<owner>``)
chat      ``chat:<conversationId>`` ``title`` (places only)
personal  ``self:<owner>``         ``ref:<kind>:title``
========= ======================== ===========================

A section that seals under another name calls :func:`register_title`.

**Sealed shares.** A read-only copy (``ref_shares``) for a place that is
end-to-end must come sealed to the place's key: ``snapshot`` is
``{"e2e": "<sealed canon(snapshot) under field share:<kind>:<name>>"}``,
plus, plain, what the server needs: ``files: [{size}]`` (a mail's
attachments, so they can be copied; their bytes are the browser's ciphertext)
and, for events, ``start`` / ``movedFrom`` (times are no secret, plan "What the
server can still see"). See :func:`clean_sealed_snapshot`.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from typing import Any

from aird.next.refs import e2ee, kinds

logger = logging.getLogger(__name__)

#: The longest sealed title kept (a 300-character title seals to about 450).
SEALED_MAX = 4096
#: A share's sealed snapshot (the plain limit is 3 MB; base64 grows it by a third).
SEALED_SNAPSHOT_MAX = 4 * 1024 * 1024 + 64
#: Plain words for a reference whose title is sealed, where the server writes text itself.
FALLBACK: dict[str, str] = {
    kinds.PERSON: "someone",
    kinds.GROUP: "a group",
    kinds.TAG: "a tag",
    kinds.LIST: "a list",
    kinds.LINE: "a list item",
    kinds.POLL: "a poll",
    kinds.MEET: "a meeting",
    kinds.MAIL: "an email",
    kinds.EVENT: "an event",
    kinds.FILE: "a file",
    kinds.CONTACT: "a contact",
}
#: What :func:`aird.next.refs.resolve.plain_text` gives for text that is sealed as a whole.
SEALED_TEXT = "Open Aird to read this"
#: The field a poll's question is sealed under in ``poll:<id>`` (the same as Tags' ``TITLE_FIELDS``; builder E's to confirm).
POLL_FIELD = "question"
#: Place kinds (aird.next.refs.places) -> their space kind.
PLACE_SPACES = {
    "chat.conversation": "chat",
    "lists.list": "list",
    "lists.item": "list",
    "polls.poll": "poll",
    "meet.room": "meet",
}

#: kind -> (conn, id, row) -> (space, field) | None, for sections that seal under other names.
_TITLES: dict[str, Callable[[Any, str, Any], tuple[str, str] | None]] = {}


def is_sealed(value: Any) -> bool:
    """A sealed field, while the ``e2ee`` flag is on (with it off every title is plain text, as before)."""
    return isinstance(value, str) and value.startswith("e2e1.") and e2ee.on() and e2ee.is_sealed(value)


def has_sealed(text: Any) -> bool:
    """True when *text* holds a sealed field anywhere (a line's text and notes joined, say): never parse it."""
    if not isinstance(text, str) or "e2e1." not in text or not e2ee.on():
        return False
    return any(is_sealed(word) for word in text.split())


def clean_title(raw: Any, limit: int) -> str:
    """A title from a client: a sealed one as given (empty if longer than :data:`SEALED_MAX`), plain ones tidied."""
    if not isinstance(raw, str):
        return ""
    if is_sealed(raw.strip()):
        value = raw.strip()
        return value if len(value) <= SEALED_MAX else ""
    return " ".join(raw.split())[:limit]


def fallback(kind: str) -> str:
    return FALLBACK.get(kind, "something")


def shown_title(kind: str, title: str) -> str:
    """*title* for text the server writes (a notification): fallback words when it is sealed."""
    return fallback(kind) if is_sealed(title) else title


def register_title(kind: str, where: Callable[[Any, str, Any], tuple[str, str] | None]) -> None:
    """Tell references where *kind*'s sealed titles open: ``where(conn, id, row) -> (space, field)``."""
    _TITLES[kind] = where


def _row_value(row: Any, key: str) -> str:
    try:
        return str(row[key] or "")
    except (IndexError, KeyError, TypeError):
        return ""


def _tag_space(conn: Any, tag_id: str, owner: str) -> str:
    """Where a tag's sealed name opens: what Tags recorded (``next_tag_names``), else ``self:<owner>``."""
    if conn is not None and tag_id.isdigit():
        try:
            from aird.next.tags import e2ee as tag_e2ee

            return str(tag_e2ee.space_of(getattr(conn, "conn", conn), int(tag_id), owner) or "")
        except Exception:  # noqa: BLE001 - no Tags package, or its table isn't there yet
            logger.debug("refs: tag name space of %s failed", tag_id, exc_info=True)
    return f"self:{owner}" if owner else ""


def title_where(conn: Any, kind: str, item_id: str, *, row: Any = None, owner: str = "",
                list_id: str = "") -> tuple[str, str] | None:
    """(space, field) where *kind*'s sealed title for *item_id* opens (see the module docstring)."""
    item_id = str(item_id or "")
    if not item_id:
        return None
    custom = _TITLES.get(kind)
    if custom is not None:
        try:
            found = custom(conn, item_id, row)
        except Exception:  # noqa: BLE001 - a section's hook failing: say nothing
            logger.debug("refs: title hook for %s failed", kind, exc_info=True)
            found = None
        if found:
            return found
    if kind == kinds.LIST:
        return f"list:{item_id}", "title"
    if kind == kinds.LINE:
        return (f"list:{list_id}", f"item:{item_id}:text") if list_id else None
    if kind == kinds.POLL:
        return f"poll:{item_id}", POLL_FIELD
    if kind == kinds.MEET:
        return f"meet:{item_id}", "title"
    if kind == kinds.TAG:
        space = _tag_space(conn, item_id, owner)
        return (space, f"tag:{item_id}:name") if space else None
    if kind == "chat":
        return f"chat:{item_id}", "title"
    if kind in kinds.PERSONAL and owner:
        return f"self:{owner}", f"ref:{kind}:title"
    return None


def with_where(answer: dict[str, Any], where: tuple[str, str] | None) -> dict[str, Any]:
    """*answer* with ``space`` and ``field`` when its title is sealed (and blank title when nowhere opens it)."""
    if not is_sealed(answer.get("title")):
        return answer
    if where is None:
        return {**answer, "title": ""}
    return {**answer, "space": where[0], "field": where[1]}


def settle(answer: dict[str, Any], viewer: str) -> dict[str, Any]:
    """The last word on an answer's sealed title: only an ``ok`` answer that says where it opens keeps it.

    A sealed title in someone else's ``self:`` space is blanked too: only its owner holds that key.
    """
    title = answer.get("title")
    if not is_sealed(title):
        answer.pop("space", None)
        answer.pop("field", None)
        return answer
    space = str(answer.get("space") or "")
    keep = answer.get("state") == "ok" and bool(space) and bool(answer.get("field"))
    if keep and space.startswith("self:") and space[5:] != viewer:
        keep = False
    if not keep:
        answer["title"] = ""
        answer.pop("space", None)
        answer.pop("field", None)
    return answer


def place_space(conn: Any, place_kind: str, place_id: str) -> str | None:
    """The space a place's content is sealed in (``chat:<cid>``, ``list:<id>``…), or None (mail, events, a person)."""
    space_kind = PLACE_SPACES.get(place_kind)
    if space_kind is None:
        return None
    place_id = str(place_id or "")
    if place_kind == "chat.conversation":
        place_id = place_id.split("/", 1)[0]
    elif place_kind == "lists.item":
        try:
            row = conn.execute("SELECT list_id FROM list_items WHERE id = ?", (place_id,)).fetchone()
        except sqlite3.Error:
            row = None
        if row is None:
            return None
        place_id = str(row[0])
    return f"{space_kind}:{place_id}" if place_id else None


def place_title_where(conn: Any, place_kind: str, place_id: str) -> tuple[str, str] | None:
    """(space, field) of a place's own sealed title ("Linked from")."""
    space = place_space(conn, place_kind, place_id)
    if space is None:
        return None
    return space, POLL_FIELD if place_kind == "polls.poll" else "title"


def space_e2e(conn: Any, space: str | None) -> bool:
    """Whether *space* is end-to-end now: the ``e2e_spaces`` row says so (False with the flag off)."""
    if not space or not e2ee.on():
        return False
    try:
        from aird.next.keys.schema import ready as keys_ready

        row = keys_ready(getattr(conn, "conn", conn)).execute(
            "SELECT state FROM e2e_spaces WHERE space = ?", (space,)
        ).fetchone()
    except Exception:  # noqa: BLE001 - no keys tables: plain
        logger.debug("refs: e2e state of %s failed", space, exc_info=True)
        return False
    return row is not None and row["state"] == "e2e"


# --------------------------------------------------------------------------- sealed shares


def share_field(kind: str, name: str) -> str:
    """The field a share's snapshot is sealed under (client-known ids: the item's kind and name)."""
    return f"share:{kind}:{name}"


def is_sealed_snapshot(snapshot: Any) -> bool:
    return isinstance(snapshot, dict) and is_sealed(snapshot.get("e2e"))


def clean_sealed_snapshot(kind: str, raw: Any) -> dict[str, Any] | None:
    """``{e2e, files?, start?, movedFrom?}`` from a client, or None when *raw* isn't a sealed snapshot."""
    if not isinstance(raw, dict) or not isinstance(raw.get("e2e"), str):
        return None
    sealed = raw["e2e"].strip()
    if not is_sealed(sealed) or len(sealed) > SEALED_SNAPSHOT_MAX:
        return None
    out: dict[str, Any] = {"e2e": sealed}
    if kind == kinds.MAIL and isinstance(raw.get("files"), list):
        from aird.next.refs.shares import MAX_ATTACHMENTS, MAX_COPY_BYTES

        files: list[dict[str, Any]] = []
        for item in raw["files"][:MAX_ATTACHMENTS]:
            size = item.get("size") if isinstance(item, dict) else None
            size = int(size) if isinstance(size, (int, float)) and not isinstance(size, bool) and size >= 0 else 0
            entry: dict[str, Any] = {"size": size}
            if size > MAX_COPY_BYTES:
                entry["ownerOnly"] = True
            files.append(entry)
        out["files"] = files
    if kind == kinds.EVENT:
        for key in ("start", "movedFrom"):
            value = raw.get(key)
            if isinstance(value, str) and 0 < len(value) <= 64:
                out[key] = value
    return out


def require_sealed_snapshot(conn: Any, space: str, snapshot: Any) -> None:
    """Raise ``keys.PlainRejected`` (422 ``plain_rejected``) for a plain snapshot to an end-to-end place."""
    if is_sealed_snapshot(snapshot):
        return
    from aird.next import keys

    keys.require_sealed(getattr(conn, "conn", conn), space, {"snapshot": "plain"})
