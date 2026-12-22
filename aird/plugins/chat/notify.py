"""Push chat notifications after messages are persisted."""

from __future__ import annotations

import logging

from aird.notifications.engine import deliver
from aird.plugins.chat import db as chat_db
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat import mentions as chat_mentions
from aird.plugins.chat.e2e import is_e2e_meta
from aird.plugins.chat.files import attachment_entries
from aird.plugins.chat.service import get_chat_hub, message_preview

logger = logging.getLogger(__name__)


def _note_mentions(msg: dict, sender: str, usernames: list[str], named, muted: set[str], sealed: dict | None = None) -> None:
    """Keep the message's @mentions in Notifications (the chat push itself is sent as before)."""
    try:
        chat_mentions.notify(
            msg, sender=sender, usernames=usernames, named=named, preview=message_preview(msg), push=False, muted=muted, sealed=sealed
        )
    except Exception:
        logger.debug("mention note failed", exc_info=True)


def _sender_name(msg: dict, username: str) -> str:
    return str(msg.get("sender_display_name") or "") or username or "someone"


def dispatch_message(msg: dict, *, sender_id: int, sender_username: str, push: dict | None = None) -> None:
    """Send *msg* to its chat: live frames, deliveries, pushes and mention notes.

    *push* is the device's sealed push (format §8) for an end-to-end chat: the
    push and the mention notes then carry it with general words
    ("New message from Asha"), and never the chat's name.
    """
    conv_id = msg["conversation_id"]
    members = [
        member
        for member in chat_db.members_of(sender_username, conv_id)
        if int(member.get("accepted", 1)) or member.get("username") == sender_username
    ]
    user_ids = [m["user_id"] for m in members]
    get_chat_hub().broadcast_user_ids(
        user_ids,
        {"type": "chat_message", "message": msg},
    )
    named = chat_mentions.stored(msg)
    mentions = set(named.people)
    # Named on their own or through @@group: told even in a muted chat. @everyone alone: not pushed there.
    direct = set(named.direct)
    meta = msg.get("metadata") or {}
    sealed = meta.get("e2e") if is_e2e_meta(meta) else None
    # End to end (version 2): general words, and the device's sealed text beside them.
    v2 = chat_e2ee.is_v2(sealed) or (chat_e2ee.on() and push is not None)
    attachment_count = len(attachment_entries(meta))
    noted: list[str] = []
    muted_here: set[str] = set()
    for m in members:
        if sender_id is not None and m["user_id"] == sender_id:
            continue
        if int(m.get("accepted", 1)):
            dispatch_delivery(sender_username, conv_id, msg["id"], m["username"])
        if m["username"] in mentions and int(m.get("accepted", 1)):
            noted.append(m["username"])
        muted = chat_db.is_muted(m["username"], conv_id)
        if muted:
            muted_here.add(m["username"])
        if muted and m["username"] not in direct:
            continue
        try:
            total = chat_db.unread_total(m["username"])
        except Exception:
            total = 0
        preview = message_preview(msg)
        if v2:
            preview = chat_e2ee.fallback_body(_sender_name(msg, sender_username))
        elif not sealed:
            # Push text shows titles, not signs ("check Groceries"), for this person.
            preview = chat_mentions.titled(m["username"], preview)
        notify = {
            "type": "chat_notify",
            "conversation_id": conv_id,
            "message_id": msg["id"],
            "sender": msg.get("sender_username"),
            "msg_type": msg.get("msg_type"),
            "preview": preview,
            "unread_total": total,
            "mention": m["username"] in mentions,
        }
        # Socket only. Lets a client that holds the chat key show real text.
        if sealed:
            notify["e2e"] = sealed
        if push is not None:
            notify["push"] = push
        if attachment_count:
            notify["attachments"] = attachment_count
        push_payload = {
            "title": msg.get("sender_username") or "Aird",
            "body": preview,
            "sender": msg.get("sender_username"),
            "preview": preview,
            "conversation_id": conv_id,
            "message_id": msg["id"],
            "url": f"/chat?c={conv_id}",
            "tag": f"aird-msg-{msg['id']}",
            "unread_total": total,
            "kind": "message",
        }
        if v2:
            push_payload["title"] = chat_e2ee.FALLBACK_TITLE
            if push is not None:
                # The service worker opens it on the device (docs/build-notes/e2ee-built-G.md).
                push_payload["e2e"] = push
        deliver(
            username=m["username"],
            user_id=m["user_id"],
            kind="message",
            socket_payload=notify,
            push_payload=push_payload,
            expire_s=86400,
            push_ttl=86400,
        )
    if noted:
        _note_mentions(msg, sender_username, noted, named, muted_here, sealed=push if v2 else None)


