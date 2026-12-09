"""Tell Authentik which mailbox each person owns.

Webmail (Bulwark) and the Stalwart admin sign people in through Authentik, and
Stalwart makes a new mailbox for any name it has not seen. So Authentik lets
into those apps only people whose user record carries the `aird_mailbox`
attribute, and the "Aird mail profile" mapping signs them in as that mailbox.
Aird sets the attribute when it records a person's own mailbox, and clears it
when the mailbox is removed. Only Aird creates mailboxes.
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

ATTRIBUTE = "aird_mailbox"


def _authentik_name(conn, username: str) -> str:
    try:
        from aird.db.users import get_user_by_username

        user = get_user_by_username(conn, username)
    except Exception:
        user = None
    linked = str((user or {}).get("authentik_username") or "").strip()
    return linked or username


def publish(conn, username: str, address: str) -> bool:
    """Set the person's attribute to address, or remove it when address is empty.

    Best effort: returns False when Authentik is not set up or the change failed.
    """
    if conn is None or not username:
        return False
    try:
        from aird.core.authentik_directory import client_from_conn, directory_enabled

        if not directory_enabled(conn):
            return False
        client = client_from_conn(conn)
        remote = client.get_user(_authentik_name(conn, username))
        if not isinstance(remote, dict) or remote.get("pk") is None:
            logger.warning("Authentik user for %s was not found; mail sign-in not updated", username)
            return False
        attrs = remote.get("attributes") or {}
        if not isinstance(attrs, dict):
            attrs = {}
        wanted = (address or "").strip().lower()
        current = str(attrs.get(ATTRIBUTE) or "").strip().lower()
        if wanted == current and (wanted or ATTRIBUTE not in attrs):
            return True
        if wanted:
            attrs[ATTRIBUTE] = wanted
        else:
            attrs.pop(ATTRIBUTE, None)
        client.update_user(int(remote["pk"]), {"attributes": attrs})
        return True
    except Exception:
        logger.warning("Mail sign-in was not updated in Authentik for %s", username, exc_info=True)
        return False


def publish_own(conn, username: str) -> bool:
    """Publish the address in the person's mailbox row, or clear it without one."""
    from aird.mail import store

    try:
        row = store.mailbox_row(conn, username)
    except Exception:
        logger.debug("mailbox lookup failed", exc_info=True)
        return False
    address = str((row or {}).get("address") or "") if (row or {}).get("stalwart_id") else ""
    return publish(conn, username, address)


def backfill(conn) -> dict:
    """Publish every recorded mailbox. Returns how many were set and failed."""
    from aird.mail import store

    done = failed = 0
    for row in store.list_mailboxes(conn):
        if not row.get("stalwart_id") or not row.get("address"):
            continue
        if publish(conn, str(row["username"]), str(row["address"])):
            done += 1
        else:
            failed += 1
    return {"set": done, "failed": failed}
