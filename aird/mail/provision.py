"""Create and update Stalwart mailboxes when Aird users change."""

from __future__ import annotations

import logging

from aird.mail.address import mailbox_address, mailbox_local
from aird.mail.settings import mail_domain, stalwart_configured
from aird.mail.stalwart import client_from_env
from aird.mail import store

logger = logging.getLogger(__name__)


def provision_user(conn, username: str, password: str) -> None:
    address = mailbox_address(username)
    local = mailbox_local(username)
    if not address or not local or not password:
        return
    if not stalwart_configured():
        return
    client = client_from_env()
    if client is None:
        return
    try:
        domain_id = client.domain_id(mail_domain())
        account_id = client.ensure_user(local, domain_id, password)
        secret = ""
        try:
            secret = client.create_app_password(account_id, "Aird")
        except Exception:
            logger.warning("Calendar password was not created for %s", address)
        store.save_mailbox(conn, username, address, account_id, secret)
    except Exception:
        logger.warning("Mailbox was not created for %s", address, exc_info=True)


def sync_password(conn, username: str, password: str) -> None:
    provision_user(conn, username, password)


def deprovision_user(conn, username: str) -> None:
    if not username:
        return
    row = None
    try:
        row = store.mailbox_row(conn, username)
    except Exception:
        logger.debug("mailbox lookup failed", exc_info=True)
    if row and row.get("stalwart_id") and stalwart_configured():
        client = client_from_env()
        if client is not None:
            try:
                client.destroy_account(str(row["stalwart_id"]))
            except Exception:
                logger.warning("Mailbox was not removed for %s", username, exc_info=True)
    try:
        store.delete_mailbox(conn, username)
    except Exception:
        logger.debug("local mailbox row was not removed", exc_info=True)
