"""Backup email, password reset, calendar copies, and the file library."""

from __future__ import annotations

import logging
from urllib.parse import urlparse

from aird.db.users import get_user_by_username
from aird.email.resolve import looks_like_email
from aird.mail.address import mailbox_address
from aird.mail.files import browse_href, list_local_files, size_label
from aird.mail.otp import new_code
from aird.mail.send import send_system
from aird.mail.settings import mail_domain, mail_secret
from aird.mail import store
from aird.mail.stalwart import client_from_env

logger = logging.getLogger(__name__)

RESET_NOTICE = "If that account has a verified backup email, we sent a code."
_SECTIONS = (
    ("files", "Files"),
    ("chat", "Chat"),
    ("shares", "Shares"),
    ("mail", "Mail"),
)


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


def library_for(conn, owner: str, viewer: str, is_admin: bool) -> dict:
    address = mailbox_address(owner) or ""
    grouped = {key: [] for key, _label in _SECTIONS}
    for item in list_local_files(owner):
        item["href"] = browse_href(owner, item["path"], viewer, is_admin)
        item["shareable"] = bool(item["href"])
        grouped[item["source"]].append(item)
    mail_items = _mail_files(conn, owner)
    for item in mail_items:
        item["href"] = ""
        item["shareable"] = False
        item["owner"] = owner
        item["address"] = address
        grouped["mail"].append(item)
    sections = []
    for key, label in _SECTIONS:
        sections.append({"key": key, "label": label, "files": grouped[key]})
    return {"owner": owner, "address": address, "sections": sections}


def _mail_files(conn, username: str) -> list[dict]:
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
    rows = []
    for item in attachments:
        size = int(item.get("size") or 0)
        subject = item.get("subject") or ""
        name = item.get("name") or "attachment"
        rows.append(
            {
                "name": name,
                "path": "",
                "source": "mail",
                "size": size,
                "size_label": size_label(size),
                "mtime": "",
                "subject": subject,
            }
        )
    return rows
