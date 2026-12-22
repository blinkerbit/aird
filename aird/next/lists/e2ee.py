"""End-to-end lists: the space kind ``list``, sealed fields, and what the server stops doing for them.

docs/e2ee-plan.md §5 and docs/build-notes/e2ee-built-E.md. Everything here is behind the
``e2ee`` flag: with it off, :func:`on` is False, no list is end-to-end and
nothing in this module writes.

A list's space is ``list:<listId>``. Its members are everyone who may open the
list (organizer, people, line people, chats, groups, tags: :func:`members`);
public lists are never end-to-end (:func:`public`). In an end-to-end list these
fields are sealed by the device (docs/e2ee-format.md §6.1) and stored as given:

=======================  ===============================
list title               ``title``
list description         ``notes``
line text                ``item:<itemId>:text``
line notes               ``item:<itemId>:notes``
line labels              ``item:<itemId>:labels`` (canon JSON of the labels, sent as ``[sealed]``)
list event title         ``event:title`` (the server makes the event id)
=======================  ===============================

What the device sends instead of what the server used to work out from text:
``mentions`` (usernames named in the line now), ``refs`` (reference tokens),
``members`` / ``groups`` (people a mention adds), sealed labels (``#tags``),
``push`` (the change alert, sealed) and ``remindPush`` (the reminder text,
sealed when the time is set and again when the line changes).

The helpers shared with polls (claims, sealed pushes, mentions from explicit
lists, the old Android marker) live here too.
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import sqlite3
import time
from collections.abc import Callable, Iterable, Mapping
from contextlib import contextmanager
from typing import Any

logger = logging.getLogger(__name__)

FLAG = "e2ee"
KIND = "list"
#: A sealed value longer than this is refused (8000 characters of text seal to about 11 000).
SEALED_MAX = 24_000
#: What calendar copies (Stalwart, CalDAV, ICS) of an end-to-end line or event are called.
CALENDAR_TITLE = "Aird list item"
#: Invites from an end-to-end list say only this (docs/build-notes/e2ee-built-E.md: no title goes out).
INVITE_TEXT = "You're invited — open Aird"
#: General words for pushes about end-to-end lists (the device opens the sealed text).
FALLBACK_TITLE = "Aird"
REMINDER_FALLBACK = "A list reminder is due"
#: Claimed ids not used within this long are forgotten.
CLAIM_TTL_MS = 24 * 3600 * 1000
#: The old Android app: ``AirdAndroid/<v>`` without ``e2ee/1``.
_ANDROID_RE = re.compile(r"AirdAndroid", re.IGNORECASE)
_ANDROID_E2EE_RE = re.compile(r"\be2ee/1\b", re.IGNORECASE)
REQUIRED_APP_UPDATE = "required-app-update"

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_e2e_claims (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    owner TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS next_e2e_pushes (
    place_kind TEXT NOT NULL,
    place_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    owner TEXT NOT NULL DEFAULT '',
    sealed_json TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL,
    PRIMARY KEY (place_kind, place_id, purpose)
);
CREATE INDEX IF NOT EXISTS idx_next_e2e_pushes_owner ON next_e2e_pushes(place_kind, owner);
CREATE TABLE IF NOT EXISTS next_e2e_mentions (
    place_kind TEXT NOT NULL,
    place_id TEXT NOT NULL,
    names_json TEXT NOT NULL,
    PRIMARY KEY (place_kind, place_id)
);
"""


def now_ms() -> int:
    return int(time.time() * 1000)


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    register()


def _ensure(conn: sqlite3.Connection) -> None:
    for statement in SCHEMA.split(";"):
        if statement.strip():
            conn.execute(statement)


def on() -> bool:
    """Whether the ``e2ee`` flag is on (nothing here does anything while it is off)."""
    from aird.next import flags

    return flags.enabled(FLAG)


def space(list_id: str) -> str:
    return f"{KIND}:{list_id}"


