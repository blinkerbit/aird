"""JSON for the new /share and /p2p screens.

``GET  /api/share/received``         files others sent you (chat, shares, tags)
``GET  /api/share/received?from=mail`` the ones from email (reads Stalwart; slower)
``PUT  /api/share/received/tags``    {key, tagIds}: your tags on one of them
``POST /api/share/received/hide``    {key}: take a chat file off your list
``GET  /api/share/p2p/access``       ?room=: may you use P2P here (the old page's check)

Shares themselves keep their endpoints (``/share/create``, ``/share/update``,
``/share/revoke``, ``/share/list``, ``/api/share/details_by_id``); the Android
app and aird-cli use them too. All of these answer ``404 disabled`` while
``next_shell`` is off, and the Received ones while file sharing (``file_share``)
is off.
"""

from __future__ import annotations

import asyncio
import logging
import sqlite3
from typing import Any

from aird.next import flags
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
    flag = flags.NEXT_SHELL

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

    flag = flags.NEXT_SHELL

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
        (r"/api/share/received", ReceivedHandler),
        (r"/api/share/received/tags", ReceivedTagsHandler),
        (r"/api/share/received/hide", ReceivedHideHandler),
        (r"/api/share/p2p/access", P2PAccessHandler),
    ]
