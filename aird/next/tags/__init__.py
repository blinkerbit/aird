"""Tags for the new web app: the reader's user tags, who is on them, and what they label.

Hooks for ``aird.next.register``:

``routes()``
    ``/api/next/tags`` and ``/api/next/tags/<id>[/items]``, groups
    (``/api/next/tags/groups/<id>``, ``/api/refs/groups``), automatic tags
    (``/api/next/tags/auto…``) and the admin's switch (``/api/admin/tags/auto``);
    see :mod:`aird.next.tags.handlers`. Like the old Tags page they need no
    flag or plugin: anyone signed in has tags.
``ensure_schema(conn)``
    The group, exception and automatic-tag tables (:data:`aird.db.user_tags.TAG_TABLES`),
    and ``next_tag_names`` (where each sealed name was sealed; :mod:`aird.next.tags.e2ee`).
    Importing the package's handlers registers the ``tag:<id>`` space kind (flag ``e2ee``).
``jobs()``
    ``tags.auto.backfill`` (flag ``auto_tags``): tags past items a few hundred
    a minute. ``tags.groups.sweep`` (flag ``references``): tells people who
    joined a group what they can now open, and owners who left a chat group
    that it no longer gives access.

User tags live in :mod:`aird.db.user_tags` (``user_tags``,
``user_tag_members``, ``user_tag_links``); the old Tags page, Browse, the
poll, list and meeting dialogs and the shell's tag field all use the same
rows. Groups as people are :mod:`aird.next.tags.groups`; automatic tags
:mod:`aird.next.tags.auto`. Colours are stored as hex and named here by the
theme's tag colours (``TagColor`` in the wire contract; see
:mod:`aird.next.tags.colors`).
"""

from __future__ import annotations

import sqlite3
from typing import Any

#: The flag of the past-items job (default on; see aird.constants.FEATURE_FLAGS).
AUTO_TAGS_FLAG = "auto_tags"
#: The flag of the group sweep: the references feature's (aird.next.flags).
GROUPS_FLAG = "references"


def routes() -> list[Any]:
    from aird.next.tags.handlers import routes as tags_routes

    return tags_routes()


def ensure_schema(conn: sqlite3.Connection) -> None:
    from aird.db.user_tags import ensure_tag_tables

    try:
        conn.execute("SELECT 1 FROM user_tags LIMIT 1")
    except sqlite3.OperationalError:
        # A database without user tags (Aird's init_db makes them, and these with them).
        return
    ensure_tag_tables(conn)
    from aird.next.tags import e2ee

    e2ee.ensure_schema(conn)
    conn.commit()


def jobs() -> list[Any]:
    from aird.next.jobs import Job
    from aird.next.tags import auto, groups

    return [
        Job("tags.auto.backfill", AUTO_TAGS_FLAG, 60.0, auto.run_backfill, first_delay_s=120.0),
        Job("tags.groups.sweep", GROUPS_FLAG, 60.0, groups.run_sweep, first_delay_s=90.0),
    ]