def dispatch_mentions_edited(sender: str, before: dict | None, after: dict | None, push: dict | None = None) -> None:
    """An edit: people newly mentioned are told (with a push); names removed within a minute are taken back."""
    if not after:
        return
    try:
        conv_id = str(after.get("conversation_id") or "")
        muted = {
            str(m.get("username") or "")
            for m in chat_db.members_of(sender, conv_id)
            if m.get("username") and m.get("username") != sender and chat_db.is_muted(str(m["username"]), conv_id)
        }
        chat_mentions.on_edit(before, after, sender=sender, muted=muted, preview=message_preview(after), sealed=push)
    except Exception:
        logger.debug("edited mentions failed", exc_info=True)


def dispatch_message_deleted(username: str, conversation_id: str, message_id: str) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {
            "type": "chat_message_deleted",
            "conversation_id": conversation_id,
            "message_id": message_id,
        },
    )
    # Pins for the deleted message are removed in DB; refresh pin bars live.
    try:
        pins = chat_db.list_pins(username, conversation_id)
    except Exception:
        pins = []
    dispatch_pin(username, conversation_id, pins, pinned=False)


def dispatch_message_edited(username: str, msg: dict) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, msg["conversation_id"]),
        {"type": "chat_message_edited", "message": msg},
    )


def dispatch_reaction(username: str, conversation_id: str, message_id: str, reactions: list) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {
            "type": "chat_reaction",
            "conversation_id": conversation_id,
            "message_id": message_id,
            "reactions": reactions,
        },
    )


def dispatch_delivery(
    sender_username: str,
    conversation_id: str,
    message_id: str,
    recipient_username: str,
) -> None:
    members = chat_db.members_of(sender_username, conversation_id)
    sender = next((m for m in members if m["username"] == sender_username), None)
    if sender is None or sender.get("user_id") is None:
        return
    get_chat_hub().broadcast_user_ids(
        [int(sender["user_id"])],
        {
            "type": "chat_delivered",
            "conversation_id": conversation_id,
            "message_id": message_id,
            "username": recipient_username,
        },
    )


def dispatch_receipt(
    username: str,
    conversation_id: str,
    message_id: str,
    actor_id: int,
    *,
    decrypted: bool = False,
    read_at: str = "",
) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {
            "type": "chat_receipt",
            "conversation_id": conversation_id,
            "username": username,
            "last_read_id": message_id,
            "last_read_at": read_at,
            "decrypted": decrypted,
        },
        exclude_user_id=actor_id,
    )


def dispatch_pin(username: str, conversation_id: str, pins: list, *, pinned: bool) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {
            "type": "chat_pin" if pinned else "chat_unpin",
            "conversation_id": conversation_id,
            "pins": pins,
        },
    )


def dispatch_presence(username: str, user_id: int, online: bool) -> None:
    peers = chat_db.peer_user_ids_for_presence(username)
    get_chat_hub().broadcast_user_ids(
        peers,
        {"type": "chat_presence", "user_id": user_id, "username": username, "online": online},
    )


def dispatch_avatar(username: str, user_id: int | None, version: str) -> None:
    """Their picture changed: the people they chat with, and their own devices, load the new one.

    *version* is the picture's ETag, so it can go in the address, and a client
    that already has this picture knows it.
    """
    ids = set(chat_db.peer_user_ids_for_presence(username))
    if user_id is not None:
        ids.add(int(user_id))
    get_chat_hub().broadcast_user_ids(
        sorted(ids),
        {"type": "chat_avatar", "username": username, "v": version},
    )


def dispatch_typing(username: str, conversation_id: str, actor_id: int) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {"type": "chat_typing", "conversation_id": conversation_id, "username": username},
        exclude_user_id=actor_id,
    )


def dispatch_e2e_need_key(username: str, conversation_id: str, actor_id: int) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {
            "type": "chat_e2e_need_key",
            "conversation_id": conversation_id,
            "username": username,
        },
        exclude_user_id=actor_id,
    )


