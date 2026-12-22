"""Conversation shelf: shared polls, lists and meetings, and pinned emails, events and files, without a chat bubble.

Lists, polls and meetings are kept by id and give the chat's people access
(chat_access). Emails, events and files are personal: they are pinned by
their reference name (``>>name``, ``!!name``, ``~/name``), their owner shares
them with the chat first (aird.next.refs.shares, the "Let people here see
it?" answer), and the pin counts as a reference of the chat itself, so the
share stays while the item is pinned and goes when nothing in the chat
refers to it any more.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone

from aird.plugins.collab import chat_access, lists_db, meet_db, polls_db
from aird.plugins.collab.status import is_active

REFS_SCHEMA = """
CREATE TABLE IF NOT EXISTS collab_conv_refs (
    conversation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(conversation_id, kind, artifact_id)
);
CREATE INDEX IF NOT EXISTS idx_collab_conv_refs_conv ON collab_conv_refs(conversation_id);
"""

_KIND = {"poll": "polls", "list": "collab_lists", "meet": "meets"}
#: Personal items pinned by reference name (aird.next.refs kinds).
PERSONAL = ("mail", "event", "file")
_CHAT_PLACE = "chat.conversation"
_PART = {
    "poll": ("poll_participants", "poll_id"),
    "list": ("list_participants", "list_id"),
    "meet": ("meet_participants", "meet_id"),
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _row_for(conn: sqlite3.Connection, kind: str, artifact_id: str = "", slug: str = "") -> sqlite3.Row | None:
    table = _KIND.get(kind)
    if not table:
        return None
    if artifact_id:
        return conn.execute(f"SELECT * FROM {table} WHERE id = ?", (artifact_id,)).fetchone()
    if slug:
        return conn.execute(f"SELECT * FROM {table} WHERE lower(slug) = ?", (slug.lower(),)).fetchone()
    return None


def _grant(conn: sqlite3.Connection, kind: str, row: sqlite3.Row, usernames: list[str]) -> None:
    if str(row["visibility"] or "") != "private":
        return
    table, col = _PART[kind]
    for name in usernames:
        if name:
            conn.execute(
                f"INSERT OR IGNORE INTO {table} ({col}, username) VALUES (?, ?)",
                (row["id"], name),
            )


def link_ref(
    conn: sqlite3.Connection,
    *,
    conversation_id: str,
    kind: str,
    username: str,
    artifact_id: str = "",
    slug: str = "",
    member_names: list[str] | None = None,
    group: bool = False,
    follow: bool = False,
) -> dict | None:
    row = _row_for(conn, kind, artifact_id, slug)
    if not row:
        return None
    detail = _detail(conn, kind, row["id"], username)
    if not detail:
        return None
    if not _may_grant(conn, kind, row, username):
        return None
    if kind in chat_access.KINDS:
        # Lists and polls: only the chat's people (or, with follow, the group itself).
        chat_access.on_link(
            conn,
            kind=kind,
            item_id=str(row["id"]),
            conversation_id=conversation_id,
            username=username,
            members=member_names or [],
            group=group,
            follow=follow,
        )
    else:
        _grant(conn, kind, row, member_names or [])
    existing = conn.execute(
        "SELECT 1 FROM collab_conv_refs WHERE conversation_id = ? AND kind = ? AND artifact_id = ?",
        (conversation_id, kind, row["id"]),
    ).fetchone()
    conn.execute(
        """INSERT INTO collab_conv_refs (conversation_id, kind, artifact_id, created_by, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(conversation_id, kind, artifact_id) DO NOTHING""",
        (conversation_id, kind, row["id"], username, _now()),
    )
    conn.commit()
    if kind in chat_access.KINDS:
        # An end-to-end list or poll: its key space follows who may now open it.
        chat_access.space_changed(conn, kind, str(row["id"]))
    if existing is None:
        # The owner's "From chat" tag (aird.next.tags.auto; never raises).
        from aird.plugins.chat import autotags

        autotags.linked(conn, str(row["organizer"] or ""), kind, str(row["id"]), conversation_id)
    fresh = _detail(conn, kind, row["id"], username) or detail
    public = _public(kind, fresh)
    public["_new"] = existing is None
    return public


def pin_personal(
    conn: sqlite3.Connection,
    *,
    conversation_id: str,
    kind: str,
    name: str,
    username: str,
    chat_title: str = "",
) -> dict | None:
    """Pin an email, event or file (by reference name) to the chat's shelf.

    Only what *username* can open now (their own, or shared with them). Their
    own item should be shared with the chat first, so the others can open it.
    Returns the pin as *username* sees it, with ``_new``; None when they can't.
    """
    from aird.next.refs import kinds as ref_kinds

    name = str(name or "").strip().lower()
    if kind not in PERSONAL or not ref_kinds.valid_name(kind, name):
        return None
    seen = _resolve(conn, username, [(kind, name)])
    answer = seen[0] if seen else None
    if not answer or answer.get("state") != "ok" or answer.get("off"):
        return None
    existing = conn.execute(
        "SELECT 1 FROM collab_conv_refs WHERE conversation_id = ? AND kind = ? AND artifact_id = ?",
        (conversation_id, kind, name),
    ).fetchone()
    conn.execute(
        """INSERT INTO collab_conv_refs (conversation_id, kind, artifact_id, created_by, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(conversation_id, kind, artifact_id) DO NOTHING""",
        (conversation_id, kind, name, username, _now()),
    )
    conn.commit()
    pin_uses(conn, conversation_id, username, chat_title)
    pin = _pin_public(answer, username)
    pin["_new"] = existing is None
    return pin


def unpin_personal(conn: sqlite3.Connection, conversation_id: str, pins: list[tuple[str, str]], username: str, chat_title: str = "") -> int:
    """Take emails, events or files off the shelf; a share nothing else here refers to goes too."""
    removed = 0
    for kind, name in pins:
        if kind not in PERSONAL or not name:
            continue
        cur = conn.execute(
            "DELETE FROM collab_conv_refs WHERE conversation_id = ? AND kind = ? AND artifact_id = ?",
            (conversation_id, kind, str(name).lower()),
        )
        removed += int(cur.rowcount or 0)
    if removed:
        conn.commit()
        pin_uses(conn, conversation_id, username, chat_title)
    return removed


def pin_uses(conn: sqlite3.Connection, conversation_id: str, username: str, chat_title: str = "") -> None:
    """The shelf's personal pins as references of the chat itself ("Linked from", and shares kept)."""
    try:
        from aird.next.refs import uses

        pinned = [
            (str(r["kind"]), str(r["artifact_id"]))
            for r in conn.execute(
                "SELECT kind, artifact_id FROM collab_conv_refs WHERE conversation_id = ? AND kind IN (?, ?, ?)",
                (conversation_id, *PERSONAL),
            ).fetchall()
        ]
        uses.set_uses(
            conn,
            place_kind=_CHAT_PLACE,
            place_id=conversation_id,
            place_title=chat_title,
            author=username,
            text_or_tokens=pinned,
        )
    except Exception:
        import logging

        logging.getLogger(__name__).warning("refs: shelf pins as references failed", exc_info=True)


def list_pins(conn: sqlite3.Connection, conversation_id: str, username: str) -> list[dict]:
    """Emails, events and files on the shelf, newest first, as *username* sees each (hidden or gone too)."""
    rows = conn.execute(
        "SELECT kind, artifact_id, created_by FROM collab_conv_refs WHERE conversation_id = ? AND kind IN (?, ?, ?) "
        "ORDER BY created_at DESC",
        (conversation_id, *PERSONAL),
    ).fetchall()
    if not rows:
        return []
    answers = _resolve(conn, username, [(str(r["kind"]), str(r["artifact_id"])) for r in rows])
    out = []
    for row, answer in zip(rows, answers):
        pin = _pin_public(answer, username)
        pin["pinned_by"] = str(row["created_by"] or "")
        out.append(pin)
    return out


def _resolve(conn: sqlite3.Connection, viewer: str, wanted: list[tuple[str, str]]) -> list[dict]:
    from aird.next.refs.resolve import resolve
    from aird.next.refs.schema import ready

    try:
        return resolve(ready(conn), viewer, wanted)
    except Exception:
        import logging

        logging.getLogger(__name__).warning("refs: resolving shelf pins failed", exc_info=True)
        return [{"kind": k, "name": n, "state": "hidden", "canOpen": False, "title": ""} for k, n in wanted]


def _pin_public(answer: dict, viewer: str) -> dict:
    from aird.next.refs import kinds as ref_kinds

    kind, name = str(answer.get("kind") or ""), str(answer.get("name") or "")
    entity = answer.get("entity") if isinstance(answer.get("entity"), dict) else {}
    out = {
        "kind": kind,
        "id": name,
        "name": name,
        "ref_token": ref_kinds.token(kind, name),
        "title": str(answer.get("title") or ""),
        "state": str(answer.get("state") or "hidden"),
        "canOpen": bool(answer.get("canOpen")),
        "owner": str(answer.get("owner") or ""),
        "mine": str(answer.get("owner") or "") == viewer,
        "url": str(entity.get("url") or "") if answer.get("state") == "ok" else "",
    }
    if answer.get("shareId"):
        out["shareId"] = str(answer["shareId"])
    return out


def unlink_refs(
    conn: sqlite3.Connection,
    conversation_id: str,
    refs: list[dict],
) -> int:
    removed = 0
    changed: list[tuple[str, str]] = []
    for ref in refs:
        kind = str(ref.get("kind") or "").strip().lower()
        artifact_id = str(ref.get("id") or ref.get("artifact_id") or "").strip()
        if kind not in _KIND or not artifact_id:
            continue
        # Take back the access this chat gave (people invited on their own keep theirs).
        chat_access.on_unlink(conn, kind=kind, item_id=artifact_id, conversation_id=conversation_id)
        cur = conn.execute(
            """DELETE FROM collab_conv_refs
               WHERE conversation_id = ? AND kind = ? AND artifact_id = ?""",
            (conversation_id, kind, artifact_id),
        )
        removed += int(cur.rowcount or 0)
        if kind in chat_access.KINDS:
            changed.append((kind, artifact_id))
    if removed:
        conn.commit()
    for kind, artifact_id in changed:
        # People who lost access must not get the next epoch's key.
        chat_access.space_changed(conn, kind, artifact_id)
    return removed


def list_refs(conn: sqlite3.Connection, conversation_id: str, username: str) -> list[dict]:
    rows = conn.execute(
        "SELECT kind, artifact_id FROM collab_conv_refs WHERE conversation_id = ? ORDER BY created_at DESC",
        (conversation_id,),
    ).fetchall()
    out = []
    for row in rows:
        detail = _detail(conn, row["kind"], row["artifact_id"], username)
        if detail:
            out.append(_public(row["kind"], detail))
    return out


def direct_shared(conn: sqlite3.Connection, me: str, peer: str) -> list[dict]:
    """Lists and polls the two people are both on (author or invited), newest first.

    A direct chat shows these without anyone having to send them into it, so sharing a list with a
    person is enough for it to appear in their chat with you.
    """
    queries = {
        "list": """SELECT l.id FROM collab_lists l
                   WHERE (l.organizer = :a OR EXISTS (SELECT 1 FROM list_participants p WHERE p.list_id = l.id AND p.username = :a))
                     AND (l.organizer = :b OR EXISTS (SELECT 1 FROM list_participants p WHERE p.list_id = l.id AND p.username = :b))
                   ORDER BY l.created_at DESC LIMIT 50""",
        "poll": """SELECT l.id FROM polls l
                   WHERE (l.organizer = :a OR EXISTS (SELECT 1 FROM poll_participants p WHERE p.poll_id = l.id AND p.username = :a))
                     AND (l.organizer = :b OR EXISTS (SELECT 1 FROM poll_participants p WHERE p.poll_id = l.id AND p.username = :b))
                   ORDER BY l.created_at DESC LIMIT 50""",
    }
    out = []
    for kind, sql in queries.items():
        for row in conn.execute(sql, {"a": me, "b": peer}).fetchall():
            detail = _detail(conn, kind, row[0], me)
            if detail:
                out.append(_public(kind, detail))
    return out


def suggest(conn: sqlite3.Connection, username: str, kind: str, query: str) -> list[dict]:
    table = _KIND.get(kind)
    if not table:
        return []
    needle = query.lower().strip()
    hits = []
    seen: set[str] = set()
    exact = _row_for(conn, kind, slug=needle) if needle else None
    if exact is not None:
        detail = _detail(conn, kind, exact["id"], username)
        if detail:
            hits.append(_public(kind, detail))
            seen.add(str(detail.get("id") or ""))
    rows = conn.execute(f"SELECT * FROM {table} ORDER BY rowid DESC LIMIT 300").fetchall()
    for row in rows:
        if str(row["id"]) in seen:
            continue
        detail = _detail(conn, kind, row["id"], username)
        if not detail:
            continue
        slug = str(detail.get("slug") or "").lower()
        title = str(detail.get("title") or detail.get("question") or "").lower()
        if needle and needle not in slug and needle not in title:
            continue
        hits.append(_public(kind, detail))
        seen.add(str(detail.get("id") or ""))
        if len(hits) >= 8:
            break
    return hits


def _may_grant(conn: sqlite3.Connection, kind: str, row: sqlite3.Row, username: str) -> bool:
    """Only the organizer, or a list the organizer marked as forwardable, can add members."""
    if str(row["visibility"] or "") != "private":
        return True
    if kind == "list":
        return lists_db.user_may_share(conn, row["id"], username)
    return str(row["organizer"] or "") == username


def _detail(conn, kind, artifact_id, username):
    if kind == "poll":
        return polls_db.poll_detail(conn, artifact_id, username)
    if kind == "list":
        return lists_db.list_detail(conn, artifact_id, username)
    if kind == "meet":
        return meet_db.meet_detail(conn, artifact_id, username)
    return None


def _public(kind: str, detail: dict) -> dict:
    title = detail.get("title") or detail.get("question") or kind
    return {
        "kind": kind,
        "id": detail.get("id"),
        "slug": detail.get("slug") or "",
        "title": title,
        # Old signs (#list, $$poll, //meet) for clients that insert this; ref_token is the new one.
        "token": _token(kind, detail.get("slug") or ""),
        "ref_token": ref_token(kind, detail.get("slug") or ""),
        "visibility": detail.get("visibility"),
        "live": detail.get("live"),
        "active": is_active(kind, detail),
        "may_share": detail.get("may_share", True),
    }


def _token(kind: str, slug: str) -> str:
    """The old sign for *kind* (``#list``, ``$$poll``, ``//meet``): old clients read it so."""
    if not slug:
        return ""
    if kind == "poll":
        return f"$${slug}"
    if kind == "meet":
        return f"//{slug}"
    return f"#{slug}"


#: The new signs (docs/references-plan.md): $$list, %%poll, //meeting.
_SIGN = {"list": "$$", "poll": "%%", "meet": "//"}


def ref_token(kind: str, slug: str) -> str:
    """The reference token for a list, poll or meeting (``$$groceries``, ``%%lunch``, ``//standup``)."""
    if not slug or kind not in _SIGN:
        return ""
    return f"{_SIGN[kind]}{str(slug).lower()}"
