"""Find the packages under ``aird/next`` and plug them into the app.

See :mod:`aird.next` for the hooks a package may define.
"""

from __future__ import annotations

import importlib
import logging
import pkgutil
import sqlite3
from types import ModuleType
from typing import Any

logger = logging.getLogger(__name__)

#: Folders under aird/next that hold data or shared code without hooks.
NOT_PACKAGES = frozenset({"contracts"})
#: Set up first, in this order; the rest follow alphabetically.
FIRST = ("core",)

_found: list[ModuleType] | None = None


def package_name(module: ModuleType) -> str:
    return module.__name__.rsplit(".", 1)[-1]


def discover(*, refresh: bool = False) -> list[ModuleType]:
    """The importable packages under aird/next, ``core`` first. Cached per process."""
    global _found
    if _found is not None and not refresh:
        return list(_found)
    import aird.next as root

    names = sorted(
        info.name
        for info in pkgutil.iter_modules(root.__path__)
        if info.ispkg and info.name not in NOT_PACKAGES and not info.name.startswith("_")
    )
    ordered = [name for name in FIRST if name in names] + [n for n in names if n not in FIRST]
    found: list[ModuleType] = []
    for name in ordered:
        try:
            found.append(importlib.import_module(f"{root.__name__}.{name}"))
        except Exception:
            logger.exception("aird.next.%s failed to import; skipped", name)
    _found = found
    return list(found)


def route_pattern(route: Any) -> str:
    """The URL pattern of a route tuple or ``tornado.web.url``, without the trailing ``$``."""
    regex = getattr(route, "regex", None)
    pattern = regex.pattern if regex is not None else str(route[0])
    return pattern.removesuffix("$")


def ensure_schemas(conn: sqlite3.Connection) -> None:
    """Every package's tables, once. ``main`` runs this before forking workers,
    so the workers' own runs in :func:`register_next` find nothing to do."""
    for module in discover():
        if not hasattr(module, "ensure_schema"):
            continue
        try:
            module.ensure_schema(conn)
        except Exception:
            logger.exception("aird.next.%s: ensure_schema failed", package_name(module))


def register_next(routes: list, conn: sqlite3.Connection | None = None) -> list[str]:
    """Set up every package and append its routes after the existing ones.

    Called once per worker by ``main._build_application`` as its last step, so a
    new route can never shadow an existing URL. A pattern that is already taken
    is logged and skipped. Returns the patterns added.
    """
    from aird.next import live

    if conn is None:
        import aird.constants as constants

        conn = getattr(constants, "DB_CONN", None)
    taken = {route_pattern(route) for route in routes}
    added: list[str] = []
    for module in discover():
        name = package_name(module)
        try:
            if conn is not None and hasattr(module, "ensure_schema"):
                module.ensure_schema(conn)
            new_routes = list(module.routes()) if hasattr(module, "routes") else []
            areas = list(module.live_areas()) if hasattr(module, "live_areas") else []
            for area in areas:
                live.register_area(area)
        except Exception:
            logger.exception("aird.next.%s failed to set up; its routes stay off", name)
            continue
        for route in new_routes:
            pattern = route_pattern(route)
            if pattern in taken:
                logger.error("aird.next.%s: route %s is already taken; skipped", name, pattern)
                continue
            taken.add(pattern)
            routes.append(route)
            added.append(pattern)
    if added:
        logger.info("aird.next routes: %s", ", ".join(added))
    return added
