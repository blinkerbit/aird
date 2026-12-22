"""The "Received" list: files other people sent you, for the new web app's /share.

Three sources, each item keyed exactly as the old /share page keyed it, so the
tags people put on received files (``library_tags``) stay on them:

* ``chat``: attachments others sent you in chat (``chat:<message id>:<index>``);
* ``share``: shares that name you (``share:<share id>:<digest>``);
* ``mail``: attachments in your mailbox from other people (``mail:<digest>``),
  read from Stalwart as you, which takes a network call: run it off the IO loop.

Changed from the old page (see docs/build-notes/cutover-ledger/share.md): shares that name
nobody (public links) no longer show up in everyone's list, only shares that
name you; received files and folders open their share page, not a file link
(the old viewer page), and mail attachments link to their email.
"""

from __future__ import annotations

import hashlib
import logging
import os
import sqlite3
from typing import Any
from urllib.parse import quote

logger = logging.getLogger(__name__)

#: The most items one answer carries (the old page's cap).
CAP = 400
#: Longest tag name; user tags allow 64 characters.
TAG_MAX = 64
KEY_PREFIXES = ("chat:", "share:", "mail:", "tag:")
KEY_MAX = 400


def _hidden(path: str) -> bool:
    """Dot files, Aird's own metadata and database files never show (as on the old page)."""
    from aird.mail.actions import _hidden_file

    return bool(_hidden_file(path))


def _item(*, key: str, source: str, name: str, sender: str, size: int, when: str, detail: str = "", href: str = "", **extra: Any) -> dict[str, Any]:
    out: dict[str, Any] = {
        "key": key,
        "source": source,
        "name": name,
        "sender": sender,
        "size": max(0, int(size or 0)),
        "when": when or "",
        "detail": detail,
        "href": href,
        "tagIds": [],
    }
    out.update({k: v for k, v in extra.items() if v not in (None, "", False)})
    return out


# --------------------------------------------------------------------------- chat


def chat_items(conn: Any, owner: str) -> list[dict[str, Any]]:
    """Files people sent *owner* in chat, newest first; empty when chat is unavailable."""
    try:
        from aird.plugins.chat import db as chat_db

        rows = chat_db.list_shared_with_me(conn, owner)
    except Exception:
        logger.debug("received: chat files unavailable", exc_info=True)
        return []
    owner_key = owner.casefold()
    items = []
    for row in rows:
        sender = str(row.get("sender_username") or "").strip()
        name = str(row.get("original_name") or "").strip()
        if not sender or sender.casefold() == owner_key or _hidden(name):
            continue
        message = str(row.get("id") or "")
        conversation = str(row.get("conversation_id") or "")
        items.append(
            _item(
                key=f"chat:{message}:{int(row.get('index') or 0)}",
                source="chat",
                name=name,
                sender=sender,
                size=int(row.get("size_bytes") or 0),
                when=str(row.get("created_at") or ""),
                href=str(row.get("file_url") or ""),
                conversationId=conversation,
                messageId=message,
            )
        )
    return items


def sent_chat_items(conn: Any, owner: str) -> list[dict[str, Any]]:
    """Files *owner* sent in chats that sit in their own space, newest first (they count toward their usage)."""
    try:
        from aird.plugins.chat import db as chat_db

        rows = chat_db.list_sent_by_me(conn, owner)
    except Exception:
        logger.debug("mine: chat files unavailable", exc_info=True)
        return []
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import owner_abs_path

    try:
        labels = chat_db.conversation_labels(owner)
    except Exception:
        labels = {}
    try:
        from aird.db.users import display_names_for_usernames

        peers = [str(v.get("peer") or "") for v in labels.values() if v.get("peer")]
        names = display_names_for_usernames(conn, peers) if peers else {}
    except Exception:
        names = {}
    items = []
    seen: set[str] = set()
    for row in rows:
        name = str(row.get("original_name") or "").strip()
        rel = str(row.get("relative_path") or "")
        # One stored file can be named by several messages (forwards) or be gone already: list what is on disk, once.
        # Files picked from the person's own Files are not copied into the chat; only .aird-chats holds chat copies.
        if _hidden(name) or rel in seen or not rel.replace("\\", "/").lstrip("/").startswith(".aird-chats/") or not os.path.isfile(owner_abs_path(owner, rel)):
            continue
        seen.add(rel)
        message = str(row.get("id") or "")
        label = labels.get(str(row.get("conversation_id") or ""), {})
        if label.get("peer"):
            where = names.get(label["peer"]) or label["peer"]
        elif label.get("title"):
            where = f"{label['title']} (group)"
        else:
            where = "Group chat" if int(label.get("count") or 0) > 2 else ""
        items.append(
            _item(
                key=f"sent-chat:{message}:{int(row.get('index') or 0)}",
                source="chat",
                name=name,
                sender=owner,
                size=int(row.get("size_bytes") or 0),
                when=str(row.get("created_at") or ""),
                detail=where,
                href=str(row.get("file_url") or ""),
                conversationId=str(row.get("conversation_id") or ""),
                messageId=message,
            )
        )
    return items


