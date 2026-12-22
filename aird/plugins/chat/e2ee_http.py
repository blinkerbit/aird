"""Chat's end-to-end routes (docs/build-notes/e2ee-built-D.md); all answer ``404 disabled`` while the ``e2ee`` flag is off.

``POST /api/chat/e2ee/sync``
    Brings the spaces of the caller's conversations up to date (and remembers
    the caller as a member, so the keys module can find each conversation's
    members). A browser calls it once when it starts using its keys. Answers
    ``{"count": n, "e2e": [<conversation ids that are end-to-end>]}``.

``POST /api/chat/e2ee/conversations/<cid>/cleanup``  (device-signed, docs/e2ee-format.md §3.0)
    For an end-to-end conversation, after the device moved it (its migration):
    deletes every member's stored conversation key file (``e2e-conv.json``)
    and the old key wraps in every mailbox. With ``{"identity": true}`` it also
    drops the private key kept in the caller's old chat key backup
    (``e2e-identity.json``): the recovery kit replaces it. Answers
    ``{"ok": true, "keys": <files removed>, "identity": bool}``; ``409 not_e2e``
    while the conversation is still plain (its old key is still needed).

``GET /api/chat/e2ee/conversations/<cid>/plain?before=<id>&mine=1|0&limit=<n>``  (an active device)
    For an end-to-end conversation: the caller's stored messages that still
    have something readable on the server (sent before it became end-to-end)
    and that the caller may seal (their own, and those of senders no longer
    members), newest first, at most ``limit`` (20) a page:
    ``{"messages": [... each with "readable": [parts]], "next": <before for
    the next page> or null}`` (:func:`aird.plugins.chat.e2ee_seal.readable_page`).
    ``mine=1`` lists only the caller's own, ``mine=0`` only the former members'.

``POST /api/chat/e2ee/conversations/<cid>/seal``  (device-signed)
    Swaps up to 20 readable messages for their sealed forms
    (:func:`aird.plugins.chat.e2ee_seal.seal`). Body ``{"messages": [{"id",
    "e2e": <version 2 meta for the current epoch>, "reactions": {username:
    sealed}, "objects": [{"path": ".aird-chats/c/<cid>/…/<id>.e2e", "of":
    <index of the plain file>}], "missing": [<index of a plain file gone from
    disk>]}]}``. Answers ``{"ok": true, "sealed": [ids], "refused": {id:
    code}}`` with codes ``not_found``, ``not_readable`` (nothing readable
    left: someone sealed it first), ``not_sender`` (a current member's
    message: only its sender seals it), ``bad_e2e``, ``bad_epoch`` (not the
    current epoch), ``bad_objects``, ``bad_reactions``. ``409 not_e2e`` while
    the chat is plain, ``409 rotate_needed`` while a removed member still
    holds the current epoch, ``403 not_member``, ``400 malformed``.

``POST /api/chat/e2ee/identity``  (device-signed)
    Drops the private key kept in the caller's old chat key backup once they
    turned encryption on (their recovery kit replaces it). Answers
    ``{"ok": true, "identity": bool}`` (false when there was none);
    ``409 not_on`` while the caller's encryption is off.
"""

from __future__ import annotations

import logging
import os
from typing import Any

from aird.next.core.http import ApiError
from aird.next.keys.http import KeysHandler
from aird.plugins.chat import db as chat_db
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat import e2ee_seal

logger = logging.getLogger(__name__)


def _chat_allowed(handler: Any, username: str) -> None:
    from aird.plugins.access import PLUGIN_CHAT, user_may_use_plugin
    from aird.plugins.chat import is_chat_enabled

    if not is_chat_enabled():
        raise ApiError(403, "forbidden", "chat_disabled")
    if not user_may_use_plugin(PLUGIN_CHAT, username, handler.db_conn):
        raise ApiError(403, "forbidden", "plugin_not_allowed")


def drop_private_identity(username: str) -> bool:
    """Remove the private key from *username*'s old chat key backup. True if one was there."""
    from aird.plugins.chat.e2e import load_identity_backup, save_identity_backup

    backup = load_identity_backup(username)
    if not backup or not backup.get("privateJwk"):
        return False
    backup = {key: value for key, value in backup.items() if key != "privateJwk"}
    save_identity_backup(username, backup)
    return True


def remove_conv_key_files(usernames: list[str], conversation_id: str) -> int:
    """Delete stored conversation key files; returns how many there were."""
    from aird.plugins.chat.e2e import conv_key_path

    removed = 0
    for name in dict.fromkeys(usernames):
        if not name:
            continue
        try:
            os.remove(conv_key_path(name, conversation_id))
            removed += 1
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            logger.debug("chat e2ee: removing the key file of %s failed", name, exc_info=True)
    return removed


class ChatE2EESyncHandler(KeysHandler):
    """``POST /api/chat/e2ee/sync``: anchor the caller in their conversations (device-signed like every keys write)."""

    def post(self) -> None:
        username = self.username
        _chat_allowed(self, username)
        ids = [str(c.get("id") or "") for c in chat_db.list_conversations(self.db_conn, username)]
        count = chat_e2ee.sync_person(self.kdb, username, ids)
        e2e = sorted(chat_e2ee.e2e_ids(self.kdb, ids))
        self.write({"count": count, "e2e": e2e})


