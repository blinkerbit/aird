"""Mailbox CRUD with dual-write fan-out. Identity still lives in the central users table."""

from __future__ import annotations

import fcntl
import json
import logging
import re
import sqlite3
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Iterable

from aird.db.users import get_user_by_username
from aird.plugins.chat.files import attachment_entries, attachment_meta, delete_conversation_store, delete_upload_if_owned
from aird.plugins.chat.mailbox import (
    LEGACY_NS,
    MAX_GROUP_MEMBERS,
    MAX_PINS,
    mailbox,
)
from aird.plugins.chat.e2e import (
    ENCRYPTED_PREVIEW,
    is_e2e_meta,
    parse_message_e2e,
    parse_wrap,
)
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat import mentions as chat_mentions
from aird.plugins.chat.klipy import sanitize_stored
from aird.plugins.chat.sanitize import plain_preview

logger = logging.getLogger(__name__)

_MENTION_RE = re.compile(r"@([A-Za-z0-9_.\-@]+)")
_ERR_CONVERSATION_NOT_FOUND = "Conversation not found"
_ERR_NOT_CONNECTED = "You can only add someone you are connected with"
_SQL_TOUCH_CONVERSATION = "UPDATE conversations SET updated_at = ? WHERE id = ?"
_SQL_SET_MESSAGE_METADATA = "UPDATE messages SET metadata_json = ? WHERE id = ?"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _new_id() -> str:
    return str(uuid.uuid4())


# A client may name its send with `client_id`. The message id is derived from it, so a send that is
# retried (lost answer, reconnect) finds the first message instead of creating a second one. The
# sender's name is part of the hash, so nobody can aim a send at another person's message id.
_CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_CLIENT_ID_NS = uuid.UUID("6f6b0f7e-3d8e-4b9a-9b1e-2a1d5c7e9f10")


def client_message_id(username: str, conversation_id: str, client_id: Any) -> str | None:
    cid = str(client_id or "").strip()
    if not _CLIENT_ID_RE.match(cid):
        return None
    return str(uuid.uuid5(_CLIENT_ID_NS, f"{username}\n{conversation_id}\n{cid}"))


def existing_client_message(username: str, conversation_id: str, client_id: Any) -> dict | None:
    """The message an earlier attempt of this send created, if any."""
    mid = client_message_id(username, conversation_id, client_id)
    if mid is None:
        return None
    msg = get_message(username, mid)
    if msg and msg["conversation_id"] == conversation_id and msg["sender_username"] == username:
        return msg
    return None


def legacy_uuid(kind: str, old_id: int) -> str:
    return str(uuid.uuid5(uuid.UUID(LEGACY_NS), f"{kind}:{old_id}"))


def resolve_user_id(conn: sqlite3.Connection, username: str) -> int | None:
    row = get_user_by_username(conn, username)
    if not row or not row.get("active", True):
        return None
    return int(row["id"])


def _username_for_id(conn: sqlite3.Connection, user_id: int) -> str | None:
    row = conn.execute("SELECT username FROM users WHERE id = ?", (user_id,)).fetchone()
    return row[0] if row else None


def user_record(conn: sqlite3.Connection, username: str) -> dict | None:
    row = get_user_by_username(conn, username)
    if not row or not row.get("active", True):
        return None
    from aird.db.users import effective_display_name

    return {
        "id": int(row["id"]),
        "username": row["username"],
        "display_name": effective_display_name(row),
    }


def _attach_display_names(central: sqlite3.Connection | None, members: list[dict]) -> list[dict]:
    if not members:
        return members
    from aird.db.users import display_names_for_usernames

    labels = (
        display_names_for_usernames(central, [m.get("username") or "" for m in members])
        if central is not None
        else {}
    )
    for member in members:
        name = str(member.get("username") or "")
        member["display_name"] = labels.get(name) or name
    return members


def _loads(raw: str | None) -> dict:
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except (json.JSONDecodeError, TypeError):
        return {}


def _keep_klipy(meta: dict) -> None:
    meta.pop("giphy", None)
    stored = sanitize_stored(meta.get("klipy"))
    if stored:
        meta["klipy"] = stored
    else:
        meta.pop("klipy", None)


def _meta_name(meta: dict) -> str:
    klipy = meta.get("klipy") if isinstance(meta, dict) else None
    if isinstance(klipy, dict) and klipy.get("id"):
        title = str(klipy.get("title") or "").strip()
        return title or "GIF"
    names = [str(a.get("original_name") or "") for a in attachment_entries(meta)]
    names = [n for n in names if n]
    if names:
        return " ".join(names)
    return str(meta.get("original_name") or "")


def _fts_upsert(box, message_id: str, body: str, original_name: str) -> None:
    if not box.fts:
        return
    try:
        box.conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (message_id,))
        box.conn.execute(
            "INSERT INTO messages_fts(message_id, body, original_name) VALUES (?, ?, ?)",
            (message_id, body or "", original_name or ""),
        )
    except sqlite3.OperationalError:
        box.fts = False


def _fts_delete(box, message_id: str) -> None:
    if not box.fts:
        return
    try:
        box.conn.execute("DELETE FROM messages_fts WHERE message_id = ?", (message_id,))
    except sqlite3.OperationalError:
        box.fts = False


def maybe_migrate_user(central: sqlite3.Connection | None, username: str) -> None:
    if central is None or not username:
        return
    from aird.plugins.chat.migrate import migrate_user_mailbox

    try:
        migrate_user_mailbox(central, username)
    except Exception:
        logger.debug("chat mailbox migrate failed for %s", username, exc_info=True)


def _members_local(conn: sqlite3.Connection, conversation_id: str) -> list[dict]:
    rows = conn.execute(
        """
        SELECT username, user_id, joined_at, accepted FROM members
        WHERE conversation_id = ? ORDER BY username
        """,
        (conversation_id,),
    ).fetchall()
    return [
        {
            "username": r[0],
            "user_id": int(r[1]),
            "joined_at": r[2],
            "accepted": int(r[3] if r[3] is not None else 1),
        }
        for r in rows
    ]


def request_state(kind: str, members: list[dict], username: str) -> str | None:
    """incoming: this user has not accepted. outgoing: a DM peer has not."""
    me = next((m for m in members if m["username"] == username), None)
    if me is None:
        return None
    if not int(me.get("accepted", 1)):
        return "incoming"
    if kind == "dm" and any(
        not int(m.get("accepted", 1)) for m in members if m["username"] != username
    ):
        return "outgoing"
    return None


def exchange_open(username: str, conversation_id: str) -> bool:
    conv = get_conversation(username, conversation_id)
    if conv is None:
        return False
    return request_state(conv["kind"], conv["members"], username) is None


def members_of(username: str, conversation_id: str) -> list[dict]:
    with mailbox(username) as box:
        return _members_local(box.conn, conversation_id)


def user_in_conversation(username: str, conversation_id: str) -> bool:
    with mailbox(username) as box:
        row = box.conn.execute(
            "SELECT 1 FROM members WHERE conversation_id = ? AND username = ?",
            (conversation_id, username),
        ).fetchone()
        return row is not None


def get_conversation(
    username: str,
    conversation_id: str,
    *,
    central: sqlite3.Connection | None = None,
) -> dict | None:
    with mailbox(username) as box:
        row = box.conn.execute(
            "SELECT id, kind, title, muted, created_at, updated_at FROM conversations WHERE id = ?",
            (conversation_id,),
        ).fetchone()
        if not row:
            return None
        members = _attach_display_names(central, _members_local(box.conn, conversation_id))
        return {
            "id": row[0],
            "kind": row[1],
            "title": row[2] or "",
            "muted": bool(row[3]),
            "created_at": row[4],
            "updated_at": row[5],
            "members": members,
            "request": request_state(row[1], members, username),
            "avatar_url": _group_avatar_url(row[1], row[0]),
        }


def _peer_name(members: list[dict], me: str) -> str | None:
    others = [m["username"] for m in members if m["username"] != me]
    return others[0] if len(others) == 1 else None


def find_dm_conversation(username: str, peer_username: str) -> str | None:
    with mailbox(username) as box:
        row = box.conn.execute(
            """
            SELECT c.id FROM conversations c
            JOIN members me ON me.conversation_id = c.id AND me.username = ?
            JOIN members peer ON peer.conversation_id = c.id AND peer.username = ?
            WHERE c.kind = 'dm'
              AND (SELECT COUNT(*) FROM members WHERE conversation_id = c.id) = 2
            LIMIT 1
            """,
            (username, peer_username),
        ).fetchone()
        return row[0] if row else None


