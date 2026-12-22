"""Where each item is referenced ("Linked from"), kept as text is saved.

:func:`set_uses` replaces the references of one place. Lists and polls call it
when a line or question is saved; for chat messages and mail, which the server
can't read, the browser reports them (``POST /api/refs/uses``). Only references
the writer may open are recorded. When the last reference to someone's shared
email, event, file or contact leaves the place a share follows, the share goes
too (:func:`aird.next.refs.shares.drop_unused`).

:func:`linked_from` answers only with places the viewer may open, and never
counts the others.

End-to-end (flag ``e2ee``): the server never reads sealed text. A write with
sealed text passes the references it holds as ``tokens`` (from the browser);
sealed text without them leaves the place's references as they were. A sealed
place title is stored as given, and "Linked from" passes a sealed title on with
``space`` and ``field`` (see :mod:`aird.next.refs.sealed`).
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from typing import Any

from aird.next.refs import kinds, places, sealed
from aird.next.refs import tokens as parse
from aird.next.refs.schema import now_ms, ready

MAX_USES = parse.MAX_TOKENS
#: Places looked at per item when answering "Linked from" (newest first).
SCAN_LIMIT = 200
LINKED_MAX = 50


def one_token(text: str) -> tuple[str, str] | None:
    """``("list", "groceries")`` of a token written out (``$$groceries``), or None."""
    found = parse.scan(text.strip(), 1)
    if found and found[0].start == 0 and found[0].end == len(text.strip()):
        return found[0].kind, found[0].name
    return None


def _tokens_of(text_or_tokens: Any) -> list[tuple[str, str]]:
    if isinstance(text_or_tokens, str):
        found = [] if sealed.has_sealed(text_or_tokens) else parse.find(text_or_tokens)
    else:
        found = []
        for item in text_or_tokens or ():
            if isinstance(item, str):
                one = one_token(item)
                if one is None:
                    continue
                kind, name = one
            elif isinstance(item, dict):
                kind, name = item.get("kind"), item.get("name")
            elif isinstance(item, (tuple, list)) and len(item) == 2:
                kind, name = item
            else:
                continue
            if isinstance(kind, str) and isinstance(name, str) and kinds.valid_name(kind, name):
                found.append((kind, name))
    return parse.unique(found)[:MAX_USES]


def set_uses(
    conn: Any,
    *,
    place_kind: str,
    place_id: str,
    place_title: str = "",
    author: str = "",
    audience: Iterable[str] | None = None,
    text_or_tokens: Any = "",
    tokens: Any = None,
) -> dict[str, list[tuple[str, str]]]:
    """Make the references of one place exactly those in *text_or_tokens* (text, or ``[(kind, name)]``).

    *tokens*, when given, are the references the browser found in sealed text
    (``["$$groceries", {"kind", "name"}, ("list", "groceries")]``) and are used
    instead of *text_or_tokens*. Sealed text without *tokens* changes nothing.

    *audience* (Aird usernames) is for places the server can't check itself
    (mail recipients, event attendees); None otherwise. Only references the
    *author* may open are kept (one they can't open would show its title to
    the place's people), as what they resolved to (an old ``#groceries`` that
    is a list is kept as ``("list", "groceries")``). Returns ``{"added": [...],
    "removed": [...]}``.
    """
    rows = ready(conn)
    place_id = str(place_id)
    if tokens is not None:
        text_or_tokens = tokens if isinstance(tokens, (list, tuple)) else []
    elif isinstance(text_or_tokens, str) and sealed.has_sealed(text_or_tokens):
        return {"added": [], "removed": []}
    wanted = _tokens_of(text_or_tokens)
    if wanted:
        # Only what the writer may open is recorded: a reference shows its title to the
        # place's people, so a made-up one must not (and nothing can be learnt by trying).
        from aird.next.refs.resolve import resolve

        answers = resolve(rows, str(author or ""), wanted)
        # Kept as what it is: an old chat #groceries that is a list is a use of $$groceries.
        wanted = parse.unique([(str(a["kind"]), str(a["name"])) for a in answers if a["state"] == "ok"])
    audience_json = json.dumps(sorted({str(a) for a in audience if a})) if audience is not None else None
    have = {
        (str(r["kind"]), str(r["name"]))
        for r in rows.execute("SELECT kind, name FROM ref_uses WHERE place_kind = ? AND place_id = ?", (place_kind, place_id)).fetchall()
    }
    keep = set(wanted)
    removed = [t for t in sorted(have) if t not in keep]
    added = [t for t in wanted if t not in have]
    now = now_ms()
    for kind, name in removed:
        rows.execute(
            "DELETE FROM ref_uses WHERE kind = ? AND name = ? AND place_kind = ? AND place_id = ?",
            (kind, name, place_kind, place_id),
        )
    for kind, name in wanted:
        rows.execute(
            "INSERT INTO ref_uses (kind, name, place_kind, place_id, place_title, author, audience_json, at) "
            "VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(kind, name, place_kind, place_id) DO UPDATE SET "
            "place_title = excluded.place_title, audience_json = excluded.audience_json",
            (kind, name, place_kind, place_id, sealed.clean_title(str(place_title or ""), 300), str(author or ""), audience_json, now),
        )
    rows.commit()
    if removed:
        from aird.next.refs import shares

        shares.drop_unused(rows, [(k, n) for k, n in removed if k in kinds.PERSONAL], place_kind, place_id)
    return {"added": added, "removed": removed}


def authors_of(conn: Any, place_kind: str, place_id: str) -> set[str]:
    rows = ready(conn).execute(
        "SELECT DISTINCT author FROM ref_uses WHERE place_kind = ? AND place_id = ?", (place_kind, str(place_id))
    ).fetchall()
    return {str(r[0]) for r in rows if r[0]}


def place_removed(conn: Any, place_kind: str, place_id: str) -> None:
    """The place is gone: its references go, and so do the shares that followed it.

    A whole chat (an id without ``/``) takes its messages' references and its
    shares with it; one message takes only the shares nothing else in the chat
    references.
    """
    rows = ready(conn)
    place_id = str(place_id)
    if place_kind == places.CHAT and "/" not in place_id:
        ids = [
            str(r[0])
            for r in rows.execute(
                "SELECT DISTINCT place_id FROM ref_uses WHERE place_kind = ? AND (place_id = ? OR substr(place_id, 1, ?) = ?)",
                (place_kind, place_id, len(place_id) + 1, place_id + "/"),
            ).fetchall()
        ]
    else:
        ids = [place_id]
    for one in ids:
        # Shares whose last reference this was go with it (set_uses drops them).
        set_uses(rows, place_kind=place_kind, place_id=one, text_or_tokens=[])
    if places.root(place_kind, place_id) == (place_kind, place_id):
        from aird.next.refs import shares

        shares.drop_place(rows, place_kind, place_id)


def uses_in_scope(conn: Any, kind: str, name: str, place_kind: str, place_id: str) -> int:
    """References to (kind, name) in the place a share follows (a chat counts its messages)."""
    rows = ready(conn)
    if place_kind == places.CHAT:
        row = rows.execute(
            "SELECT COUNT(*) FROM ref_uses WHERE kind = ? AND name = ? AND place_kind = ? "
            "AND (place_id = ? OR substr(place_id, 1, ?) = ?)",
            (kind, name, place_kind, place_id, len(place_id) + 1, place_id + "/"),
        ).fetchone()
    elif place_kind == places.LIST:
        row = rows.execute(
            "SELECT COUNT(*) FROM ref_uses WHERE kind = ? AND name = ? AND ((place_kind = ? AND place_id = ?) OR "
            "(place_kind = ? AND place_id IN (SELECT id FROM list_items WHERE list_id = ?)))",
            (kind, name, places.LIST, place_id, places.LINE, place_id),
        ).fetchone()
    else:
        row = rows.execute(
            "SELECT COUNT(*) FROM ref_uses WHERE kind = ? AND name = ? AND place_kind = ? AND place_id = ?",
            (kind, name, place_kind, place_id),
        ).fetchone()
    return int(row[0] or 0) if row else 0


def _visible_rows(conn: Any, viewer: str, kind: str, name: str):
    rows = ready(conn)
    seen: dict[tuple[str, str], bool] = {}
    for row in rows.execute(
        "SELECT * FROM ref_uses WHERE kind = ? AND name = ? ORDER BY at DESC LIMIT ?", (kind, name, SCAN_LIMIT)
    ).fetchall():
        key = (str(row["place_kind"]), str(row["place_id"]))
        if key not in seen:
            seen[key] = places.may_view(
                rows, viewer, key[0], key[1], audience=places.audience_of(row["audience_json"]) if key[0] in places.AUDIENCE_KINDS else None,
                author=str(row["author"] or ""),
            )
        if seen[key]:
            yield row


def seen_by(conn: Any, viewer: str, kind: str, name: str) -> bool:
    """Whether *viewer* may open some place where (kind, name) is referenced: they were shown it."""
    return next(_visible_rows(conn, viewer, kind, name), None) is not None


def linked_from(conn: Any, viewer: str, kind: str, name: str) -> list[dict[str, str]]:
    """``[{place_kind, place_id, title, url}]``: the places *viewer* may open where it is referenced, newest first.

    A chat is listed once however many of its messages reference the item
    (its newest message is the one linked).
    """
    rows = ready(conn)
    out: list[dict[str, str]] = []
    listed: set[tuple[str, str]] = set()
    for row in _visible_rows(rows, viewer, kind, name):
        place_kind, place_id = str(row["place_kind"]), str(row["place_id"])
        key = places.root(place_kind, place_id)
        if key in listed:
            continue
        listed.add(key)
        title, url = places.describe(rows, viewer, place_kind, place_id, str(row["place_title"] or ""))
        entry: dict[str, str] = {"place_kind": place_kind, "place_id": key[1], "title": title, "url": url}
        if sealed.is_sealed(title):
            where = sealed.place_title_where(rows, place_kind, place_id)
            if where is None:
                entry["title"] = ""
            else:
                entry["space"], entry["field"] = where
        out.append(entry)
        if len(out) >= LINKED_MAX:
            break
    return out
