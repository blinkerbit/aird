"""Automatic tags on a folder listing (``GET /api/files/<folder>``), for the Files rows.

:func:`attach_auto_tags` asks :func:`aird.next.tags.auto.state_tags_for` once
for the whole listing (stored and worked-out tags; switched-off ones and ones
taken off by hand left out) and puts on each entry::

    "auto_tags": [{"key": "chat-attachment", "origin": {"kind", "title", …} | None, "at": ms | None}]

``origin`` is where a history tag came from ("sent in chat Family"), for the
chip's "why" tooltip. The listing also says which tag row each key is
(``auto_tag_ids``), so taking one off an item by hand goes straight to
``DELETE /api/next/tags/<id>/items``; worked-out tags that have no row yet are
left out there and the page asks Tags for it.

Nothing is attached when the person chose "Hide automatic tags"
(``auto_hidden: true``). Paths shared with the person by someone else's tag are
``@owner/path``, as ``shared-with-me`` keys them. Never raises.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from typing import Any

logger = logging.getLogger(__name__)

#: Paths asked about at once in one query.
CHUNK = 400


def _origins(conn: sqlite3.Connection, username: str, keys: list[str]) -> dict[tuple[str, str], tuple[Any, Any]]:
    """{(path, rule key): (origin, at)} for the person's stored automatic tags on these paths."""
    found: dict[tuple[str, str], tuple[Any, Any]] = {}
    for start in range(0, len(keys), CHUNK):
        chunk = keys[start : start + CHUNK]
        marks = ",".join("?" * len(chunk))
        try:
            rows = conn.execute(
                f"""SELECT a.resource_key, ut.system_key, a.origin_json, a.at FROM user_tag_auto a
                    JOIN user_tags ut ON ut.id = a.tag_id
                    WHERE ut.owner_username = ? AND ut.system_key IS NOT NULL AND a.kind = 'file'
                      AND a.resource_key IN ({marks})""",  # noqa: S608 - placeholders only
                (username, *chunk),
            ).fetchall()
        except sqlite3.Error:
            return found
        for path, key, origin, at in rows:
            try:
                parsed = json.loads(origin) if origin else None
            except (TypeError, ValueError):
                parsed = None
            found[(str(path), str(key))] = (parsed if isinstance(parsed, dict) else None, int(at) if at else None)
    return found


def attach_auto_tags(conn: Any, username: str, folder: str, files: list[dict[str, Any]]) -> dict[str, Any]:
    """Put ``auto_tags`` on each listed entry; returns what the listing adds at its top. Never raises."""
    out: dict[str, Any] = {"auto_hidden": False, "auto_tag_ids": {}}
    if conn is None or not username or not files:
        return out
    try:
        from aird.core.security import join_path
        from aird.db.user_tags import normalize_rel_path
        from aird.next.tags import auto

        if auto.hidden(conn, username):
            out["auto_hidden"] = True
            return out
        paths: dict[str, dict[str, Any]] = {}
        for info in files:
            name = str(info.get("name") or "")
            if name:
                paths[join_path(folder, name) if folder else name] = info
        found = auto.state_tags_for(conn, username, "file", list(paths))
        normalized = {path: normalize_rel_path(path) for path in paths}
        origins = _origins(conn, username, sorted({value for value in normalized.values() if value}))
        used: set[str] = set()
        for path, info in paths.items():
            keys = found.get(path) or []
            used.update(keys)
            shown = []
            for key in keys:
                origin, at = origins.get((normalized[path], key), (None, None))
                shown.append({"key": key, "origin": origin, "at": at})
            info["auto_tags"] = shown
        ids: dict[str, int] = {}
        for key in sorted(used):
            tag_id = auto.system_tag_id(conn, username, key, create=False)
            if tag_id is not None:
                ids[key] = int(tag_id)
        out["auto_tag_ids"] = ids
    except Exception:  # noqa: BLE001 - a listing never fails over its tags
        logger.debug("files: automatic tags for the listing unavailable", exc_info=True)
    return out
