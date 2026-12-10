"""What every admin JSON endpoint shares: the admin check and the audit log.

:class:`AdminJsonHandler` is :class:`~aird.next.core.http.NextJsonHandler` for
admins only. On top of what that base guarantees (401 signed out, 404 while the
``next_shell`` flag is off, XSRF on writes, JSON error bodies), people who are
not admins get ``403 {"error": "forbidden", "detail": "admin_only"}``, the same
rule as the old pages' ``require_admin`` (the role, then the ABAC engine's
``admin.access`` decision when that engine is on).
"""

from __future__ import annotations

import logging
from typing import Any, ClassVar

from aird.next import flags
from aird.next.core.http import ApiError, NextJsonHandler

logger = logging.getLogger(__name__)


class AdminJsonHandler(NextJsonHandler):
    """A JSON endpoint for admins (see the module docstring)."""

    flag: ClassVar[str | None] = flags.NEXT_SHELL
    max_body_bytes: ClassVar[int] = 128 * 1024

    def prepare(self) -> None:
        super().prepare()
        if self._finished:
            return
        if not self.is_admin_user():
            raise ApiError(403, "forbidden", "admin_only")
        if _abac_denies(self):
            raise ApiError(403, "forbidden", "admin_only")

    def audit(self, action: str, details: str = "") -> None:
        """Write one audit row as the signed-in admin; never fails the request."""
        audit(self, action, details)

    @property
    def conn(self) -> Any:
        conn = self.db_conn
        if conn is None:
            raise ApiError(503, "unavailable", "no_database")
        return conn


def _abac_denies(handler: Any) -> bool:
    from aird.utils.util import is_feature_enabled

    if not is_feature_enabled("abac_engine", False):
        return False
    try:
        decision = handler.check_access("admin.access")
    except Exception:
        logger.debug("admin.access check failed", exc_info=True)
        return False
    return bool(decision is not None and decision.is_deny)


def audit(handler: Any, action: str, details: str = "") -> None:
    """One audit row for *action* by the signed-in person, with their address."""
    from aird.db.audit import log_audit
    from aird.handlers.base_handler import get_username_string_for_db

    try:
        log_audit(
            handler.db_conn,
            action,
            username=get_username_string_for_db(handler) or "",
            details=details,
            ip=handler.request.remote_ip,
        )
    except Exception:
        logger.debug("audit %s failed", action, exc_info=True)
