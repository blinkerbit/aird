"""End-to-end chat, the server half (docs/e2ee-plan.md §4, docs/e2ee-format.md §6.2–§6.4, docs/build-notes/e2ee-built-D.md).

A conversation is the space ``chat:<conversationId>``. Its members are the
conversation's members (pending invitees included), read from a member's own
mailbox (:func:`members`): chat keeps membership in per-person mailboxes, so a
small table of hints (:data:`ANCHORS`) says whose mailbox to look in.

While the ``e2ee`` flag is on and that space is end-to-end:

- a message is a version 2 meta (format §6.2) and nothing readable: plain
  text, captions and old version 1 metas are refused (:class:`PlainRejected`,
  ``422 {"error": "plain_rejected", "fields": [...]}``). GIFs from the GIF
  search stay as they are (public pictures, nothing typed is stored);
- reactions and the group's name are sealed fields (``reaction:<messageId>``,
  ``title``); a plain group photo is refused (the device uploads a sealed one);
- attachments are encrypted objects (format §7.1), checked by their first
  bytes, and only from the uploads of this chat (never a plain Files path);
- cards carry only the item (kind and id) and live counts: the title is in
  the sealed message;
- the server never makes, adopts, recovers or serves a conversation key for it;
- notifications carry the device's sealed push (format §8) with general words.

With the flag off, or for a conversation whose space is plain, nothing here
changes anything: every check returns at once.
"""

from __future__ import annotations

import base64
import binascii
import contextlib
import logging
import re
import sqlite3
from collections.abc import Iterable, Iterator
from typing import Any

logger = logging.getLogger(__name__)

KIND = "chat"
#: Field names (docs/e2ee-api.md §5): the message, the group's name, its photo, a reaction.
MSG_FIELD = "msg"
TITLE_FIELD = "title"
AVATAR_FIELD = "avatar"
REACTION_FIELD = "reaction:{message_id}"
#: What an old Android app gets for an end-to-end conversation (docs/e2ee-api.md §4).
REQUIRED_APP_UPDATE = "required-app-update"
#: Push and Notifications words while the device hasn't opened the sealed text.
FALLBACK_TITLE = "Aird"
FALLBACK_BODY = "New message from {name}"
#: A group whose name is sealed, where the server needs words for it.
SEALED_TITLE_WORDS = "a group"
#: An encrypted object starts with this (format §7.1).
MAGIC = b"AIRDE2E\x01"
HEADER_BYTES = 96
#: Size limits for sealed parts (characters).
MAX_V2_CT = 96_000
MAX_SEALED_TITLE = 4096
MAX_SEALED_REACTION = 512
#: Mailboxes read at most to find a conversation's members.
MAX_HINTS = 8
#: Conversations anchored by one sync request.
MAX_SYNC = 1000

ANCHORS = "chat_e2ee_anchors"
_ANCHOR_SCHEMA = f"""
CREATE TABLE IF NOT EXISTS {ANCHORS} (
    conversation_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (conversation_id, username)
)
"""

_B64U = re.compile(r"^[A-Za-z0-9_-]+$")
_DEVICE_ID = re.compile(r"^[A-Za-z0-9_-]{22}$")
_SIG = re.compile(r"^[A-Za-z0-9_-]{86}$")
_IV = re.compile(r"^[A-Za-z0-9_-]{16}$")
_CONV_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")


class PlainRejected(ValueError):
    """Something readable for an end-to-end conversation (``422 plain_rejected``)."""

    status = 422

    def __init__(self, space: str, fields: Iterable[str]) -> None:
        super().__init__("plain_rejected")
        self.space = space
        self.fields = list(fields)

    def answer(self) -> dict[str, Any]:
        return {"error": "plain_rejected", "space": self.space, "fields": self.fields}


# --------------------------------------------------------------------------- flag and state


def on() -> bool:
    """The ``e2ee`` flag (False on any failure)."""
    try:
        from aird.next import keys

        return bool(keys.enabled())
    except Exception:  # noqa: BLE001
        return False