def _write_conversation(box, *, conv_id: str, kind: str, title: str, now: str, members: list[dict], muted: int = 0) -> None:
    box.conn.execute(
        """
        INSERT INTO conversations (id, kind, title, muted, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at
        """,
        (conv_id, kind, title, muted, now, now),
    )
    for m in members:
        box.conn.execute(
            """
            INSERT INTO members (conversation_id, username, user_id, joined_at, accepted)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(conversation_id, username) DO NOTHING
            """,
            (
                conv_id,
                m["username"],
                m["user_id"],
                m.get("joined_at") or now,
                1 if int(m.get("accepted", 1)) else 0,
            ),
        )


def _fanout_members(members: Iterable[dict], fn: Callable) -> None:
    seen: set[str] = set()
    for m in members:
        name = m.get("username")
        if not name or name in seen:
            continue
        seen.add(name)
        try:
            with mailbox(name) as box:
                fn(box, m)
                box.conn.commit()
        except Exception:
            logger.exception("chat fan-out failed for %s", name)


_DM_PAIR_SCHEMA = """
CREATE TABLE IF NOT EXISTS chat_dm_pairs (
    user_lo TEXT NOT NULL,
    user_hi TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    PRIMARY KEY (user_lo, user_hi)
)
"""


def _dm_pair_lock(central: sqlite3.Connection):
    """Exclusive lock so two workers cannot create the same DM. None for memory databases."""
    info = central.execute("PRAGMA database_list").fetchone()
    path = info[2] if info and len(info) > 2 else ""
    if not path:
        return None
    handle = open(path + ".dm.lock", "a")
    fcntl.flock(handle, fcntl.LOCK_EX)
    return handle


def create_dm_conversation(central: sqlite3.Connection, user_a_id: int, user_b_id: int) -> str:
    name_a = _username_for_id(central, user_a_id)
    name_b = _username_for_id(central, user_b_id)
    if not name_a or not name_b:
        raise ValueError("Unknown user")
    maybe_migrate_user(central, name_a)
    maybe_migrate_user(central, name_b)
    lo, hi = sorted((name_a, name_b))
    handle = _dm_pair_lock(central)
    try:
        central.execute(_DM_PAIR_SCHEMA)
        row = central.execute(
            "SELECT conversation_id FROM chat_dm_pairs WHERE user_lo = ? AND user_hi = ?",
            (lo, hi),
        ).fetchone()
        if row:
            existing_id = str(row[0])
            if find_dm_conversation(name_a, name_b) or find_dm_conversation(name_b, name_a):
                return existing_id
            central.execute(
                "DELETE FROM chat_dm_pairs WHERE user_lo = ? AND user_hi = ?",
                (lo, hi),
            )
        existing = find_dm_conversation(name_a, name_b) or find_dm_conversation(name_b, name_a)
        now = _now_iso()
        conv_id = existing or _new_id()
        central.execute(
            "INSERT INTO chat_dm_pairs (user_lo, user_hi, conversation_id) VALUES (?, ?, ?)",
            (lo, hi, conv_id),
        )
        if not existing:
            members = [
                {"username": name_a, "user_id": user_a_id, "joined_at": now, "accepted": 1},
                {"username": name_b, "user_id": user_b_id, "joined_at": now, "accepted": 0},
            ]

            def write(box, _m, conv_id=conv_id, now=now, members=members):
                _write_conversation(box, conv_id=conv_id, kind="dm", title="", now=now, members=members)

            _fanout_members(members, write)
        central.commit()
        chat_e2ee.changed(conv_id, [name_a, name_b], conn=central)
        return conv_id
    except Exception:
        try:
            central.rollback()
        except sqlite3.Error:
            pass
        raise
    finally:
        if handle is not None:
            fcntl.flock(handle, fcntl.LOCK_UN)
            handle.close()


def meet_conversation_id(meet_id: str) -> str:
    """Stable chat id for a meeting, so the room is the same for everyone."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"aird-meet:{meet_id}"))


def ensure_meet_conversation(
    central: sqlite3.Connection,
    *,
    meet_id: str,
    title: str,
    usernames: list[str],
) -> str:
    """Open the meeting's chat, creating it when none exists, and add these people."""
    meet_id = str(meet_id or "").strip()
    if not meet_id:
        raise ValueError("Meeting id required")
    names = []
    seen: set[str] = set()
    for raw in usernames:
        rec = user_record(central, str(raw or ""))
        if rec is None or rec["username"] in seen:
            continue
        seen.add(rec["username"])
        maybe_migrate_user(central, rec["username"])
        names.append(rec)
    if not names:
        raise ValueError("No members")
    conv_id = meet_conversation_id(meet_id)
    now = _now_iso()
    existing = get_conversation(names[0]["username"], conv_id)
    have = {m["username"] for m in (existing or {}).get("members") or []}
    members = [
        {
            "username": n["username"],
            "user_id": n["id"],
            "joined_at": now,
            "accepted": 1,
        }
        for n in names
        if n["username"] not in have
    ]
    if existing and not members:
        return conv_id
    if existing:
        members = list(existing["members"]) + members
    clean_title = (title or "").strip()[:80] or "Meeting"
    if existing and chat_e2ee.is_e2e(central, conv_id):
        # An end-to-end chat keeps its own (sealed) name.
        clean_title = existing.get("title") or clean_title

    def write(box, _m):
        _write_conversation(
            box, conv_id=conv_id, kind="group", title=clean_title, now=now, members=members
        )

    _fanout_members(members, write)
    chat_e2ee.changed(conv_id, [m["username"] for m in members], conn=central)
    return conv_id


def delete_meet_conversation(
    central: sqlite3.Connection, actor: str, meet_id: str
) -> bool:
    """Remove the chat created for a meeting. Missing chats are left alone."""
    conv_id = meet_conversation_id(meet_id)
    if get_conversation(actor, conv_id) is None:
        return False
    delete_conversation(actor, conv_id, central)
    return True


def create_group_conversation(
    central: sqlite3.Connection,
    *,
    creator_username: str,
    title: str,
    member_usernames: list[str],
) -> str:
    maybe_migrate_user(central, creator_username)
    creator = user_record(central, creator_username)
    if not creator:
        raise ValueError("Unknown creator")
    names = []
    seen = {creator_username}
    names.append(creator)
    for raw in member_usernames:
        name = str(raw or "").strip()
        if not name or name in seen:
            continue
        rec = user_record(central, name)
        if rec is None:
            continue
        if not users_are_connected(creator["username"], rec["username"]):
            raise ValueError(_ERR_NOT_CONNECTED)
        seen.add(name)
        names.append(rec)
        maybe_migrate_user(central, name)
    if len(names) < 2:
        raise ValueError("Group needs at least one other member")
    if len(names) > MAX_GROUP_MEMBERS:
        raise ValueError(f"Group cannot exceed {MAX_GROUP_MEMBERS} members")
    now = _now_iso()
    conv_id = _new_id()
    members = [
        {
            "username": n["username"],
            "user_id": n["id"],
            "joined_at": now,
            "accepted": 1 if n["username"] == creator_username else 0,
        }
        for n in names
    ]
    clean_title = (title or "").strip()[:80] or "Group"

    def write(box, _m):
        _write_conversation(box, conv_id=conv_id, kind="group", title=clean_title, now=now, members=members)

    _fanout_members(members, write)
    chat_e2ee.changed(conv_id, [m["username"] for m in members], conn=central)
    return conv_id


def users_are_connected(actor: str, other: str) -> bool:
    """True when both people have accepted a direct chat."""
    left = (actor or "").strip()
    right = (other or "").strip()
    if not left or not right or left == right:
        return False
    conv_id = find_dm_conversation(left, right)
    if not conv_id:
        return False
    conv = get_conversation(left, conv_id)
    if not conv or conv.get("kind") != "dm":
        return False
    by_name = {m.get("username"): m for m in conv.get("members") or []}
    me = by_name.get(left)
    them = by_name.get(right)
    if not me or not them:
        return False
    return int(me.get("accepted", 1)) == 1 and int(them.get("accepted", 1)) == 1