def is_sealed(value: Any) -> bool:
    from aird.next import keys

    return keys.is_sealed(value)


def sealed_ok(value: Any) -> bool:
    """A sealed value of an acceptable size."""
    return isinstance(value, str) and len(value) <= SEALED_MAX and is_sealed(value)


# --------------------------------------------------------------------------- state


def e2e_spaces(conn: sqlite3.Connection, spaces: Iterable[str]) -> set[str]:
    """Of *spaces*, those that are end-to-end now (one query; none while the flag is off)."""
    wanted = sorted({str(s) for s in spaces if s})
    if not wanted or not on():
        return set()
    found: set[str] = set()
    try:
        for start in range(0, len(wanted), 500):
            chunk = wanted[start : start + 500]
            marks = ",".join("?" for _ in chunk)
            for row in conn.execute(f"SELECT space FROM e2e_spaces WHERE state = 'e2e' AND space IN ({marks})", chunk):
                found.add(str(row[0]))
    except sqlite3.OperationalError:
        # The keys tables aren't there yet (nobody has turned encryption on).
        return set()
    return found


def e2e_ids(conn: sqlite3.Connection, list_ids: Iterable[str], kind: str = KIND) -> set[str]:
    """Of *list_ids* (or poll ids, with *kind*), those whose space is end-to-end."""
    prefix = f"{kind}:"
    return {s[len(prefix) :] for s in e2e_spaces(conn, (f"{prefix}{i}" for i in list_ids)) if s.startswith(prefix)}


def is_e2e(conn: sqlite3.Connection, list_id: str, kind: str = KIND) -> bool:
    return bool(list_id) and bool(e2e_ids(conn, [list_id], kind))


def changed(conn: sqlite3.Connection, list_id: str, kind: str = KIND) -> None:
    """Membership of the list (or poll) may have changed: :func:`aird.next.keys.members_changed` (commits; never raises)."""
    if not on() or not list_id:
        return
    from aird.next import keys

    if conn.in_transaction:
        conn.commit()
    keys.members_changed(conn, f"{kind}:{list_id}")


def forget(conn: sqlite3.Connection, list_id: str, kind: str = KIND) -> None:
    """The list (or poll) was deleted: its keys, pushes, claims and mention sets go."""
    if not on() or not list_id:
        return
    from aird.next import keys

    try:
        if conn.in_transaction:
            conn.commit()
        keys.forget_space(conn, f"{kind}:{list_id}")
    except Exception:  # noqa: BLE001 - the delete stands either way
        logger.warning("e2ee: could not forget %s:%s", kind, list_id, exc_info=True)
    try:
        _ensure(conn)
        conn.execute("DELETE FROM next_e2e_pushes WHERE place_kind = ? AND (place_id = ? OR owner = ?)", (kind, list_id, list_id))
        conn.execute("DELETE FROM next_e2e_mentions WHERE place_kind = ? AND place_id = ?", (kind, list_id))
        conn.execute("DELETE FROM next_e2e_claims WHERE kind = ? AND id = ?", (kind, list_id))
        conn.commit()
    except sqlite3.Error:
        logger.debug("e2ee: could not drop the rows of %s:%s", kind, list_id, exc_info=True)


class Refused(Exception):
    """A plain value where a sealed one was needed (HTTP 422 ``plain_rejected``), or a sealed one too long."""

    def __init__(self, fields: list[str], code: str = "plain_rejected") -> None:
        super().__init__(",".join(fields))
        self.fields = fields
        self.code = code


def require(conn: sqlite3.Connection, list_id: str, values: Mapping[str, Any], kind: str = KIND) -> None:
    """Raise :class:`Refused` if the list's space is end-to-end and a non-empty value isn't sealed.

    A one-item list (sealed labels or options) counts as its item. Nothing
    happens while the flag is off or the space is plain.
    """
    if not on():
        return
    from aird.next import keys

    flat: dict[str, Any] = {}
    for name, value in values.items():
        if isinstance(value, list):
            value = None if not value else (value[0] if len(value) == 1 else value)
        flat[name] = value
    too_long = [name for name, value in flat.items() if isinstance(value, str) and len(value) > SEALED_MAX and is_sealed(value)]
    if too_long:
        raise Refused(too_long, "too_large")
    try:
        keys.require_sealed(conn, f"{kind}:{list_id}", flat)
    except keys.PlainRejected as refused:
        raise Refused(list(getattr(refused, "fields", []) or list(flat))) from None


