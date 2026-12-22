"""Resolve read/write access granted via per-user tags."""

from __future__ import annotations

import sqlite3

from aird.db.user_tags import (
    ACCESS_NONE,
    ACCESS_READ,
    ACCESS_WRITE,
    KIND_LIST,
    KIND_MEET,
    KIND_POLL,
    normalize_rel_path,
)

__all__ = [
    "ACCESS_NONE",
    "ACCESS_READ",
    "ACCESS_WRITE",
    "collab_may_edit_via_tag",
    "collab_tag_access",
    "file_may_write_via_tag",
    "file_tag_access",
    "list_tag_access",
    "meet_tag_access",
    "poll_tag_access",
]


def collab_tag_access(
    conn: sqlite3.Connection | None,
    *,
    viewer: str,
    organizer: str,
    kind: str,
    resource_id: str,
) -> str:
    if conn is None or not viewer or not organizer or not resource_id:
        return ACCESS_NONE
    viewer = viewer.strip()
    org = organizer.strip()
    if viewer == org:
        return ACCESS_WRITE
    try:
        rows = _links(
            conn,
            """
            SELECT l.tag_id
            FROM user_tags ut
            JOIN user_tag_links l ON l.tag_id = ut.id
            WHERE ut.owner_username = ?
              AND l.kind = ?
              AND l.resource_key = ?
            """,
            (org, kind, resource_id),
        )
    except sqlite3.Error:
        return ACCESS_NONE
    # The viewer is on one of those tags, directly or through a group (aird.next.tags.groups).
    return ACCESS_WRITE if rows and _on_any(conn, viewer, {int(r[0]) for r in rows}) else ACCESS_NONE


def _links(conn: sqlite3.Connection, sql: str, args: tuple) -> list:
    """Links of tags that can give access: automatic tags (``system_key``) never do."""
    try:
        return conn.execute(sql + " AND ut.system_key IS NULL", args).fetchall()
    except sqlite3.OperationalError:
        return conn.execute(sql, args).fetchall()


def _on_any(conn: sqlite3.Connection, viewer: str, tag_ids: set[int]) -> bool:
    from aird.next.tags.groups import includes

    return bool(includes(conn, viewer, tag_ids))


def file_tag_access(
    conn: sqlite3.Connection | None,
    *,
    viewer: str,
    owner_username: str,
    rel_path: str,
) -> str:
    if conn is None or not viewer or not owner_username:
        return ACCESS_NONE
    viewer = viewer.strip()
    owner = owner_username.strip()
    from aird.core.security import collapse_rel

    if collapse_rel(rel_path) is None:
        return ACCESS_NONE
    rel = normalize_rel_path(rel_path)
    if viewer == owner:
        return ACCESS_WRITE
    try:
        rows = _links(
            conn,
            """
            SELECT l.tag_id, l.resource_key
            FROM user_tags ut
            JOIN user_tag_links l ON l.tag_id = ut.id
            WHERE ut.owner_username = ?
              AND l.kind = 'file'
            """,
            (owner,),
        )
    except sqlite3.Error:
        return ACCESS_NONE
    covering: set[int] = set()
    for tag_id, key in rows:
        pattern = normalize_rel_path(key)
        if not pattern:
            continue
        if rel == pattern or (rel and rel.startswith(pattern + "/")):
            covering.add(int(tag_id))
    # The viewer is on one of the tags covering the path, directly or through a group.
    return ACCESS_WRITE if covering and _on_any(conn, viewer, covering) else ACCESS_NONE


def poll_tag_access(conn, viewer, organizer, poll_id: str) -> str:
    return collab_tag_access(
        conn, viewer=viewer, organizer=organizer, kind=KIND_POLL, resource_id=poll_id
    )


def list_tag_access(conn, viewer, organizer, list_id: str) -> str:
    return collab_tag_access(
        conn, viewer=viewer, organizer=organizer, kind=KIND_LIST, resource_id=list_id
    )


def meet_tag_access(conn, viewer, organizer, meet_id: str) -> str:
    return collab_tag_access(
        conn, viewer=viewer, organizer=organizer, kind=KIND_MEET, resource_id=meet_id
    )


def collab_may_edit_via_tag(conn, viewer: str, organizer: str, kind: str, resource_id: str) -> bool:
    return collab_tag_access(
        conn,
        viewer=viewer,
        organizer=organizer,
        kind=kind,
        resource_id=resource_id,
    ) == ACCESS_WRITE


def file_may_write_via_tag(conn, viewer: str, owner: str, rel_path: str) -> bool:
    return file_tag_access(conn, viewer=viewer, owner_username=owner, rel_path=rel_path) == ACCESS_WRITE
