"""Every ``/api/admin/*`` route, one module per admin page."""

from __future__ import annotations

from typing import Any

from aird.next.admin import audit, invites, ldap, mailboxes, plugins, settings, storage, users


def routes() -> list[tuple[str, Any]]:
    out: list[tuple[str, Any]] = []
    for module in (settings, users, invites, mailboxes, plugins, audit, storage, ldap):
        out.extend(module.routes())
    return out
