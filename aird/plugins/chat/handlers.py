"""HTTP handlers for mailbox chat."""

from __future__ import annotations

import asyncio
import json
import logging
import mimetypes
import os
import re
import secrets
import tempfile
from datetime import datetime, timedelta, timezone

import aiofiles
import tornado.web

from aird.constants import CHAT_STORE_FOLDER, CHUNK_SIZE
from aird.constants.input_limits import CHAT_MAX_ATTACHMENTS
from aird.core.image_preview import inline_preview_payload
from aird.core.security import is_within_root
from aird.core.zip_download import ZipDownloadError, build_zip_file, collect_zip_entries
from aird.handlers.base_handler import (
    BaseHandler,
    XSRFTokenMixin,
    get_user_root,
    get_username_string_for_db,
    require_db,
)
from aird.plugins.chat import db as chat_db
from aird.plugins.chat import klipy as klipy_api
from aird.plugins.chat import is_chat_enabled
from aird.plugins.chat.files import (
    attachment_entries,
    attachment_meta,
    attachment_store_root,
    dir_tree_size,
    owner_abs_path,
    pack_attachments,
    resolve_media_kind,
    save_copy_to_data,
    store_upload,
)
from aird.plugins.chat import autotags as chat_autotags
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat.notify import (
    dispatch_message,
    dispatch_mentions_edited,
    dispatch_message_deleted,
    dispatch_message_edited,
    dispatch_pin,
    dispatch_reaction,
    dispatch_receipt,
    announce_chat_request,
    dispatch_chat_request,
    dispatch_e2e_key_ready,
    dispatch_group_profile,
)
from aird.plugins.chat.e2e import (
    adopt_conv_key,
    bind_conv_key,
    mint_conv_key,
    get_identity_keys,
    is_e2e_meta,
    delete_stored_conv_keys,
    apply_identity_backup,
    load_identity_backup,
    metadata_from_e2e_request,
    public_identity_backup,
    put_identity_key,
    recover_conv_key,
)
from aird.plugins.chat.sanitize import sanitize_chat_html
from aird.plugins.chat.service import get_chat_hub
from aird.utils.util import is_feature_enabled

logger = logging.getLogger(__name__)

_TOKEN_ONLY = frozenset({"token_user", "admin_token"})
_ERR_USER_NOT_FOUND = "User not found"
_ERR_NO_ATTACHMENT = "No attachment"
_ERR_MESSAGE_NOT_FOUND = "Message not found"
_CACHE_PRIVATE_60 = "private, max-age=60"
_CACHE_NO_STORE = "no-store, no-cache, must-revalidate"
_ERR_FORBIDDEN = "Forbidden"


def _refuse_plain(handler: BaseHandler, exc: chat_e2ee.PlainRejected) -> None:
    """422: something readable for an end-to-end chat (docs/build-notes/e2ee-built-D.md)."""
    handler.set_status(exc.status)
    handler.write(exc.answer())


def _old_app(handler: BaseHandler) -> bool:
    return chat_e2ee.handler_old_android(handler)


def _reject_user_not_found(handler: BaseHandler, *, status: int = 403) -> None:
    handler.set_status(status)
    handler.write({"error": _ERR_USER_NOT_FOUND})


def _att_at(msg: dict, index: int) -> dict | None:
    atts = attachment_entries(msg.get("metadata") or {})
    if index < 0 or index >= len(atts):
        return None
    return atts[index]


def _e2e_from_body(body: dict) -> dict | None:
    if not body.get("e2e"):
        return None
    return metadata_from_e2e_request(body)


def _require_chat(handler: BaseHandler) -> bool:
    if not is_chat_enabled():
        handler.set_status(403)
        handler.write({"error": "Direct messages are disabled."})
        return False
    username = get_username_string_for_db(handler)
    if not username or username in _TOKEN_ONLY:
        handler.set_status(403)
        handler.write({"error": "Chat requires a logged-in user account."})
        return False
    from aird.plugins.access import PLUGIN_CHAT, user_may_use_plugin

    if not user_may_use_plugin(PLUGIN_CHAT, username, handler.db_conn):
        handler.set_status(403)
        handler.write({"error": "Direct messages are not assigned to this account."})
        return False
    return True


def _username(handler: BaseHandler) -> str:
    return get_username_string_for_db(handler) or ""


def _uid(handler: BaseHandler) -> int | None:
    name = _username(handler)
    if not name:
        return None
    return chat_db.resolve_user_id(handler.db_conn, name)


def _chat_peer_usernames(sender: str, conversation_id: str) -> list[str]:
    members = chat_db.members_of(sender, conversation_id)
    return [
        m["username"]
        for m in members
        if m.get("username") and m["username"] != sender
    ]


def _chat_share_allowed(handler: BaseHandler, rel: str, actor: str, creator: str) -> bool:
    if creator != actor:
        return True
    decision = handler.check_access("share.create", resource_path=rel)
    return decision is None or not decision.is_deny


def _persist_chat_share(
    handler: BaseHandler,
    *,
    rel: str,
    allowed_users: list[str],
    creator: str,
    root_dir: str | None,
) -> tuple[str | None, str | None]:
    from aird.handlers.share_handlers import _create_share_record, _resolve_share_paths

    sid = secrets.token_urlsafe(64)
    final_paths, err = _resolve_share_paths(
        [rel], "static", sid, root_dir=root_dir or get_user_root(handler)
    )
    if err or not final_paths:
        return None, None
    success, _token = _create_share_record(
        handler,
        handler.db_conn,
        sid,
        final_paths,
        allowed_users,
        True,
        "static",
        None,
        None,
        None,
        created_by=creator,
    )
    if not success:
        return None, None
    try:
        handler.get_service("audit_service").log(
            handler.db_conn,
            "share_create",
            username=handler.get_display_username(),
            details=f"share_id={sid} chat_attach",
            ip=handler.request.remote_ip,
        )
    except Exception:
        logger.debug("chat share audit failed", exc_info=True)
    return sid, f"/shared/{sid}"


def _try_create_chat_share(
    handler: BaseHandler,
    *,
    rel_path: str,
    allowed_users: list[str],
    created_by: str | None = None,
    root_dir: str | None = None,
) -> tuple[str | None, str | None]:
    """Static share of a browsable path, restricted to conversation members."""
    rel = (rel_path or "").replace("\\", "/").lstrip("/")
    if not rel or rel.startswith(f"{CHAT_STORE_FOLDER}/") or not allowed_users:
        return None, None
    if not is_feature_enabled("file_share", True):
        return None, None
    actor = get_username_string_for_db(handler)
    creator = created_by or actor
    try:
        if not _chat_share_allowed(handler, rel, actor, creator):
            return None, None
        return _persist_chat_share(
            handler, rel=rel, allowed_users=allowed_users, creator=creator, root_dir=root_dir
        )
    except Exception:
        logger.exception("chat static share failed for %s", rel)
        return None, None


def _ensure_chat_folder_share(
    handler: BaseHandler,
    *,
    actor: str,
    owner: str,
    rel: str,
    conversation_id: str,
    message_id: str,
    index: int,
    att: dict,
) -> str | None:
    share_url = att.get("share_url")
    if isinstance(share_url, str) and share_url.startswith("/shared/"):
        return share_url
    from aird.core.user_storage import user_data_dir_for_username

    share_id, share_url = _try_create_chat_share(
        handler,
        rel_path=rel,
        allowed_users=_chat_peer_usernames(owner, conversation_id),
        created_by=owner,
        root_dir=user_data_dir_for_username(owner),
    )
    if share_id and share_url:
        chat_db.patch_attachment_share(
            actor=actor,
            conversation_id=conversation_id,
            message_id=message_id,
            index=index,
            share_id=share_id,
            share_url=share_url,
        )
        return share_url
    return None


def _exchange_blocked(handler: BaseHandler, name: str, conversation_id: str) -> bool:
    if chat_db.exchange_open(name, conversation_id):
        return False
    handler.set_status(403)
    handler.write({"error": "Chat request not accepted yet"})
    return True


def _mark_members_online(members: list, online: set) -> None:
    for m in members:
        m["online"] = m["user_id"] in online


def _apply_conversation_online(c: dict, online: set) -> None:
    members = c.get("members") or []
    _mark_members_online(members, online)
    if c.get("kind") == "dm":
        me = c.get("_me")
        c["online"] = any(m["online"] for m in members if m.get("username") != me)
        return
    c["online_count"] = sum(1 for m in members if m.get("online"))


def _decorate_online(convs: list[dict]) -> list[dict]:
    online = get_chat_hub().online_user_ids()
    for c in convs:
        _apply_conversation_online(c, online)
    return convs


def _create_conversation_from_body(
    handler: BaseHandler, name: str, uid: int, body: dict
) -> str | None:
    """Create group or DM; write error response and return None on failure."""
    members = body.get("members")
    if members is not None:
        title = str(body.get("title") or "").strip()
        try:
            return chat_db.create_group_conversation(
                handler.db_conn,
                creator_username=name,
                title=title,
                member_usernames=[str(m) for m in members],
            )
        except ValueError as exc:
            handler.set_status(400)
            handler.write({"error": str(exc)})
            return None
    peer_name = str(body.get("username") or "").strip()
    if not peer_name:
        handler.set_status(400)
        handler.write({"error": "username required"})
        return None
    if peer_name in _TOKEN_ONLY:
        handler.set_status(400)
        handler.write({"error": "Invalid recipient"})
        return None
    peer_id = chat_db.resolve_user_id(handler.db_conn, peer_name)
    if peer_id is None:
        _reject_user_not_found(handler, status=404)
        return None
    if peer_id == uid:
        handler.set_status(400)
        handler.write({"error": "Cannot message yourself"})
        return None
    return chat_db.create_dm_conversation(handler.db_conn, uid, peer_id)


