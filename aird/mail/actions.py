"""Backup email, password reset, calendar copies, and the file library."""

from __future__ import annotations

import hashlib
import logging
from urllib.parse import quote, urlparse

from aird.core.share_root import creator_folder_username_from_share_field
from aird.core.user_storage import is_meta_rel
from aird.db.shares import is_share_expired, list_shares_accessible_to_user
from aird.db.users import get_user_by_username
from aird.email.resolve import looks_like_email
from aird.mail.address import mailbox_address
from aird.mail.files import size_label
from aird.mail.otp import new_code
from aird.mail.send import send_system
from aird.mail.settings import mail_domain, mail_secret, support_address, system_address
from aird.mail import store
from aird.mail.stalwart import client_from_env

logger = logging.getLogger(__name__)

RESET_NOTICE = "If that account has a verified backup email, we sent a code."
_LIBRARY_CAP = 400
_SYSTEM_SUFFIXES = (".sqlite", ".sqlite3", ".sqlite3-wal", ".sqlite3-shm", ".db", ".db-wal", ".db-shm")


def _outside_backup(email: str) -> bool:
    return not email.lower().endswith("@" + mail_domain())


def begin_backup(conn, username: str, email: str, send=send_system) -> str | None:
    address = (email or "").strip().lower()
    if not looks_like_email(address):
        return "Enter a valid email address."
    if not _outside_backup(address):
        return "Use an email address outside your Aird mailbox."
    if store.backup_send_blocked(conn, username):
        return "Wait a minute before sending another code."
    code = new_code()
    if not send(
        address,
        "Aird backup email code",
        f"Your Aird code is {code}. It expires in 10 minutes.\n",
    ):
        return "The code could not be sent."
    store.save_backup_challenge(conn, username, address, code)
    return None


def verify_backup(conn, username: str, code: str) -> str | None:
    return store.confirm_backup(conn, username, code)


def request_reset(conn, username: str, send=send_system) -> str:
    name = (username or "").strip()
    user = None
    try:
        user = get_user_by_username(conn, name) if name else None
    except Exception:
        logger.debug("reset lookup failed", exc_info=True)
    if not user or not user.get("active", True):
        return RESET_NOTICE
    row = store.backup_row(conn, name)
    if not row or not row.get("verified") or not row.get("email"):
        return RESET_NOTICE
    if store.reset_send_blocked(conn, name):
        return RESET_NOTICE
    code = new_code()
    if send(
        row["email"],
        "Aird password reset code",
        f"Your Aird password reset code is {code}. It expires in 10 minutes.\n",
    ):
        store.save_reset_challenge(conn, name, code)
    return RESET_NOTICE


def confirm_reset(conn, username: str, code: str, password: str) -> str | None:
    from aird.core.security import validate_password
    from aird.services.user_service import UserService

    name = (username or "").strip()
    error = store.check_reset(conn, name, code)
    if error:
        return error
    ok, message = validate_password(password)
    if not ok:
        return message
    user = get_user_by_username(conn, name)
    if not user:
        return "That code is not valid."
    if not UserService().update_user(
        conn, user["id"], password=password, must_change_password=False
    ):
        return "Could not update the password."
    store.clear_reset(conn, name)
    return None


def _https_collection(url: str) -> str | None:
    parsed = urlparse((url or "").strip())
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
        return None
    if len(parsed.geturl()) > 500:
        return None
    return parsed.geturl()


def add_calendar_copy(conn, username: str, label: str, url: str, auth_user: str, auth_secret: str) -> str | None:
    collection = _https_collection(url)
    if not collection:
        return "Enter an https calendar address."
    if not (auth_user or "").strip() or not auth_secret:
        return "Enter the username and password for that calendar."
    if len(mail_secret()) < 16:
        return "The server is not ready to store calendar passwords."
    title = (label or "").strip() or collection
    if len(title) > 80:
        title = title[:80]
    store.add_connection(conn, username, title, collection, auth_user.strip(), auth_secret)
    return None


def remove_calendar_copy(conn, username: str, connection_id: int) -> None:
    store.delete_connection(conn, username, connection_id)


def promote_library_tags(conn, owner: str) -> None:
    """Copy received-item tag names into the user's tag list."""
    if conn is None or not owner:
        return
    try:
        mapping = store.library_tag_map(conn, owner)
        from aird.db.user_tags import create_tag, list_tags_for_owner

        have = {str(tag.get("name") or "").casefold() for tag in list_tags_for_owner(conn, owner)}
        for labels in mapping.values():
            for label in labels:
                key = str(label or "").casefold()
                if not key or key in have:
                    continue
                if create_tag(conn, owner_username=owner, name=str(label)):
                    have.add(key)
    except Exception:
        logger.debug("library tag promote skipped", exc_info=True)


