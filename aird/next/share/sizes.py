"""How much each of a person's shares holds, for the "Shared by me" list."""

from __future__ import annotations

import logging
import os
from typing import Any

logger = logging.getLogger(__name__)


def _path_bytes(root: str, rel: str) -> int:
    """Size of one shared path (a file, or a whole folder) under *root*; 0 when it is gone or outside *root*."""
    clean = rel.replace("\\", "/").strip("/")
    if not clean:
        return 0
    base = os.path.realpath(root)
    full = os.path.realpath(os.path.join(base, clean))
    if full != base and not full.startswith(base + os.sep):
        return 0
    try:
        if os.path.isdir(full):
            from aird.core.folder_size import compute_folder_size

            return int(compute_folder_size(full)[0])
        return int(os.path.getsize(full))
    except OSError:
        return 0


def share_sizes(conn: Any, username: str) -> dict[str, Any]:
    """``{"sizes": {share id: bytes}, "totalBytes": n}`` for shares *username* made.

    Tag shares have no fixed size and are left out. A file shared twice is counted once in the
    total, because it is stored once.
    """
    from aird.core.share_root import creator_folder_username_from_share_field, filesystem_root_for_share
    from aird.db.shares import get_all_shares

    sizes: dict[str, int] = {}
    seen: dict[tuple[str, str], int] = {}
    try:
        shares = get_all_shares(conn).values()
    except Exception:
        logger.debug("share sizes: shares unavailable", exc_info=True)
        return {"sizes": {}, "totalBytes": 0}
    for share in shares:
        sid = str(share.get("id") or "").strip()
        if not sid or creator_folder_username_from_share_field(share.get("created_by")) != username:
            continue
        if str(share.get("share_type") or "static") == "tag":
            continue
        root = filesystem_root_for_share(share)
        total = 0
        for path in share.get("paths") or []:
            key = (root, str(path or "").replace("\\", "/").strip("/"))
            if key not in seen:
                seen[key] = _path_bytes(*key)
            total += seen[key]
        sizes[sid] = total
    return {"sizes": sizes, "totalBytes": sum(seen.values())}