def space_of(conversation_id: str) -> str:
    return f"{KIND}:{conversation_id}"


def is_sealed(value: Any) -> bool:
    """A sealed field ``e2e1.<e>.<iv>.<ct>`` (format §6.1)."""
    if not isinstance(value, str) or not value.startswith("e2e1."):
        return False
    from aird.next import keys

    return bool(keys.is_sealed(value))


@contextlib.contextmanager
def _main(conn: Any) -> Iterator[Any]:
    """*conn*, or a fresh connection to the main database (closed after)."""
    if conn is not None:
        yield conn
        return
    from aird.plugins.collab.schema import collab_conn

    opened = collab_conn()
    if opened is None:
        raise RuntimeError("main database unavailable")
    try:
        yield opened
    finally:
        opened.close()


def _e2e_now(conn: Any, conversation_id: str) -> bool:
    """Whether the conversation's space is end-to-end (one row read). Raises on database errors."""
    from aird.next import keys

    with _main(conn) as db:
        try:
            keys.require_sealed(db, space_of(conversation_id), {"probe": "plain"})
        except keys.PlainRejected:
            return True
    return False


def is_e2e(conn: Any, conversation_id: str) -> bool:
    """Whether *conversation_id* is end-to-end now; False while the flag is off or on any failure (display only)."""
    if not on() or not conversation_id:
        return False
    try:
        return _e2e_now(conn, conversation_id)
    except Exception:  # noqa: BLE001
        logger.debug("chat e2ee: state of %s failed", conversation_id, exc_info=True)
        return False


def strict_e2e(conn: Any, conversation_id: str) -> bool:
    """Like :func:`is_e2e` for writes: a failure to read the state raises, so nothing plain slips in."""
    if not on() or not conversation_id:
        return False
    return _e2e_now(conn, conversation_id)


def e2e_ids(conn: Any, conversation_ids: Iterable[str]) -> set[str]:
    """Which of *conversation_ids* are end-to-end (empty while the flag is off)."""
    if not on():
        return set()
    out: set[str] = set()
    try:
        with _main(conn) as db:
            for cid in conversation_ids:
                if cid and _e2e_now(db, cid):
                    out.add(cid)
    except Exception:  # noqa: BLE001
        logger.debug("chat e2ee: states failed", exc_info=True)
    return out


# --------------------------------------------------------------------------- members


def _ensure_anchors(conn: Any) -> None:
    conn.execute(_ANCHOR_SCHEMA)


def anchor(conn: Any, conversation_id: str, usernames: Iterable[str]) -> None:
    """Remember whose mailboxes hold *conversation_id* (hints for :func:`members`). Commits."""
    names = sorted({str(u) for u in usernames if u})
    if not names or not conversation_id:
        return
    with _main(conn) as db:
        _ensure_anchors(db)
        db.executemany(
            f"INSERT OR IGNORE INTO {ANCHORS} (conversation_id, username) VALUES (?, ?)",  # noqa: S608 - fixed name
            [(conversation_id, name) for name in names],
        )
        db.commit()


def _hints(conn: Any, conversation_id: str) -> list[str]:
    _ensure_anchors(conn)
    names = [str(r[0]) for r in conn.execute(
        f"SELECT username FROM {ANCHORS} WHERE conversation_id = ? ORDER BY username",  # noqa: S608 - fixed name
        (conversation_id,),
    )]
    try:
        row = conn.execute(
            "SELECT user_lo, user_hi FROM chat_dm_pairs WHERE conversation_id = ?", (conversation_id,)
        ).fetchone()
    except sqlite3.Error:
        row = None
    if row:
        names.extend(str(x) for x in row if x)
    return list(dict.fromkeys(names))


def members(conn: Any, conversation_id: str) -> set[str]:
    """Who may hold ``chat:<conversation_id>``'s key: the conversation's members, invitees included.

    Read from the first hinted person whose own mailbox has the conversation
    with them in it (someone removed keeps a stale copy without themselves).
    Raises on mailbox errors (the keys module then changes nothing); an empty
    set means the conversation is gone.
    """
    from aird.plugins.chat import db as chat_db

    if not _CONV_ID.match(str(conversation_id or "")):
        return set()
    for name in _hints(conn, conversation_id)[:MAX_HINTS]:
        conv = chat_db.get_conversation(name, conversation_id)
        if not conv:
            continue
        found = {str(m.get("username")) for m in conv.get("members") or [] if m.get("username")}
        if name in found:
            return found
    return set()


