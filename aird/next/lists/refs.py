"""References in Lists: what a line's text and notes point at, who they mention, and their ``#tags``.

:mod:`aird.next.lists.store` calls :func:`line_saved` each time a line's text
or notes are saved (text and notes count together):

* the line's references are kept for "Linked from" (only those the writer may
  open, see :func:`aird.next.refs.uses.set_uses`);
* people newly mentioned (``@ravi``, or a group ``@@family``) are added to the
  line's people when the writer may change who is on lines, so they can open
  the list, edit the line and see it on their calendar; then everyone newly
  named who may open the list gets "Ana mentioned you in Groceries" with the
  line as its body (:func:`aird.next.refs.mentions.on_text`). Mentioning
  yourself does nothing; the list's owner is never added (they have it all);
* a mention removed within a minute takes the unread notification back and
  takes off the people it added (an Undo of the edit does the same);
* ``#tags`` typed in the line go on it as labels, and come off when typed away.

``quiet`` saves (Undo of a delete, a duplicated list or line) keep the
references and notify nobody.

:func:`removed` is called when lines or a whole list are deleted: unread
mentions are taken back, "Linked from" entries and shares made for the place
go, and so do the groups on their people.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable, Iterable
from typing import Any
from urllib.parse import quote

from aird.next.refs import kinds as ref_kinds
from aird.next.refs import mentions, places, tokens
from aird.next.refs.schema import now_ms

logger = logging.getLogger(__name__)

LINE = places.LINE
LIST = places.LIST
#: People a mention added to a line come off again if it is removed this soon.
TAKE_BACK_S = mentions.TAKE_BACK_S
#: Who a mention put on a line, and when (so removing it within a minute takes them off again).
SCHEMA = """
CREATE TABLE IF NOT EXISTS next_list_mention_people (
    item_id TEXT NOT NULL,
    member TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (item_id, member)
);
"""
_GROUP_PREFIX = "group:"


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)


def _ensure(conn: Any) -> None:
    try:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS next_list_mention_people (item_id TEXT NOT NULL, member TEXT NOT NULL, "
            "at INTEGER NOT NULL, PRIMARY KEY (item_id, member))"
        )
    except sqlite3.Error:
        logger.debug("lists.refs: no mention table", exc_info=True)


def combined(text: str, notes: str) -> str:
    """A line's text and notes as one text (references in either count)."""
    text = "" if text == " " else str(text or "")
    notes = str(notes or "")
    return f"{text}\n{notes}" if notes.strip() else text


def line_url(list_id: str, item_id: str) -> str:
    return f"/lists?id={quote(str(list_id), safe='')}&note={quote(str(item_id), safe='')}"


def tag_names(text: str) -> list[str]:
    """The ``#tags`` in *text*, in order, once each."""
    return [name for kind, name in tokens.unique(tokens.find(text or "")) if kind == ref_kinds.TAG]


def _people_named(conn: Any, text: str) -> set[str]:
    """Aird accounts named directly (``@name``) in *text*, as stored."""
    from aird.next.refs import people

    found: set[str] = set()
    for kind, name in tokens.unique(tokens.find(text or "")):
        if kind != ref_kinds.PERSON:
            continue
        user = people.user(conn, name)
        if user is not None and user["active"]:
            found.add(str(user["username"]))
    return found


def _groups_named(conn: Any, text: str) -> set[str]:
    """Group ids named (``@@short``) in *text*."""
    from aird.next.refs import registry

    found: set[str] = set()
    for kind, name in tokens.unique(tokens.find(text or "")):
        if kind != ref_kinds.GROUP:
            continue
        entry = registry.lookup(conn, ref_kinds.GROUP, name)
        if entry is not None:
            found.add(str(entry["target_id"]))
    return found


def _members(conn: Any, item_id: str) -> list[str]:
    return [str(row[0]) for row in conn.execute("SELECT username FROM list_item_members WHERE item_id = ? ORDER BY rowid", (item_id,))]


def line_except(conn: Any, item_id: str) -> list[str]:
    from aird.next.tags import groups as tag_groups

    return tag_groups.people_except(conn, "line", item_id)