def _catalog_colors(conn, owner: str) -> dict[str, str]:
    if conn is None or not owner:
        return {}
    try:
        promote_library_tags(conn, owner)
        from aird.db.user_tags import list_tags_for_owner

        return {
            str(tag.get("name") or "").casefold(): str(tag.get("color") or "")
            for tag in list_tags_for_owner(conn, owner)
        }
    except Exception:
        logger.debug("tag colors unavailable", exc_info=True)
        return {}


def apply_library_tag(
    conn,
    owner: str,
    item_key: str,
    tag: str,
    *,
    remove: bool,
    color: str | None = None,
) -> str | None:
    if conn is None:
        return "Tags are unavailable."
    err = store.set_library_tag(conn, owner, item_key, tag, remove=remove)
    if err or remove:
        return err
    try:
        from aird.db.user_tags import create_tag, list_tags_for_owner

        label = " ".join(str(tag or "").split())
        have = [
            item
            for item in list_tags_for_owner(conn, owner)
            if str(item.get("name") or "").casefold() == label.casefold()
        ]
        if label and not have:
            create_tag(conn, owner_username=owner, name=label, color=color or None)
    except Exception:
        logger.debug("user tag create skipped", exc_info=True)
    return None


def group_received(library: dict) -> dict:
    """Split a library listing into chat, mail, and share groups per person."""
    buckets: dict[str, dict[str, list]] = {"chat": {}, "mail": {}, "share": {}}
    for person in library.get("people") or []:
        name = str(person.get("name") or "")
        if not name:
            continue
        for item in person.get("files") or []:
            source = str(item.get("source") or "")
            if source in buckets:
                buckets[source].setdefault(name, []).append(item)
    grouped = {
        source: [
            {"name": name, "files": files}
            for name, files in sorted(groups.items(), key=lambda pair: pair[0].casefold())
        ]
        for source, groups in buckets.items()
    }
    grouped["owner"] = library.get("owner") or ""
    grouped["truncated"] = bool(library.get("truncated"))
    grouped["counts"] = {
        source: sum(len(group["files"]) for group in grouped[source])
        for source in ("chat", "mail", "share")
    }
    return grouped


def library_for(conn, owner: str, viewer: str, is_admin: bool) -> dict:
    del viewer, is_admin
    address = mailbox_address(owner) or ""
    items = _chat_items(conn, owner) + _share_items(conn, owner) + _mail_files(conn, owner, address)
    items.sort(key=lambda item: item["when"], reverse=True)
    truncated = len(items) > _LIBRARY_CAP
    items = items[:_LIBRARY_CAP]
    tags = store.library_tag_map(conn, owner) if conn is not None else {}
    people, tag_names, tag_groups = _group_library(items, tags, _catalog_colors(conn, owner))
    return {
        "owner": owner,
        "address": address,
        "people": people,
        "tags": tag_names,
        "tag_groups": tag_groups,
        "truncated": truncated,
    }


def _when_label(value: str) -> str:
    text = (value or "").strip().replace("T", " ")
    if text.endswith("Z"):
        text = text[:-1]
    return text[:16]


def _hidden_file(path: str) -> bool:
    clean = (path or "").replace("\\", "/").strip()
    if not clean or ".." in clean.split("/"):
        return True
    parts = [part for part in clean.split("/") if part]
    if not parts or any(part.startswith(".") for part in parts):
        return True
    if is_meta_rel(clean):
        return True
    name = parts[-1].lower()
    return name.endswith(_SYSTEM_SUFFIXES)


def _item(
    *,
    key: str,
    name: str,
    person: str,
    source: str,
    size: int,
    when: str,
    detail: str,
    href: str,
) -> dict:
    return {
        "key": key,
        "name": name,
        "person": person,
        "source": source,
        "size": size,
        "size_label": size_label(size) if size else "",
        "when": when,
        "when_label": _when_label(when),
        "detail": detail,
        "href": href,
        "tags": [],
    }


def _group_library(
    items: list[dict],
    tags: dict[str, list[str]],
    colors: dict[str, str] | None = None,
) -> tuple[list[dict], list[str], list[dict]]:
    by_person: dict[str, list[dict]] = {}
    used: list[str] = []
    palette = colors or {}
    for item in items:
        item["tags"] = list(tags.get(item["key"], []))
        item["tag_details"] = [
            {"name": tag, "color": palette.get(str(tag).casefold(), "")}
            for tag in item["tags"]
        ]
        for tag in item["tags"]:
            if tag not in used:
                used.append(tag)
        by_person.setdefault(item["person"], []).append(item)
    people = [
        {"name": name, "files": files}
        for name, files in sorted(by_person.items(), key=lambda pair: pair[0].casefold())
    ]
    by_tag: dict[str, list[dict]] = {}
    untagged: list[dict] = []
    for item in items:
        if not item["tags"]:
            untagged.append(item)
            continue
        for tag in item["tags"]:
            by_tag.setdefault(tag, []).append(item)
    tag_groups = [
        {"name": name, "files": files}
        for name, files in sorted(by_tag.items(), key=lambda pair: pair[0].casefold())
    ]
    if untagged:
        tag_groups.append({"name": "", "files": untagged})
    return people, sorted(used, key=str.casefold), tag_groups


