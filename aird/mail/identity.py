"""The Stalwart mailbox a person opens in Bulwark.

An Aird username can differ from the Authentik login. Bulwark follows the
Authentik login, so calendar copies and invite mail use that mailbox.
"""

from __future__ import annotations

from aird.db.users import get_user_by_username
from aird.mail import store
from aird.mail.address import mailbox_local


def delivery_mailbox(conn, username: str) -> dict | None:
    user = get_user_by_username(conn, username) or {}
    linked = str(user.get("authentik_username") or "").strip()
    names: list[str] = []
    if linked and mailbox_local(linked) and linked.casefold() != str(username or "").casefold():
        names.append(linked)
    if username:
        names.append(username)
    found = None
    for name in names:
        row = store.mailbox_row(conn, name)
        if not row:
            continue
        found = row
        if row.get("service_secret"):
            return row
    return found
