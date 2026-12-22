"""username@<mail domain> is the mailbox. The username is the local part."""

from __future__ import annotations

import re

from aird.mail.settings import mail_domain

_LOCAL = re.compile(r"\A[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?\Z")


def mailbox_local(username: str) -> str | None:
    local = (username or "").strip().lower()
    if not local or not _LOCAL.match(local):
        return None
    if local.startswith(".") or ".." in local:
        return None
    return local


def mailbox_address(username: str) -> str | None:
    local = mailbox_local(username)
    if not local:
        return None
    return f"{local}@{mail_domain()}"
