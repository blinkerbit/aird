"""Automatic tags from chat (aird.next.tags.auto): what was sent from Files, what was saved into Files.

* A file sent into a chat from your Files gets "Chat attachment" (and "Voice
  note" for a recording), with the chat as where it came from.
* A file someone saves from a chat into their Files gets the same tags.
* A list, poll or meeting linked to a chat gets "From chat" for its owner
  (see aird.plugins.collab.refs.link_ref).

Uploads kept in the chat's own store are not your Files, so they get nothing
(the same rule as the backfill's chat stage). Nothing here raises.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def origin(conversation_id: str, *, title: str = "", message_id: str = "") -> dict[str, Any]:
    """Where an item came from: the chat (and message), as an EntityRef-like dict."""
    out: dict[str, Any] = {"kind": "chat.conversation", "id": str(conversation_id), "title": str(title or "")[:300]}
    url = f"/chat?c={conversation_id}"
    if message_id:
        out["messageId"] = str(message_id)
        url += f"&m={message_id}"
    out["url"] = url
    return out


def chat_title(username: str, conversation_id: str) -> str:
    """The chat's name as *username* sees it ("Family", or the other person in a DM)."""
    try:
        from aird.plugins.chat import db as chat_db

        conv = chat_db.get_conversation(username, conversation_id)
    except Exception:  # noqa: BLE001
        return ""
    if not conv:
        return ""
    from aird.plugins.chat import e2ee as chat_e2ee

    # A sealed name (end-to-end groups) only opens on a device.
    title = chat_e2ee.plain_title(conv.get("title"))
    if title:
        return title
    others = [m for m in conv.get("members") or [] if m.get("username") != username]
    if len(others) == 1:
        return str(others[0].get("display_name") or others[0].get("username") or "")
    return "Group" if conv.get("kind") == "group" else ""


def _tags_conn():
    from aird.plugins.collab.schema import collab_conn

    return collab_conn()


def _tag_file(conn: Any, username: str, rel: str, name: str, where: dict[str, Any]) -> None:
    from aird.next.tags import auto
    from aird.plugins.chat.files import is_voice_filename

    auto.apply(conn, username, "chat-attachment", "file", rel, origin=where)
    if is_voice_filename(name or rel):
        auto.apply(conn, username, "voice-note", "file", rel, origin=where)


def sent(sender: str, msg: dict | None) -> int:
    """A message with attachments went out: tag the sender's own Files among them. Returns how many."""
    if not msg:
        return 0
    try:
        from aird.constants import CHAT_STORE_FOLDER
        from aird.plugins.chat.files import attachment_entries

        entries = attachment_entries(msg.get("metadata") or {})
        files = []
        for entry in entries:
            rel = str(entry.get("owner_rel") or "")
            owner = str(entry.get("owner_username") or sender)
            if owner == sender and rel and not rel.startswith(f"{CHAT_STORE_FOLDER}/"):
                files.append((rel, str(entry.get("original_name") or "")))
        if not files:
            return 0
        conv = str(msg.get("conversation_id") or "")
        where = origin(conv, title=chat_title(sender, conv), message_id=str(msg.get("id") or ""))
        conn = _tags_conn()
        if conn is None:
            return 0
        try:
            for rel, name in files:
                _tag_file(conn, sender, rel, name, where)
        finally:
            conn.close()
        return len(files)
    except Exception:  # noqa: BLE001
        logger.debug("chat: tagging sent files failed", exc_info=True)
        return 0


def saved(username: str, conversation_id: str, message_id: str, saved_rel: str, original_name: str = "") -> bool:
    """*username* saved an attachment into their Files at *saved_rel*: tag it."""
    if not saved_rel:
        return False
    try:
        where = origin(conversation_id, title=chat_title(username, conversation_id), message_id=message_id)
        conn = _tags_conn()
        if conn is None:
            return False
        try:
            _tag_file(conn, username, saved_rel, original_name, where)
        finally:
            conn.close()
        return True
    except Exception:  # noqa: BLE001
        logger.debug("chat: tagging a saved file failed", exc_info=True)
        return False


def linked(conn: Any, owner: str, kind: str, item_id: str, conversation_id: str) -> bool:
    """A list, poll or meeting of *owner* was linked to a chat: "From chat"."""
    if kind not in ("list", "poll", "meet") or not owner or not item_id:
        return False
    try:
        from aird.next.tags import auto

        where = origin(conversation_id, title=chat_title(owner, conversation_id))
        return auto.apply(conn, owner, "from-chat", kind, str(item_id), origin=where)
    except Exception:  # noqa: BLE001
        logger.debug("chat: from-chat tag failed", exc_info=True)
        return False