def _chat_items(conn, owner: str) -> list[dict]:
    if conn is None:
        return []
    try:
        from aird.plugins.chat import db as chat_db

        rows = chat_db.list_shared_with_me(conn, owner)
    except Exception:
        logger.debug("chat library failed", exc_info=True)
        return []
    items = []
    owner_key = owner.casefold()
    for row in rows:
        sender = str(row.get("sender_username") or "").strip()
        name = str(row.get("original_name") or "").strip()
        if not sender or sender.casefold() == owner_key or _hidden_file(name):
            continue
        items.append(
            _item(
                key=f"chat:{row.get('id')}:{int(row.get('index') or 0)}",
                name=name,
                person=sender,
                source="chat",
                size=int(row.get("size_bytes") or 0),
                when=str(row.get("created_at") or ""),
                detail="",
                href=str(row.get("file_url") or ""),
            )
        )
    return items


def _share_items(conn, owner: str) -> list[dict]:
    if conn is None:
        return []
    try:
        shares = list_shares_accessible_to_user(conn, owner)
    except Exception:
        logger.debug("share library failed", exc_info=True)
        return []
    owner_key = owner.casefold()
    items = []
    for share in shares:
        if is_share_expired(str(share.get("expiry_date") or "")):
            continue
        sender = creator_folder_username_from_share_field(share.get("created_by"))
        if not sender or sender.casefold() == owner_key or sender in {"token_user", "admin_token"}:
            continue
        sid = str(share.get("id") or "").strip()
        if not sid:
            continue
        when = str(share.get("created") or "")
        if share.get("share_type") == "tag" and share.get("tag_name"):
            label = str(share.get("tag_name") or "").strip()
            if not label or _hidden_file(label):
                continue
            digest = hashlib.sha256(label.encode()).hexdigest()[:16]
            items.append(
                _item(
                    key=f"share:{sid}:{digest}",
                    name=label,
                    person=sender,
                    source="share",
                    size=0,
                    when=when,
                    detail="Shared collection",
                    href=f"/shared/{quote(sid)}",
                )
            )
            continue
        for path in share.get("paths") or []:
            clean = str(path or "").replace("\\", "/").strip().lstrip("/")
            if _hidden_file(clean):
                continue
            name = clean.split("/")[-1]
            digest = hashlib.sha256(clean.encode()).hexdigest()[:16]
            items.append(
                _item(
                    key=f"share:{sid}:{digest}",
                    name=name,
                    person=sender,
                    source="share",
                    size=0,
                    when=when,
                    detail=clean if "/" in clean else "",
                    href=f"/shared/{quote(sid)}/file/{quote(clean, safe='/')}",
                )
            )
    return items


def _mail_key(email_id: str, blob_id: str, name: str) -> str:
    digest = hashlib.sha256(f"{email_id}:{blob_id}:{name}".encode()).hexdigest()[:24]
    return f"mail:{digest}"


def _mail_files(conn, username: str, address: str = "") -> list[dict]:
    client = client_from_env()
    if client is None or conn is None:
        return []
    try:
        row = store.mailbox_row(conn, username)
    except Exception:
        return []
    if not row or not row.get("service_secret"):
        return []
    try:
        attachments = client.list_attachments(row["address"], row["service_secret"])
    except Exception:
        logger.debug("mailbox files were not listed", exc_info=True)
        return []
    own = {
        (address or row.get("address") or "").strip().lower(),
        system_address().lower(),
        support_address().lower(),
    }
    own.discard("")
    items = []
    for item in attachments:
        sender_email = str(item.get("from_email") or "").strip()
        if not sender_email or sender_email.lower() in own:
            continue
        name = str(item.get("name") or "").strip() or "attachment"
        if _hidden_file(name):
            continue
        sender_name = str(item.get("from_name") or "").strip()
        subject = str(item.get("subject") or "").strip()
        if sender_name and sender_name.casefold() != sender_email.casefold():
            detail = f"{sender_name} — {subject}" if subject else sender_name
        else:
            detail = subject
        items.append(
            _item(
                key=_mail_key(str(item.get("email_id") or ""), str(item.get("blob_id") or ""), name),
                name=name,
                person=sender_email,
                source="mail",
                size=int(item.get("size") or 0),
                when=str(item.get("received_at") or ""),
                detail=detail,
                href="",
            )
        )
    return items