def membership_changed(conversation_id: str, *, deleted: bool = False, names: Iterable[str] = ()) -> None:
    """Someone joined, accepted, left or was removed, or the chat was deleted. Never raises.

    Lists and polls a group carries, and ``@@`` groups of this chat, follow
    the members now (aird.next.tags.groups.chat_changed); a deleted chat's
    unread mentions are taken back and its references and shares go. With the
    ``e2ee`` flag on, the chat's space follows too (chat/e2ee.py; *names* are
    people whose mailboxes hold it).
    """
    if deleted:
        chat_e2ee.deleted(conversation_id)
    else:
        chat_e2ee.changed(conversation_id, names)
    try:
        from aird.plugins.collab import chat_access

        chat_access.forget_members()
    except Exception:
        logger.debug("chat: forgetting chat members failed", exc_info=True)
    try:
        from aird.next.tags import groups
        from aird.plugins.collab.schema import collab_conn

        conn = collab_conn()
        if conn is not None:
            try:
                groups.chat_changed(conn, conversation_id)
            finally:
                conn.close()
    except Exception:
        logger.debug("chat: telling groups about %s failed", conversation_id, exc_info=True)
    if deleted:
        try:
            chat_mentions.on_chat_deleted(conversation_id)
        except Exception:
            logger.debug("chat: cleaning up mentions of %s failed", conversation_id, exc_info=True)