def _line_groups(conn: Any, item_id: str) -> list[str]:
    try:
        rows = conn.execute(
            "SELECT group_id FROM collab_people_groups WHERE kind = 'line' AND item_id = ? ORDER BY added_at, group_id", (item_id,)
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    return [str(row[0]) for row in rows]


def set_groups(conn: Any, kind: str, item_id: str, actor: str, group_ids: Any, except_names: Any = None) -> None:
    """:func:`aird.next.tags.groups.set_people_groups` (not committed; raises GroupError).

    Taking off the last group also forgets the item's exceptions and group state.
    """
    from aird.next.tags import groups as tag_groups

    if isinstance(group_ids, list) and not group_ids:
        tag_groups.forget_item(conn, kind, item_id)
    tag_groups.set_people_groups(conn, kind, item_id, actor, group_ids, except_names)


def _note_added(conn: Any, item_id: str, members: Iterable[str]) -> None:
    _ensure(conn)
    now = now_ms()
    conn.executemany(
        "INSERT INTO next_list_mention_people (item_id, member, at) VALUES (?,?,?) "
        "ON CONFLICT(item_id, member) DO UPDATE SET at = excluded.at",
        [(item_id, member, now) for member in members],
    )


def _recently_added(conn: Any, item_id: str, member: str) -> bool:
    _ensure(conn)
    row = conn.execute("SELECT at FROM next_list_mention_people WHERE item_id = ? AND member = ?", (item_id, member)).fetchone()
    return row is not None and now_ms() - int(row[0]) <= TAKE_BACK_S * 1000


def _forget_added(conn: Any, item_id: str, members: Iterable[str]) -> None:
    _ensure(conn)
    conn.executemany("DELETE FROM next_list_mention_people WHERE item_id = ? AND member = ?", [(item_id, m) for m in members])


def _change_people(ctx: Any, row: sqlite3.Row, item_id: str, before: str, after: str) -> bool:
    """Put people and groups newly mentioned on the line; take off those a mention put there under a minute ago. Returns whether anything changed."""
    from aird.next.tags import groups as tag_groups
    from aird.plugins.collab import lists_db

    conn = ctx.conn
    list_id = str(row["id"])
    organizer = str(row["organizer"] or "")
    me = ctx.username
    had_people, has_people = _people_named(conn, before), _people_named(conn, after)
    had_groups, has_groups = _groups_named(conn, before), _groups_named(conn, after)
    changed = False

    members = _members(conn, item_id)
    keys = {name.casefold() for name in members}
    gone_people = [name for name in sorted(had_people - has_people) if _recently_added(conn, item_id, name)]
    new_people = [
        name for name in sorted(has_people - had_people, key=str.casefold)
        if name.casefold() not in keys and not lists_db._same_name(name, organizer) and not lists_db._same_name(name, me)
    ]
    if gone_people or new_people:
        gone_keys = {name.casefold() for name in gone_people}
        wanted = [name for name in members if name.casefold() not in gone_keys] + new_people
        if [name.casefold() for name in wanted] != [name.casefold() for name in members]:
            lists_db.set_item_members(conn, list_id, item_id, me, wanted)
            ctx.also_tell |= set(new_people) | set(gone_people)
            changed = True
        _forget_added(conn, item_id, gone_people)
        _note_added(conn, item_id, new_people)

    current = _line_groups(conn, item_id)
    gone_groups = [gid for gid in sorted(had_groups - has_groups) if gid in current and _recently_added(conn, item_id, _GROUP_PREFIX + gid)]
    new_groups = [gid for gid in sorted(has_groups - had_groups) if gid not in current and tag_groups.may_add(conn, me, gid)]
    if gone_groups or new_groups:
        wanted_groups = [gid for gid in current if gid not in gone_groups] + new_groups
        try:
            set_groups(conn, "line", item_id, me, wanted_groups, None if wanted_groups else line_except(conn, item_id))
            conn.commit()
            changed = True
            for gid in new_groups + gone_groups:
                ctx.also_tell |= set(tag_groups.members(conn, gid, via=me))
        except tag_groups.GroupError:
            conn.rollback()
            logger.debug("lists.refs: could not put mentioned groups on %s", item_id, exc_info=True)
        _forget_added(conn, item_id, [_GROUP_PREFIX + gid for gid in gone_groups])
        _note_added(conn, item_id, [_GROUP_PREFIX + gid for gid in new_groups])
    conn.commit()
    return changed


def _changed_labels(labels: list[str], before: str, after: str) -> list[str] | None:
    """The line's labels once ``#tags`` typed in are added and those typed away are taken off; None when unchanged."""
    had, has = tag_names(before), tag_names(after)
    added = [name for name in has if name not in had]
    dropped = {name for name in had if name not in has}
    if not added and not dropped:
        return None
    out = [label for label in labels if ref_kinds.tag_name(label) not in dropped]
    keys = {ref_kinds.tag_name(label) for label in out}
    for name in added:
        if name not in keys and len(out) < 50:
            out.append(name)
            keys.add(name)
    return None if out == labels else out


def line_saved(
    ctx: Any,
    row: sqlite3.Row,
    item_id: str,
    *,
    before_text: str = "",
    before_notes: str = "",
    quiet: bool = False,
    full: bool = False,
    set_labels: Callable[[list[str]], None] | None = None,
) -> bool:
    """A line's text or notes were saved by ``ctx.username`` (see the module docstring). Returns whether its people changed.

    *full*: the writer may change the line's people and labels. *set_labels*
    stores new labels the way the store does (newest edit wins).
    """
    from aird.next.lists.records import _labels
    from aird.next.refs import uses

    conn = ctx.conn
    item = conn.execute("SELECT text, notes, labels_json FROM list_items WHERE id = ? AND list_id = ?", (item_id, str(row["id"]))).fetchone()
    if item is None:
        return False
    text = str(item["text"] or "")
    text = "" if text == " " else text
    after = combined(text, str(item["notes"] or ""))
    before = combined(before_text, before_notes)
    title = str(row["title"] or "")
    try:
        uses.set_uses(conn, place_kind=LINE, place_id=item_id, place_title=title, author=ctx.username, text_or_tokens=after)
    except Exception:  # noqa: BLE001 - a line is saved even when its references can't be
        logger.warning("lists.refs: could not keep the references of %s", item_id, exc_info=True)
    if quiet or before == after:
        return False
    people_changed = False
    try:
        if full:
            labels = _changed_labels(_labels(item["labels_json"]), before, after)
            if labels is not None and set_labels is not None:
                set_labels(labels)
            people_changed = _change_people(ctx, row, item_id, before, after)
        list_id = str(row["id"])
        mentions.on_text(
            conn,
            author=ctx.username,
            place_kind=LINE,
            place_id=item_id,
            place_title=title,
            url=line_url(list_id, item_id),
            before=before,
            after=after,
            may_view=lambda name: places.may_view(conn, name, LINE, item_id),
            excerpt=(text.strip() or str(item["notes"] or "").strip())[:1024],
            kind_title="a list",
        )
    except Exception:  # noqa: BLE001
        logger.warning("lists.refs: mentions in %s failed", item_id, exc_info=True)
    return people_changed


def removed(conn: Any, *, list_id: str = "", item_ids: Iterable[str] = ()) -> None:
    """Lines (or a whole list) were deleted: take back their unread mentions, drop their references and groups."""
    from aird.next.tags import groups as tag_groups

    ids = [str(item_id) for item_id in item_ids if item_id]
    for item_id in ids:
        try:
            mentions.on_removed(conn, LINE, item_id)
        except Exception:  # noqa: BLE001
            logger.warning("lists.refs: could not take back the mentions of %s", item_id, exc_info=True)
        tag_groups.forget_item(conn, "line", item_id)
    if list_id:
        try:
            mentions.on_removed(conn, LIST, list_id)
        except Exception:  # noqa: BLE001
            logger.warning("lists.refs: could not take back the mentions of list %s", list_id, exc_info=True)
        tag_groups.forget_item(conn, "list", list_id)
    if ids:
        _ensure(conn)
        conn.executemany("DELETE FROM next_list_mention_people WHERE item_id = ?", [(item_id,) for item_id in ids])
    conn.commit()


def copy_line_refs(ctx: Any, row: sqlite3.Row, item_ids: Iterable[str]) -> None:
    """Lines made as copies (a duplicated list or line): their references are kept, nobody is notified."""
    for item_id in item_ids:
        line_saved(ctx, row, str(item_id), quiet=True)


# --------------------------------------------------------------------------- "Linked from" titles


def _line_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    """A line as a place: "Groceries: Buy milk" (references in the line shown by their titles)."""
    line = places.line_row(conn, place_id)
    listed = places.list_row(conn, str(line["list_id"])) if line is not None else None
    if listed is None or line is None:
        return stored, ""
    title = str(listed["title"] or stored)
    text = str(line["text"] or "").strip()
    first = text.splitlines()[0] if text else ""
    if first:
        try:
            from aird.next.refs.resolve import plain_text

            first = plain_text(conn, viewer, first)
        except Exception:  # noqa: BLE001
            logger.debug("lists.refs: plain text failed", exc_info=True)
        first = first.strip()
        if len(first) > 80:
            first = first[:79].rstrip() + "…"
    return (f"{title}: {first}" if first else title), line_url(str(listed["id"]), place_id)


def _line_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    line = places.line_row(conn, place_id)
    return line is not None and places.may_view_list(conn, places.list_row(conn, str(line["list_id"])), viewer)


places.register_place(LINE, places.Place(_line_view, _line_describe))