def plain_refused(conn: sqlite3.Connection, list_id: str, values: Mapping[str, Any], kind: str = KIND) -> bool:
    """:func:`require` as a yes/no, for the old routes (which answer None when refused)."""
    try:
        require(conn, list_id, values, kind)
    except Refused:
        return True
    return False


# --------------------------------------------------------------------------- members


@contextmanager
def _rowed(conn: Any):
    """*conn* answering :class:`sqlite3.Row` for the length of the block (the keys resolver passes its own)."""
    raw = getattr(conn, "conn", conn)
    before = raw.row_factory
    raw.row_factory = sqlite3.Row
    try:
        yield raw
    finally:
        raw.row_factory = before


def members(conn: Any, list_id: str) -> set[str]:
    """Everyone who may open the list now (who may hold the key of ``list:<id>``).

    The organizer, people on the list and its lines, chats it was sent to, list
    groups shared with people, and the members of groups and tags on its people
    or its lines, each checked with the list's own access rule. A claimed id
    (an end-to-end list about to be made) has just its owner.
    """
    from aird.plugins.collab import lists_db

    with _rowed(conn) as raw:
        row = raw.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
        if row is None:
            owner = claimed_by(raw, KIND, list_id)
            return {owner} if owner else set()
        organizer = str(row["organizer"] or "").strip()
        try:
            from aird.plugins.collab.live import audience_names

            names = set(audience_names(raw, KIND, list_id))
        except Exception:  # noqa: BLE001 - the parts below still count
            logger.debug("e2ee: list audience failed for %s", list_id, exc_info=True)
            names = set()
        candidates: set[str] = set()
        for query in (
            "SELECT username FROM list_participants WHERE list_id = ?",
            "SELECT username FROM list_item_members WHERE list_id = ?",
            """SELECT p.username FROM list_group_items i
               JOIN list_groups g ON g.id = i.group_id AND g.owner_username = i.owner_username
               JOIN list_group_participants p ON p.group_id = g.id WHERE i.list_id = ?""",
        ):
            try:
                candidates.update(str(r[0] or "").strip() for r in raw.execute(query, (list_id,)))
            except sqlite3.OperationalError:
                continue
        try:
            from aird.next.tags import groups as tag_groups

            for (group_id,) in raw.execute(
                "SELECT DISTINCT g.group_id FROM collab_people_groups g JOIN list_items i ON i.id = g.item_id "
                "WHERE g.kind = 'line' AND i.list_id = ?",
                (list_id,),
            ).fetchall():
                candidates |= set(tag_groups.members(raw, str(group_id)))
        except Exception:  # noqa: BLE001
            logger.debug("e2ee: line groups of %s failed", list_id, exc_info=True)
        for name in candidates - names - {""}:
            try:
                if lists_db._user_may_view(raw, row, name):
                    names.add(name)
            except Exception:  # noqa: BLE001
                continue
        names.add(organizer)
        names.discard("")
        return names