def register() -> None:
    """Register the ``chat`` space kind (at import; every worker imports chat's handlers)."""
    try:
        from aird.next import keys

        keys.register_space_kind(KIND, members)
    except Exception:  # noqa: BLE001
        logger.warning("chat e2ee: registering the chat space kind failed", exc_info=True)


def changed(conversation_id: str, usernames: Iterable[str] = (), *, conn: Any = None) -> None:
    """Membership of *conversation_id* changed (or it was made): anchor *usernames*, then ``keys.members_changed``.

    Never raises; does nothing while the flag is off.
    """
    if not on() or not conversation_id:
        return
    try:
        from aird.next import keys

        with _main(conn) as db:
            anchor(db, conversation_id, usernames)
            keys.members_changed(db, space_of(conversation_id))
    except Exception:  # noqa: BLE001
        logger.warning("chat e2ee: membership change of %s failed", conversation_id, exc_info=True)


def deleted(conversation_id: str, *, conn: Any = None) -> None:
    """The conversation is gone: drop its space and hints. Never raises."""
    if not on() or not conversation_id:
        return
    try:
        from aird.next import keys

        with _main(conn) as db:
            keys.forget_space(db, space_of(conversation_id))
            _ensure_anchors(db)
            db.execute(f"DELETE FROM {ANCHORS} WHERE conversation_id = ?", (conversation_id,))  # noqa: S608
            db.commit()
    except Exception:  # noqa: BLE001
        logger.warning("chat e2ee: forgetting %s failed", conversation_id, exc_info=True)


def sync_person(conn: Any, username: str, conversation_ids: Iterable[str]) -> int:
    """Anchor *username* in their conversations and bring each space up to date. Returns how many."""
    if not on():
        return 0
    from aird.next import keys

    count = 0
    for cid in list(dict.fromkeys(conversation_ids))[:MAX_SYNC]:
        if not cid:
            continue
        try:
            anchor(conn, cid, [username])
            keys.members_changed(conn, space_of(cid))
            count += 1
        except Exception:  # noqa: BLE001
            logger.warning("chat e2ee: sync of %s failed", cid, exc_info=True)
    return count


# --------------------------------------------------------------------------- version 2 messages


def _b64u_ok(value: Any, *, min_len: int, max_len: int) -> bool:
    if not isinstance(value, str) or not (min_len <= len(value) <= max_len) or not _B64U.match(value):
        return False
    try:
        base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    except (binascii.Error, ValueError):
        return False
    return True


def is_v2(raw: Any) -> bool:
    return isinstance(raw, dict) and raw.get("v") == 2


def parse_v2(raw: Any) -> dict[str, Any]:
    """A checked version 2 meta ``{v:2, e, iv, ct, dev, sig}`` (format §6.2); ValueError otherwise."""
    if not isinstance(raw, dict) or raw.get("v") != 2:
        raise ValueError("Invalid encrypted payload")
    epoch = raw.get("e")
    if not isinstance(epoch, int) or isinstance(epoch, bool) or not 1 <= epoch <= 999_999_999:
        raise ValueError("Invalid encrypted payload")
    iv, ct, dev, sig = raw.get("iv"), raw.get("ct"), raw.get("dev"), raw.get("sig")
    if not isinstance(iv, str) or not _IV.match(iv) or not _b64u_ok(ct, min_len=22, max_len=MAX_V2_CT):
        raise ValueError("Invalid encrypted payload")
    if not isinstance(dev, str) or not _DEVICE_ID.match(dev) or not isinstance(sig, str) or not _SIG.match(sig):
        raise ValueError("Invalid encrypted payload")
    return {"v": 2, "e": epoch, "iv": iv, "ct": ct, "dev": dev, "sig": sig}


