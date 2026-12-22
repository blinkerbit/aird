"""Old readable copies of a place's title, blanked once the place turns end to end.

Before a list, poll, meeting or chat was end to end, the server wrote its title
(and sometimes words from it) in plain text in two other tables:

- ``notifications``: the title and body of the person's feed items about it
  (a reminder, an invite, "Ana mentioned you in <title>");
- ``ref_uses.place_title``: the "Linked from" name of every place that uses a
  reference.

When the place's space gets its first key (``aird.next.keys`` epoch 1, the
moment it turns end to end), :func:`space_turned_e2e` replaces those copies:
feed items written plain get fallback words ("A list", "Open Aird to read
this"), and the place titles are emptied. Items that already carry a sealed
push (``sealed_json``) were written with fallback words and are left alone, and
so are place titles that are sealed already. New copies are written sealed or
with fallback words by the sections themselves once the space is end to end.

It is called from ``aird.next.keys.spaces.new_epoch`` (one place for every
section, so a section's migration doesn't have to remember it). Safe to call
again; a space kind it doesn't know (``self``, ``tag``, ``blink``) is left
alone. Never raises on a missing table.
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any

logger = logging.getLogger(__name__)

#: What an old feed item about the place says instead.
TITLES = {"list": "A list", "poll": "A poll", "meet": "Aird meeting", "chat": "A chat"}
BODY = "Open Aird to read this"

#: Space kind -> the refs place kind of the place itself.
PLACE_KINDS = {"list": "lists.list", "poll": "polls.poll", "meet": "meet.room", "chat": "chat.conversation"}
LINE = "lists.item"


def _like(prefix: str) -> str:
    """*prefix* as a LIKE pattern that matches it literally, then anything."""
    return prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _run(conn: Any, sql: str, args: tuple[Any, ...]) -> int:
    try:
        return int(conn.execute(sql, args).rowcount or 0)
    except sqlite3.OperationalError:
        # The table (notifications, ref_uses, list_items) isn't there in this install.
        return 0


def _notifications(conn: Any, kind: str, ref_id: str) -> int:
    place = PLACE_KINDS[kind]
    exact = [f"{kind}:{ref_id}", f"mention:{place}:{ref_id}"]
    prefixes = [f"{kind}:{ref_id}:"]
    if kind == "chat":
        exact.append(f"call:{ref_id}")
        prefixes.append(f"mention:{place}:{ref_id}/")
    where = " OR ".join(["group_key = ?"] * len(exact) + ["group_key LIKE ? ESCAPE '\\'"] * len(prefixes))
    args: tuple[Any, ...] = (TITLES[kind], BODY, *exact, *(_like(p) for p in prefixes))
    changed = _run(conn, f"UPDATE notifications SET title = ?, body = ? WHERE sealed_json IS NULL AND ({where})", args)  # noqa: S608
    if kind == "list":
        changed += _run(
            conn,
            "UPDATE notifications SET title = ?, body = ? WHERE sealed_json IS NULL AND group_key IN "
            "(SELECT 'mention:' || ? || ':' || id FROM list_items WHERE list_id = ?)",
            (TITLES[kind], BODY, LINE, ref_id),
        )
    _outbox(conn, kind, ref_id, exact, prefixes)
    return changed


def _outbox(conn: Any, kind: str, ref_id: str, exact: list[str], prefixes: list[str]) -> int:
    """Queued and recently sent pushes about the place (``notify_outbox``, kept up to their TTL)
    get the same fallback words, except ones sent sealed. Their tag is ``aird-n-<feed group>``
    (notifications.store._alert)."""
    tag = "json_extract(payload, '$.tag')"
    where = " OR ".join([f"{tag} = ?"] * len(exact) + [f"{tag} LIKE ? ESCAPE '\\'"] * len(prefixes))
    words = "payload = json_set(payload, '$.title', ?, '$.body', ?, '$.sender', ?, '$.preview', ?)"
    fallback = (TITLES[kind], BODY, TITLES[kind], BODY)
    args: tuple[Any, ...] = (*fallback, *(f"aird-n-{e}" for e in exact), *(_like(f"aird-n-{p}") for p in prefixes))
    plain = "json_extract(payload, '$.e2e') IS NULL"
    changed = _run(conn, f"UPDATE notify_outbox SET {words} WHERE {plain} AND ({where})", args)  # noqa: S608
    if kind == "list":
        changed += _run(
            conn,
            f"UPDATE notify_outbox SET {words} WHERE {plain} AND {tag} IN "  # noqa: S608
            "(SELECT 'aird-n-mention:' || ? || ':' || id FROM list_items WHERE list_id = ?)",
            (*fallback, LINE, ref_id),
        )
    return changed


def _place_titles(conn: Any, kind: str, ref_id: str) -> int:
    plain = "place_title != '' AND place_title NOT LIKE 'e2e1.%'"
    place = PLACE_KINDS[kind]
    changed = _run(conn, f"UPDATE ref_uses SET place_title = '' WHERE {plain} AND place_kind = ? AND place_id = ?", (place, ref_id))  # noqa: S608
    if kind == "chat":
        changed += _run(
            conn,
            f"UPDATE ref_uses SET place_title = '' WHERE {plain} AND place_kind = ? AND place_id LIKE ? ESCAPE '\\'",  # noqa: S608
            (place, _like(f"{ref_id}/")),
        )
    if kind == "list":
        changed += _run(
            conn,
            f"UPDATE ref_uses SET place_title = '' WHERE {plain} AND place_kind = ? "  # noqa: S608
            "AND place_id IN (SELECT id FROM list_items WHERE list_id = ?)",
            (LINE, ref_id),
        )
    return changed


def items_moved(conn: Any, kind: str, ids: Any) -> None:
    """Items of *kind* ("list", "poll") were sealed after their space was already end to end
    (moved later, by their owner): blank their old plain copies now. Never raises."""
    for item_id in sorted({str(i) for i in ids if i}):
        try:
            space_turned_e2e(conn, f"{kind}:{item_id}")
        except Exception:  # noqa: BLE001 - the move is saved either way
            logger.warning("refs: blanking old titles of %s:%s failed", kind, item_id, exc_info=True)


def space_turned_e2e(conn: Any, space: str) -> dict[str, int]:
    """Blank the old plain copies of *space*'s place title. Returns how many rows changed. Commits."""
    kind, _, ref_id = str(space or "").partition(":")
    if kind not in TITLES or not ref_id:
        return {"notifications": 0, "uses": 0}
    counts = {"notifications": _notifications(conn, kind, ref_id), "uses": _place_titles(conn, kind, ref_id)}
    try:
        conn.commit()
    except sqlite3.Error:
        logger.debug("refs: blanking %s could not commit", space, exc_info=True)
    if counts["notifications"] or counts["uses"]:
        logger.info("refs: %s is end to end; blanked %d notifications and %d place titles", space, counts["notifications"], counts["uses"])
    return counts
