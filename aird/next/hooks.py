"""Reaching into a section's package (aird/next/<id>) that may not be there.

A section's package may not be merged yet (its branch lands in a merge window),
so a name whose module isn't there is None and the caller keeps its own behaviour:

    find_room = optional("aird.next.share.p2p", "find_room")
"""

from __future__ import annotations

import importlib
from typing import Any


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