def message_is_v2(msg: dict | None) -> bool:
    meta = (msg or {}).get("metadata") or {}
    return is_v2(meta.get("e2e"))


# --------------------------------------------------------------------------- checks


def _plain_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _card_problems(card: Any) -> list[str]:
    """A card may keep its kind, id, live counts and the item's own space; a readable title or snapshot text is refused."""
    if not isinstance(card, dict):
        return []
    bad: list[str] = []
    title = card.get("title")
    if title not in (None, "") and not is_sealed(title):
        bad.append("card.title")
    snapshot = card.get("snapshot")
    own_space = f"{card.get('kind')}:{card.get('id')}"
    if isinstance(snapshot, dict):
        for key, value in snapshot.items():
            if isinstance(value, bool) or isinstance(value, (int, float)) or value is None:
                continue
            if key == "space" and value == own_space:
                # Where a sealed title opens (an end-to-end meeting's own space): no words.
                continue
            bad.append(f"card.snapshot.{key}")
    return bad


def check_message(conn: Any, conversation_id: str, *, msg_type: str, body: Any, metadata: dict | None) -> None:
    """Refuse a new message that may not be stored in *conversation_id* (see the module docstring).

    Plain conversations refuse version 2 metas (no one there holds the key).
    """
    meta = metadata or {}
    e2e = meta.get("e2e")
    if not strict_e2e(conn, conversation_id):
        if is_v2(e2e):
            raise ValueError("This chat is not end-to-end yet")
        return
    bad: list[str] = []
    if msg_type == "gif" and isinstance(meta.get("klipy"), dict) and not e2e:
        # A GIF from the GIF search: a public picture, no typed words.
        return
    if msg_type == "card":
        bad.extend(_card_problems(meta.get("card")))
        if e2e and not is_v2(e2e):
            bad.append("e2e")
    elif not is_v2(e2e):
        bad.append("e2e")
    if _plain_text(body):
        bad.append("body")
    if _plain_text(meta.get("caption")):
        bad.append("caption")
    for att in meta.get("attachments") or []:
        if isinstance(att, dict) and not att.get("e2e"):
            bad.append("attachments")
            break
    if bad:
        raise PlainRejected(space_of(conversation_id), bad)


def check_edit(conn: Any, conversation_id: str, e2e: Any) -> None:
    """An edit: version 2 in an end-to-end conversation, never in a plain one."""
    if strict_e2e(conn, conversation_id):
        if not is_v2(e2e):
            raise PlainRejected(space_of(conversation_id), ["e2e"])
    elif is_v2(e2e):
        raise ValueError("This chat is not end-to-end yet")


def check_sealed(conn: Any, conversation_id: str, field: str, value: Any, *, limit: int) -> None:
    """A small part (a reaction, the group's name) must be a sealed field in an end-to-end conversation."""
    if not strict_e2e(conn, conversation_id):
        return
    if not is_sealed(value) or len(value) > limit:
        raise PlainRejected(space_of(conversation_id), [field])


def check_plain_photo(conn: Any, conversation_id: str) -> None:
    """A readable group photo for an end-to-end conversation is refused."""
    if strict_e2e(conn, conversation_id):
        raise PlainRejected(space_of(conversation_id), [AVATAR_FIELD])


def is_object_file(path: str) -> bool:
    """Whether the file at *path* starts like an encrypted object (format §7.1)."""
    try:
        with open(path, "rb") as fh:
            head = fh.read(HEADER_BYTES)
    except OSError:
        return False
    return len(head) == HEADER_BYTES and head.startswith(MAGIC)


def sealed_push(conversation_id: str, raw: Any) -> dict[str, Any] | None:
    """The device's sealed push for this conversation's space (format §8), or None."""
    if raw is None or not on():
        return None
    try:
        from aird.next import keys

        checked = keys.sealed_push(raw)
    except Exception:  # noqa: BLE001
        return None
    if checked is None or checked.get("space") != space_of(conversation_id):
        return None
    return checked