def _quota_check(handler: BaseHandler, username: str, extra: int) -> bool:
    if extra <= 0 or not is_feature_enabled("storage_quotas", False):
        return True
    svc = handler.get_service("quota_service")
    if not svc:
        return True
    quota = svc.get_quota(handler.db_conn, username)
    cap = quota.get("quota_bytes")
    if cap is None:
        return True
    if (quota.get("used_bytes") or 0) + extra > cap:
        handler.set_status(413)
        handler.write({"error": "Storage quota exceeded"})
        return False
    return True


def _quota_bump(handler: BaseHandler, username: str, extra: int) -> None:
    """Count a chat attachment against the person who sent it (it is stored in their own space), even in a group."""
    if extra <= 0:
        return
    svc = handler.get_service("quota_service")
    if svc:
        svc.update_used_bytes(handler.db_conn, username, extra)


def _stored_bytes(message: dict) -> dict[str, int]:
    """Bytes a message's chat-stored files hold, by the person whose space they sit in."""
    from aird.plugins.chat.files import attachment_entries

    sender = str(message.get("sender_username") or "")
    out: dict[str, int] = {}
    for att in attachment_entries(message.get("metadata") or {}):
        rel = str(att.get("owner_rel") or "").replace("\\", "/").lstrip("/")
        owner = str(att.get("owner_username") or sender)
        if owner and rel.startswith(".aird-chats/"):
            out[owner] = out.get(owner, 0) + int(att.get("size_bytes") or 0)
    return out


def _give_back(handler: BaseHandler, username: str, nbytes: int) -> None:
    svc = handler.get_service("quota_service")
    if svc and nbytes > 0:
        svc.update_used_bytes(handler.db_conn, username, -nbytes)


def _parse_chat_attach_e2e(handler: BaseHandler) -> tuple[dict | None, str | None]:
    raw_e2e = (handler.get_argument("e2e", "") or "").strip()
    if not raw_e2e:
        return None, None
    try:
        parsed = json.loads(raw_e2e)
        try:
            mentions = json.loads(handler.get_argument("mentions", "") or "[]")
        except json.JSONDecodeError:
            mentions = []
        return metadata_from_e2e_request({"e2e": parsed, "mentions": mentions}), None
    except ValueError as exc:
        return None, str(exc)


def _store_uploaded_chat_attachment(
    handler: BaseHandler,
    *,
    name: str,
    meta: dict,
    conversation_id: str,
    tmps: list[str],
    media_kind: str | None = None,
) -> dict | None:
    original_name = os.path.basename(meta.get("filename") or "file")
    tmp = meta.get("tmp_path")
    if tmp:
        tmps.append(tmp)
    else:
        fd, tmp = tempfile.mkstemp(prefix="aird_chat_")
        os.close(fd)
        tmps.append(tmp)
        with open(tmp, "wb") as out:
            out.write(meta.get("body") or b"")
        meta["body"] = b""
    size = os.path.getsize(tmp)
    if not _quota_check(handler, name, size):
        return None
    owner_rel, size = store_upload(
        sender_username=name,
        conversation_id=conversation_id,
        source_abs=tmp,
        original_name=original_name,
    )
    _quota_bump(handler, name, size)
    return attachment_meta(
        original_name=original_name,
        owner_username=name,
        owner_rel=owner_rel,
        size_bytes=size,
        media_kind=resolve_media_kind(original_name, media_kind),
    )


def _chat_attachment_from_source_path(
    handler: BaseHandler,
    *,
    source_path: str,
    sender_root: str,
    peers: list[str],
    name: str,
) -> tuple[dict | None, tuple[int, str] | None]:
    from aird.core.user_storage import VAULT_REFUSED, is_vault_rel

    if is_vault_rel(source_path):
        return None, (403, VAULT_REFUSED)  # Encrypted storage: the server can't read it to attach
    source_abs = os.path.join(sender_root, source_path.replace("/", os.sep))
    original_name = os.path.basename(source_path.rstrip("/"))
    if (
        not is_within_root(source_abs, sender_root)
        or os.path.islink(source_abs)
        or not (os.path.isfile(source_abs) or os.path.isdir(source_abs))
    ):
        return None, (400, f"Invalid source: {original_name or source_path}")
    is_dir = os.path.isdir(source_abs)
    try:
        size = dir_tree_size(source_abs) if is_dir else os.path.getsize(source_abs)
    except ValueError as exc:
        return None, (413, str(exc))
    share_id, share_url = _try_create_chat_share(
        handler, rel_path=source_path, allowed_users=peers
    )
    return (
        attachment_meta(
            original_name=original_name or os.path.basename(source_path),
            owner_username=name,
            owner_rel=source_path,
            size_bytes=size,
            media_kind="folder" if is_dir else None,
            share_id=share_id,
            share_url=share_url,
        ),
        None,
    )


def _chat_attachment_already_stored(
    *, name: str, source_path: str, media_kind: str | None
) -> tuple[dict | None, tuple[int, str] | None]:
    """A file the sender's browser uploaded in parts into this chat's own folder.

    Files over the one-request limit go up the way Files uploads them, into
    ``.aird-chats/c/{conv}/…`` beside the person's data folder, and are attached
    from there. That folder isn't under the data folder source paths are read
    from, so they are taken as the direct upload they replace: the same
    attachment, no share link, and the quota was counted by the upload.
    """
    original_name = os.path.basename(source_path) or "file"
    try:
        abs_path = owner_abs_path(name, source_path)
    except ValueError:
        return None, (400, f"Invalid source: {original_name}")
    if os.path.islink(abs_path) or not os.path.isfile(abs_path):
        return None, (400, f"Invalid source: {original_name}")
    return (
        attachment_meta(
            original_name=original_name,
            owner_username=name,
            owner_rel=source_path,
            size_bytes=os.path.getsize(abs_path),
            media_kind=resolve_media_kind(original_name, media_kind),
        ),
        None,
    )


def _collect_chat_attachments(
    handler: BaseHandler,
    *,
    name: str,
    conversation_id: str,
    sender_root: str,
    peers: list[str],
    tmps: list[str],
) -> list[dict] | None:
    """Build attachment list from uploads/paths; write error and return None on failure."""
    uploads = list(handler.request.files.get("file") or [])
    paths = [
        p.strip().lstrip("/")
        for p in handler.get_arguments("source_path")
        if p and p.strip()
    ]
    total = len(uploads) + len(paths)
    if total < 1:
        handler.set_status(400)
        handler.write({"error": "file or source_path required"})
        return None
    if total > CHAT_MAX_ATTACHMENTS:
        handler.set_status(400)
        handler.write({"error": f"Up to {CHAT_MAX_ATTACHMENTS} files per message"})
        return None
    requested_kind = (handler.get_argument("media_kind", "") or "").strip().lower() or None
    atts: list[dict] = []
    for meta in uploads:
        att = _store_uploaded_chat_attachment(
            handler,
            name=name,
            meta=meta,
            conversation_id=conversation_id,
            tmps=tmps,
            media_kind=requested_kind,
        )
        if att is None:
            return None
        atts.append(att)
    own_folder = f"{CHAT_STORE_FOLDER}/c/{conversation_id}/"
    for source_path in paths:
        if source_path.startswith(own_folder):
            att, err = _chat_attachment_already_stored(
                name=name,
                source_path=source_path,
                media_kind=requested_kind,
            )
        else:
            att, err = _chat_attachment_from_source_path(
                handler,
                source_path=source_path,
                sender_root=sender_root,
                peers=peers,
                name=name,
            )
        if err is not None:
            status, message = err
            handler.set_status(status)
            handler.write({"error": message})
            return None
        atts.append(att)
    return atts


def _save_copy_attachment(
    handler: BaseHandler,
    *,
    name: str,
    message_id: str,
    msg: dict,
    idx: int,
) -> dict | None:
    """Save attachment copy; return response dict or None after writing an error."""
    att = _att_at(msg, idx)
    if not att:
        handler.set_status(404)
        handler.write({"error": _ERR_NO_ATTACHMENT})
        return None
    if att.get("owner_username") == name:
        return {"saved_rel": att.get("owner_rel"), "already_owner": True}
    try:
        abs_path = owner_abs_path(att["owner_username"], att["owner_rel"])
    except (ValueError, KeyError):
        handler.set_status(400)
        handler.write({"error": "Invalid attachment"})
        return None
    if not os.path.isfile(abs_path) and not os.path.isdir(abs_path):
        handler.set_status(410)
        handler.write({"error": "File unavailable"})
        return None
    try:
        size = dir_tree_size(abs_path) if os.path.isdir(abs_path) else os.path.getsize(abs_path)
    except ValueError as exc:
        handler.set_status(413)
        handler.write({"error": str(exc)})
        return None
    if not _quota_check(handler, name, size):
        return None
    payload = handler.parse_json_body()
    if not isinstance(payload, dict) or "dest_dir" not in payload:
        handler.set_status(400)
        handler.write({"error": "Choose a folder to save into"})
        return None
    try:
        saved_rel, size = save_copy_to_data(
            recipient_username=name,
            source_abs=abs_path,
            original_name=att.get("original_name") or "file",
            dest_dir=payload.get("dest_dir") or "",
        )
    except (OSError, ValueError) as exc:
        handler.set_status(400)
        handler.write({"error": str(exc)})
        return None
    _quota_bump(handler, name, size)
    chat_db.set_saved_rel(name, message_id, saved_rel, index=idx)
    chat_autotags.saved(
        name, str(msg.get("conversation_id") or ""), message_id, saved_rel, str(att.get("original_name") or "")
    )
    return {"saved_rel": saved_rel, "size_bytes": size}


