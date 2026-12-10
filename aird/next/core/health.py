"""Health of the aird/next packages, for the admin Overview.

A package may define ``health(conn) -> dict``: JSON-safe, never a secret. The
mail package's follows ``MailHealth``. :func:`reports` collects them, isolating
failures; ``GET /api/admin/health`` sends them to the admin Overview
(aird/next/admin/settings.py). Owned by the foundation session.
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any

from aird.next import register

logger = logging.getLogger(__name__)


def reports(conn: sqlite3.Connection | None) -> list[tuple[str, dict[str, Any]]]:
    """``(package, report)`` for every package with a ``health`` hook."""
    out: list[tuple[str, dict[str, Any]]] = []
    for module in register.discover():
        # Not a package's submodule that happens to be called health (core's is this file).
        hook = getattr(module, "health", None)
        if not callable(hook):
            continue
        name = register.package_name(module)
        try:
            data = hook(conn)
        except Exception:
            logger.exception("aird.next.%s: health() failed", name)
            data = {"error": "health() failed; see the server log"}
        out.append((name, data if isinstance(data, dict) else {"value": data}))
    return out
