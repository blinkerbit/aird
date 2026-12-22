"""Lists and polls shared into a chat: whom the chat gives access to.

A private list or poll linked into a conversation has one row here.

- Follow off (every direct chat, and groups by default): the chat's people
  when it was shared were added as participants. ``granted`` remembers which
  names this chat added, so removing the chat, or turning follow on, takes
  away exactly those and never someone invited on their own.
- Follow on (groups only): the group itself carries the access. It is
  checked live against chat membership, so whoever is an accepted member now
  may open the item, and whoever left may not.

Public items keep no row: anyone signed in with the link may open them, and
the chat only shows them. See docs/chat-list-access-plan.md.

An end-to-end group's name is sealed (``conversations.title``): it is never
passed on as stored. Records say "a group" and carry ``sealedTitle`` for the
page to open; a change of access here re-syncs an end-to-end list's or
poll's key space (``keys.members_changed``).
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from datetime import datetime, timezone
from typing import Any, Iterable

logger = logging.getLogger(__name__)

SCHEMA = """
CREATE TABLE IF NOT EXISTS collab_chat_access (
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    follow INTEGER NOT NULL DEFAULT 0,
    granted_json TEXT NOT NULL DEFAULT '[]',
    set_by TEXT NOT NULL DEFAULT '',
    set_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, item_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_collab_chat_access_follow ON collab_chat_access(kind, follow);
CREATE TABLE IF NOT EXISTS collab_chat_access_undo (
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    visibility TEXT NOT NULL,
    participants_json TEXT NOT NULL,
    fixed_at INTEGER NOT NULL,
    PRIMARY KEY (kind, item_id)
);
"""

#: kind -> (table, participants table, its item column)
KINDS: dict[str, tuple[str, str, str]] = {
    "list": ("collab_lists", "list_participants", "list_id"),
    "poll": ("polls", "poll_participants", "poll_id"),
}

#: A public item its poster made this recently, with nobody invited, counts as made in the chat.
FRESH_S = 120

#: How long a membership answer is trusted (a list page asks once per list).
_MEMBER_TTL_S = 5.0
_member_cache: dict[tuple[str, str], tuple[float, bool]] = {}
_cache_lock = threading.Lock()


def _now_ms() -> int:
    return int(time.time() * 1000)


def ensure_schema(conn: sqlite3.Connection) -> None:
    for statement in SCHEMA.split(";"):
        if statement.strip():
            conn.execute(statement)


# --------------------------------------------------------------------------- chat membership


def _chat_on() -> bool:
    try:
        from aird.plugins.chat import is_chat_enabled

        return bool(is_chat_enabled())
    except Exception:
        return False


def forget_members() -> None:
    """Tests, and after a membership change: drop cached answers."""
    with _cache_lock:
        _member_cache.clear()


def member_convs(username: str, conversation_ids: Iterable[str]) -> set[str]:
    """The conversations of *conversation_ids* that *username* is an accepted member of."""
    wanted = sorted({str(cid) for cid in conversation_ids if cid})
    name = str(username or "").strip()
    if not wanted or not name or not _chat_on():
        return set()
    now = time.monotonic()
    found: set[str] = set()
    ask: list[str] = []
    with _cache_lock:
        for cid in wanted:
            hit = _member_cache.get((cid, name))
            if hit and hit[0] > now:
                if hit[1]:
                    found.add(cid)
            else:
                ask.append(cid)
    if not ask:
        return found
    try:
        from aird.plugins.chat.mailbox import mailbox

        with mailbox(name) as box:
            marks = ",".join("?" for _ in ask)
            rows = box.conn.execute(
                f"SELECT conversation_id FROM members WHERE username = ? AND accepted = 1 AND conversation_id IN ({marks})",
                (name, *ask),
            ).fetchall()
        members = {str(row[0]) for row in rows}
    except Exception:
        logger.debug("chat membership lookup failed for %s", name, exc_info=True)
        return found
    with _cache_lock:
        for cid in ask:
            _member_cache[(cid, name)] = (now + _MEMBER_TTL_S, cid in members)
    return found | members


def conversation_of(viewer: str, conversation_id: str) -> dict[str, Any] | None:
    """The conversation as *viewer* sees it: kind, title, accepted member names. None if not a member."""
    if not _chat_on():
        return None
    try:
        from aird.plugins.chat import db as chat_db

        conv = chat_db.get_conversation(viewer, conversation_id)
    except Exception:
        logger.debug("conversation lookup failed", exc_info=True)
        return None
    if not conv:
        return None
    members = [m for m in conv.get("members") or [] if m.get("username")]
    if not any(m["username"] == viewer for m in members):
        return None
    accepted = [str(m["username"]) for m in members if int(m.get("accepted", 1) or 0)]
    title = str(conv.get("title") or "")
    if conv.get("kind") == "dm" and not title:
        others = [str(m.get("display_name") or m["username"]) for m in members if m["username"] != viewer]
        title = others[0] if others else ""
    out: dict[str, Any] = {"id": conversation_id, "kind": "group" if conv.get("kind") == "group" else "dm", "title": title, "members": accepted}
    if _sealed(title):
        # An end-to-end group's name: the server can't read it. The page opens sealedTitle.
        out.update(title=SEALED_GROUP, sealedTitle=title)
    return out


#: What an end-to-end group is called where the server has to word it.
SEALED_GROUP = "a group"


def _sealed(value: str) -> bool:
    if not value.startswith("e2e1."):
        return False
    try:
        from aird.next import keys

        return bool(keys.is_sealed(value))
    except Exception:  # noqa: BLE001 - keys missing: anything shaped like it is still not shown
        return True


# --------------------------------------------------------------------------- rows


def _item(conn: sqlite3.Connection, kind: str, item_id: str) -> sqlite3.Row | None:
    spec = KINDS.get(kind)
    if not spec or not item_id:
        return None
    cur = conn.execute(f"SELECT * FROM {spec[0]} WHERE id = ?", (item_id,))
    cur.row_factory = sqlite3.Row
    return cur.fetchone()


def is_private(row: sqlite3.Row | None) -> bool:
    return row is not None and str(row["visibility"] or "").strip().lower() == "private"


def _rows(conn: sqlite3.Connection, kind: str, item_id: str) -> list[dict[str, Any]]:
    try:
        cur = conn.execute(
            "SELECT conversation_id, follow, granted_json, set_by FROM collab_chat_access WHERE kind = ? AND item_id = ?",
            (kind, item_id),
        )
        return [
            {"conversation_id": str(r[0]), "follow": bool(r[1]), "granted": _names(r[2]), "set_by": str(r[3] or "")}
            for r in cur.fetchall()
        ]
    except sqlite3.OperationalError:
        return []


def _row(conn: sqlite3.Connection, kind: str, item_id: str, conversation_id: str) -> dict[str, Any] | None:
    for row in _rows(conn, kind, item_id):
        if row["conversation_id"] == conversation_id:
            return row
    return None


def _names(raw: Any) -> list[str]:
    try:
        value = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    return sorted({str(v) for v in value if v}) if isinstance(value, list) else []


def _save(conn: sqlite3.Connection, kind: str, item_id: str, conversation_id: str, *, follow: bool, granted: Iterable[str], by: str) -> None:
    ensure_schema(conn)
    conn.execute(
        """INSERT INTO collab_chat_access (kind, item_id, conversation_id, follow, granted_json, set_by, set_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(kind, item_id, conversation_id) DO UPDATE SET
             follow = excluded.follow, granted_json = excluded.granted_json,
             set_by = excluded.set_by, set_at = excluded.set_at""",
        (kind, item_id, conversation_id, 1 if follow else 0, json.dumps(sorted(set(granted))), by, _now_ms()),
    )


def _participants(conn: sqlite3.Connection, kind: str, item_id: str) -> set[str]:
    _table, part, col = KINDS[kind]
    return {str(r[0]) for r in conn.execute(f"SELECT username FROM {part} WHERE {col} = ?", (item_id,)).fetchall() if r[0]}


def _held_elsewhere(conn: sqlite3.Connection, kind: str, item_id: str, conversation_id: str) -> set[str]:
    held: set[str] = set()
    for row in _rows(conn, kind, item_id):
        if row["conversation_id"] != conversation_id:
            held.update(row["granted"])
    return held


def _add_people(conn: sqlite3.Connection, kind: str, item_id: str, organizer: str, names: Iterable[str]) -> list[str]:
    """Add *names* as participants; returns the ones that weren't participants already."""
    _table, part, col = KINDS[kind]
    have = _participants(conn, kind, item_id)
    added = []
    for name in sorted({str(n) for n in names if n}):
        if name == organizer or name in have:
            continue
        conn.execute(f"INSERT OR IGNORE INTO {part} ({col}, username) VALUES (?, ?)", (item_id, name))
        added.append(name)
    return added


def _take_back(conn: sqlite3.Connection, kind: str, item_id: str, conversation_id: str, names: Iterable[str]) -> None:
    """Remove participants this chat added, unless another chat added them too."""
    _table, part, col = KINDS[kind]
    keep = _held_elsewhere(conn, kind, item_id, conversation_id)
    for name in names:
        if name and name not in keep:
            conn.execute(f"DELETE FROM {part} WHERE {col} = ? AND username = ?", (item_id, name))


# --------------------------------------------------------------------------- reading


def live_grant(conn: sqlite3.Connection, kind: str, item_id: str, username: str) -> bool:
    """Whether a followed group gives *username* access to this item now."""
    try:
        cids = [
            str(r[0])
            for r in conn.execute(
                "SELECT conversation_id FROM collab_chat_access WHERE kind = ? AND item_id = ? AND follow = 1",
                (kind, item_id),
            ).fetchall()
        ]
    except sqlite3.OperationalError:
        return False
    return bool(cids) and bool(member_convs(username, cids))


def live_item_ids(conn: sqlite3.Connection, kind: str, username: str) -> set[str]:
    """Items of *kind* that a followed group gives *username* access to now."""
    try:
        rows = conn.execute(
            "SELECT item_id, conversation_id FROM collab_chat_access WHERE kind = ? AND follow = 1", (kind,)
        ).fetchall()
    except sqlite3.OperationalError:
        return set()
    if not rows:
        return set()
    mine = member_convs(username, {str(r[1]) for r in rows})
    return {str(r[0]) for r in rows if str(r[1]) in mine}


def kept_people(conn: sqlite3.Connection, kind: str, item_id: str) -> set[str]:
    """Participants that chats added: kept when someone saves the item's people."""
    held: set[str] = set()
    for row in _rows(conn, kind, item_id):
        if not row["follow"]:
            held.update(row["granted"])
    return held


def may_change(conn: sqlite3.Connection, kind: str, row: sqlite3.Row, username: str) -> bool:
    """The owner; for a list, also someone the owner lets forward it."""
    if str(row["organizer"] or "") == username:
        return True
    if kind == "list":
        try:
            from aird.plugins.collab import lists_db

            return bool(lists_db.user_may_share(conn, str(row["id"]), username))
        except Exception:
            return False
    return False


def describe(conn: sqlite3.Connection, kind: str, item_id: str, conversation_id: str, viewer: str, *, linked: bool = True) -> dict[str, Any]:
    """How *conversation_id* reaches this item, for the chat's chips and cards."""
    row = _item(conn, kind, item_id)
    conv = conversation_of(viewer, conversation_id)
    group = bool(conv and conv["kind"] == "group")
    out: dict[str, Any] = {"access": "public", "follow": False, "group": group, "canChange": False, "members": len(conv["members"]) if conv else 0}
    if row is None or kind not in KINDS:
        return out
    out["canChange"] = bool(linked and conv and may_change(conn, kind, row, viewer))
    if not is_private(row):
        return out
    access = _row(conn, kind, item_id, conversation_id)
    if access and access["follow"]:
        out.update(access="chat-live", follow=True)
    elif access or linked:
        out["access"] = "chat"
    else:
        out["access"] = "people"
    return out


def chats(conn: sqlite3.Connection, kind: str, item_id: str, viewer: str) -> list[dict[str, Any]]:
    """The chats that give access to this item, for its own page (Lists, Polls)."""
    found = _rows(conn, kind, item_id)
    if not found:
        return []
    row = _item(conn, kind, item_id)
    if row is None:
        return []
    changer = may_change(conn, kind, row, viewer)
    out = []
    for access in found:
        conv = conversation_of(viewer, access["conversation_id"])
        out.append(
            {
                "conversationId": access["conversation_id"],
                "title": conv["title"] if conv else "",
                **({"sealedTitle": conv["sealedTitle"]} if conv and conv.get("sealedTitle") else {}),
                "kind": conv["kind"] if conv else "group",
                "members": len(conv["members"]) if conv else 0,
                "follow": access["follow"],
                "people": [] if access["follow"] else access["granted"],
                "canChange": bool(conv and changer),
                "mine": conv is not None,
            }
        )
    out.sort(key=lambda c: (not c["mine"], c["title"].casefold()))
    return out


# --------------------------------------------------------------------------- changing


def made_here(row: sqlite3.Row, kind: str, username: str, conn: sqlite3.Connection) -> bool:
    """A public item the poster created moments ago with nobody invited: made in this chat."""
    if is_private(row) or str(row["organizer"] or "") != username:
        return False
    try:
        created = datetime.fromisoformat(str(row["created_at"]).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return False
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    age = (datetime.now(timezone.utc) - created).total_seconds()
    if age < -5 or age > FRESH_S:
        return False
    return not (_participants(conn, kind, str(row["id"])) - {username})


def _make_private(conn: sqlite3.Connection, kind: str, item_id: str) -> None:
    table = KINDS[kind][0]
    conn.execute(f"UPDATE {table} SET visibility = 'private' WHERE id = ?", (item_id,))


def on_link(
    conn: sqlite3.Connection,
    *,
    kind: str,
    item_id: str,
    conversation_id: str,
    username: str,
    members: list[str],
    group: bool,
    follow: bool = False,
) -> None:
    """A list or poll was linked into a chat: give the chat's people access (not committed)."""
    if kind not in KINDS:
        return
    row = _item(conn, kind, item_id)
    if row is None:
        return
    if made_here(row, kind, username, conn):
        _make_private(conn, kind, item_id)
        row = _item(conn, kind, item_id)
    if not is_private(row):
        return
    organizer = str(row["organizer"] or "")
    before = _row(conn, kind, item_id, conversation_id)
    if group and follow:
        if before and before["granted"]:
            _take_back(conn, kind, item_id, conversation_id, before["granted"])
        _save(conn, kind, item_id, conversation_id, follow=True, granted=[], by=username)
        return
    if before and before["follow"]:
        return  # already live; sharing again changes nothing
    added = _add_people(conn, kind, item_id, organizer, members)
    granted = set(before["granted"] if before else []) | set(added)
    _save(conn, kind, item_id, conversation_id, follow=False, granted=granted, by=username)


def on_unlink(conn: sqlite3.Connection, *, kind: str, item_id: str, conversation_id: str) -> None:
    """The item was taken off the chat: take back what this chat gave (not committed)."""
    if kind not in KINDS:
        return
    access = _row(conn, kind, item_id, conversation_id)
    if access is None:
        return
    _take_back(conn, kind, item_id, conversation_id, access["granted"])
    conn.execute(
        "DELETE FROM collab_chat_access WHERE kind = ? AND item_id = ? AND conversation_id = ?",
        (kind, item_id, conversation_id),
    )


class AccessError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def change(
    conn: sqlite3.Connection,
    *,
    kind: str,
    item_id: str,
    conversation_id: str,
    viewer: str,
    follow: bool | None = None,
    chat_only: bool = False,
) -> None:
    """The switch, and "Only people in this chat"; commits. Raises AccessError."""
    if kind not in KINDS:
        raise AccessError(400, "Unknown kind")
    row = _item(conn, kind, item_id)
    conv = conversation_of(viewer, conversation_id)
    if row is None or conv is None:
        raise AccessError(404, "Not found")
    linked = conn.execute(
        "SELECT 1 FROM collab_conv_refs WHERE conversation_id = ? AND kind = ? AND artifact_id = ?",
        (conversation_id, kind, item_id),
    ).fetchone()
    if not linked:
        raise AccessError(404, "Not shared in this chat")
    if not may_change(conn, kind, row, viewer):
        raise AccessError(403, "Only the owner can change who has access")
    if follow is not None and conv["kind"] != "group":
        raise AccessError(400, "Only a group can include people who join later")
    if chat_only and not is_private(row):
        _make_private(conn, kind, item_id)
        row = _item(conn, kind, item_id)
    if not is_private(row):
        if follow is not None:
            raise AccessError(400, "Anyone with the link can already open it")
        conn.commit()
        return
    organizer = str(row["organizer"] or "")
    before = _row(conn, kind, item_id, conversation_id)
    want = bool(follow) if follow is not None else bool(before and before["follow"])
    if want:
        if before and before["granted"]:
            _take_back(conn, kind, item_id, conversation_id, before["granted"])
        _save(conn, kind, item_id, conversation_id, follow=True, granted=[], by=viewer)
    else:
        # Off: the people in the chat now keep access, held by this chat.
        added = _add_people(conn, kind, item_id, organizer, conv["members"])
        granted = set(before["granted"] if before and not before["follow"] else []) | set(added)
        _save(conn, kind, item_id, conversation_id, follow=False, granted=granted, by=viewer)
    conn.commit()
    space_changed(conn, kind, item_id)


def space_changed(conn: sqlite3.Connection, kind: str, item_id: str) -> None:
    """Who may open an end-to-end list or poll changed: its key space follows (commits; never raises)."""
    if kind not in KINDS:
        return
    try:
        from aird.next.lists import e2ee

        if e2ee.is_e2e(conn, item_id, kind):
            e2ee.changed(conn, item_id, kind)
    except Exception:  # noqa: BLE001 - the keys sweep catches up
        logger.debug("chat access: key space of %s %s not synced", kind, item_id, exc_info=True)


def access_view(conn: sqlite3.Connection, kind: str, item_id: str, conversation_id: str, viewer: str) -> dict[str, Any]:
    return {"kind": kind, "id": item_id, **describe(conn, kind, item_id, conversation_id, viewer)}


# --------------------------------------------------------------------------- the one-time fix


def public_links(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """Public lists and polls linked into chats (the one-time fix's input)."""
    out = []
    for kind, (table, part, col) in KINDS.items():
        rows = conn.execute(
            f"""SELECT r.conversation_id, r.created_by, a.id, a.organizer, a.visibility,
                       {'a.title' if kind == 'list' else 'a.question'} AS title
                FROM collab_conv_refs r JOIN {table} a ON a.id = r.artifact_id
                WHERE r.kind = ? AND lower(trim(coalesce(a.visibility, ''))) != 'private'
                ORDER BY a.id""",
            (kind,),
        ).fetchall()
        for r in rows:
            out.append(
                {
                    "kind": kind,
                    "id": str(r[2]),
                    "title": str(r[5] or ""),
                    "organizer": str(r[3] or ""),
                    "conversationId": str(r[0]),
                    "linkedBy": str(r[1] or ""),
                }
            )
    return out


def fix_public_links(conn: sqlite3.Connection, *, apply: bool = False) -> list[dict[str, Any]]:
    """Make public items linked into chats private to those chats' people now (switch off).

    Returns what it would do (or did), with each chat's members. Saves the old
    visibility and participants in collab_chat_access_undo first.
    """
    ensure_schema(conn)
    plan = []
    for link in public_links(conn):
        conv = conversation_of(link["organizer"], link["conversationId"]) or conversation_of(link["linkedBy"], link["conversationId"])
        link["chat"] = conv["title"] if conv else ""
        link["chatKind"] = conv["kind"] if conv else ""
        link["members"] = conv["members"] if conv else []
        plan.append(link)
    if not apply:
        return plan
    for link in plan:
        if not link["members"]:
            continue
        kind, item_id = link["kind"], link["id"]
        conn.execute(
            """INSERT OR IGNORE INTO collab_chat_access_undo (kind, item_id, visibility, participants_json, fixed_at)
               VALUES (?, ?, ?, ?, ?)""",
            (kind, item_id, "public", json.dumps(sorted(_participants(conn, kind, item_id))), _now_ms()),
        )
        _make_private(conn, kind, item_id)
        on_link(
            conn,
            kind=kind,
            item_id=item_id,
            conversation_id=link["conversationId"],
            username=link["organizer"],
            members=link["members"],
            group=link["chatKind"] == "group",
        )
    conn.commit()
    return plan