_EDIT_AFTER_SEEN = timedelta(seconds=30)


def _parse_chat_iso(value: str) -> datetime | None:
    text = (value or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _receipt_covers_message(receipt: dict, message: dict) -> bool:
    last_id = str(receipt.get("last_read_id") or "")
    message_id = str(message.get("id") or "")
    by_id = bool(last_id) and last_id == message_id
    meta = message.get("metadata") or {}
    e2e = isinstance(meta, dict) and bool(meta.get("e2e"))
    created = str(message.get("created_at") or "")
    last_at = str(receipt.get("last_read_at") or "")
    by_time = (not e2e) and bool(last_at) and bool(created) and last_at >= created
    if not by_id and not by_time:
        return False
    if e2e and not receipt.get("decrypted"):
        return False
    return True


def _is_plain_text_message(message: dict) -> bool:
    """Edit applies to the sender's own text. Files, folders, and gifs do not."""
    if str(message.get("msg_type") or "") != "text":
        return False
    meta = message.get("metadata") or {}
    if not isinstance(meta, dict):
        return False
    if attachment_entries(meta):
        return False
    kind = str(meta.get("media_kind") or "").strip().lower()
    return kind not in {"file", "folder", "gif"}


def _reject_uneditable_message(
    handler: BaseHandler, actor: str, conversation_id: str, message_id: str
) -> bool:
    """Write 400 when the message exists, is the sender's, and is not plain text."""
    current = chat_db.get_message(actor, message_id)
    if current is None or current.get("conversation_id") != conversation_id:
        return False
    if str(current.get("sender_username") or "") != actor:
        return False
    if _is_plain_text_message(current):
        return False
    handler.set_status(400)
    handler.write({"error": "Message is not editable"})
    return True


def _reject_late_edit(handler: BaseHandler, actor: str, conversation_id: str, message_id: str) -> bool:
    """Write 403 when a covering receipt is older than the edit window."""
    current = chat_db.get_message(actor, message_id)
    if current is None or current.get("conversation_id") != conversation_id:
        return False
    if str(current.get("sender_username") or "") != actor:
        return False
    seen_at = None
    for receipt in chat_db.list_receipts(actor, conversation_id):
        if str(receipt.get("username") or "").lower() == actor.lower():
            continue
        if not _receipt_covers_message(receipt, current):
            continue
        stamp = _parse_chat_iso(str(receipt.get("last_read_at") or ""))
        if stamp is None:
            continue
        if seen_at is None or stamp < seen_at:
            seen_at = stamp
    if seen_at is None:
        return False
    if datetime.now(timezone.utc) - seen_at >= _EDIT_AFTER_SEEN:
        handler.set_status(403)
        handler.write({"error": "Edit window has closed"})
        return True
    return False


def _patch_conversation_message(
    handler: BaseHandler,
    *,
    name: str,
    conversation_id: str,
    message_id: str,
    body: dict,
) -> tuple[dict | None, bool]:
    """Return (message, unchanged). On error, writes response and returns (None, False)."""
    if _reject_uneditable_message(handler, name, conversation_id, message_id):
        return None, False
    if _reject_late_edit(handler, name, conversation_id, message_id):
        return None, False
    try:
        e2e_meta = _e2e_from_body(body)
    except ValueError as exc:
        handler.set_status(400)
        handler.write({"error": str(exc)})
        return None, False
    try:
        if e2e_meta:
            edited = chat_db.edit_message(
                actor=name,
                conversation_id=conversation_id,
                message_id=message_id,
                body="",
                e2e=e2e_meta["e2e"],
                mentions=e2e_meta.get("mentions"),
            )
            return edited, False
        text = sanitize_chat_html(body.get("body") or "")
        if not text:
            handler.set_status(400)
            handler.write({"error": "Empty message"})
            return None, False
        current = chat_db.get_message(name, message_id)
        # Unchanged only when the body is the same, formatting included (bold added is an edit).
        if current is not None and (current.get("body") or "") == text:
            return current, True
        edited = chat_db.edit_message(
            actor=name, conversation_id=conversation_id, message_id=message_id, body=text
        )
        return edited, False
    except chat_e2ee.PlainRejected as exc:
        _refuse_plain(handler, exc)
        return None, False
    except ValueError as exc:
        if not chat_e2ee.on():
            raise
        handler.set_status(400)
        handler.write({"error": str(exc)})
        return None, False


_FORWARD_MAX_TARGETS = 20
_FORWARD_DROP_KEYS = ("saved_rel", "share_id", "share_url")


def _forward_attachments(meta: dict) -> list[dict]:
    """Copy attachment pointers without per-recipient state (saved copy, share)."""
    cleaned = []
    for entry in attachment_entries(meta):
        item = {k: v for k, v in entry.items() if k not in _FORWARD_DROP_KEYS}
        cleaned.append(item)
    return cleaned


def _forward_target_meta(src: dict, conversation_id: str, e2e_payload) -> tuple[dict, bool]:
    """Build the metadata for one target. Returns (meta, encrypted)."""
    forwarded_from = {
        "username": src.get("sender_username"),
        "source_message_id": src["id"],
        "source_conversation_id": conversation_id,
    }
    atts = _forward_attachments(src.get("metadata") or {})
    meta: dict = pack_attachments(atts) if atts else {}
    meta["forwarded_from"] = forwarded_from
    stored = klipy_api.sanitize_stored((src.get("metadata") or {}).get("klipy"))
    if stored:
        meta["klipy"] = stored
    if e2e_payload is not None:
        meta.update(metadata_from_e2e_request({"e2e": e2e_payload}))
        return meta, True
    return meta, False


def _forward_one_target(
    handler: BaseHandler,
    *,
    name: str,
    uid: int,
    conversation_id: str,
    src: dict,
    dest_id: str,
    e2e_payload,
) -> tuple[dict | None, str]:
    if not chat_db.user_in_conversation(name, dest_id):
        return None, "Conversation not found"
    if not chat_db.exchange_open(name, dest_id):
        return None, "Chat request not accepted yet"
    src_encrypted = is_e2e_meta(src.get("metadata")) or bool(src.get("e2e"))
    if src_encrypted and e2e_payload is None:
        return None, "Encrypted messages must be re-encrypted on the client"
    try:
        meta, encrypted = _forward_target_meta(src, conversation_id, e2e_payload)
    except ValueError as exc:
        return None, str(exc)
    try:
        msg = chat_db.insert_message(
            handler.db_conn,
            username=name,
            conversation_id=dest_id,
            msg_type=src.get("msg_type") or "text",
            body="" if encrypted else (src.get("body") or ""),
            metadata=meta,
        )
    except chat_e2ee.PlainRejected:
        return None, "plain_rejected"
    except ValueError as exc:
        if not chat_e2ee.on():
            raise
        return None, str(exc)
    dispatch_message(msg, sender_id=uid, sender_username=name)
    return msg, ""


def _forward_message_to_targets(
    handler: BaseHandler,
    *,
    name: str,
    uid: int,
    conversation_id: str,
    src: dict,
    targets: list,
    e2e_by_target: dict | None = None,
) -> tuple[list[dict], list[dict]]:
    """Forward *src* to each target. Returns (messages, per-target results)."""
    forwarded: list[dict] = []
    results: list[dict] = []
    seen: set[str] = set()
    e2e_by_target = e2e_by_target if isinstance(e2e_by_target, dict) else {}
    for dest in targets:
        dest_id = str(dest or "").strip()
        if not dest_id or dest_id in seen:
            continue
        seen.add(dest_id)
        if len(seen) > _FORWARD_MAX_TARGETS:
            results.append({"conversation_id": dest_id, "ok": False, "error": "Too many targets"})
            continue
        msg, error = _forward_one_target(
            handler,
            name=name,
            uid=uid,
            conversation_id=conversation_id,
            src=src,
            dest_id=dest_id,
            e2e_payload=e2e_by_target.get(dest_id),
        )
        if msg is None:
            results.append({"conversation_id": dest_id, "ok": False, "error": error})
            continue
        forwarded.append(msg)
        results.append({"conversation_id": dest_id, "ok": True, "message_id": msg["id"]})
    return forwarded, results


class ChatPageHandler(BaseHandler):
    """``/chat``: the web app's page.

    Page loads get it from ``BaseHandler.prepare``. The Android app fetches it
    without being one and reads ``window.__AIRD_CHAT_USER__`` from it.
    """

    @tornado.web.authenticated
    def get(self):
        if not _require_chat(self):
            return
        from aird.next import shell

        shell.serve_page(self)


class ChatConversationsHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        name = _username(self)
        convs = chat_db.list_conversations(self.db_conn, name)
        for c in convs:
            c["_me"] = name
        chat_e2ee.mark_conversations(self.db_conn, convs, old_app=_old_app(self))
        self.write({"conversations": _decorate_online(convs)})

    @tornado.web.authenticated
    @require_db
    def post(self):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        uid = _uid(self)
        if uid is None:
            _reject_user_not_found(self)
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        conv_id = _create_conversation_from_body(self, name, uid, body)
        if conv_id is None:
            return
        try:
            announce_chat_request(name, conv_id)
        except Exception:
            logger.debug("chat request announce failed", exc_info=True)
        convos = chat_db.list_conversations(self.db_conn, name)
        match = next((c for c in convos if c["id"] == conv_id), None)
        if match is not None:
            # An existing direct chat may be end to end already (Blinks' replies start here).
            chat_e2ee.mark_conversations(self.db_conn, [match], old_app=_old_app(self))
        self.write({"conversation": match or {"id": conv_id}})


class ChatConversationHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def delete(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        conv = chat_db.get_conversation(name, conversation_id)
        if conv is None:
            self.set_status(404)
            self.write({"error": "Conversation not found"})
            return
        user_ids = [m["user_id"] for m in conv.get("members") or [] if m.get("user_id") is not None]
        names = [m["username"] for m in conv.get("members") or [] if m.get("username")]
        try:
            chat_db.delete_conversation(name, conversation_id, self.db_conn)
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        delete_stored_conv_keys(names, conversation_id)
        try:
            dispatch_chat_request(user_ids, conversation_id, actor=name)
        except Exception:
            logger.debug("chat delete dispatch failed", exc_info=True)
        self.write({"ok": True, "deleted": conversation_id})

    @tornado.web.authenticated
    @require_db
    def patch(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        try:
            conv = chat_db.rename_group(
                actor=name,
                conversation_id=conversation_id,
                title=str(body.get("title") or ""),
            )
        except chat_e2ee.PlainRejected as exc:
            _refuse_plain(self, exc)
            return
        except ValueError as exc:
            self.set_status(404 if str(exc) == "Conversation not found" else 400)
            self.write({"error": str(exc)})
            return
        try:
            dispatch_group_profile(name, conversation_id, conv)
        except Exception:
            logger.debug("chat group rename dispatch failed", exc_info=True)
        if isinstance(conv, dict):
            chat_e2ee.mark_conversations(self.db_conn, [conv], old_app=_old_app(self))
        self.write({"conversation": conv})


class ChatGroupAvatarHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self, conversation_id: str):
        if not _require_chat(self):
            return
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(404)
            self.finish()
            return
        from aird.constants import ROOT_DIR
        from aird.core.avatar import etag_matches, file_etag, group_avatar_file

        sealed = self.get_argument("e2e", "") == "1"
        path = chat_e2ee.photo_file(ROOT_DIR, conversation_id) if sealed else group_avatar_file(ROOT_DIR, conversation_id)
        if path is None:
            self.set_status(404)
            self.finish()
            return
        etag = file_etag(path)
        self.set_header("ETag", etag)
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("Cache-Control", "private, max-age=0, must-revalidate")
        if etag_matches(self.request.headers.get("If-None-Match", ""), etag):
            self.set_status(304)
            self.finish()
            return
        self.set_header("Content-Type", "application/octet-stream" if sealed else "image/jpeg")
        self.write(path.read_bytes())

    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        try:
            chat_db.require_group_editor(name, conversation_id)
        except ValueError as exc:
            self.set_status(404 if str(exc) == "Conversation not found" else 400)
            self.write({"error": str(exc)})
            return
        uploads = self.request.files.get("avatar")
        if not uploads:
            self.set_status(400)
            self.write({"error": "No file uploaded"})
            return
        body = uploads[0].get("body") or b""
        from aird.constants import ROOT_DIR
        from aird.core.avatar import group_avatar_path, save_jpeg

        try:
            dest = group_avatar_path(ROOT_DIR, conversation_id)
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        if chat_e2ee.strict_e2e(self.db_conn, conversation_id):
            # End-to-end groups: the device uploads the photo sealed (docs/build-notes/e2ee-built-D.md).
            try:
                epoch = int(self.get_argument("e2e_epoch", "0") or 0)
            except ValueError:
                epoch = 0
            err = chat_e2ee.save_photo(ROOT_DIR, conversation_id, body, epoch) if epoch else "plain_rejected"
            if err == "plain_rejected":
                _refuse_plain(self, chat_e2ee.PlainRejected(chat_e2ee.space_of(conversation_id), [chat_e2ee.AVATAR_FIELD]))
                return
        else:
            err = save_jpeg(dest, body)
        if err:
            self.set_status(400)
            self.write({"error": err})
            return
        conv = chat_db.get_conversation(name, conversation_id) or {}
        try:
            dispatch_group_profile(name, conversation_id, conv)
        except Exception:
            logger.debug("chat group photo dispatch failed", exc_info=True)
        self.write({"ok": True, "conversation": conv})


class ChatConversationMessagesHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self, conversation_id: str):
        if not _require_chat(self):
            return
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        if not chat_db.exchange_open(name, conversation_id):
            self.write({"messages": [], "pins": [], "receipts": []})
            return
        index = self.get_argument("index", "")
        if index in ("1", "true"):
            ids, complete = chat_db.message_index(
                name,
                conversation_id,
                since_id=self.get_argument("since_id", None) or None,
                until_id=self.get_argument("until_id", None) or None,
                limit=int(self.get_argument("limit", "400")),
            )
            self.write({"ids": ids, "complete": complete})
            return
        old_app = _old_app(self)
        wanted = [part for part in (self.get_argument("ids", "") or "").split(",") if part]
        if wanted:
            self.write({
                "messages": chat_e2ee.mark_messages(
                    chat_db.list_messages_by_ids(name, conversation_id, wanted, central=self.db_conn),
                    old_app=old_app,
                )
            })
            return
        messages = chat_db.list_messages(
            name,
            conversation_id,
            before_id=self.get_argument("before_id", None) or None,
            after_id=self.get_argument("after_id", None) or None,
            limit=int(self.get_argument("limit", "50")),
            central=self.db_conn,
        )
        chat_e2ee.mark_messages(messages, old_app=old_app)
        pins = chat_db.list_pins(name, conversation_id)
        receipts = chat_db.list_receipts(name, conversation_id)
        self.write({"messages": messages, "pins": pins, "receipts": receipts})

    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        uid = _uid(self)
        if uid is None or not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        if _exchange_blocked(self, name, conversation_id):
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        msg_type = str(body.get("type") or "text")
        if msg_type == "gif":
            _send_klipy_message(
                self, name=name, uid=uid, conversation_id=conversation_id, body=body
            )
            return
        if msg_type != "text":
            self.set_status(400)
            self.write({"error": "Use /attach for files"})
            return
        reply_to = str(body.get("reply_to_id") or "") or None
        client_id = body.get("client_id")
        earlier = chat_db.existing_client_message(name, conversation_id, client_id)
        if earlier is not None:
            self.write({"message": earlier})
            return
        try:
            e2e_meta = _e2e_from_body(body)
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        try:
            if e2e_meta:
                msg = chat_db.insert_message(
                    self.db_conn,
                    username=name,
                    conversation_id=conversation_id,
                    msg_type="text",
                    body="",
                    metadata=e2e_meta,
                    reply_to_id=reply_to,
                    client_id=client_id,
                )
            else:
                text = sanitize_chat_html(body.get("body") or "")
                if not text:
                    self.set_status(400)
                    self.write({"error": "Empty message"})
                    return
                msg = chat_db.insert_message(
                    self.db_conn,
                    username=name,
                    conversation_id=conversation_id,
                    msg_type="text",
                    body=text,
                    reply_to_id=reply_to,
                    client_id=client_id,
                )
        except chat_e2ee.PlainRejected as exc:
            _refuse_plain(self, exc)
            return
        except ValueError as exc:
            if not chat_e2ee.on():
                raise
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        dispatch_message(
            msg, sender_id=uid, sender_username=name, push=chat_e2ee.sealed_push(conversation_id, body.get("push"))
        )
        self.write({"message": msg})


class ChatMessageHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def patch(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        if _exchange_blocked(self, name, conversation_id):
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        before = chat_db.get_message(name, message_id)
        msg, unchanged = _patch_conversation_message(
            self,
            name=name,
            conversation_id=conversation_id,
            message_id=message_id,
            body=body,
        )
        if msg is None:
            if self.get_status() == 200:
                self.set_status(404)
                self.write({"error": "Message not found or not editable"})
            return
        if unchanged:
            self.write({"message": msg})
            return
        dispatch_message_edited(name, msg)
        # People newly mentioned are told; a name taken out within a minute takes its notification back.
        dispatch_mentions_edited(name, before, msg, push=chat_e2ee.sealed_push(conversation_id, body.get("push")))
        self.write({"message": msg})

    @tornado.web.authenticated
    @require_db
    def delete(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        # The stored copies are unlinked with the message, so their space goes back to whoever sent them.
        current = chat_db.get_message(name, message_id)
        freed = _stored_bytes(current) if current else {}
        deleted = chat_db.delete_message(
            actor=name, conversation_id=conversation_id, message_id=message_id
        )
        if deleted is None:
            self.set_status(404)
            self.write({"error": "Message not found or not deletable"})
            return
        for owner, nbytes in freed.items():
            _give_back(self, owner, nbytes)
        dispatch_message_deleted(name, conversation_id, message_id)
        self.write({"deleted": True, "message_id": message_id})


def _cleanup_tmp_paths(tmps: list[str]) -> None:
    for tmp in tmps:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _send_klipy_message(
    handler: BaseHandler,
    *,
    name: str,
    uid: int,
    conversation_id: str,
    body: dict,
) -> None:
    reply_to = str(body.get("reply_to_id") or "") or None
    try:
        record = klipy_api.fetch_gif(str(body.get("klipy_id") or ""))
    except klipy_api.KlipyError as exc:
        handler.set_status(exc.status)
        handler.write({"error": str(exc)})
        return
    msg = chat_db.insert_message(
        handler.db_conn,
        username=name,
        conversation_id=conversation_id,
        msg_type="gif",
        body="",
        metadata={"klipy": record},
        reply_to_id=reply_to,
    )
    dispatch_message(msg, sender_id=uid, sender_username=name)
    handler.write({"message": msg})


def _insert_chat_attachment_message(
    handler: BaseHandler,
    *,
    name: str,
    conversation_id: str,
    caption: str,
    reply_to: str | None,
    e2e_meta: dict | None,
    atts: list[dict],
    client_id: str | None = None,
) -> dict:
    packed = pack_attachments(atts)
    if e2e_meta:
        packed.update(e2e_meta)
    kinds = {a.get("media_kind") for a in atts}
    msg_type = "gif" if kinds == {"gif"} else "file"
    return chat_db.insert_message(
        handler.db_conn,
        username=name,
        conversation_id=conversation_id,
        msg_type=msg_type,
        body=caption,
        metadata=packed,
        reply_to_id=reply_to,
        client_id=client_id,
    )


_E2E_OBJECT_NAME = re.compile(r"^[A-Za-z0-9_-]{16,64}\.e2e$")


def _e2e_upload_problems(handler: BaseHandler, *, name: str, conversation_id: str) -> list[str]:
    """For an end-to-end chat: every upload and path must be an encrypted object with a random name.

    Paths may only be this chat's own upload folder (big files sent in parts);
    files from Files would leave a readable copy shared with the chat.
    """
    bad: list[str] = []
    for item in handler.request.files.get("file") or []:
        filename = os.path.basename(str(item.get("filename") or ""))
        if not _E2E_OBJECT_NAME.match(filename):
            bad.append("attachments.name")
        tmp = item.get("tmp_path")
        if tmp:
            if not chat_e2ee.is_object_file(tmp):
                bad.append("attachments")
        else:
            head = bytes(item.get("body") or b"")[: chat_e2ee.HEADER_BYTES]
            if len(head) < chat_e2ee.HEADER_BYTES or not head.startswith(chat_e2ee.MAGIC):
                bad.append("attachments")
    own_folder = f"{CHAT_STORE_FOLDER}/c/{conversation_id}/"
    for raw in handler.get_arguments("source_path"):
        path = (raw or "").strip().lstrip("/")
        if not path:
            continue
        if not path.startswith(own_folder) or not _E2E_OBJECT_NAME.match(os.path.basename(path)):
            bad.append("source_path")
            continue
        try:
            abs_path = owner_abs_path(name, path)
        except ValueError:
            bad.append("source_path")
            continue
        if not chat_e2ee.is_object_file(abs_path):
            bad.append("attachments")
    return list(dict.fromkeys(bad))


@tornado.web.stream_request_body
class ChatAttachHandler(BaseHandler, XSRFTokenMixin):
    def prepare(self):
        super().prepare()
        if getattr(self, "_finished", False):
            return
        fd, path = tempfile.mkstemp(prefix="aird_chat_body_")
        os.close(fd)
        self._body_path = path
        self._body_file = open(path, "wb")

    def on_finish(self):
        self._close_body()
        self._unlink_body()
        super().on_finish()

    def data_received(self, chunk: bytes):
        fh = getattr(self, "_body_file", None)
        if chunk and fh is not None and not fh.closed:
            fh.write(chunk)

    def on_connection_close(self):
        self._close_body()
        self._unlink_body()

    def _close_body(self) -> None:
        fh = getattr(self, "_body_file", None)
        if fh is not None and not fh.closed:
            fh.close()

    def _unlink_body(self) -> None:
        path = getattr(self, "_body_path", "")
        if path:
            try:
                os.unlink(path)
            except OSError:
                pass
            self._body_path = ""

    def _apply_spooled_form(self) -> None:
        from aird.plugins.chat.upload_stream import parse_spooled_form

        self._close_body()
        path = getattr(self, "_body_path", "")
        try:
            if not path:
                return
            fields, files = parse_spooled_form(path, self.request.headers.get("Content-Type", ""))
        finally:
            self._unlink_body()
        for key, values in fields.items():
            self.request.arguments[key] = [value.encode("utf-8") for value in values]
        if files:
            self.request.files["file"] = files

    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        try:
            self._apply_spooled_form()
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        name = _username(self)
        uid = _uid(self)
        tmps = [
            item.get("tmp_path")
            for item in (self.request.files.get("file") or [])
            if isinstance(item, dict) and item.get("tmp_path")
        ]
        try:
            self.check_xsrf_cookie()
            if uid is None or not chat_db.user_in_conversation(name, conversation_id):
                self.set_status(403)
                self.write({"error": _ERR_FORBIDDEN})
                return
            if _exchange_blocked(self, name, conversation_id):
                return
            client_id = self.get_argument("client_id", "") or None
            earlier = chat_db.existing_client_message(name, conversation_id, client_id)
            if earlier is not None:
                # The upload was retried after the first one already went through.
                self.write({"message": earlier})
                return
            caption = sanitize_chat_html(self.get_argument("caption", "") or self.get_argument("body", ""))
            reply_to = str(self.get_argument("reply_to_id", "") or "") or None
            e2e_meta, e2e_err = _parse_chat_attach_e2e(self)
            if e2e_err is not None:
                self.set_status(400)
                self.write({"error": e2e_err})
                return
            if e2e_meta:
                caption = ""
            sealed_chat = chat_e2ee.strict_e2e(self.db_conn, conversation_id)
            if sealed_chat:
                problems = _e2e_upload_problems(self, name=name, conversation_id=conversation_id)
                if problems:
                    _refuse_plain(self, chat_e2ee.PlainRejected(chat_e2ee.space_of(conversation_id), problems))
                    return
            atts = _collect_chat_attachments(
                self,
                name=name,
                conversation_id=conversation_id,
                sender_root=get_user_root(self),
                peers=_chat_peer_usernames(name, conversation_id),
                tmps=tmps,
            )
            if atts is None:
                return
            if sealed_chat:
                # Encrypted objects: what they are is in the sealed message.
                for att in atts:
                    att["e2e"] = 1
                    att["media_kind"] = "file"
            msg = _insert_chat_attachment_message(
                self,
                name=name,
                conversation_id=conversation_id,
                caption=caption,
                reply_to=reply_to,
                e2e_meta=e2e_meta,
                atts=atts,
                client_id=client_id,
            )
        except chat_e2ee.PlainRejected as exc:
            _refuse_plain(self, exc)
            return
        except (OSError, ValueError) as exc:
            logger.exception("chat attach failed")
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        finally:
            _cleanup_tmp_paths([path for path in tmps if path])
        push = None
        raw_push = (self.get_argument("push", "") or "").strip()
        if raw_push:
            try:
                push = chat_e2ee.sealed_push(conversation_id, json.loads(raw_push))
            except ValueError:
                push = None
        dispatch_message(msg, sender_id=uid, sender_username=name, push=push)
        # Files sent from your Files get "Chat attachment" (and "Voice note").
        chat_autotags.sent(name, msg)
        self.write({"message": msg})


async def _stream_file_chunks(handler: BaseHandler, path: str) -> None:
    async with aiofiles.open(path, "rb") as fh:
        while True:
            chunk = await fh.read(CHUNK_SIZE)
            if not chunk:
                break
            handler.write(chunk)
            await handler.flush()


async def _serve_chat_folder_zip(handler: BaseHandler, owner: str, rel: str) -> None:
    try:
        root = attachment_store_root(owner, rel)
        entries = await asyncio.to_thread(collect_zip_entries, root, [rel])
        zip_path = await asyncio.to_thread(build_zip_file, entries)
    except ZipDownloadError as exc:
        handler.set_status(exc.status)
        handler.write({"error": str(exc)})
        return
    except Exception:
        logger.exception("chat folder zip failed")
        handler.set_status(500)
        handler.write({"error": "Failed to zip folder"})
        return
    filename = f"{os.path.basename(rel.rstrip('/')) or 'folder'}.zip"
    try:
        handler.set_header("Content-Type", "application/zip")
        handler.set_header("Cache-Control", _CACHE_PRIVATE_60)
        handler.set_header("Content-Length", str(os.path.getsize(zip_path)))
        handler.set_header("Content-Disposition", f'attachment; filename="{filename}"')
        await _stream_file_chunks(handler, zip_path)
    finally:
        try:
            os.unlink(zip_path)
        except OSError:
            pass


_SAFE_INLINE_MIME = frozenset({"image/jpeg", "image/png", "image/gif", "image/webp"})
_INLINE_IMAGE_EXT = {
    ".gif": "image/gif",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".jpe": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}
_FILE_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'"


def _inline_image_mime(filename: str, abs_path: str, media_kind: str = "") -> str | None:
    kind = (media_kind or "").strip().lower()
    if kind == "gif":
        return "image/gif"
    ext = os.path.splitext(filename or "")[1].lower() or os.path.splitext(abs_path)[1].lower()
    return _INLINE_IMAGE_EXT.get(ext)


def _lock_down_file_response(handler) -> None:
    handler.set_header("Content-Security-Policy", _FILE_CSP)
    handler.set_header("X-Content-Type-Options", "nosniff")


def _content_disposition(filename: str, *, inline: bool) -> str:
    clean = (filename or "file").replace("\\", "/").split("/")[-1]
    clean = clean.replace('"', "").replace("\r", "").replace("\n", "") or "file"
    kind = "inline" if inline else "attachment"
    return f'{kind}; filename="{clean}"'


def _unique_arcname(name: str, used: set[str]) -> str:
    base = name.strip("/") or "file"
    candidate = base
    n = 2
    while candidate in used:
        stem, ext = os.path.splitext(base)
        candidate = f"{stem}-{n}{ext}" if ext else f"{base}-{n}"
        n += 1
    used.add(candidate)
    return candidate


def selected_attachment_entries(msg: dict, indexes: list[int]) -> list[tuple[str, str]]:
    """Absolute path and zip name for the chosen attachments on one message."""
    entries: list[tuple[str, str]] = []
    used: set[str] = set()
    for idx in indexes:
        att = _att_at(msg, idx)
        if not att:
            continue
        owner = str(att.get("owner_username") or "")
        rel = str(att.get("owner_rel") or "")
        if not owner or not rel:
            continue
        abs_path = owner_abs_path(owner, rel)
        label = os.path.basename(str(att.get("original_name") or "").replace("\\", "/")) or f"file-{idx}"
        if os.path.isfile(abs_path):
            entries.append((abs_path, _unique_arcname(label, used)))
            continue
        if not os.path.isdir(abs_path):
            continue
        root = attachment_store_root(owner, rel)
        rel_norm = rel.replace("\\", "/").strip("/")
        for file_abs, arc in collect_zip_entries(root, [rel]):
            arc_norm = arc.replace("\\", "/")
            tail = arc_norm[len(rel_norm):].lstrip("/") if arc_norm.startswith(rel_norm) else os.path.basename(arc_norm)
            name = f"{label}/{tail}" if tail else label
            entries.append((file_abs, _unique_arcname(name, used)))
    return entries


async def _serve_zip_entries(handler: BaseHandler, entries: list[tuple[str, str]], filename: str) -> None:
    if not entries:
        handler.set_status(404)
        handler.write({"error": "No files to download"})
        return
    try:
        zip_path = await asyncio.to_thread(build_zip_file, entries)
    except ZipDownloadError as exc:
        handler.set_status(exc.status)
        handler.write({"error": str(exc)})
        return
    try:
        handler.set_header("Content-Type", "application/zip")
        handler.set_header("Cache-Control", _CACHE_PRIVATE_60)
        handler.set_header("Content-Length", str(os.path.getsize(zip_path)))
        handler.set_header("Content-Disposition", _content_disposition(filename, inline=False))
        await _stream_file_chunks(handler, zip_path)
    finally:
        try:
            os.unlink(zip_path)
        except OSError:
            pass


_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


async def _serve_e2e_object(handler: BaseHandler, abs_path: str) -> None:
    """An encrypted attachment (format §7.1), whole or one ``Range`` (the device reads segments, format §7.2)."""
    size = os.path.getsize(abs_path)
    _lock_down_file_response(handler)
    handler.set_header("Content-Type", "application/octet-stream")
    handler.set_header("Cache-Control", _CACHE_PRIVATE_60)
    handler.set_header("Accept-Ranges", "bytes")
    found = _RANGE_RE.match((handler.request.headers.get("Range") or "").strip())
    if not found or (not found.group(1) and not found.group(2)):
        handler.set_header("Content-Length", str(size))
        await _stream_file_chunks(handler, abs_path)
        return
    if found.group(1):
        start = int(found.group(1))
        end = int(found.group(2)) if found.group(2) else size - 1
    else:
        start = max(0, size - int(found.group(2)))
        end = size - 1
    end = min(end, size - 1)
    if start > end or start >= size:
        handler.set_status(416)
        handler.set_header("Content-Range", f"bytes */{size}")
        return
    handler.set_status(206)
    handler.set_header("Content-Range", f"bytes {start}-{end}/{size}")
    handler.set_header("Content-Length", str(end - start + 1))
    left = end - start + 1
    async with aiofiles.open(abs_path, "rb") as fh:
        await fh.seek(start)
        while left > 0:
            chunk = await fh.read(min(CHUNK_SIZE, left))
            if not chunk:
                break
            left -= len(chunk)
            handler.write(chunk)
            await handler.flush()


async def _serve_chat_file_download(handler: BaseHandler, abs_path: str, att: dict) -> None:
    if att.get("e2e"):
        await _serve_e2e_object(handler, abs_path)
        return
    filename = att.get("original_name") or os.path.basename(abs_path)
    _lock_down_file_response(handler)
    handler.set_header("Content-Type", "application/octet-stream")
    handler.set_header("Cache-Control", _CACHE_PRIVATE_60)
    handler.set_header("Content-Length", str(os.path.getsize(abs_path)))
    handler.set_header("Content-Disposition", _content_disposition(str(filename), inline=False))
    await _stream_file_chunks(handler, abs_path)


async def _serve_chat_file_attachment(
    handler: BaseHandler, abs_path: str, att: dict
) -> None:
    if att.get("e2e"):
        await _serve_e2e_object(handler, abs_path)
        return
    filename = att.get("original_name") or os.path.basename(abs_path)
    _lock_down_file_response(handler)
    mime = _inline_image_mime(str(filename), abs_path, str(att.get("media_kind") or ""))
    if mime in _SAFE_INLINE_MIME:
        handler.set_header("Content-Type", mime)
        handler.set_header("Cache-Control", _CACHE_PRIVATE_60)
        handler.set_header("Content-Length", str(os.path.getsize(abs_path)))
        handler.set_header("Content-Disposition", _content_disposition(str(filename), inline=True))
        await _stream_file_chunks(handler, abs_path)
        return
    preview = inline_preview_payload(abs_path)
    if preview:
        data, mime = preview
        inline = mime in _SAFE_INLINE_MIME
        handler.set_header("Content-Type", mime if inline else "application/octet-stream")
        handler.set_header("Cache-Control", _CACHE_PRIVATE_60)
        handler.set_header("Content-Length", str(len(data)))
        handler.set_header(
            "Content-Disposition",
            _content_disposition(str(filename), inline=inline),
        )
        handler.write(data)
        return
    handler.set_header("Content-Type", "application/octet-stream")
    handler.set_header("Cache-Control", _CACHE_PRIVATE_60)
    handler.set_header("Content-Length", str(os.path.getsize(abs_path)))
    handler.set_header("Content-Disposition", _content_disposition(str(filename), inline=False))
    await _stream_file_chunks(handler, abs_path)


class ChatMessageFileHandler(BaseHandler):
    @tornado.web.authenticated
    @require_db
    async def get(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        name = _username(self)
        if not chat_db.exchange_open(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        msg = chat_db.get_message(name, message_id)
        if msg is None or msg["conversation_id"] != conversation_id:
            self.set_status(404)
            self.write({"error": _ERR_MESSAGE_NOT_FOUND})
            return
        indexes: list[int] = []
        for raw in self.get_arguments("i"):
            try:
                indexes.append(int(raw))
            except (TypeError, ValueError):
                continue
        if not indexes:
            indexes = [0]
        download = self.get_argument("dl", "") == "1"
        if download and len(indexes) > 1:
            try:
                entries = selected_attachment_entries(msg, indexes)
            except ValueError as exc:
                self.set_status(400)
                self.write({"error": str(exc)})
                return
            except ZipDownloadError as exc:
                self.set_status(exc.status)
                self.write({"error": str(exc)})
                return
            await _serve_zip_entries(self, entries, "files.zip")
            return
        idx = indexes[0]
        att = _att_at(msg, idx)
        if not att:
            self.set_status(404)
            self.write({"error": _ERR_NO_ATTACHMENT})
            return
        owner = att.get("owner_username")
        rel = att.get("owner_rel")
        if not owner or not rel:
            self.set_status(404)
            self.write({"error": _ERR_NO_ATTACHMENT})
            return
        try:
            abs_path = owner_abs_path(owner, rel)
        except ValueError:
            self.set_status(400)
            self.write({"error": "Invalid attachment"})
            return
        if os.path.isdir(abs_path):
            if download:
                await _serve_chat_folder_zip(self, owner, rel)
                return
            share_url = _ensure_chat_folder_share(
                self,
                actor=name,
                owner=owner,
                rel=rel,
                conversation_id=conversation_id,
                message_id=message_id,
                index=idx,
                att=att,
            )
            if share_url:
                self.redirect(share_url)
                return
            await _serve_chat_folder_zip(self, owner, rel)
            return
        if not os.path.isfile(abs_path):
            self.set_status(410)
            self.write({"error": "File unavailable"})
            return
        if download:
            await _serve_chat_file_download(self, abs_path, att)
            return
        await _serve_chat_file_attachment(self, abs_path, att)


class ChatSaveCopyHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        msg = chat_db.get_message(name, message_id)
        if msg is None:
            self.set_status(404)
            self.write({"error": _ERR_MESSAGE_NOT_FOUND})
            return
        try:
            idx = int(self.get_argument("i", "0") or 0)
        except (TypeError, ValueError):
            idx = 0
        att = _att_at(msg, idx)
        if att is not None and att.get("e2e"):
            # The server would only copy ciphertext: the device saves its own copy (docs/build-notes/e2ee-built-D.md).
            self.set_status(409)
            self.write({"error": "e2e_attachment"})
            return
        result = _save_copy_attachment(
            self, name=name, message_id=message_id, msg=msg, idx=idx
        )
        if result is not None:
            self.write(result)


class ChatReactionHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        try:
            reactions = chat_db.toggle_reaction(
                actor=name,
                conversation_id=conversation_id,
                message_id=message_id,
                emoji=str(body.get("emoji") or ""),
            )
        except chat_e2ee.PlainRejected as exc:
            _refuse_plain(self, exc)
            return
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        dispatch_reaction(name, conversation_id, message_id, reactions)
        self.write({"reactions": reactions})


class ChatPinHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        try:
            pins = chat_db.pin_message(actor=name, conversation_id=conversation_id, message_id=message_id)
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        dispatch_pin(name, conversation_id, pins, pinned=True)
        self.write({"pins": pins})

    @tornado.web.authenticated
    @require_db
    def delete(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        pins = chat_db.unpin_message(actor=name, conversation_id=conversation_id, message_id=message_id)
        dispatch_pin(name, conversation_id, pins, pinned=False)
        self.write({"pins": pins})


class ChatForwardHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str, message_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        uid = _uid(self)
        if uid is None or not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        src = chat_db.get_message(name, message_id)
        if src is None:
            self.set_status(404)
            self.write({"error": _ERR_MESSAGE_NOT_FOUND})
            return
        if src.get("conversation_id") != conversation_id:
            self.set_status(404)
            self.write({"error": _ERR_MESSAGE_NOT_FOUND})
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        targets = body.get("conversation_ids") or []
        if not isinstance(targets, list) or not targets:
            self.set_status(400)
            self.write({"error": "conversation_ids required"})
            return
        src_encrypted = is_e2e_meta(src.get("metadata")) or bool(src.get("e2e"))
        e2e_by_target = body.get("e2e")
        if src_encrypted and not isinstance(e2e_by_target, dict):
            self.set_status(400)
            self.write({"error": "Encrypted messages must be re-encrypted on the client"})
            return
        forwarded, results = _forward_message_to_targets(
            self,
            name=name,
            uid=uid,
            conversation_id=conversation_id,
            src=src,
            targets=targets,
            e2e_by_target=e2e_by_target if isinstance(e2e_by_target, dict) else None,
        )
        self.write({"messages": forwarded, "results": results})


class ChatReadHandler(BaseHandler, XSRFTokenMixin):
    """HTTP twin of the ``chat_read`` socket message, for clients whose socket is down."""

    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        uid = _uid(self)
        if uid is None or not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        message_id = str(body.get("message_id") or "")
        if not message_id:
            self.set_status(400)
            self.write({"error": "message_id required"})
            return
        decrypted = body.get("decrypted") is True
        cursor = chat_db.mark_read(
            actor=name,
            conversation_id=conversation_id,
            message_id=message_id,
            decrypted=decrypted,
        )
        if cursor:
            read_id, read_at = cursor
            dispatch_receipt(
                name, conversation_id, read_id, uid, decrypted=decrypted, read_at=read_at,
            )
        self.write({"ok": True})


class ChatMembersHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        try:
            rec = chat_db.add_member(
                self.db_conn,
                actor=name,
                conversation_id=conversation_id,
                username=str(body.get("username") or ""),
            )
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        try:
            announce_chat_request(name, conversation_id, targets=[str(rec.get("username") or "")])
        except Exception:
            logger.debug("chat request announce failed", exc_info=True)
        self.write({"member": rec, "conversation": chat_db.get_conversation(name, conversation_id)})

    @tornado.web.authenticated
    @require_db
    def delete(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        target = self.get_argument("username", "") or _username(self)
        try:
            chat_db.remove_member(actor=name, conversation_id=conversation_id, username=target)
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        self.write({"removed": target})


class ChatMuteHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        muted = bool(body.get("muted"))
        chat_db.set_muted(name, conversation_id, muted)
        self.write({"muted": muted})


class ChatRequestHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        action = str(body.get("action") or "")
        conv = chat_db.get_conversation(name, conversation_id) or {}
        user_ids = [m["user_id"] for m in conv.get("members") or []]
        try:
            result = chat_db.respond_to_request(
                actor=name, conversation_id=conversation_id, action=action, central=self.db_conn
            )
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        if action == "decline":
            names = (
                [m["username"] for m in conv.get("members") or []]
                if conv.get("kind") == "dm"
                else [name]
            )
            delete_stored_conv_keys(names, conversation_id)
        try:
            dispatch_chat_request(user_ids, conversation_id, actor=name)
        except Exception:
            logger.debug("chat request dispatch failed", exc_info=True)
        self.write({"ok": True, "conversation": result})


class ChatKlipyHandler(BaseHandler):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        try:
            offset = int(self.get_argument("offset", "0") or 0)
        except ValueError:
            offset = 0
        try:
            payload = klipy_api.search(self.get_argument("q", ""), offset, _username(self))
        except klipy_api.KlipyError as exc:
            self.set_status(exc.status)
            self.write({"error": str(exc)})
            return
        self.set_header("Cache-Control", _CACHE_NO_STORE)
        self.write(payload)


class ChatSearchHandler(BaseHandler):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        name = _username(self)
        q = self.get_argument("q", "")
        self.write({"results": chat_db.search_messages(name, q)})


class ChatSharedWithMeHandler(BaseHandler):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        name = _username(self)
        senders = chat_db.list_shared_with_me_grouped(self.db_conn, name)
        total = sum(len(s.get("files") or []) for s in senders)
        self.write({"senders": senders, "total_files": total, "items": chat_db.list_shared_with_me(self.db_conn, name)})


class ChatSharedWithMeDeleteHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def delete(self, share_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        hidden = chat_db.hide_shared_item(name, share_id)
        if hidden is None:
            self.set_status(404)
            self.write({"error": "Share not found"})
            return
        self.write({"deleted": True, "id": share_id})


class ChatUnreadHandler(BaseHandler):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        name = _username(self)
        self.write(chat_db.unread_summary(self.db_conn, name))


class ChatE2EKeysHandler(BaseHandler, XSRFTokenMixin):
    def compute_etag(self):
        return None

    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        raw = self.get_argument("users", "")
        names = [n.strip() for n in raw.split(",") if n.strip()][:50]
        if not names:
            names = [_username(self)]
        self.set_header("Cache-Control", _CACHE_NO_STORE)
        self.write({"keys": get_identity_keys(self.db_conn, names)})

    @tornado.web.authenticated
    @require_db
    def put(self):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        try:
            jwk = put_identity_key(self.db_conn, _username(self), body.get("public_jwk"))
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        self.write({"ok": True, "public_jwk": jwk})


class ChatE2EIdentityHandler(BaseHandler, XSRFTokenMixin):
    def compute_etag(self):
        return None

    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        name = _username(self)
        self.set_header("Cache-Control", _CACHE_NO_STORE)
        if chat_e2ee.on():
            from aird.next import keys

            if keys.is_on(self.db_conn, name):
                # Encryption is on for them: their chats use the keys of lib/e2ee, and the
                # old key is no longer kept here, so a new browser's own old key is fine.
                # No backup to compare means chat-e2e.js doesn't warn that they differ.
                self.write({"backup": None})
                return
        self.write({"backup": public_identity_backup(load_identity_backup(name))})

    @tornado.web.authenticated
    @require_db
    def put(self):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        try:
            backup = apply_identity_backup(name, body.get("backup") or body)
            jwk = put_identity_key(self.db_conn, name, backup["publicJwk"])
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        if chat_e2ee.on() and backup.get("privateJwk"):
            from aird.next import keys

            if keys.is_on(self.db_conn, name):
                # Encryption is on for them: their recovery kit replaces the key the server kept.
                from aird.plugins.chat.e2ee_http import drop_private_identity

                drop_private_identity(name)
        self.write({"ok": True, "backup": public_identity_backup(backup), "public_jwk": jwk})


class ChatConversationE2EHandler(BaseHandler, XSRFTokenMixin):
    def compute_etag(self):
        return None

    @tornado.web.authenticated
    @require_db
    def get(self, conversation_id: str):
        if not _require_chat(self):
            return
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        conv = chat_db.get_conversation(name, conversation_id) or {}
        members = conv.get("members") or []
        if conv.get("request") == "incoming":
            self.set_header("Cache-Control", _CACHE_NO_STORE)
            self.write({"wraps": {}, "keys": {}})
            return
        if chat_e2ee.on():
            # Whose mailbox holds it, for the chat space's members (chat/e2ee.py).
            chat_e2ee.anchor(self.db_conn, conversation_id, [name])
            if chat_e2ee.is_e2e(self.db_conn, conversation_id):
                # End to end: keys live on the devices; the server makes, finds and serves none.
                self.set_header("Cache-Control", _CACHE_NO_STORE)
                self.write({"wraps": {}, "keys": {}, "conv_key": "", "e2ee": "e2e"})
                return
        accepted = [m["username"] for m in members if int(m.get("accepted", 1))]
        wraps = chat_db.get_e2e_wraps(name, conversation_id)
        stored = adopt_conv_key(name, conversation_id, accepted)
        if not stored:
            stored = recover_conv_key(conversation_id, accepted, wraps)
        if not stored and accepted:
            stored = mint_conv_key(accepted, conversation_id)
        self.set_header("Cache-Control", _CACHE_NO_STORE)
        self.write(
            {
                "wraps": {k: v for k, v in wraps.items() if k in accepted},
                "keys": get_identity_keys(self.db_conn, accepted),
                "conv_key": (stored or {}).get("key") or "",
            }
        )

    def _accepted_member_names(self, conv: dict) -> set[str]:
        return {
            m["username"]
            for m in (conv.get("members") or [])
            if int(m.get("accepted", 1))
        }

    def _parse_e2e_wraps(self, name: str, conversation_id: str):
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return None, None, None, None
        wraps_in = body.get("wraps") if isinstance(body.get("wraps"), dict) else {}
        conv_key = str(body.get("conv_key") or "").strip()
        conv = chat_db.get_conversation(name, conversation_id) or {}
        if conv.get("request") == "incoming":
            self.set_status(403)
            self.write({"error": "Chat request not accepted yet"})
            return None, None, None, None
        accepted = self._accepted_member_names(conv)
        wraps_in = {k: v for k, v in wraps_in.items() if k in accepted}
        if not wraps_in and not conv_key:
            self.set_status(400)
            self.write({"error": "wraps required"})
            return None, None, None, None
        members = [m["username"] for m in (conv.get("members") or []) if m["username"] in accepted]
        return wraps_in, accepted, members, conv_key

    def _store_e2e_wraps(self, name: str, conversation_id: str, wraps_in: dict, members: list[str]):
        try:
            if wraps_in:
                return chat_db.put_e2e_wraps(
                    actor=name, conversation_id=conversation_id, wraps=wraps_in
                )
            return chat_db.get_e2e_wraps(name, conversation_id)
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return None
        except OSError:
            logger.warning("e2e wrap write failed", exc_info=True)
            self.set_status(503)
            self.write({"error": "Could not save encryption key"})
            return None

    def _store_conv_key(self, name: str, conversation_id: str, members: list[str], conv_key: str):
        raw = str(conv_key or "").strip()
        if not raw:
            return ""
        names = [member for member in members if member]
        if name not in names:
            names.append(name)
        stored = bind_conv_key(
            names,
            conversation_id,
            {"v": 1, "conversation_id": conversation_id, "key": raw},
        )
        return stored.get("key") or ""

    @tornado.web.authenticated
    @require_db
    def put(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        if chat_e2ee.is_e2e(self.db_conn, conversation_id):
            # No conversation keys are kept for an end-to-end chat.
            self.set_status(409)
            self.write({"error": "e2e"})
            return
        wraps_in, accepted, members, conv_key = self._parse_e2e_wraps(name, conversation_id)
        if wraps_in is None:
            return
        wraps = self._store_e2e_wraps(name, conversation_id, wraps_in, members)
        if wraps is None:
            return
        try:
            stored_key = self._store_conv_key(name, conversation_id, members, conv_key)
        except ValueError as exc:
            self.set_status(400)
            self.write({"error": str(exc)})
            return
        except OSError:
            logger.warning("conversation key write failed", exc_info=True)
            self.set_status(503)
            self.write({"error": "Could not save encryption key"})
            return
        try:
            dispatch_e2e_key_ready(name, conversation_id)
        except Exception:
            logger.debug("e2e key ready dispatch failed", exc_info=True)
        self.write({
            "wraps": {k: v for k, v in wraps.items() if k in accepted},
            "conv_key": stored_key,
        })


class ChatConversationCardsHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        uid = _uid(self)
        if uid is None or not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": _ERR_FORBIDDEN})
            return
        if _exchange_blocked(self, name, conversation_id):
            return
        try:
            body = self.parse_json_body()
        except tornado.web.HTTPError:
            return
        kind = str(body.get("kind") or "").strip().lower()
        artifact_id = str(body.get("id") or body.get("artifact_id") or "").strip()
        if not kind or not artifact_id:
            self.set_status(400)
            self.write({"error": "kind and id required"})
            return
        if kind == "line":
            self._post_line(name, uid, conversation_id, artifact_id, body)
            return
        from aird.plugins.collab.access_check import user_can_access_artifact
        from aird.plugins.collab.chat_cards import share_card_to_conversation
        from aird.plugins.collab.schema import collab_conn
        from aird.plugins.collab import meet_db, polls_db, lists_db

        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            if not user_can_access_artifact(conn, username=name, kind=kind, artifact_id=artifact_id):
                self.set_status(403)
                self.write({"error": _ERR_FORBIDDEN})
                return
            if kind == "list" and not lists_db.user_may_share(conn, artifact_id, name):
                self.set_status(403)
                self.write({"error": "Only the author can share this list"})
                return
            title = str(body.get("title") or "").strip()
            snapshot = body.get("snapshot") if isinstance(body.get("snapshot"), dict) else None
            sealed_chat = chat_e2ee.strict_e2e(self.db_conn, conversation_id)
            e2e_card = None
            if sealed_chat:
                # The title and snapshot words are in the sealed message (format §6.2 card).
                try:
                    e2e_card = chat_e2ee.parse_v2(body.get("e2e"))
                except ValueError:
                    _refuse_plain(self, chat_e2ee.PlainRejected(chat_e2ee.space_of(conversation_id), ["e2e"]))
                    return
                title = ""
            if sealed_chat and snapshot is None and kind in ("poll", "list"):
                # The counts are kept (numbers only, chat_cards.e2e_card), so the card starts right, not at 0/0.
                if kind == "poll":
                    snapshot = polls_db.poll_snapshot(conn, artifact_id, name)
                else:
                    snapshot = lists_db.list_snapshot(conn, artifact_id, name)
            if not title and not sealed_chat:
                if kind == "poll":
                    detail = polls_db.poll_detail(conn, artifact_id, name)
                    title = (detail or {}).get("question") or "Poll"
                    snapshot = snapshot or polls_db.poll_snapshot(conn, artifact_id, name)
                elif kind == "list":
                    detail = lists_db.list_detail(conn, artifact_id, name)
                    title = (detail or {}).get("title") or "List"
                    snapshot = snapshot or lists_db.list_snapshot(conn, artifact_id, name)
                elif kind == "meet":
                    detail = meet_db.meet_detail(conn, artifact_id, name)
                    title = (detail or {}).get("title") or "Meet"
                    snapshot = snapshot or meet_db.meet_snapshot(conn, artifact_id, name)
            msg = share_card_to_conversation(
                self.db_conn,
                username=name,
                user_id=uid,
                conversation_id=conversation_id,
                kind=kind,
                artifact_id=artifact_id,
                title=title or ("" if sealed_chat else kind.title()),
                snapshot=snapshot,
                reply_to_id=str(body.get("reply_to_id") or "") or None,
                collab=conn,
                e2e=e2e_card,
                push=chat_e2ee.sealed_push(conversation_id, body.get("push")),
            )
        except chat_e2ee.PlainRejected as exc:
            _refuse_plain(self, exc)
            return
        finally:
            conn.close()
        self.write({"message": msg})

    def _post_line(self, name: str, uid: int, conversation_id: str, item_id: str, body: dict) -> None:
        """A list line's card (the Planner; aird.plugins.collab.line_cards): never linked, so it gives the chat no access."""
        from aird.next import planner
        from aird.plugins.collab import line_cards
        from aird.plugins.collab.chat_cards import share_card_to_conversation
        from aird.plugins.collab.schema import collab_conn
        from aird.plugins.lists import is_lists_enabled

        if not is_lists_enabled() or not planner.allows(self.db_conn, name):
            self.set_status(400)
            self.write({"error": "Unknown kind"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            try:
                card = line_cards.prepare(conn, item_id, name)
            except line_cards.Refused as no:
                self.set_status(no.status)
                self.write({"error": no.error})
                return
            title = card["title"]
            e2e_card = None
            if chat_e2ee.strict_e2e(self.db_conn, conversation_id):
                # The words are in the sealed message (format §6.2 card); the card keeps the item and done.
                try:
                    e2e_card = chat_e2ee.parse_v2(body.get("e2e"))
                except ValueError:
                    _refuse_plain(self, chat_e2ee.PlainRejected(chat_e2ee.space_of(conversation_id), ["e2e"]))
                    return
                title = ""
            msg = share_card_to_conversation(
                self.db_conn,
                username=name,
                user_id=uid,
                conversation_id=conversation_id,
                kind=line_cards.KIND,
                artifact_id=item_id,
                title=title,
                snapshot=card["snapshot"],
                reply_to_id=str(body.get("reply_to_id") or "") or None,
                collab=None,
                e2e=e2e_card,
                push=chat_e2ee.sealed_push(conversation_id, body.get("push")),
            )
            line_cards.record(conn, conversation_id, item_id, name)
        except chat_e2ee.PlainRejected as exc:
            _refuse_plain(self, exc)
            return
        finally:
            conn.close()
        self.write({"message": msg})