def plain_title(title: Any, fallback: str = "") -> str:
    """A chat's name for server-made words: the fallback when it is sealed."""
    text = str(title or "")
    return fallback if is_sealed(text) else text


def fallback_body(name: str) -> str:
    return FALLBACK_BODY.format(name=name or "someone")


# --------------------------------------------------------------------------- sealed group photo
#
# An end-to-end group's photo is an encrypted object (format §7.1) under the
# container key of epoch ``e`` (``sub(K_e,"file")``), kept beside the plain
# photos as ``<cid>.e2e`` with its epoch in ``<cid>.e2e.epoch``. Its URL says
# so (``?e2e=1&e=<epoch>``); the device fetches and opens it.

MAX_PHOTO_BYTES = 4 * 1024 * 1024


def photo_paths(root: str, conversation_id: str) -> tuple[Any, Any]:
    """``(object, epoch file)`` paths of a sealed group photo; ValueError for a bad id."""
    from aird.core.avatar import group_avatar_path

    jpg = group_avatar_path(root, conversation_id)
    return jpg.with_suffix(".e2e"), jpg.with_suffix(".e2e.epoch")


def save_photo(root: str, conversation_id: str, data: bytes, epoch: int) -> str | None:
    """Keep a sealed photo (the plain one goes). Returns an error, or None."""
    if len(data) > MAX_PHOTO_BYTES:
        return "The photo is too large"
    if len(data) < HEADER_BYTES or not data.startswith(MAGIC):
        return "plain_rejected"
    if not 1 <= int(epoch) <= 999_999_999:
        return "Invalid epoch"
    obj, stamp = photo_paths(root, conversation_id)
    obj.parent.mkdir(parents=True, exist_ok=True)
    tmp = obj.with_suffix(".e2e.tmp")
    tmp.write_bytes(data)
    tmp.replace(obj)
    stamp.write_text(str(int(epoch)))
    plain = obj.with_suffix(".jpg")
    with contextlib.suppress(OSError):
        plain.unlink()
    return None


def photo_file(root: str, conversation_id: str) -> Any:
    try:
        obj, _stamp = photo_paths(root, conversation_id)
    except ValueError:
        return None
    return obj if obj.is_file() else None


def photo_url(root: str, conversation_id: str) -> str:
    """The sealed photo's URL, or "" without one."""
    obj = photo_file(root, conversation_id)
    if obj is None:
        return ""
    try:
        version = obj.stat().st_mtime_ns
        epoch = int(obj.with_suffix(".e2e.epoch").read_text().strip() or "0")
    except (OSError, ValueError):
        return ""
    return f"/api/chat/conversations/{conversation_id}/avatar?e2e=1&e={epoch}&v={version}"


# --------------------------------------------------------------------------- old Android app


def old_android(user_agent: str | None) -> bool:
    """The Android app before end-to-end support (``AirdAndroid`` without ``e2ee/1``)."""
    agent = str(user_agent or "")
    return "AirdAndroid" in agent and "e2ee/1" not in agent


def handler_old_android(handler: Any) -> bool:
    try:
        return old_android(handler.request.headers.get("User-Agent"))
    except Exception:  # noqa: BLE001
        return False


def mark_conversations(conn: Any, items: list[dict], *, old_app: bool) -> list[dict]:
    """Add ``"e2ee": "e2e"`` to end-to-end conversations (``"e2e": "required-app-update"`` for an old app)."""
    if not on() or not items:
        return items
    ids = e2e_ids(conn, [str(c.get("id") or "") for c in items])
    for item in items:
        if str(item.get("id") or "") in ids:
            item["e2ee"] = "e2e"
            if old_app:
                item["e2e"] = REQUIRED_APP_UPDATE
    return items


def mark_messages(messages: list[dict], *, old_app: bool) -> list[dict]:
    """``"e2e": "required-app-update"`` on version 2 messages for an old app."""
    if not old_app:
        return messages
    for msg in messages:
        if isinstance(msg, dict) and message_is_v2(msg):
            msg["e2e"] = REQUIRED_APP_UPDATE
    return messages


register()