class ChatE2EECleanupHandler(KeysHandler):
    """``POST /api/chat/e2ee/conversations/<cid>/cleanup`` (see the module docstring)."""

    def post(self, conversation_id: str) -> None:
        username = self.username
        _chat_allowed(self, username)
        self.active_device()
        conv = chat_db.get_conversation(username, conversation_id)
        if conv is None:
            raise ApiError(404, "not_found", "conversation")
        names = [str(m.get("username") or "") for m in conv.get("members") or []]
        if username not in names:
            raise ApiError(403, "forbidden", "not_member")
        if not chat_e2ee.strict_e2e(self.kdb, conversation_id):
            raise ApiError(409, "not_e2e")
        body = self.json_body() if self.request.body else {}
        removed = remove_conv_key_files(names, conversation_id)
        try:
            chat_db.delete_e2e_wraps(actor=username, conversation_id=conversation_id)
        except ValueError:
            raise ApiError(404, "not_found", "conversation") from None
        identity = bool(body.get("identity")) and drop_private_identity(username)
        self.write({"ok": True, "keys": removed, "identity": identity})


class ChatE2EEIdentityHandler(KeysHandler):
    """``POST /api/chat/e2ee/identity`` (see the module docstring)."""

    def post(self) -> None:
        from aird.next import keys

        username = self.username
        _chat_allowed(self, username)
        self.active_device()
        if not keys.is_on(self.kdb, username):
            raise ApiError(409, "not_on")
        self.write({"ok": True, "identity": drop_private_identity(username)})


def _accepted_member(username: str, conversation_id: str) -> list[str]:
    """The conversation's members, when *username* is one who accepted it; else 404 / 403."""
    conv = chat_db.get_conversation(username, conversation_id)
    if conv is None:
        raise ApiError(404, "not_found", "conversation")
    members = conv.get("members") or []
    me = next((m for m in members if m.get("username") == username), None)
    if me is None or not int(me.get("accepted", 1)):
        raise ApiError(403, "forbidden", "not_member")
    return [str(m.get("username") or "") for m in members if m.get("username")]


class ChatE2EEPlainHandler(KeysHandler):
    """``GET /api/chat/e2ee/conversations/<cid>/plain`` (see the module docstring)."""

    def get(self, conversation_id: str) -> None:
        username = self.username
        _chat_allowed(self, username)
        self.active_device()
        names = _accepted_member(username, conversation_id)
        if not chat_e2ee.strict_e2e(self.kdb, conversation_id):
            raise ApiError(409, "not_e2e")
        mine_arg = self.get_argument("mine", "")
        mine = True if mine_arg == "1" else False if mine_arg == "0" else None
        try:
            limit = int(self.get_argument("limit", "") or e2ee_seal.PAGE)
        except ValueError:
            limit = e2ee_seal.PAGE
        before = (self.get_argument("before", "") or "").strip() or None
        # Only what the caller may seal: their own messages, and those of senders no longer in the chat.
        may = e2ee_seal.sealable_by(self.kdb, username, names)
        self.write(e2ee_seal.readable_page(username, conversation_id, before=before, mine=mine, limit=limit, may=may))


class ChatE2EESealHandler(KeysHandler):
    """``POST /api/chat/e2ee/conversations/<cid>/seal`` (see the module docstring)."""

    max_body_bytes = 512 * 1024

    def post(self, conversation_id: str) -> None:
        from aird.next import keys

        username = self.username
        _chat_allowed(self, username)
        self.active_device()
        names = _accepted_member(username, conversation_id)
        if not chat_e2ee.strict_e2e(self.kdb, conversation_id):
            raise ApiError(409, "not_e2e")
        state = keys.space_state(self.kdb, chat_e2ee.space_of(conversation_id))
        if not state.e2e or state.epoch < 1:
            raise ApiError(409, "not_e2e")
        if state.rotate_needed:
            # Someone removed still holds the current epoch: old messages wait for the next one.
            raise ApiError(409, "rotate_needed")
        items = self.json_body().get("messages")
        if not isinstance(items, list) or not 1 <= len(items) <= e2ee_seal.MAX_BATCH or not all(isinstance(i, dict) for i in items):
            raise ApiError(400, "malformed", "messages")

        def quota(name: str, delta: int) -> None:
            svc = self.get_service("quota_service")
            if svc and delta:
                try:
                    svc.update_used_bytes(self.db_conn, name, delta)
                except Exception:  # noqa: BLE001
                    logger.warning("chat e2ee: quota change for %s failed", name, exc_info=True)

        result = e2ee_seal.seal(self.kdb, sealer=username, conversation_id=conversation_id, members=names,
                                items=items, epoch=state.epoch, quota=quota)
        self.write({"ok": True, **result})


def routes() -> list[tuple[str, Any]]:
    return [
        (r"/api/chat/e2ee/sync", ChatE2EESyncHandler),
        (r"/api/chat/e2ee/identity", ChatE2EEIdentityHandler),
        (r"/api/chat/e2ee/conversations/([^/]+)/cleanup", ChatE2EECleanupHandler),
        (r"/api/chat/e2ee/conversations/([^/]+)/plain", ChatE2EEPlainHandler),
        (r"/api/chat/e2ee/conversations/([^/]+)/seal", ChatE2EESealHandler),
    ]
