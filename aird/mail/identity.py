"""Each person's own mailbox: their row in the mailboxes table.

The row is the record. An Aird username can differ from the address of the
mailbox it owns (the first admin's Aird username is `test`, their mailbox is
vis@...), so nothing works the address out from the username once a row exists.
Extra mailboxes an admin assigns are in aird.mail.shared.
"""

from __future__ import annotations

from aird.mail import store
from aird.mail.address import mailbox_address


def own_mailbox(conn, username: str) -> dict | None:
    if conn is None or not username:
        return None
    return store.mailbox_row(conn, username)


def own_address(conn, username: str) -> str:
    """The person's mailbox address, or the address they would get."""
    try:
        row = own_mailbox(conn, username)
    except Exception:
        row = None
    if row and row.get("address"):
        return str(row["address"])
    return mailbox_address(username) or ""


def delivery_mailbox(conn, username: str) -> dict | None:
    """The mailbox Aird sends as and files calendar copies in: the person's own."""
    return own_mailbox(conn, username)
