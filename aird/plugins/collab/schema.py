"""Central SQLite schema for polls, lists, and meet."""

from __future__ import annotations

import sqlite3

from aird.plugins.collab.chat_access import SCHEMA as CHAT_ACCESS_SCHEMA
from aird.plugins.collab.list_activity import ACTIVITY_SCHEMA
from aird.plugins.collab.lists_db import LISTS_SCHEMA
from aird.plugins.collab.meet_db import MEET_SCHEMA
from aird.plugins.collab.polls_db import POLLS_SCHEMA
from aird.plugins.collab.refs import REFS_SCHEMA
from aird.plugins.collab.slugs import assign_slug

_SCHEMA = POLLS_SCHEMA + LISTS_SCHEMA + MEET_SCHEMA + REFS_SCHEMA + ACTIVITY_SCHEMA + CHAT_ACCESS_SCHEMA


def collab_conn() -> sqlite3.Connection | None:
    import aird.constants as constants_module

    path = getattr(constants_module, "DB_PATH", None)
    if not path:
        return None
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    ensure_collab_schema(conn)
    return conn


def ensure_collab_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(_SCHEMA)
    for table in ("polls", "collab_lists", "meets"):
        cols = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
        if "slug" not in cols:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN slug TEXT")
        if table == "meets":
            from aird.plugins.collab.meet_db import ensure_meet_columns

            ensure_meet_columns(conn)
        if table == "collab_lists" and "notes" not in cols:
            conn.execute("ALTER TABLE collab_lists ADD COLUMN notes TEXT NOT NULL DEFAULT ''")
        if table == "collab_lists" and "allow_forward" not in cols:
            conn.execute(
                "ALTER TABLE collab_lists ADD COLUMN allow_forward INTEGER NOT NULL DEFAULT 0"
            )
        if table == "collab_lists" and "read_only" not in cols:
            conn.execute(
                "ALTER TABLE collab_lists ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0"
            )
        title_col = "question" if table == "polls" else "title"
        missing = conn.execute(
            f"SELECT id, {title_col} FROM {table} WHERE slug IS NULL OR slug = ''"
        ).fetchall()
        for row in missing:
            assign_slug(conn, table, row[0], row[1] or "")
        conn.execute(
            f"CREATE UNIQUE INDEX IF NOT EXISTS idx_{table}_slug ON {table}(slug)"
        )
    item_cols = {row[1] for row in conn.execute("PRAGMA table_info(list_items)")}
    for name, decl in (
        ("notes", "TEXT NOT NULL DEFAULT ''"),
        ("due_at", "TEXT"),
        ("remind_at", "TEXT"),
        ("reminded_at", "TEXT"),
    ):
        if name not in item_cols:
            conn.execute(f"ALTER TABLE list_items ADD COLUMN {name} {decl}")
    if "kind" not in item_cols:
        conn.execute("ALTER TABLE list_items ADD COLUMN kind TEXT NOT NULL DEFAULT 'checkbox'")
        conn.execute(
            "UPDATE list_items SET kind = 'bullet' "
            "WHERE list_id IN (SELECT id FROM collab_lists WHERE kind = 'bullet')"
        )
    item_cols = {row[1] for row in conn.execute("PRAGMA table_info(list_items)")}
    for name, decl in (
        ("depth", "INTEGER NOT NULL DEFAULT 0"),
        ("order_key", "TEXT"),
        ("collapsed", "INTEGER NOT NULL DEFAULT 0"),
        ("version", "INTEGER NOT NULL DEFAULT 1"),
    ):
        if name not in item_cols:
            conn.execute(f"ALTER TABLE list_items ADD COLUMN {name} {decl}")
    # Normalize legacy kinds once columns exist.
    conn.execute("UPDATE list_items SET kind = 'checkbox' WHERE lower(kind) IN ('check', 'todo')")
    conn.execute("UPDATE list_items SET kind = 'paragraph' WHERE lower(kind) IN ('note', 'text')")
    missing_keys = conn.execute(
        "SELECT id, list_id, sort_order FROM list_items WHERE order_key IS NULL OR order_key = ''"
    ).fetchall()
    for row in missing_keys:
        key = f"{int(row['sort_order']):020d}"
        conn.execute("UPDATE list_items SET order_key = ? WHERE id = ?", (key, row["id"]))
    event_cols = {row[1] for row in conn.execute("PRAGMA table_info(list_events)")}
    if event_cols and "rrule" not in event_cols:
        conn.execute("ALTER TABLE list_events ADD COLUMN rrule TEXT NOT NULL DEFAULT ''")
    if event_cols and "group_id" not in event_cols:
        conn.execute("ALTER TABLE list_events ADD COLUMN group_id TEXT NOT NULL DEFAULT ''")
    ensure_planner_columns(conn)
    conn.commit()


