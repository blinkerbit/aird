"""Personal tags for handlers, which reach the database only through services."""

from __future__ import annotations

import sqlite3
from typing import Any

from aird.db.sync import ThreadSafeConnection
from aird.db.user_tags import (
    MemberValidationError,
    add_link,
    create_tag,
    delete_tag,
    file_tag_matcher,
    format_tag_display,
    list_granted_files,
    list_tags_for_owner,
    normalize_members,
    remove_link,
    update_tag,
)

__all__ = [
    "MemberValidationError",
    "add_link",
    "create_tag",
    "delete_tag",
    "file_tag_matcher",
    "format_tag_display",
    "list_granted_files",
    "list_tags_for_owner",
    "normalize_members",
    "remove_link",
    "update_tag",
    "usable_connection",
]


def usable_connection(conn: Any) -> bool:
    """True for a real connection, plain or the server's thread-safe wrapper."""
    return isinstance(conn, (sqlite3.Connection, ThreadSafeConnection))
