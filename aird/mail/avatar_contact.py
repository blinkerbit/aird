"""Publish an Aird portrait onto the Stalwart contact cards Bulwark renders."""

from __future__ import annotations

import logging

from aird.mail.settings import mail_secret, stalwart_configured
from aird.mail.stalwart import StalwartError, client_from_env
from aird.mail import store

logger = logging.getLogger(__name__)


def sync_avatar_contacts(conn, username: str, uri: str, media_type: str) -> None:
    """Upsert the owner's card in their own mailbox, and refresh it in the others.

    Only the person's own mailbox (their row) is theirs. Other accounts with a
    similar name or description are never adopted: that made a second mailbox
    for the first admin.
    """
    if not uri or not stalwart_configured():
        return
    client = client_from_env()
    if client is None:
        return
    owner = _owner_mailbox(conn, username)
    target = str((owner or {}).get("address") or "")
    if not target:
        return
    if owner and owner.get("service_secret"):
        _push(client, owner, target, username, uri, media_type, create=True)
    for row in store.list_mailboxes(conn):
        if owner and row.get("username") == owner.get("username"):
            continue
        if not row.get("service_secret"):
            continue
        _push(client, row, target, username, uri, media_type, create=False)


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