def hide_chat_item(owner: str, message_id: str) -> bool:
    """Take a chat message's files off *owner*'s list (the chat keeps them). False when unknown."""
    from aird.plugins.chat import db as chat_db

    return chat_db.hide_shared_item(owner, message_id) is not None


# -------------------------------------------------------------------------- shares


def _names(value: Any) -> list[str]:
    return [str(name) for name in value if isinstance(name, str)] if isinstance(value, list) else []


def names_person(share: dict[str, Any], username: str) -> bool:
    """The share names *username* among the people it is for (read or change)."""
    return username in _names(share.get("allowed_users")) or username in _names(share.get("modify_users"))


def share_items(conn: Any, owner: str) -> list[dict[str, Any]]:
    """Live shares that name *owner* and someone else made, one item per shared path."""
    from aird.core.share_root import creator_folder_username_from_share_field
    from aird.db.shares import get_all_shares, is_share_expired

    try:
        shares = get_all_shares(conn).values()
    except Exception:
        logger.debug("received: shares unavailable", exc_info=True)
        return []
    owner_key = owner.casefold()
    items = []
    for share in shares:
        sid = str(share.get("id") or "").strip()
        if not sid or not names_person(share, owner) or is_share_expired(str(share.get("expiry_date") or "")):
            continue
        sender = creator_folder_username_from_share_field(share.get("created_by"))
        if not sender or sender.casefold() == owner_key or sender in {"token_user", "admin_token"}:
            continue
        page = f"/shared/{quote(sid)}"
        common = {
            "sender": sender,
            "when": str(share.get("created") or ""),
            "shareId": sid,
            "shareUrl": page,
            # Editors may add and remove the share's files.
            "canEdit": owner in _names(share.get("modify_users")),
        }
        kind = str(share.get("share_type") or "static")
        if kind == "tag":
            label = str(share.get("tag_name") or "").strip()
            if label and not _hidden(label):
                digest = hashlib.sha256(label.encode()).hexdigest()[:16]
                items.append(_item(key=f"share:{sid}:{digest}", source="share", name=label, size=0, href=page, kind="collection", **common))
            continue
        for path in share.get("paths") or []:
            clean = str(path or "").replace("\\", "/").strip().strip("/")
            if not clean or _hidden(clean):
                continue
            digest = hashlib.sha256(clean.encode()).hexdigest()[:16]
            folder = kind == "dynamic"
            items.append(
                _item(
                    key=f"share:{sid}:{digest}",
                    source="share",
                    name=clean.rsplit("/", 1)[-1],
                    size=0,
                    detail=clean if "/" in clean else "",
                    # Its share page, where it can be looked at and downloaded (the old
                    # file viewer at <page>/file/<path> belongs to the old UI).
                    href=page,
                    kind="folder" if folder else "file",
                    **common,
                )
            )
    return items


# ---------------------------------------------------------------------------- mail


def mail_state(conn: Any, owner: str) -> str:
    """'ok' when *owner*'s mailbox can be read, else 'off' (no mail server or no mailbox)."""
    from aird.mail import store
    from aird.mail.stalwart import client_from_env

    if client_from_env() is None:
        return "off"
    try:
        row = store.mailbox_row(conn, owner)
    except Exception:
        return "off"
    return "ok" if row and row.get("service_secret") else "off"


def sent_mail_items(conn: Any, owner: str) -> list[dict[str, Any]]:
    """Attachments *owner* mailed to others (within the 40 newest emails). Blocks on Stalwart: call off the IO loop."""
    from aird.mail import store
    from aird.mail.actions import _mail_key
    from aird.mail.identity import own_address
    from aird.mail.stalwart import client_from_env

    client = client_from_env()
    if client is None:
        return []
    row = store.mailbox_row(conn, owner)
    if not row or not row.get("service_secret"):
        return []
    own = (own_address(conn, owner) or row.get("address") or "").strip().lower()
    items = []
    for found in client.list_attachments(row["address"], row["service_secret"]):
        sender = str(found.get("from_email") or "").strip()
        name = str(found.get("name") or "").strip() or "attachment"
        if not own or sender.lower() != own or _hidden(name):
            continue
        email_id = str(found.get("email_id") or "")
        items.append(
            _item(
                key="sent-" + _mail_key(email_id, str(found.get("blob_id") or ""), name),
                source="mail",
                name=name,
                sender=owner,
                size=int(found.get("size") or 0),
                when=str(found.get("received_at") or ""),
                detail=str(found.get("subject") or "").strip(),
                href=f"/mail?email={quote(email_id)}" if email_id else "",
            )
        )
    return items


