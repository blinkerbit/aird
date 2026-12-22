"""Meetings in Admin → Audit log.

A meeting that is deleted or cleared leaves nothing behind in anybody's Meet.
These lines are what stays, for admins only.
"""

from __future__ import annotations

from collections.abc import Mapping


def record(action: str, username: str, meet: Mapping | None = None, *, ip: str | None = None, **more: object) -> None:
    """One line: *username* did *action* to *meet* (a room as a dict or a row)."""
    import aird.constants as constants
    from aird.db.audit import log_audit
    from aird.plugins.meet.e2ee import audit_title

    room = dict(meet) if meet is not None else {}
    # A sealed title (end-to-end) is never written out, not even as its ciphertext.
    said = {"link": room.get("slug"), "starts": room.get("starts_at"), **more, "title": audit_title(room.get("title"))}
    details = " ".join(f"{key}={' '.join(str(value).split())}" for key, value in said.items() if value not in (None, ""))
    log_audit(getattr(constants, "DB_CONN", None), action, username=username, details=details, ip=ip)