def add_member(central: sqlite3.Connection, *, actor: str, conversation_id: str, username: str) -> dict:
    rec = user_record(central, username)
    if rec is None:
        raise ValueError("User not found")
    conv = get_conversation(actor, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    if conv["kind"] != "group":
        raise ValueError("Can only add members to a group")
    current = conv["members"]
    if any(m["username"] == rec["username"] for m in current):
        return rec
    if not users_are_connected(actor, rec["username"]):
        raise ValueError(_ERR_NOT_CONNECTED)
    if len(current) >= MAX_GROUP_MEMBERS:
        raise ValueError(f"Group cannot exceed {MAX_GROUP_MEMBERS} members")
    maybe_migrate_user(central, rec["username"])
    now = _now_iso()
    new_m = {"username": rec["username"], "user_id": rec["id"], "joined_at": now, "accepted": 0}
    updated = current + [new_m]

    def write(box, _m):
        _write_conversation(
            box,
            conv_id=conversation_id,
            kind="group",
            title=conv["title"],
            now=now,
            members=updated,
        )
        box.conn.execute(
            _SQL_TOUCH_CONVERSATION,
            (now, conversation_id),
        )

    _fanout_members(updated, write)
    membership_changed(conversation_id, names=[actor, rec["username"]])
    return rec


def remove_member(*, actor: str, conversation_id: str, username: str) -> None:
    conv = get_conversation(actor, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    if conv["kind"] != "group":
        raise ValueError("Can only remove members from a group")
    remaining = [m for m in conv["members"] if m["username"] != username]
    if len(remaining) < 1:
        raise ValueError("Group would be empty")
    now = _now_iso()

    def write(box, m):
        if m["username"] == username:
            box.conn.execute("DELETE FROM members WHERE conversation_id = ? AND username = ?", (conversation_id, username))
            return
        box.conn.execute("DELETE FROM members WHERE conversation_id = ? AND username = ?", (conversation_id, username))
        box.conn.execute(_SQL_TOUCH_CONVERSATION, (now, conversation_id))

    _fanout_members(conv["members"], write)
    membership_changed(conversation_id, names=[m["username"] for m in remaining])


def delete_conversation(
    actor: str, conversation_id: str, central: sqlite3.Connection | None = None
) -> None:
    """Remove a conversation for every member. A DM can be started again only as a new chat request."""
    conv = get_conversation(actor, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)

    def write(box, _m):
        box.conn.execute(
            "DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)",
            (conversation_id,),
        )
        box.conn.execute("DELETE FROM pins WHERE conversation_id = ?", (conversation_id,))
        box.conn.execute("DELETE FROM receipts WHERE conversation_id = ?", (conversation_id,))
        box.conn.execute("DELETE FROM read_state WHERE conversation_id = ?", (conversation_id,))
        box.conn.execute("DELETE FROM messages WHERE conversation_id = ?", (conversation_id,))
        box.conn.execute("DELETE FROM e2e_wraps WHERE conversation_id = ?", (conversation_id,))
        box.conn.execute("DELETE FROM members WHERE conversation_id = ?", (conversation_id,))
        box.conn.execute("DELETE FROM conversations WHERE id = ?", (conversation_id,))

    _fanout_members(conv["members"], write)
    # Each member kept their own sent attachments under their space; remove them and give the space back.
    for member in conv["members"]:
        name = member.get("username")
        if not name:
            continue
        try:
            freed = delete_conversation_store(name, conversation_id)
        except Exception:
            logger.debug("chat store cleanup failed for %s", name, exc_info=True)
            continue
        if freed and central is not None:
            try:
                from aird.db.quota import update_user_used_bytes

                update_user_used_bytes(central, name, -freed)
            except Exception:
                logger.debug("quota credit failed for %s", name, exc_info=True)
    if conv.get("kind") == "dm" and central is not None:
        central.execute(_DM_PAIR_SCHEMA)
        central.execute("DELETE FROM chat_dm_pairs WHERE conversation_id = ?", (conversation_id,))
        central.commit()
    membership_changed(conversation_id, deleted=True)


def respond_to_request(
    *, actor: str, conversation_id: str, action: str, central: sqlite3.Connection | None = None
) -> dict:
    conv = get_conversation(actor, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    me = next((m for m in conv["members"] if m["username"] == actor), None)
    if me is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    if action == "accept":
        if int(me.get("accepted", 1)):
            return conv

        def write(box, _m):
            box.conn.execute(
                "UPDATE members SET accepted = 1 WHERE conversation_id = ? AND username = ?",
                (conversation_id, actor),
            )

        _fanout_members(conv["members"], write)
        membership_changed(conversation_id, names=[actor])
        return get_conversation(actor, conversation_id) or conv
    if action == "decline":
        if int(me.get("accepted", 1)):
            raise ValueError("Already accepted")
        if conv["kind"] == "dm":
            delete_conversation(actor, conversation_id, central)
        else:
            remove_member(actor=actor, conversation_id=conversation_id, username=actor)
        return {"id": conversation_id, "declined": True}
    raise ValueError("action must be accept or decline")


def set_muted(username: str, conversation_id: str, muted: bool) -> None:
    with mailbox(username) as box:
        box.conn.execute(
            "UPDATE conversations SET muted = ? WHERE id = ?",
            (1 if muted else 0, conversation_id),
        )
        box.conn.commit()


def is_muted(username: str, conversation_id: str) -> bool:
    conv = get_conversation(username, conversation_id)
    return bool(conv and conv.get("muted"))


def _conversation_list_preview(
    last,
    *,
    kind: str,
    members: list[dict],
    username: str,
) -> tuple[str, str | None, dict | None]:
    preview = ""
    last_type = None
    last_e2e = None
    if not last:
        state = request_state(kind, members, username)
        if state == "incoming":
            preview = "Chat request"
        elif state == "outgoing":
            preview = "Waiting for acceptance"
        return preview, last_type, last_e2e
    last_type = last[2]
    meta = _loads(last[4])
    _keep_klipy(meta)
    if is_e2e_meta(meta):
        preview = ENCRYPTED_PREVIEW
        last_e2e = meta.get("e2e")
    elif isinstance(meta.get("klipy"), dict):
        preview = "Sent a GIF"
    elif last[2] == "text" or last[2] == "missed":
        preview = plain_preview(last[3] or "")
    elif last[2] == "card":
        card = meta.get("card") if isinstance(meta.get("card"), dict) else {}
        preview = plain_preview(str(card.get("title") or "")) or "Shared an item"
    else:
        preview = f"Shared {meta.get('original_name') or 'a file'}"
    state = request_state(kind, members, username)
    if state == "incoming":
        preview = "Chat request"
    elif state == "outgoing":
        preview = "Waiting for acceptance"
    return preview, last_type, last_e2e


def _filter_mentions(names: Iterable[str], allowed: set[str]) -> list[str]:
    clean: list[str] = []
    for name in names:
        name = str(name or "")
        if name in allowed and name not in clean:
            clean.append(name)
    return clean


def _insert_message_fields(
    *,
    body: str | None,
    metadata: dict | None,
    member_names: list[str],
    named: Any = None,
) -> tuple[str, dict, list[str], str]:
    """(body, metadata, mentions, searchable text). *named* (chat.mentions.Named) is who the message mentions."""
    meta = dict(metadata or {})
    _keep_klipy(meta)
    if is_e2e_meta(meta):
        meta["e2e"] = parse_message_e2e(meta.get("e2e"))
        if named is not None:
            chat_mentions.to_meta(meta, named)
            return "", meta, list(named.people), ""
        mentions = _filter_mentions(meta.get("mentions") or [], set(member_names))
        meta["mentions"] = mentions
        return "", meta, mentions, ""
    if named is not None:
        chat_mentions.to_meta(meta, named)
        if not named.people:
            meta.pop("mentions", None)
        return body or "", meta, list(named.people), body or ""
    mentions = extract_mentions(body or "", member_names)
    if mentions:
        meta["mentions"] = mentions
    return body or "", meta, mentions, body or ""


def _message_mentions(
    central: sqlite3.Connection | None,
    *,
    sender: str,
    conv: dict,
    body: str | None,
    metadata: dict | None,
    had_everyone: bool = False,
) -> Any:
    """Who a new or edited message mentions (people, @@groups, @everyone), for its chat. Never raises."""
    meta = metadata or {}
    try:
        if is_e2e_meta(meta):
            asked = chat_mentions.split(meta.get("mentions") or [])
        else:
            asked = chat_mentions.from_body(body or "")
        if meta.get("forwarded_from"):
            # Someone else's words: names count as before, but a forward never tells a whole group or everyone.
            asked = chat_mentions.Asked(names=asked.names)
        return chat_mentions.expand(central, sender=sender, conversation=conv, asked=asked, had_everyone=had_everyone)
    except Exception:
        logger.warning("chat: working out mentions failed", exc_info=True)
        return chat_mentions.Named()


def _shared_with_me_entry(
    row: tuple,
    att: dict,
    *,
    index: int,
    meta: dict,
) -> dict:
    msg_id, conv_id, sender, _, created_at = row[0], row[1], row[2], row[3], row[4]
    share_url = att.get("share_url") or (meta.get("share_url") if index == 0 else None)
    file_url = share_url or f"/api/chat/conversations/{conv_id}/messages/{msg_id}/file"
    if not share_url and index:
        file_url = f"{file_url}?i={index}"
    return {
        "id": msg_id,
        "conversation_id": conv_id,
        "sender_username": sender,
        "original_name": att.get("original_name") or "file",
        "relative_path": att.get("owner_rel"),
        "size_bytes": att.get("size_bytes") or 0,
        "created_at": created_at,
        "file_url": file_url,
        "share_url": share_url,
        "share_id": att.get("share_id") or (meta.get("share_id") if index == 0 else None),
        "media_kind": att.get("media_kind"),
        "saved_rel": att.get("saved_rel"),
        "index": index,
    }


def _last_message(conn: sqlite3.Connection, conversation_id: str):
    return conn.execute(
        """
        SELECT id, sender_username, msg_type, body, metadata_json, created_at
        FROM messages WHERE conversation_id = ?
        ORDER BY created_at DESC, id DESC LIMIT 1
        """,
        (conversation_id,),
    ).fetchone()


def _unread_count(conn: sqlite3.Connection, conversation_id: str, username: str) -> int:
    row = conn.execute(
        "SELECT last_read_id, last_read_at FROM read_state WHERE conversation_id = ?",
        (conversation_id,),
    ).fetchone()
    if not row:
        r = conn.execute(
            """
            SELECT COUNT(*) FROM messages
            WHERE conversation_id = ? AND sender_username != ?
            """,
            (conversation_id, username),
        ).fetchone()
        return int(r[0]) if r else 0
    last_id, last_at = row[0], row[1]
    r = conn.execute(
        """
        SELECT COUNT(*) FROM messages
        WHERE conversation_id = ? AND sender_username != ?
          AND (created_at > ? OR (created_at = ? AND id > ?))
        """,
        (conversation_id, username, last_at, last_at, last_id),
    ).fetchone()
    return int(r[0]) if r else 0


def list_conversations(central: sqlite3.Connection, username: str) -> list[dict]:
    maybe_migrate_user(central, username)
    with mailbox(username) as box:
        rows = box.conn.execute(
            "SELECT id, kind, title, muted, updated_at FROM conversations ORDER BY updated_at DESC"
        ).fetchall()
        out = []
        for conv_id, kind, title, muted, updated_at in rows:
            members = _attach_display_names(central, _members_local(box.conn, conv_id))
            last = _last_message(box.conn, conv_id)
            preview, last_type, last_e2e = _conversation_list_preview(
                last, kind=kind, members=members, username=username
            )
            peer = _peer_name(members, username) if kind == "dm" else None
            peer_label = next(
                (
                    m.get("display_name") or m.get("username")
                    for m in members
                    if m.get("username") == peer
                ),
                peer,
            )
            state = request_state(kind, members, username)
            out.append(
                {
                    "id": conv_id,
                    "kind": kind,
                    "title": title or "",
                    "peer_username": peer or (title or "Group"),
                    "peer_display_name": peer_label or (title or "Group"),
                    "members": members,
                    "request": state,
                    "muted": bool(muted),
                    "updated_at": updated_at,
                    "unread": _unread_count(box.conn, conv_id, username),
                    "last_preview": preview,
                    "last_type": last_type,
                    "last_e2e": last_e2e,
                    "avatar_url": _group_avatar_url(kind, conv_id),
                }
            )
        return out


def _group_avatar_url(kind: str, conversation_id: str) -> str:
    if kind != "group":
        return ""
    from aird.constants import ROOT_DIR
    from aird.core.avatar import group_avatar_url

    # A sealed photo (end-to-end groups) replaces the plain one.
    return chat_e2ee.photo_url(ROOT_DIR, conversation_id) or group_avatar_url(ROOT_DIR, conversation_id)


def require_group_editor(username: str, conversation_id: str) -> dict:
    conv = get_conversation(username, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    if conv.get("kind") != "group":
        raise ValueError("Only group chats can be changed")
    me = next((m for m in conv.get("members") or [] if m.get("username") == username), None)
    if me is None or not int(me.get("accepted", 1)):
        raise ValueError("Join the group before changing it")
    return conv


def rename_group(*, actor: str, conversation_id: str, title: str) -> dict:
    conv = require_group_editor(actor, conversation_id)
    raw = str(title or "").strip()
    # A sealed name (end-to-end chats) is kept whole; it must be sealed there.
    sealed = chat_e2ee.on() and chat_e2ee.is_sealed(raw)
    clean = raw[: chat_e2ee.MAX_SEALED_TITLE] if sealed else raw[:80]
    if not clean:
        raise ValueError("Enter a group name")
    chat_e2ee.check_sealed(None, conversation_id, chat_e2ee.TITLE_FIELD, clean, limit=chat_e2ee.MAX_SEALED_TITLE)
    now = _now_iso()

    def write(box, _m):
        box.conn.execute(
            "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
            (clean, now, conversation_id),
        )

    _fanout_members(conv["members"], write)
    updated = get_conversation(actor, conversation_id)
    if updated is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    return updated


def _message_created(conn: sqlite3.Connection, message_id: str) -> str | None:
    row = conn.execute("SELECT created_at FROM messages WHERE id = ?", (message_id,)).fetchone()
    return row[0] if row else None


def _row_to_message(row, *, reactions: list[dict] | None = None) -> dict:
    meta = _loads(row[6] if len(row) > 6 else None)
    _keep_klipy(meta)
    # row: id, conversation_id, sender_username, sender_id, msg_type, body, metadata_json,
    #      reply_to_id, edited_at, created_at
    msg = {
        "id": row[0],
        "conversation_id": row[1],
        "sender_username": row[2],
        "sender_id": int(row[3]),
        "msg_type": row[4],
        "body": row[5] or "",
        "metadata": meta,
        "attachment_path": None,
        "reply_to_id": row[7],
        "edited_at": row[8],
        "created_at": row[9],
        "reactions": reactions or [],
        "mentions": meta.get("mentions") or [],
        "forwarded_from": meta.get("forwarded_from"),
        "e2e": is_e2e_meta(meta),
    }
    if attachment_entries(meta):
        msg["file_url"] = (
            f"/api/chat/conversations/{msg['conversation_id']}/messages/{msg['id']}/file"
        )
    return msg


def _reactions_for(conn: sqlite3.Connection, message_id: str) -> list[dict]:
    rows = conn.execute(
        "SELECT username, emoji FROM reactions WHERE message_id = ?",
        (message_id,),
    ).fetchall()
    return [{"username": r[0], "emoji": r[1]} for r in rows]


def _reactions_map(conn: sqlite3.Connection, ids: list[str]) -> dict[str, list[dict]]:
    if not ids:
        return {}
    q = ",".join("?" * len(ids))
    rows = conn.execute(
        f"SELECT message_id, username, emoji FROM reactions WHERE message_id IN ({q})",
        ids,
    ).fetchall()
    out: dict[str, list[dict]] = {i: [] for i in ids}
    for mid, username, emoji in rows:
        out.setdefault(mid, []).append({"username": username, "emoji": emoji})
    return out


_MSG_SELECT = """
    SELECT id, conversation_id, sender_username, sender_id, msg_type, body,
           metadata_json, reply_to_id, edited_at, created_at
    FROM messages
"""


def _list_message_rows(
    conn: sqlite3.Connection,
    conversation_id: str,
    *,
    before_id: str | None,
    after_id: str | None,
    limit: int,
) -> list:
    if after_id:
        ts = _message_created(conn, after_id)
        # Unknown cursor must not fall through to "latest page" — that re-fed
        # ciphertext into the open thread and wiped decrypted bubbles on wake.
        if ts is None:
            return []
        return conn.execute(
            f"""
            {_MSG_SELECT}
            WHERE conversation_id = ? AND (created_at > ? OR (created_at = ? AND id > ?))
            ORDER BY created_at ASC, id ASC
            LIMIT ?
            """,
            (conversation_id, ts, ts, after_id, limit),
        ).fetchall()
    if before_id:
        ts = _message_created(conn, before_id)
        if ts is None:
            return []
        rows = conn.execute(
            f"""
            {_MSG_SELECT}
            WHERE conversation_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
            ORDER BY created_at DESC, id DESC
            LIMIT ?
            """,
            (conversation_id, ts, ts, before_id, limit),
        ).fetchall()
        return list(reversed(rows))
    rows = conn.execute(
        f"""
        {_MSG_SELECT}
        WHERE conversation_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
        """,
        (conversation_id, limit),
    ).fetchall()
    return list(reversed(rows))


def message_index(
    username: str,
    conversation_id: str,
    *,
    since_id: str | None = None,
    until_id: str | None = None,
    limit: int = 400,
) -> tuple[list[dict], bool]:
    """Ids in the loaded span. Cheap enough to compare with what the phone already has."""
    limit = max(1, min(500, int(limit)))
    with mailbox(username) as box:
        since_at = _message_created(box.conn, since_id) if since_id else None
        until_at = _message_created(box.conn, until_id) if until_id else None
        if since_id and since_at is None:
            return [], True
        if until_id and until_at is None:
            return [], True
        where = ["conversation_id = ?"]
        args: list = [conversation_id]
        if since_at is not None:
            where.append("(created_at > ? OR (created_at = ? AND id >= ?))")
            args.extend([since_at, since_at, since_id])
        if until_at is not None:
            where.append("(created_at < ? OR (created_at = ? AND id <= ?))")
            args.extend([until_at, until_at, until_id])
        args.append(limit + 1)
        rows = box.conn.execute(
            f"""
            SELECT id, created_at FROM messages
            WHERE {' AND '.join(where)}
            ORDER BY created_at ASC, id ASC
            LIMIT ?
            """,
            args,
        ).fetchall()
        complete = len(rows) <= limit
        return [{"id": row[0], "created_at": row[1]} for row in rows[:limit]], complete


def list_messages_by_ids(
    username: str,
    conversation_id: str,
    ids: list[str],
    *,
    central: sqlite3.Connection | None = None,
) -> list[dict]:
    clean: list[str] = []
    for raw in ids:
        item = str(raw or "").strip()
        if item and item not in clean:
            clean.append(item)
        if len(clean) >= 40:
            break
    if not clean:
        return []
    marks = ",".join("?" * len(clean))
    with mailbox(username) as box:
        rows = box.conn.execute(
            f"{_MSG_SELECT} WHERE conversation_id = ? AND id IN ({marks})",
            [conversation_id, *clean],
        ).fetchall()
        found = [row[0] for row in rows]
        reactions = _reactions_map(box.conn, found)
        by_id = {row[0]: _row_to_message(row, reactions=reactions.get(row[0], [])) for row in rows}
    ordered = [by_id[item] for item in clean if item in by_id]
    return _attach_sender_display_names(central, ordered)


def list_messages(
    username: str,
    conversation_id: str,
    *,
    before_id: str | None = None,
    after_id: str | None = None,
    limit: int = 50,
    central: sqlite3.Connection | None = None,
) -> list[dict]:
    limit = max(1, min(100, int(limit)))
    with mailbox(username) as box:
        rows = _list_message_rows(
            box.conn,
            conversation_id,
            before_id=before_id,
            after_id=after_id,
            limit=limit,
        )
        ids = [r[0] for r in rows]
        rmap = _reactions_map(box.conn, ids)
        messages = [_row_to_message(r, reactions=rmap.get(r[0], [])) for r in rows]
        return _attach_sender_display_names(central, messages)


def _attach_sender_display_names(
    central: sqlite3.Connection | None, messages: list[dict]
) -> list[dict]:
    if not messages:
        return messages
    from aird.db.users import display_names_for_usernames

    labels = (
        display_names_for_usernames(
            central, [m.get("sender_username") or "" for m in messages]
        )
        if central is not None
        else {}
    )
    for msg in messages:
        sender = str(msg.get("sender_username") or "")
        msg["sender_display_name"] = labels.get(sender) or sender
        for reaction in msg.get("reactions") or []:
            uname = str(reaction.get("username") or "")
            reaction["display_name"] = labels.get(uname) or uname
    return messages


def get_message(username: str, message_id: str) -> dict | None:
    with mailbox(username) as box:
        row = box.conn.execute(
            """
            SELECT id, conversation_id, sender_username, sender_id, msg_type, body,
                   metadata_json, reply_to_id, edited_at, created_at
            FROM messages WHERE id = ?
            """,
            (message_id,),
        ).fetchone()
        if not row:
            return None
        return _row_to_message(row, reactions=_reactions_for(box.conn, message_id))


def extract_mentions(body: str, member_usernames: Iterable[str]) -> list[str]:
    allowed = set(member_usernames)
    found = []
    for match in _MENTION_RE.finditer(body or ""):
        name = match.group(1)
        if name in allowed and name not in found:
            found.append(name)
    return found


def insert_message(
    central: sqlite3.Connection,
    *,
    username: str,
    conversation_id: str,
    msg_type: str,
    body: str | None = None,
    metadata: dict | None = None,
    reply_to_id: str | None = None,
    message_id: str | None = None,
    client_id: str | None = None,
) -> dict:
    maybe_migrate_user(central, username)
    sender = user_record(central, username)
    if sender is None:
        raise ValueError("Unknown sender")
    conv = get_conversation(username, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    # End-to-end chats store only sealed messages (raises chat_e2ee.PlainRejected).
    chat_e2ee.check_message(central, conversation_id, msg_type=msg_type, body=body, metadata=metadata)
    members = conv["members"]
    now = _now_iso()
    from_client = None if message_id else client_message_id(username, conversation_id, client_id)
    mid = message_id or from_client or _new_id()
    if from_client:
        metadata = {**(metadata or {}), "client_id": str(client_id).strip()}
    member_names = [m["username"] for m in members if m["username"] != username]
    named = _message_mentions(central, sender=username, conv=conv, body=body, metadata=metadata)
    body, meta, mentions, fts_body = _insert_message_fields(
        body=body, metadata=metadata, member_names=member_names, named=named
    )
    meta_json = json.dumps(meta)
    original = _meta_name(meta)

    def write(box, _m):
        box.conn.execute(
            """
            INSERT OR REPLACE INTO messages
                (id, conversation_id, sender_username, sender_id, msg_type, body,
                 metadata_json, reply_to_id, edited_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
            """,
            (
                mid,
                conversation_id,
                sender["username"],
                sender["id"],
                msg_type,
                body or "",
                meta_json,
                reply_to_id,
                now,
            ),
        )
        box.conn.execute(
            _SQL_TOUCH_CONVERSATION,
            (now, conversation_id),
        )
        _fts_upsert(box, mid, fts_body, original)

    deliver_to = [
        member
        for member in members
        if member.get("username") == username or int(member.get("accepted", 1))
    ]
    _fanout_members(deliver_to, write)
    msg = get_message(username, mid)
    assert msg is not None
    msg["mentions"] = mentions
    for member in deliver_to:
        peer = str(member.get("username") or "")
        if not peer or peer == username:
            continue
        mark_delivered(
            actor=username,
            conversation_id=conversation_id,
            message_id=mid,
            recipient=peer,
        )
    return msg


def edit_message(
    *,
    actor: str,
    conversation_id: str,
    message_id: str,
    body: str,
    e2e: dict | None = None,
    mentions: list[str] | None = None,
) -> dict | None:
    current = get_message(actor, message_id)
    if current is None or current["conversation_id"] != conversation_id:
        return None
    if current["sender_username"] != actor:
        return None
    members = members_of(actor, conversation_id)
    now = _now_iso()
    meta = dict(current.get("metadata") or {})
    conv = get_conversation(actor, conversation_id) or {"id": conversation_id, "kind": "dm", "members": members}
    # @everyone already in the message isn't new: the edit doesn't count it against the limit again.
    had_everyone = bool(meta.get("mention_all"))
    # End-to-end chats take only version 2 edits; plain ones never do.
    chat_e2ee.check_edit(None, conversation_id, e2e)
    # An old message sealed later by someone (e2ee_seal): the edit is the sender's own again.
    meta.pop("sealedBy", None)
    meta.pop("sealedAt", None)
    if e2e is not None:
        meta["e2e"] = parse_message_e2e(e2e)
        body = ""
        asked_meta = {"e2e": meta["e2e"], "mentions": mentions or [], "forwarded_from": meta.get("forwarded_from")}
        named = _message_mentions(None, sender=actor, conv=conv, body="", metadata=asked_meta, had_everyone=had_everyone)
        fts_body = ""
    else:
        asked_meta = {"forwarded_from": meta.get("forwarded_from")}
        named = _message_mentions(None, sender=actor, conv=conv, body=body, metadata=asked_meta, had_everyone=had_everyone)
        fts_body = body
        meta.pop("e2e", None)
    chat_mentions.to_meta(meta, named)
    meta_json = json.dumps(meta)

    def write(box, _m):
        box.conn.execute(
            "UPDATE messages SET body = ?, metadata_json = ?, edited_at = ? WHERE id = ?",
            (body, meta_json, now, message_id),
        )
        _fts_upsert(box, message_id, fts_body, _meta_name(meta))

    _fanout_members(members, write)
    updated = get_message(actor, message_id)
    return updated


def insert_private_message(
    *,
    owner: str,
    sender_username: str,
    sender_id: int,
    conversation_id: str,
    body: str,
    call_id: str,
    mode: str,
) -> dict | None:
    """A missed-call note stored only in this person's chat. They can delete it."""
    if get_conversation(owner, conversation_id) is None:
        return None
    now = _now_iso()
    meta = {"call_id": call_id, "mode": mode, "from": sender_username}
    meta_json = json.dumps(meta)
    with mailbox(owner) as box:
        try:
            box.conn.execute("BEGIN IMMEDIATE")
            existing = box.conn.execute(
                """
                SELECT metadata_json FROM messages
                WHERE conversation_id = ? AND msg_type = 'missed'
                """,
                (conversation_id,),
            ).fetchall()
            for row in existing:
                try:
                    stored = json.loads(row[0] or "{}")
                except json.JSONDecodeError:
                    stored = {}
                if str(stored.get("call_id") or "") == call_id:
                    box.conn.rollback()
                    return None
            mid = _new_id()
            box.conn.execute(
                """
                INSERT INTO messages
                    (id, conversation_id, sender_username, sender_id, msg_type, body,
                     metadata_json, reply_to_id, edited_at, created_at)
                VALUES (?, ?, ?, ?, 'missed', ?, ?, NULL, NULL, ?)
                """,
                (mid, conversation_id, sender_username, int(sender_id), body, meta_json, now),
            )
            box.conn.execute(_SQL_TOUCH_CONVERSATION, (now, conversation_id))
            _fts_upsert(box, mid, body, "")
            box.conn.commit()
        except Exception:
            try:
                box.conn.rollback()
            except Exception:
                pass
            raise
    return get_message(owner, mid)


def delete_message(*, actor: str, conversation_id: str, message_id: str) -> dict | None:
    current = get_message(actor, message_id)
    if current is None or current["conversation_id"] != conversation_id:
        return None
    if str(current.get("msg_type") or "") == "missed":
        with mailbox(actor) as box:
            box.conn.execute("DELETE FROM reactions WHERE message_id = ?", (message_id,))
            box.conn.execute(
                "DELETE FROM pins WHERE conversation_id = ? AND message_id = ?",
                (conversation_id, message_id),
            )
            box.conn.execute("DELETE FROM messages WHERE id = ?", (message_id,))
            _fts_delete(box, message_id)
            box.conn.commit()
        return {"id": message_id, "conversation_id": conversation_id}
    members = members_of(actor, conversation_id)
    if not any(m.get("username") == actor for m in members):
        return None
    meta = current.get("metadata") or {}
    sender = str(current.get("sender_username") or actor)
    owned = attachment_entries(meta)

    def write(box, _m):
        box.conn.execute("DELETE FROM reactions WHERE message_id = ?", (message_id,))
        box.conn.execute(
            "DELETE FROM pins WHERE conversation_id = ? AND message_id = ?",
            (conversation_id, message_id),
        )
        box.conn.execute("DELETE FROM messages WHERE id = ?", (message_id,))
        _fts_delete(box, message_id)

    _fanout_members(members, write)
    # Unread mentions it sent are taken back; its references ("Linked from") and the shares only it kept go.
    chat_mentions.on_deleted(conversation_id, message_id)
    for att in owned:
        try:
            delete_upload_if_owned(
                owner_username=att.get("owner_username") or sender,
                owner_rel=att.get("owner_rel") or "",
                conversation_id=conversation_id,
            )
        except (OSError, ValueError):
            logger.debug("chat upload unlink failed", exc_info=True)
    return {"id": message_id, "conversation_id": conversation_id}


def remove_attachment(*, actor: str, conversation_id: str, message_id: str, index: int) -> dict | None:
    """Take one file off a message that carries several, for every member, and unlink its stored copy.

    Returns the updated message, or None when the message, the file or the right to remove it is missing.
    A message with a single file is deleted whole instead (see delete_message).
    """
    current = get_message(actor, message_id)
    if current is None or current["conversation_id"] != conversation_id:
        return None
    sender = str(current.get("sender_username") or "")
    if sender != actor:
        return None
    meta = dict(current.get("metadata") or {})
    atts = [dict(a) for a in attachment_entries(meta)]
    if index < 0 or index >= len(atts) or len(atts) < 2:
        return None
    gone = atts.pop(index)
    meta["attachments"] = atts
    members = members_of(actor, conversation_id)
    meta_json = json.dumps(meta)

    def write(box, _m):
        box.conn.execute(_SQL_SET_MESSAGE_METADATA, (meta_json, message_id))

    _fanout_members(members, write)
    try:
        delete_upload_if_owned(
            owner_username=gone.get("owner_username") or sender,
            owner_rel=gone.get("owner_rel") or "",
            conversation_id=conversation_id,
        )
    except (OSError, ValueError):
        logger.debug("chat upload unlink failed", exc_info=True)
    return get_message(actor, message_id)


def mark_delivered(
    *,
    actor: str,
    conversation_id: str,
    message_id: str,
    recipient: str,
) -> None:
    msg = get_message(actor, message_id)
    if msg is None:
        return
    now = _now_iso()
    incoming = (msg["created_at"], message_id)
    with mailbox(actor) as box:
        cur = box.conn.execute(
            """
            SELECT last_delivered_id FROM receipts
            WHERE conversation_id = ? AND username = ?
            """,
            (conversation_id, recipient),
        ).fetchone()
        if cur and cur[0]:
            old = get_message(actor, str(cur[0]))
            if old and (old["created_at"], str(cur[0])) >= incoming:
                return
        box.conn.execute(
            """
            INSERT INTO receipts (
                conversation_id, username, last_read_id, last_read_at, decrypted,
                last_delivered_id, last_delivered_at
            )
            VALUES (?, ?, '', '', 0, ?, ?)
            ON CONFLICT(conversation_id, username) DO UPDATE SET
                last_delivered_id = excluded.last_delivered_id,
                last_delivered_at = excluded.last_delivered_at
            """,
            (conversation_id, recipient, message_id, now),
        )
        box.conn.commit()


def _read_receipt_current(
    members: list[dict],
    actor: str,
    conversation_id: str,
    message_id: str,
    decrypted: bool,
) -> bool:
    """True when every other member already has this read cursor."""
    others = [m for m in members if m.get("username") and m["username"] != actor]
    if not others:
        return True
    for member in others:
        with mailbox(member["username"]) as box:
            row = box.conn.execute(
                """
                SELECT last_read_id, decrypted FROM receipts
                WHERE conversation_id = ? AND username = ?
                """,
                (conversation_id, actor),
            ).fetchone()
        if row is None or row[0] != message_id:
            return False
        if decrypted and not row[1]:
            return False
    return True


def mark_read(
    *,
    actor: str,
    conversation_id: str,
    message_id: str,
    decrypted: bool = False,
) -> tuple[str, str] | None:
    """Record a read cursor. Returns ``(message_id, read_at)`` when it advances."""
    msg = get_message(actor, message_id)
    if msg is None:
        return None
    now = _now_iso()
    with mailbox(actor) as box:
        cur = box.conn.execute(
            "SELECT last_read_id, last_read_at FROM read_state WHERE conversation_id = ?",
            (conversation_id,),
        ).fetchone()
        same_message = False
        if cur:
            last_id, last_at = cur[0], cur[1]
            current = (last_at, last_id)
            incoming = (msg["created_at"], message_id)
            if incoming < current:
                return None
            same_message = incoming == current
        if not same_message:
            box.conn.execute(
                """
                INSERT INTO read_state (conversation_id, last_read_id, last_read_at)
                VALUES (?, ?, ?)
                ON CONFLICT(conversation_id) DO UPDATE SET
                    last_read_id = excluded.last_read_id,
                    last_read_at = excluded.last_read_at
                """,
                (conversation_id, message_id, msg["created_at"]),
            )
        box.conn.commit()
    members = members_of(actor, conversation_id)
    if same_message and _read_receipt_current(members, actor, conversation_id, message_id, decrypted):
        return None

    def write(box, m):
        if m["username"] == actor:
            return
        box.conn.execute(
            """
            INSERT INTO receipts (
                conversation_id, username, last_read_id, last_read_at, decrypted
            )
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(conversation_id, username) DO UPDATE SET
                last_read_id = excluded.last_read_id,
                last_read_at = excluded.last_read_at,
                decrypted = CASE
                    WHEN receipts.last_read_id = excluded.last_read_id
                    THEN MAX(receipts.decrypted, excluded.decrypted)
                    ELSE excluded.decrypted
                END
            """,
            (conversation_id, actor, message_id, now, int(decrypted)),
        )

    _fanout_members(members, write)
    return message_id, now


def list_receipts(username: str, conversation_id: str) -> list[dict]:
    with mailbox(username) as box:
        rows = box.conn.execute(
            """
            SELECT username, last_read_id, last_read_at, decrypted,
                   last_delivered_id, last_delivered_at
            FROM receipts
            WHERE conversation_id = ?
            """,
            (conversation_id,),
        ).fetchall()
        return [
            {
                "username": r[0],
                "last_read_id": r[1],
                "last_read_at": r[2],
                "decrypted": bool(r[3]),
                "last_delivered_id": r[4] or "",
                "last_delivered_at": r[5] or "",
            }
            for r in rows
        ]


def unread_total(username: str) -> int:
    with mailbox(username) as box:
        convs = box.conn.execute("SELECT id FROM conversations").fetchall()
        return sum(_unread_count(box.conn, r[0], username) for r in convs)


def unread_summary(central: sqlite3.Connection | None, username: str) -> dict:
    if central is not None:
        maybe_migrate_user(central, username)
    convos = list_conversations(central, username) if central is not None else None
    if convos is None:
        total = unread_total(username)
        return {"total": total, "conversations": []}
    items = [{"id": c["id"], "count": c["unread"]} for c in convos if c["unread"]]
    return {"total": sum(c["unread"] for c in convos), "conversations": items}


def toggle_reaction(*, actor: str, conversation_id: str, message_id: str, emoji: str) -> list[dict]:
    emoji = (emoji or "").strip()
    # A sealed reaction (end-to-end chats, field reaction:<messageId>) is kept whole.
    if not (chat_e2ee.on() and chat_e2ee.is_sealed(emoji)):
        emoji = emoji[:64]
    if not emoji:
        raise ValueError("emoji required")
    chat_e2ee.check_sealed(None, conversation_id, "reaction", emoji, limit=chat_e2ee.MAX_SEALED_REACTION)
    current = get_message(actor, message_id)
    if current is None or current["conversation_id"] != conversation_id:
        raise ValueError("Message not found")
    members = members_of(actor, conversation_id)
    existing = next((r for r in current["reactions"] if r["username"] == actor), None)

    def write(box, _m):
        if existing and existing["emoji"] == emoji:
            box.conn.execute(
                "DELETE FROM reactions WHERE message_id = ? AND username = ?",
                (message_id, actor),
            )
        else:
            box.conn.execute(
                """
                INSERT INTO reactions (message_id, username, emoji)
                VALUES (?, ?, ?)
                ON CONFLICT(message_id, username) DO UPDATE SET emoji = excluded.emoji
                """,
                (message_id, actor, emoji),
            )

    _fanout_members(members, write)
    updated = get_message(actor, message_id)
    return updated["reactions"] if updated else []


def list_pins(username: str, conversation_id: str) -> list[dict]:
    with mailbox(username) as box:
        rows = box.conn.execute(
            """
            SELECT p.message_id, p.pinned_by, p.pinned_at, m.body, m.msg_type, m.metadata_json, m.sender_username
            FROM pins p
            LEFT JOIN messages m ON m.id = p.message_id
            WHERE p.conversation_id = ?
            ORDER BY p.pinned_at ASC
            """,
            (conversation_id,),
        ).fetchall()
        out = []
        for r in rows:
            meta = _loads(r[5])
            if is_e2e_meta(meta):
                preview = ENCRYPTED_PREVIEW
            else:
                preview = plain_preview(r[3] or "") if r[4] == "text" else (meta.get("original_name") or "File")
            out.append(
                {
                    "message_id": r[0],
                    "pinned_by": r[1],
                    "pinned_at": r[2],
                    "preview": preview,
                    "sender_username": r[6],
                }
            )
        return out


def pin_message(*, actor: str, conversation_id: str, message_id: str) -> list[dict]:
    current = get_message(actor, message_id)
    if current is None or current["conversation_id"] != conversation_id:
        raise ValueError("Message not found")
    pins = list_pins(actor, conversation_id)
    if any(p["message_id"] == message_id for p in pins):
        return pins
    if len(pins) >= MAX_PINS:
        raise ValueError(f"At most {MAX_PINS} pinned messages")
    members = members_of(actor, conversation_id)
    now = _now_iso()

    def write(box, _m):
        box.conn.execute(
            """
            INSERT OR IGNORE INTO pins (conversation_id, message_id, pinned_by, pinned_at)
            VALUES (?, ?, ?, ?)
            """,
            (conversation_id, message_id, actor, now),
        )

    _fanout_members(members, write)
    return list_pins(actor, conversation_id)


def unpin_message(*, actor: str, conversation_id: str, message_id: str) -> list[dict]:
    members = members_of(actor, conversation_id)

    def write(box, _m):
        box.conn.execute(
            "DELETE FROM pins WHERE conversation_id = ? AND message_id = ?",
            (conversation_id, message_id),
        )

    _fanout_members(members, write)
    return list_pins(actor, conversation_id)


def _search_message_rows(conn: sqlite3.Connection, *, fts_enabled: bool, q: str, limit: int):
    if fts_enabled:
        try:
            return conn.execute(
                """
                SELECT m.id, m.conversation_id, m.sender_username, m.sender_id, m.msg_type, m.body,
                       m.metadata_json, m.reply_to_id, m.edited_at, m.created_at
                FROM messages_fts f
                JOIN messages m ON m.id = f.message_id
                WHERE messages_fts MATCH ?
                ORDER BY m.created_at DESC
                LIMIT ?
                """,
                (q, limit),
            ).fetchall()
        except sqlite3.OperationalError:
            pass
    like = f"%{q}%"
    return conn.execute(
        """
        SELECT id, conversation_id, sender_username, sender_id, msg_type, body,
               metadata_json, reply_to_id, edited_at, created_at
        FROM messages
        WHERE body LIKE ? OR metadata_json LIKE ?
        ORDER BY created_at DESC
        LIMIT ?
        """,
        (like, like, limit),
    ).fetchall()


def search_messages(username: str, query: str, *, limit: int = 40) -> list[dict]:
    q = (query or "").strip()
    if len(q) < 2:
        return []
    limit = max(1, min(50, int(limit)))
    with mailbox(username) as box:
        rows = _search_message_rows(box.conn, fts_enabled=box.fts, q=q, limit=limit)
        results = []
        for r in rows:
            msg = _row_to_message(r)
            if msg.get("e2e"):
                continue
            if not exchange_open(username, str(msg.get("conversation_id") or "")):
                continue
            msg["snippet"] = plain_preview(msg["body"] or _meta_name(msg["metadata"]), 160)
            results.append(msg)
        return results


def list_shared_with_me(central: sqlite3.Connection, username: str) -> list[dict]:
    maybe_migrate_user(central, username)
    with mailbox(username) as box:
        rows = box.conn.execute(
            """
            SELECT id, conversation_id, sender_username, metadata_json, created_at
            FROM messages
            WHERE msg_type IN ('file', 'gif') AND sender_username != ?
            ORDER BY created_at DESC
            """,
            (username,),
        ).fetchall()
        out = []
        for r in rows:
            meta = _loads(r[3])
            if meta.get("hidden"):
                continue
            entries = attachment_entries(meta)
            if not entries:
                continue
            for i, att in enumerate(entries):
                out.append(_shared_with_me_entry(r, att, index=i, meta=meta))
        return out


def conversation_labels(username: str) -> dict[str, dict]:
    """``{conversation id: {kind, title, peer}}`` for *username*'s chats; a direct chat's peer is the other person."""
    out: dict[str, dict] = {}
    with mailbox(username) as box:
        rows = box.conn.execute("SELECT id, kind, title FROM conversations").fetchall()
        members: dict[str, list[str]] = {}
        for cid, name in box.conn.execute("SELECT conversation_id, username FROM members").fetchall():
            members.setdefault(cid, []).append(name)
    for cid, kind, title in rows:
        others = [m for m in members.get(cid, []) if m != username]
        # A sealed name (end-to-end chats) only opens on a device: no words here.
        out[cid] = {"kind": kind, "title": chat_e2ee.plain_title(title), "peer": others[0] if kind == "dm" and len(others) == 1 else "", "count": len(members.get(cid, []))}
    return out


def list_sent_by_me(central: sqlite3.Connection, username: str) -> list[dict]:
    """Files *username* sent in chats that are stored in their own space (what counts against their usage)."""
    maybe_migrate_user(central, username)
    with mailbox(username) as box:
        rows = box.conn.execute(
            """
            SELECT id, conversation_id, sender_username, metadata_json, created_at
            FROM messages
            WHERE msg_type IN ('file', 'gif') AND sender_username = ?
            ORDER BY created_at DESC
            """,
            (username,),
        ).fetchall()
        out = []
        for r in rows:
            meta = _loads(r[3])
            for i, att in enumerate(attachment_entries(meta)):
                if str(att.get("owner_username") or username) != username or not att.get("owner_rel"):
                    continue
                out.append(_shared_with_me_entry(r, att, index=i, meta=meta))
        return out


def list_shared_with_me_grouped(central: sqlite3.Connection, username: str) -> list[dict]:
    items = list_shared_with_me(central, username)
    groups: dict[str, dict] = {}
    for item in items:
        sender = item["sender_username"]
        if sender not in groups:
            groups[sender] = {
                "sender_username": sender,
                "folder_path": "",
                "files": [],
            }
        groups[sender]["files"].append(item)
    result = list(groups.values())
    result.sort(key=lambda g: g["files"][0]["created_at"] if g["files"] else "", reverse=True)
    return result


def patch_attachment_share(
    *,
    actor: str,
    conversation_id: str,
    message_id: str,
    index: int,
    share_id: str,
    share_url: str,
) -> dict | None:
    """Persist a static-share link onto an attachment in every member mailbox."""
    current = get_message(actor, message_id)
    if current is None or current["conversation_id"] != conversation_id:
        return None
    meta = dict(current.get("metadata") or {})
    atts = [dict(a) for a in attachment_entries(meta)]
    if index < 0 or index >= len(atts):
        return None
    atts[index]["share_id"] = share_id
    atts[index]["share_url"] = share_url
    meta["attachments"] = atts
    if index == 0:
        meta["share_id"] = share_id
        meta["share_url"] = share_url
    meta_json = json.dumps(meta)
    members = members_of(actor, conversation_id)

    def write(box, _m):
        box.conn.execute(
            _SQL_SET_MESSAGE_METADATA,
            (meta_json, message_id),
        )

    _fanout_members(members, write)
    return get_message(actor, message_id)


def hide_shared_item(username: str, message_id: str) -> dict | None:
    """Recipient dismisses a link from Shared with me (does not delete the author's file)."""
    msg = get_message(username, message_id)
    if msg is None:
        return None
    meta = dict(msg.get("metadata") or {})
    meta["hidden"] = True
    with mailbox(username) as box:
        box.conn.execute(
            _SQL_SET_MESSAGE_METADATA,
            (json.dumps(meta), message_id),
        )
        box.conn.commit()
    return msg


def set_saved_rel(username: str, message_id: str, saved_rel: str, index: int = 0) -> None:
    msg = get_message(username, message_id)
    if msg is None:
        return
    meta = dict(msg.get("metadata") or {})
    atts = attachment_entries(meta)
    if 0 <= index < len(atts):
        atts[index] = dict(atts[index])
        atts[index]["saved_rel"] = saved_rel
        meta["attachments"] = atts
    if index == 0:
        meta["saved_rel"] = saved_rel
    with mailbox(username) as box:
        box.conn.execute(
            _SQL_SET_MESSAGE_METADATA,
            (json.dumps(meta), message_id),
        )
        box.conn.commit()


def other_member_id(username: str, conversation_id: str, user_id: int) -> int | None:
    conv = get_conversation(username, conversation_id)
    if not conv:
        return None
    for m in conv["members"]:
        if m["user_id"] != user_id:
            return m["user_id"]
    return None


def member_user_ids(username: str, conversation_id: str) -> list[int]:
    return [m["user_id"] for m in members_of(username, conversation_id)]


def get_e2e_wraps(username: str, conversation_id: str) -> dict[str, dict]:
    with mailbox(username) as box:
        try:
            rows = box.conn.execute(
                "SELECT username, wrap_json FROM e2e_wraps WHERE conversation_id = ?",
                (conversation_id,),
            ).fetchall()
        except sqlite3.OperationalError:
            return {}
        out: dict[str, dict] = {}
        for name, raw in rows:
            try:
                out[str(name)] = parse_wrap(json.loads(raw) if isinstance(raw, str) else raw)
            except (ValueError, TypeError):
                continue
        return out


def delete_e2e_wraps(*, actor: str, conversation_id: str) -> int:
    """Drop the old (P-256) key wraps of a conversation from every member's mailbox; returns members written."""
    conv = get_conversation(actor, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)

    def write(box, _m):
        try:
            box.conn.execute("DELETE FROM e2e_wraps WHERE conversation_id = ?", (conversation_id,))
        except sqlite3.OperationalError:
            pass

    _fanout_members(conv["members"], write)
    return len(conv["members"])


def put_e2e_wraps(*, actor: str, conversation_id: str, wraps: dict) -> dict[str, dict]:
    conv = get_conversation(actor, conversation_id)
    if conv is None:
        raise ValueError(_ERR_CONVERSATION_NOT_FOUND)
    members = conv["members"]
    allowed = {m["username"] for m in members}
    if not isinstance(wraps, dict) or not wraps:
        raise ValueError("wraps required")
    if len(wraps) > len(allowed) + 2:
        raise ValueError("Too many wraps")
    clean: dict[str, dict] = {}
    for name, blob in wraps.items():
        name = str(name or "")
        if name not in allowed:
            continue
        clean[name] = parse_wrap(blob)
    if not clean:
        raise ValueError("No valid wraps")

    def write(box, _m):
        for name, wrap in clean.items():
            box.conn.execute(
                """
                INSERT INTO e2e_wraps (conversation_id, username, wrap_json)
                VALUES (?, ?, ?)
                ON CONFLICT(conversation_id, username) DO UPDATE SET wrap_json = excluded.wrap_json
                """,
                (conversation_id, name, json.dumps(wrap, separators=(",", ":"))),
            )

    _fanout_members(members, write)
    return get_e2e_wraps(actor, conversation_id)



def peer_user_ids_for_presence(username: str) -> list[int]:
    """All other user ids that share a conversation with this user."""
    ids: set[int] = set()
    with mailbox(username) as box:
        rows = box.conn.execute(
            "SELECT user_id FROM members WHERE username != ?",
            (username,),
        ).fetchall()
        for (uid,) in rows:
            ids.add(int(uid))
    return list(ids)


# Compatibility aliases used by older call sites / tests
def find_dm_conversation_ids(conn: sqlite3.Connection, user_a_id: int, user_b_id: int) -> str | None:
    a = _username_for_id(conn, user_a_id)
    b = _username_for_id(conn, user_b_id)
    if not a or not b:
        return None
    return find_dm_conversation(a, b)