def mail_items(conn: Any, owner: str) -> list[dict[str, Any]]:
    """Attachments others mailed *owner* (the 40 newest emails). Blocks on Stalwart: call off the IO loop.

    Raises when Stalwart could not be read, so the caller can say so.
    """
    from aird.mail import store
    from aird.mail.actions import _mail_key
    from aird.mail.identity import own_address
    from aird.mail.settings import support_address, system_address
    from aird.mail.stalwart import client_from_env

    client = client_from_env()
    if client is None:
        return []
    row = store.mailbox_row(conn, owner)
    if not row or not row.get("service_secret"):
        return []
    attachments = client.list_attachments(row["address"], row["service_secret"])
    own = {(own_address(conn, owner) or row.get("address") or "").strip().lower(), system_address().lower(), support_address().lower()}
    own.discard("")
    items = []
    for found in attachments:
        sender = str(found.get("from_email") or "").strip()
        if not sender or sender.lower() in own:
            continue
        name = str(found.get("name") or "").strip() or "attachment"
        if _hidden(name):
            continue
        email_id = str(found.get("email_id") or "")
        sender_name = str(found.get("from_name") or "").strip()
        items.append(
            _item(
                key=_mail_key(email_id, str(found.get("blob_id") or ""), name),
                source="mail",
                name=name,
                sender=sender,
                size=int(found.get("size") or 0),
                when=str(found.get("received_at") or ""),
                detail=str(found.get("subject") or "").strip(),
                # The new Mail opens an email by id (/mail?email=…).
                href=f"/mail?email={quote(email_id)}" if email_id else "",
                senderName=sender_name if sender_name.casefold() != sender.casefold() else "",
            )
        )
    return items


# ---------------------------------------------------------------------------- tags


def _tags_by_name(conn: Any, owner: str) -> dict[str, dict[str, Any]]:
    from aird.db.user_tags import list_tags_for_owner

    return {str(tag.get("name") or "").casefold(): tag for tag in list_tags_for_owner(conn, owner) if tag.get("name")}


def attach_tags(conn: Any, owner: str, items: list[dict[str, Any]]) -> None:
    """Fill each item's ``tagIds`` from *owner*'s received-file tags (names), as their own user tags."""
    from aird.mail import store
    from aird.mail.actions import promote_library_tags

    if not items:
        return
    try:
        names = store.library_tag_map(conn, owner)
    except Exception:
        logger.debug("received: library tags unavailable", exc_info=True)
        return
    if not names:
        return
    # A tag first given on the old page exists only as a name: make it a user tag.
    promote_library_tags(conn, owner)
    known = _tags_by_name(conn, owner)
    for item in items:
        ids = [int(known[name.casefold()]["id"]) for name in names.get(item["key"], []) if name.casefold() in known]
        item["tagIds"] = sorted(set(ids))


class TagError(ValueError):
    """The key or a tag is not one this person may set."""


def valid_key(key: str) -> bool:
    return bool(key) and len(key) <= KEY_MAX and key.startswith(KEY_PREFIXES) and not any(ch in key for ch in "\n\r\x00")


def set_item_tags(conn: Any, owner: str, key: str, tag_ids: list[int]) -> list[int]:
    """Make *owner*'s tags on received item *key* exactly *tag_ids* (their own user tags); returns them.

    Stored by name in ``library_tags``, where the old page keeps them too.
    """
    from aird.db.user_tags import list_tags_for_owner
    from aird.mail.schema import ensure_mail_schema

    if not valid_key(key):
        raise TagError("bad_key")
    mine = {int(tag["id"]): str(tag.get("name") or "") for tag in list_tags_for_owner(conn, owner)}
    wanted: dict[str, int] = {}
    for tag_id in tag_ids:
        name = mine.get(tag_id, "")
        if not name or len(name) > TAG_MAX:
            raise TagError("unknown_tag")
        wanted[name.casefold()] = tag_id
    ensure_mail_schema(conn)
    rows = conn.execute("SELECT tag FROM library_tags WHERE username = ? AND item_key = ?", (owner, key)).fetchall()
    have = {str(row[0]).casefold(): str(row[0]) for row in rows}
    with _transaction(conn):
        for folded, stored in have.items():
            if folded not in wanted:
                conn.execute("DELETE FROM library_tags WHERE username = ? AND item_key = ? AND tag = ?", (owner, key, stored))
        for folded, tag_id in wanted.items():
            if folded not in have:
                conn.execute("INSERT OR IGNORE INTO library_tags (username, item_key, tag) VALUES (?, ?, ?)", (owner, key, mine[tag_id]))
    return sorted(set(wanted.values()))


class _transaction:
    """Commit on success; works on Aird's shared connection and on plain sqlite3 ones."""

    def __init__(self, conn: Any) -> None:
        self.conn = conn

    def __enter__(self) -> Any:
        return self.conn

    def __exit__(self, kind: Any, *_rest: Any) -> None:
        try:
            if kind is None:
                self.conn.commit()
            else:
                self.conn.rollback()
        except sqlite3.Error:
            logger.debug("received: commit failed", exc_info=True)
            raise


# --------------------------------------------------------------------------- lists


def newest_first(items: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], bool]:
    """Sorted newest first and cut at :data:`CAP`; also whether anything was cut."""
    items.sort(key=lambda item: item["when"], reverse=True)
    return items[:CAP], len(items) > CAP