def dispatch_chat_request(
    user_ids: list[int], conversation_id: str, *, actor: str = ""
) -> None:
    payload = {"type": "chat_request", "conversation_id": conversation_id}
    if actor:
        payload["from"] = actor
    get_chat_hub().broadcast_user_ids(user_ids, payload)


def announce_chat_request(
    actor: str, conversation_id: str, *, targets: list[str] | None = None
) -> None:
    """Tell every member a chat invite changed, and push people who still have to accept."""
    conv = chat_db.get_conversation(actor, conversation_id)
    if not conv:
        return
    members = list(conv.get("members") or [])
    pending = [m for m in members if not int(m.get("accepted", 1))]
    if targets is not None:
        wanted = {str(name) for name in targets if name and str(name) != actor}
        pending = [m for m in pending if str(m.get("username") or "") in wanted]
    if not pending:
        return
    user_ids = [int(m["user_id"]) for m in members if m.get("user_id") is not None]
    kind = conv.get("kind") or "dm"
    title = chat_e2ee.plain_title((conv.get("title") or "").strip(), chat_e2ee.SEALED_TITLE_WORDS) or "a group"
    preview = f"{actor} wants to chat." if kind == "dm" else f"{actor} added you to {title}."
    get_chat_hub().broadcast_user_ids(
        user_ids,
        {
            "type": "chat_request",
            "conversation_id": conversation_id,
            "from": actor,
            "preview": preview,
        },
    )
    from aird.notifications.engine import deliver

    for member in pending:
        username = str(member.get("username") or "")
        uid = member.get("user_id")
        if not username or username == actor or uid is None:
            continue
        try:
            deliver(
                username=username,
                user_id=int(uid),
                kind="chat_request",
                socket_payload=None,
                push_payload={
                    "title": actor or "Aird",
                    "body": preview,
                    "sender": actor,
                    "preview": preview,
                    "conversation_id": conversation_id,
                    "url": f"/chat?c={conversation_id}",
                    "tag": f"aird-chat-request-{conversation_id}",
                    "kind": "chat_request",
                },
            )
        except Exception:
            logger.debug("chat request push failed", exc_info=True)


#: An unanswered Secure Chat invite is swept after 15 minutes; its push goes with it.
_ENHANCED_INVITE_TTL_S = 15 * 60


def announce_enhanced_invite(
    actor: str, peer: str, peer_id: int, room_id: str, epk, *, push: bool = False
) -> None:
    """Tell *peer*'s live chat sockets, and with *push*, their phone.

    Enhanced Secure Chat is one browser tab to one browser tab, and the chat
    itself never reaches other devices. The push only says who is asking, so
    an invite made while the person is away still finds them; the tab that
    opens the link asks the server for its waiting invites.
    """
    if not peer or peer == actor or not room_id or peer_id is None:
        return
    preview = f"{actor} wants to start an Enhanced Secure Chat."
    try:
        get_chat_hub().send_to_user(
            int(peer_id),
            {
                "type": "enhanced_request",
                "room_id": room_id,
                "from": actor,
                "epk": epk,
                "preview": preview,
            },
        )
    except Exception:
        logger.debug("enhanced invite notify failed", exc_info=True)
    if not push:
        return
    try:
        deliver(
            username=peer,
            user_id=int(peer_id),
            kind="enhanced_request",
            socket_payload=None,
            push_payload={
                "title": actor or "Aird",
                "body": preview,
                "sender": actor,
                "preview": preview,
                "url": f"/chat?secure={room_id}",
                "tag": f"aird-secure-{room_id}",
                "kind": "enhanced_request",
            },
            expire_s=_ENHANCED_INVITE_TTL_S,
            push_ttl=_ENHANCED_INVITE_TTL_S,
        )
    except Exception:
        logger.debug("enhanced invite push failed", exc_info=True)


def dispatch_e2e_key_ready(username: str, conversation_id: str) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {"type": "chat_e2e_key_ready", "conversation_id": conversation_id},
    )


def dispatch_group_profile(username: str, conversation_id: str, conv: dict) -> None:
    get_chat_hub().broadcast_user_ids(
        chat_db.member_user_ids(username, conversation_id),
        {
            "type": "chat_group",
            "conversation_id": conversation_id,
            "title": conv.get("title") or "",
            "avatar_url": conv.get("avatar_url") or "",
        },
    )