#: Planner fields on lines, lists and polls (docs/planner-api.md §2, §3, §5, §7, §9). Additive; NULL means the old default.
PLANNER_SCHEMA = """
CREATE TABLE IF NOT EXISTS list_item_assignees (
    item_id TEXT NOT NULL,
    username TEXT NOT NULL,
    done_at TEXT,
    assigned_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    PRIMARY KEY (item_id, username)
);
CREATE INDEX IF NOT EXISTS idx_list_item_assignees_user ON list_item_assignees(username);
CREATE TABLE IF NOT EXISTS list_item_deps (
    item_id TEXT NOT NULL,
    blocked_by TEXT NOT NULL,
    PRIMARY KEY (item_id, blocked_by)
);
CREATE INDEX IF NOT EXISTS idx_list_item_deps_blocker ON list_item_deps(blocked_by);
CREATE TABLE IF NOT EXISTS list_item_comments (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    list_id TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    edited_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_list_item_comments_item ON list_item_comments(item_id, created_at);
-- Which chats show a card of which line (aird.plugins.collab.line_cards): their live state, never access.
-- list_id: the line's list when the card was posted, so a deleted line's chats are still found.
CREATE TABLE IF NOT EXISTS collab_line_cards (
    conversation_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    list_id TEXT,
    PRIMARY KEY (conversation_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_collab_line_cards_item ON collab_line_cards(item_id);
"""


def ensure_planner_columns(conn: sqlite3.Connection) -> None:
    """Columns and tables the Planner adds (all additive, safe to run again)."""
    conn.executescript(PLANNER_SCHEMA)
    adds = {
        "list_items": (
            ("status", "TEXT"),
            ("priority", "TEXT"),
            ("start_at", "TEXT"),
            ("due_date", "TEXT"),
            ("repeat_rule", "TEXT"),
            ("all_must_finish", "INTEGER NOT NULL DEFAULT 0"),
            ("calendar_title", "TEXT"),
        ),
        "collab_lists": (
            ("view", "TEXT"),
            ("hide_calendar_titles", "INTEGER NOT NULL DEFAULT 0"),
            ("is_template", "INTEGER NOT NULL DEFAULT 0"),
        ),
        "list_participants": (("role", "TEXT"),),
        "polls": (
            ("kind", "TEXT"),
            ("quorum", "INTEGER"),
            ("show_voters", "INTEGER NOT NULL DEFAULT 0"),
            ("decided_at", "TEXT"),
            ("result_json", "TEXT"),
        ),
        "poll_options": (("starts_at", "TEXT"), ("ends_at", "TEXT")),
        "poll_votes": (("rank", "INTEGER"),),
        "collab_line_cards": (("list_id", "TEXT"),),
    }
    for table, columns in adds.items():
        have = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
        if not have:
            continue
        for name, decl in columns:
            if name not in have:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {decl}")
    # After the column above (a table made before it lacks it).
    conn.execute("CREATE INDEX IF NOT EXISTS idx_collab_line_cards_list ON collab_line_cards(list_id)")
