"""JSON for the new /share and /p2p screens.

``GET  /api/share/mine/sizes``       {sizes: {share id: bytes}, totalBytes}: what your shares hold
``GET  /api/share/received``         files others sent you (chat, shares, tags)
``GET  /api/share/received?from=mail`` the ones from email (reads Stalwart; slower)
``PUT  /api/share/received/tags``    {key, tagIds}: your tags on one of them
``POST /api/share/received/hide``    {key}: take a chat file off your list
``GET  /api/share/p2p/access``       ?room=: may you use P2P here (the old page's check)

Shares themselves keep their endpoints (``/share/create``, ``/share/update``,
``/share/revoke``, ``/share/list``, ``/api/share/details_by_id``); the Android
app and aird-cli use them too. The Received ones answer ``404 disabled`` while
file sharing (``file_share``) is off.
"""

from __future__ import annotations

import asyncio
import logging
import sqlite3
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.share import received

logger = logging.getLogger(__name__)

FILE_SHARE = "file_share"
P2P = "p2p_transfer"
#: Longest list of tags on one received file.
TAGS_MAX = 20


def _old_flag(name: str) -> bool:
    from aird.utils.util import is_feature_enabled

    return bool(is_feature_enabled(name, True))


def _connect() -> sqlite3.Connection:
    import aird.constants as constants

    conn = sqlite3.connect(str(constants.DB_PATH), timeout=5.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


class _ShareHandler(NextJsonHandler):
    def prepare(self) -> None:
        super().prepare()
        if self._finished:
            return
        if not _old_flag(FILE_SHARE):
            raise ApiError(404, "disabled")
        decision = self.check_access("share.view")
        if decision is not None and decision.is_deny:
            raise ApiError(403, "forbidden", str(decision.reason or ""))

    def chat_on(self) -> bool:
        from aird.plugins.access import PLUGIN_CHAT, user_may_use_plugin
        from aird.plugins.chat import is_chat_enabled

        try:
            return bool(is_chat_enabled()) and bool(user_may_use_plugin(PLUGIN_CHAT, self.username, self.db_conn))
        except Exception:
            return False


def tag_items(conn: Any, owner: str) -> list[dict[str, Any]]:
    """Files others gave *owner* through one of their tags (open in Files)."""
    import hashlib
    from urllib.parse import quote

    from aird.db.user_tags import list_granted_files

    try:
        grants = list_granted_files(conn, owner)
    except Exception:
        logger.debug("received: tag grants unavailable", exc_info=True)
        return []
    items = []
    for grant in grants:
        path = str(grant.get("path") or "").strip("/")
        sender = str(grant.get("owner_username") or "")
        if not path or not sender:
            continue
        digest = hashlib.sha256(f"{sender}/{path}".encode()).hexdigest()[:16]
        browse = str(grant.get("browse_path") or f"@{sender}/{path}")
        items.append(
            received._item(
                key=f"tag:{int(grant.get('tag_id') or 0)}:{digest}",
                source="tag",
                name=path.rsplit("/", 1)[-1],
                sender=sender,
                size=0,
                when="",
                detail=str(grant.get("tag_name") or ""),
                href="/files/" + "/".join(quote(part) for part in browse.split("/") if part),
            )
        )
    return items


class MineSizesHandler(_ShareHandler):
    """How much each of your shares holds (folders are measured, so it is read off the IO loop)."""

    async def get(self) -> None:
        owner = self.username

        def work() -> dict[str, Any]:
            from aird.next.share.sizes import share_sizes

            conn = _connect()
            try:
                return share_sizes(conn, owner)
            finally:
                conn.close()

        self.send_json(await asyncio.to_thread(work))


class MineFilesHandler(_ShareHandler):
    """Files you sent that sit in your space: chat attachments, or (?from=mail) attachments you emailed."""

    async def get(self) -> None:
        owner = self.username
        from_mail = self.get_query_argument("from", "") == "mail"

        def work() -> list[dict[str, Any]]:
            conn = _connect()
            try:
                if from_mail:
                    return received.sent_mail_items(conn, owner)
                return received.sent_chat_items(conn, owner) if self.chat_on() else []
            finally:
                conn.close()

        try:
            items = await asyncio.to_thread(work)
        except Exception:
            if not from_mail:
                raise
            logger.debug("mine: mail files unavailable", exc_info=True)
            raise ApiError(502, "mail_unavailable") from None
        items.sort(key=lambda item: item["when"], reverse=True)
        self.send_json({"items": items[: received.CAP], "truncated": len(items) > received.CAP})


class MineFileDeleteHandler(_ShareHandler):
    """Delete a file you sent in a chat from your space (``{key: "sent-chat:<message>:<index>"}``).

    A message that carried only that file is deleted for everyone in the chat, as deleting it there
    does; one with several files loses just that file. The space is given back to your usage.
    """

    def post(self) -> None:
        from aird.plugins.chat import db as chat_db
        from aird.plugins.chat.files import attachment_entries
        from aird.plugins.chat.notify import dispatch_message_deleted, dispatch_message_edited

        key = self.json_body().get("key")
        parts = key.split(":") if isinstance(key, str) else []
        if len(parts) != 3 or parts[0] != "sent-chat" or not parts[1] or not parts[2].isdigit():
            raise ApiError(400, "bad_request", "key")
        if not self.chat_on():
            raise ApiError(403, "forbidden", "chat")
        owner, message_id, index = self.username, parts[1], int(parts[2])
        message = chat_db.get_message(owner, message_id)
        if message is None or str(message.get("sender_username") or "") != owner:
            raise ApiError(404, "not_found")
        conversation_id = str(message["conversation_id"])
        if not chat_db.user_in_conversation(owner, conversation_id):
            raise ApiError(403, "forbidden")
        atts = attachment_entries(message.get("metadata") or {})
        if index >= len(atts):
            raise ApiError(404, "not_found")
        att = atts[index]
        rel = str(att.get("owner_rel") or "").replace("\\", "/").lstrip("/")
        if str(att.get("owner_username") or owner) != owner or not rel.startswith(".aird-chats/"):
            raise ApiError(400, "bad_request", "not_in_your_space")
        freed = int(att.get("size_bytes") or 0)
        if len(atts) == 1:
            if chat_db.delete_message(actor=owner, conversation_id=conversation_id, message_id=message_id) is None:
                raise ApiError(404, "not_found")
            dispatch_message_deleted(owner, conversation_id, message_id)
            outcome = "message"
        else:
            updated = chat_db.remove_attachment(actor=owner, conversation_id=conversation_id, message_id=message_id, index=index)
            if updated is None:
                raise ApiError(404, "not_found")
            dispatch_message_edited(owner, updated)
            outcome = "file"
        if freed > 0:
            from aird.db.quota import update_user_used_bytes

            update_user_used_bytes(self.db_conn, owner, -freed)
        self.send_json({"key": key, "deleted": outcome, "freedBytes": freed})


class ReceivedHandler(_ShareHandler):
    async def get(self) -> None:
        owner = self.username
        if self.get_query_argument("from", "") == "mail":
            await self._mail(owner)
            return
        conn = self.db_conn
        items: list[dict[str, Any]] = []
        if self.chat_on():
            items.extend(received.chat_items(conn, owner))
        items.extend(received.share_items(conn, owner))
        items.extend(tag_items(conn, owner))
        items, truncated = received.newest_first(items)
        received.attach_tags(conn, owner, items)
        try:
            mail = received.mail_state(conn, owner)
        except Exception:
            mail = "off"
        self.send_json({"items": items, "truncated": truncated, "mail": mail})

    async def _mail(self, owner: str) -> None:
        def work() -> list[dict[str, Any]]:
            conn = _connect()
            try:
                items = received.mail_items(conn, owner)
                items, _cut = received.newest_first(items)
                received.attach_tags(conn, owner, items)
                return items
            finally:
                conn.close()

        try:
            items = await asyncio.get_running_loop().run_in_executor(None, work)
        except Exception:
            logger.warning("received: mail attachments could not be read", exc_info=True)
            raise ApiError(503, "unavailable", "mail") from None
        self.send_json({"items": items, "mail": "ok"})


class ReceivedTagsHandler(_ShareHandler):
    def put(self) -> None:
        body = self.json_body()
        key = body.get("key")
        ids = body.get("tagIds")
        if not isinstance(key, str) or not isinstance(ids, list) or len(ids) > TAGS_MAX:
            raise ApiError(400, "bad_request", "key_and_tag_ids")
        if not all(isinstance(one, int) and not isinstance(one, bool) for one in ids):
            raise ApiError(400, "bad_request", "tag_ids")
        try:
            saved = received.set_item_tags(self.db_conn, self.username, key, ids)
        except received.TagError as bad:
            raise ApiError(400, "bad_request", str(bad)) from None
        self.send_json({"key": key, "tagIds": saved})


class ReceivedHideHandler(_ShareHandler):
    def post(self) -> None:
        key = self.json_body().get("key")
        parts = key.split(":") if isinstance(key, str) else []
        if len(parts) != 3 or parts[0] != "chat" or not parts[1]:
            raise ApiError(400, "bad_request", "chat_key")
        if not self.chat_on():
            raise ApiError(403, "forbidden", "chat")
        if not received.hide_chat_item(self.username, parts[1]):
            raise ApiError(404, "not_found")
        self.send_json({"key": key, "hidden": True})


class P2PAccessHandler(NextJsonHandler):
    """What the old /p2p page checked before showing itself: the flag and the access policy."""

    def get(self) -> None:
        from aird.next.share.p2p import room_file_size

        if not _old_flag(P2P):
            raise ApiError(404, "disabled")
        room = self.get_query_argument("room", "") or None
        if room is not None and len(room) > 200:
            raise ApiError(400, "bad_request", "room")
        decision = self.check_access("p2p.transfer", resource_path=room, resource_size=room_file_size(room))
        if decision is not None and decision.is_deny:
            raise ApiError(403, "forbidden", str(decision.reason or ""))
        self.send_json({"ok": True})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/share/mine/sizes", MineSizesHandler),
        (r"/api/share/mine/files", MineFilesHandler),
        (r"/api/share/mine/files/delete", MineFileDeleteHandler),
        (r"/api/share/received", ReceivedHandler),
        (r"/api/share/received/tags", ReceivedTagsHandler),
        (r"/api/share/received/hide", ReceivedHideHandler),
        (r"/api/share/p2p/access", P2PAccessHandler),
    ]
