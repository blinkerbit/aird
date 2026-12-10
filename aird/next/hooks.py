"""Hooks old handlers use to let a section's package answer instead (aird/next/<id>).

A section's package may not be merged yet (its branch lands in a merge window),
so a hook whose module isn't there leaves the old behaviour in place:

    if served_by("aird.next.share.guest", "serve_list", self, sid):
        return
    find_room = optional("aird.next.share.p2p", "find_room")
"""

from __future__ import annotations

import importlib
import logging
from typing import Any

logger = logging.getLogger(__name__)


def optional(module: str, name: str) -> Any:
    """``module.name``, or None while that module (or that name in it) isn't there.

    Only a missing section package counts as "not there"; anything else that
    fails to import is a real error and is raised.
    """
    try:
        loaded = importlib.import_module(module)
    except ModuleNotFoundError as exc:
        missing = exc.name or ""
        if missing and (module == missing or module.startswith(missing + ".")):
            return None
        raise
    return getattr(loaded, name, None)


def served_by(module: str, name: str, handler: Any, *args: Any) -> bool:
    """Whether the hook ``module.name(handler, *args)`` answered the request.

    False when the hook isn't there or declines, so the old handler goes on.
    Hooks shouldn't raise; one that does before writing anything is logged and
    the old page is served, and one that already wrote is re-raised (a 500).
    """
    hook = optional(module, name)
    if hook is None:
        return False
    try:
        return bool(hook(handler, *args))
    except Exception:
        if getattr(handler, "_headers_written", False) or getattr(handler, "_write_buffer", None):
            raise
        logger.exception("%s.%s failed; serving the old page", module, name)
        return False