def public(conn: Any, list_id: str) -> bool:
    """Public lists (anyone in the organisation may open them) are never end-to-end."""
    raw = getattr(conn, "conn", conn)
    row = raw.execute("SELECT visibility FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    return row is not None and str(row[0] or "").strip().lower() != "private"


_registered = False


def register() -> None:
    """Teach the keys package the space kind ``list`` (at import; registering again replaces it)."""
    global _registered
    try:
        from aird.next import keys

        keys.register_space_kind(KIND, members, public=public)
        _registered = True
    except Exception:  # noqa: BLE001 - lists work without it
        logger.warning("e2ee: could not register the list space kind", exc_info=True)


# --------------------------------------------------------------------------- claims


def claim(conn: sqlite3.Connection, kind: str, owner: str) -> str:
    """A fresh id for an end-to-end list or poll *owner* is about to make.

    The device makes epoch 1 of ``<kind>:<id>`` (its only member is *owner*
    until the item exists), seals the fields, then creates it with this id.
    """
    _ensure(conn)
    now = now_ms()
    conn.execute("DELETE FROM next_e2e_claims WHERE created_at < ?", (now - CLAIM_TTL_MS,))
    new_id = secrets.token_urlsafe(16)
    conn.execute("INSERT INTO next_e2e_claims (kind, id, owner, created_at) VALUES (?,?,?,?)", (kind, new_id, owner, now))
    conn.commit()
    return new_id


def claimed_by(conn: Any, kind: str, item_id: str) -> str | None:
    raw = getattr(conn, "conn", conn)
    try:
        row = raw.execute(
            "SELECT owner FROM next_e2e_claims WHERE kind = ? AND id = ? AND created_at >= ?",
            (kind, item_id, now_ms() - CLAIM_TTL_MS),
        ).fetchone()
    except sqlite3.OperationalError:
        return None
    return str(row[0]) if row is not None else None


def drop_claim(conn: sqlite3.Connection, kind: str, item_id: str) -> None:
    _ensure(conn)
    conn.execute("DELETE FROM next_e2e_claims WHERE kind = ? AND id = ?", (kind, item_id))


# --------------------------------------------------------------------------- sealed pushes


def keep_push(
    conn: sqlite3.Connection, kind: str, place_id: str, purpose: str, raw: Any, *, owner: str = "", actor: str = "", space: str | None = None
) -> bool:
    """Store a sealed push (format §8) the device sent for *place_id*; False when it isn't one (or is for another *space*)."""
    from aird.next import keys

    checked = keys.sealed_push(raw)
    if checked is None or (space is not None and checked.get("space") != space):
        return False
    _ensure(conn)
    conn.execute(
        "INSERT INTO next_e2e_pushes (place_kind, place_id, purpose, owner, sealed_json, actor, at) VALUES (?,?,?,?,?,?,?) "
        "ON CONFLICT(place_kind, place_id, purpose) DO UPDATE SET sealed_json = excluded.sealed_json, "
        "owner = excluded.owner, actor = excluded.actor, at = excluded.at",
        (kind, place_id, purpose, owner, json.dumps(checked, sort_keys=True, separators=(",", ":")), actor, now_ms()),
    )
    return True


def push_of(conn: sqlite3.Connection, kind: str, place_id: str, purpose: str) -> dict[str, Any] | None:
    """The sealed push kept for *place_id*, checked again; None without one."""
    try:
        row = conn.execute(
            "SELECT sealed_json FROM next_e2e_pushes WHERE place_kind = ? AND place_id = ? AND purpose = ?",
            (kind, place_id, purpose),
        ).fetchone()
    except sqlite3.OperationalError:
        return None
    if row is None:
        return None
    from aird.next import keys

    try:
        return keys.sealed_push(json.loads(row[0]))
    except (TypeError, ValueError):
        return None


def drop_push(conn: sqlite3.Connection, kind: str, place_id: str, purpose: str) -> None:
    try:
        conn.execute("DELETE FROM next_e2e_pushes WHERE place_kind = ? AND place_id = ? AND purpose = ?", (kind, place_id, purpose))
    except sqlite3.OperationalError:
        return


def drop_pushes(conn: sqlite3.Connection, kind: str, place_ids: Iterable[str]) -> None:
    ids = [str(i) for i in place_ids if i]
    if not ids:
        return
    try:
        conn.executemany("DELETE FROM next_e2e_pushes WHERE place_kind = ? AND place_id = ?", [(kind, i) for i in ids])
    except sqlite3.OperationalError:
        return


# --------------------------------------------------------------------------- mentions from explicit lists


def _names(raw: Any) -> list[str] | None:
    if raw is None:
        return None
    if not isinstance(raw, list) or not all(isinstance(entry, str) for entry in raw):
        return None
    out: list[str] = []
    for entry in raw[:200]:
        name = entry.strip().lstrip("@")
        if name and name.casefold() not in {n.casefold() for n in out}:
            out.append(name)
    return out


def valid_names(raw: Any) -> bool:
    return _names(raw) is not None


def clean_names(raw: Any) -> list[str] | None:
    """The usernames in a device's ``mentions`` list (None when it isn't one)."""
    return _names(raw)


def _mention_text(names: Iterable[str]) -> str:
    return " ".join(f"@{name}" for name in sorted(names, key=str.casefold))


def mentions_saved(
    conn: sqlite3.Connection,
    *,
    author: str,
    place_kind: str,
    place_id: str,
    url: str,
    names: Any,
    may_view: Callable[[str], bool],
    kind_title: str,
    sealed: dict[str, Any] | None = None,
    space: str | None = None,
) -> list[str]:
    """Notify the people newly named in an end-to-end place, from the device's ``mentions`` list.

    The server never reads the sealed text: *names* is who the text names now;
    the set saved last time is kept (``next_e2e_mentions``) so only new names
    notify, and a name taken away within a minute takes its notification back
    (:func:`aird.next.refs.mentions.on_text` does both). The notification says
    "Ana mentioned you in a list"; *sealed* (the device's sealed push, for
    *space* only) is passed on as ``push=``, so the device shows the real words.
    """
    wanted = _names(names)
    if wanted is None:
        return []
    if sealed is not None:
        from aird.next import keys

        checked = keys.sealed_push(sealed)
        sealed = checked if checked is not None and (space is None or checked.get("space") == space) else None
    _ensure(conn)
    row = conn.execute(
        "SELECT names_json FROM next_e2e_mentions WHERE place_kind = ? AND place_id = ?", (place_kind, place_id)
    ).fetchone()
    try:
        before = json.loads(row[0]) if row is not None else []
    except (TypeError, ValueError):
        before = []
    conn.execute(
        "INSERT INTO next_e2e_mentions (place_kind, place_id, names_json) VALUES (?,?,?) "
        "ON CONFLICT(place_kind, place_id) DO UPDATE SET names_json = excluded.names_json",
        (place_kind, place_id, json.dumps(sorted(wanted, key=str.casefold))),
    )
    conn.commit()
    try:
        import inspect

        from aird.next.refs import mentions

        takes = inspect.signature(mentions.on_text).parameters
        had = [str(n) for n in before if isinstance(n, str)]
        args: dict[str, Any] = {
            "author": author,
            "place_kind": place_kind,
            "place_id": place_id,
            "place_title": "",
            "url": url,
            "may_view": may_view,
            "excerpt": "",
            "kind_title": kind_title,
        }
        if "mentions" in takes:
            # Builder G's explicit lists: nothing is parsed from the (sealed) text.
            args["mentions"] = wanted
            args["before_mentions"] = had
            if sealed is not None and "push" in takes:
                args["push"] = sealed
        else:
            args["before"] = _mention_text(had)
            args["after"] = _mention_text(wanted)
            if sealed is not None and "sealed" in takes:
                args["sealed"] = sealed
        return list(mentions.on_text(conn, **args) or [])
    except Exception:  # noqa: BLE001 - the write stands either way
        logger.warning("e2ee: mentions in %s:%s failed", place_kind, place_id, exc_info=True)
        return []


def refs_saved(conn: sqlite3.Connection, *, place_kind: str, place_id: str, place_title: str, author: str, tokens: Any) -> None:
    """Keep the references the device says the place uses (``refs``: ``[{kind, name}]`` or tokens such as ``$$k7f3qz``).

    Passed to :func:`aird.next.refs.uses.set_uses` as ``tokens=`` (builder G's
    explicit list), so the sealed text is never parsed. *place_title* is the
    sealed title, kept whole for "Linked from" to open.
    """
    if not isinstance(tokens, list):
        return
    wanted: list[Any] = []
    for entry in tokens[:200]:
        if isinstance(entry, str):
            wanted.append(entry)
        elif isinstance(entry, dict):
            wanted.append({"kind": str(entry.get("kind") or ""), "name": str(entry.get("name") or "")})
        elif isinstance(entry, (list, tuple)) and len(entry) == 2:
            wanted.append((str(entry[0]), str(entry[1])))
    try:
        from aird.next.refs import uses

        uses.set_uses(conn, place_kind=place_kind, place_id=place_id, place_title=place_title, author=author, tokens=wanted)
    except Exception:  # noqa: BLE001
        logger.warning("e2ee: references of %s:%s failed", place_kind, place_id, exc_info=True)


# --------------------------------------------------------------------------- old Android


def old_android(user_agent: str | None) -> bool:
    """The Android app before end-to-end support (``AirdAndroid`` without ``e2ee/1``)."""
    agent = str(user_agent or "")
    return bool(_ANDROID_RE.search(agent)) and not _ANDROID_E2EE_RE.search(agent)


def mark_old_android(reply: Any, sealed_ids: set[str], *, all_records: bool = False) -> Any:
    """Add ``"e2e": "required-app-update"`` to every record of *reply* that is end-to-end.

    *sealed_ids*: ids of end-to-end lists or polls (records whose ``id`` or
    ``listId`` is one), or with *all_records* every record (a list's lines).
    The sealed values stay in; the app shows "Open in browser".
    """

    def mark(record: Any) -> None:
        if not isinstance(record, dict):
            return
        if all_records or str(record.get("id") or "") in sealed_ids or str(record.get("listId") or "") in sealed_ids:
            record["e2e"] = REQUIRED_APP_UPDATE

    if isinstance(reply, dict):
        for name in ("list",):
            for record in reply.get(name) or []:
                mark(record)
        records = reply.get("records")
        if isinstance(records, dict):
            for record in records.get("list") or []:
                mark(record)
        for name in ("created", "updated"):
            group = reply.get(name)
            if isinstance(group, dict):
                for record in group.values():
                    mark(record)
    return reply


# --------------------------------------------------------------------------- calendar copies


def sync_calendar(conn: sqlite3.Connection, actor: str, item_id: str) -> None:
    """The calendar copy of an end-to-end line: only its time, called "Aird list item".

    Mirrors :func:`aird.mail.bridge.on_list_item` (Stalwart / CalDAV / ICS),
    which would copy the line's text and the list's title.
    """
    try:
        from aird.mail import bridge
    except Exception:  # noqa: BLE001
        return
    try:
        if not bridge._enabled() or not item_id:
            return
        item = conn.execute("SELECT * FROM list_items WHERE id = ?", (item_id,)).fetchone()
        if not item:
            bridge.remove_source(conn, "list", item_id)
            return
        parent = conn.execute("SELECT organizer FROM collab_lists WHERE id = ?", (item["list_id"],)).fetchone()
        when = item["remind_at"] or item["due_at"]
        bridge.remove_source(conn, "list", item_id)
        if bool(item["done"]) or not when or not parent:
            return
        start = bridge.parse_stamp(str(when))
        if start is None:
            return
        from datetime import timedelta

        end = start + timedelta(minutes=15)
        for name in {str(parent[0] or ""), actor}:
            if not name or not bridge.mailbox_address(name):
                continue
            bridge.save_event(
                conn,
                username=name,
                source="list",
                source_id=item_id,
                title=CALENDAR_TITLE,
                starts_at=bridge.stamp(start),
                ends_at=bridge.stamp(end),
                description="",
                location="",
            )
    except Exception:  # noqa: BLE001
        logger.debug("e2ee: list calendar copy failed", exc_info=True)


register()
