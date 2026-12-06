"""Publish an Aird portrait onto the Stalwart contact cards Bulwark renders."""

from __future__ import annotations

import logging

from aird.mail.address import mailbox_address
from aird.mail.settings import mail_secret, stalwart_configured
from aird.mail.stalwart import StalwartError, client_from_env
from aird.mail import store

logger = logging.getLogger(__name__)


def sync_avatar_contacts(conn, username: str, uri: str, media_type: str) -> None:
    """Upsert the owner's card and refresh any other mailbox that already has this email."""
    if not uri or not stalwart_configured():
        return
    client = client_from_env()
    if client is None:
        return
    target = mailbox_address(username)
    if not target:
        return
    owner = _owner_mailbox(conn, username)
    rows = store.list_mailboxes(conn)
    pushed: set[str] = set()
    if owner and owner.get("service_secret"):
        _push(client, owner, target, username, uri, media_type, create=True)
        pushed.add(target.lower())
    for account_id, email in _linked_accounts(client, username):
        if email.lower() in pushed:
            continue
        linked = _mailbox_for_account(conn, client, account_id, email)
        if not linked or not linked.get("service_secret"):
            continue
        _push(client, linked, email, username, uri, media_type, create=True)
        pushed.add(email.lower())
    rows = store.list_mailboxes(conn)
    for row in rows:
        if owner and row.get("username") == owner.get("username"):
            continue
        if not row.get("service_secret"):
            continue
        _push(client, row, target, username, uri, media_type, create=False)


def _linked_accounts(client, username: str) -> list[tuple[str, str]]:
    finder = getattr(client, "accounts_for_username", None)
    if finder is None:
        return []
    try:
        found = finder(username)
    except Exception:
        logger.warning("Mail accounts were not listed for %s", username, exc_info=True)
        return []
    return [(str(account_id), str(email).strip().lower()) for account_id, email in found or [] if email]


def _mailbox_for_account(conn, client, account_id: str, email: str) -> dict | None:
    for row in store.list_mailboxes(conn):
        if str(row.get("stalwart_id") or "") == account_id and row.get("service_secret"):
            if str(row.get("address") or "").lower() == email:
                return row
    local = email.split("@", 1)[0]
    existing = store.mailbox_row(conn, local)
    if existing and str(existing.get("stalwart_id") or "") not in ("", account_id):
        local = ""
    if len(mail_secret()) < 16:
        return None
    try:
        secret = client.create_app_password(account_id, "Aird")
    except Exception:
        logger.warning("Mailbox password was not created for %s", email, exc_info=True)
        return None
    if not local:
        return {"username": email, "address": email, "stalwart_id": account_id, "service_secret": secret}
    store.save_mailbox(conn, local, email, account_id, secret)
    return store.mailbox_row(conn, local)


def _owner_mailbox(conn, username: str) -> dict | None:
    row = store.mailbox_row(conn, username)
    if row is None:
        try:
            from aird.mail.provision import ensure_oidc_mailbox

            ensure_oidc_mailbox(conn, username)
        except Exception:
            logger.warning("Mailbox was not ready for %s", username, exc_info=True)
            return None
        row = store.mailbox_row(conn, username)
    if row is None or row.get("service_secret") or not row.get("stalwart_id"):
        return row
    if len(mail_secret()) < 16:
        logger.warning("Avatar was not saved to mail contacts; mailbox secret cannot be stored")
        return row
    client = client_from_env()
    if client is None:
        return row
    try:
        secret = client.create_app_password(str(row["stalwart_id"]), "Aird")
    except Exception:
        logger.warning("Mailbox password was not created for %s", username, exc_info=True)
        return row
    store.save_mailbox(conn, username, row["address"], row["stalwart_id"], secret)
    row["service_secret"] = secret
    return row


def _push(client, row: dict, target: str, username: str, uri: str, media_type: str, *, create: bool) -> None:
    login = str(row.get("address") or "")
    secret = str(row.get("service_secret") or "")
    if not login or not secret:
        return
    try:
        client.push_contact_photo(login, secret, target, username, uri, media_type, create=create)
    except StalwartError:
        logger.warning("Avatar contact was not updated for %s", login, exc_info=True)
    except Exception:
        logger.warning("Avatar contact was not updated for %s", login, exc_info=True)
