"""Lists persistence."""

from __future__ import annotations

import json
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone

from aird.plugins.collab.acl import can_access, normalize_visibility
from aird.next.tags import groups as tag_groups
from aird.services.user_tag_access import ACCESS_READ, ACCESS_WRITE, list_tag_access
from aird.plugins.collab.slugs import assign_slug
from aird.plugins.collab import chat_access, list_activity
from aird.plugins.collab.list_sync import OPS_SCHEMA, block_type, mid_order
from aird.plugins.collab.status import is_active

LISTS_SCHEMA = """
CREATE TABLE IF NOT EXISTS collab_lists (
    id TEXT PRIMARY KEY,
    organizer TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'todo',
    visibility TEXT NOT NULL DEFAULT 'public',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    allow_forward INTEGER NOT NULL DEFAULT 0,
    read_only INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS list_items (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    labels_json TEXT NOT NULL DEFAULT '[]',
    notes TEXT NOT NULL DEFAULT '',
    due_at TEXT,
    remind_at TEXT,
    reminded_at TEXT,
    kind TEXT NOT NULL DEFAULT 'checkbox',
    depth INTEGER NOT NULL DEFAULT 0,
    order_key TEXT,
    collapsed INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(list_id) REFERENCES collab_lists(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_list_items_list ON list_items(list_id);
CREATE TABLE IF NOT EXISTS list_participants (
    list_id TEXT NOT NULL,
    username TEXT NOT NULL,
    UNIQUE(list_id, username)
);
CREATE TABLE IF NOT EXISTS list_share_exclusions (
    list_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (list_id, username)
);
CREATE TABLE IF NOT EXISTS list_groups (
    id TEXT PRIMARY KEY,
    owner_username TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_list_groups_owner ON list_groups(owner_username);
CREATE TABLE IF NOT EXISTS list_group_items (
    owner_username TEXT NOT NULL,
    list_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    UNIQUE(owner_username, list_id)
);
CREATE TABLE IF NOT EXISTS list_group_participants (
    group_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (group_id, username)
);
CREATE TABLE IF NOT EXISTS list_item_members (
    item_id TEXT NOT NULL,
    list_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (item_id, username)
);
CREATE INDEX IF NOT EXISTS idx_list_item_members_list ON list_item_members(list_id);
CREATE TABLE IF NOT EXISTS list_events (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL,
    item_id TEXT,
    organizer TEXT NOT NULL,
    title TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    meet_id TEXT,
    rrule TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    group_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_list_events_list ON list_events(list_id);
""" + OPS_SCHEMA


#: Roles the owner may give on ``list_participants.role`` (NULL: an editor, as before roles).
ROLE_VALUES = ("editor", "commenter", "viewer")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_stamp(value) -> str | None:
    """Empty clears the time. A bad value raises ValueError."""
    raw = str(value or "").strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        when = datetime.fromisoformat(raw)
    except ValueError as err:
        raise ValueError("Invalid time") from err
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when.astimezone(timezone.utc).isoformat()


def _sealed(value) -> bool:
    """A sealed value (an end-to-end list's field, docs/e2ee-format.md §6.1): stored whole, never clipped or read."""
    from aird.next.lists import e2ee

    return e2ee.sealed_ok(value)


def _e2e(conn: sqlite3.Connection, list_id: str) -> bool:
    """Whether the list is end-to-end (never with the ``e2ee`` flag off)."""
    from aird.next.lists import e2ee

    return e2ee.is_e2e(conn, list_id)


def _plain_refused(conn: sqlite3.Connection, list_id: str, values: dict) -> bool:
    """A plain value for an end-to-end list (the old routes answer None, as for no access)."""
    from aird.next.lists import e2ee

    return e2ee.plain_refused(conn, list_id, values)


def _note(value) -> str:
    if _sealed(value):
        return str(value)
    return str(value or "").strip()[:4000]


def preview_path(list_id: str, item_id: str = "") -> str:
    """Address of the live list. The path carries no item text."""
    from urllib.parse import quote

    path = f"/lists/{quote(str(list_id or ''), safe='')}/preview"
    item = _named(item_id)
    if item:
        path += "?item=" + quote(item, safe="")
    return path


def preview_url(list_id: str, item_id: str = "") -> str:
    try:
        from aird.services.email_service import public_base_url

        base = public_base_url().rstrip("/")
    except Exception:
        base = ""
    path = preview_path(list_id, item_id)
    return f"{base}{path}" if base else path


def event_notice(list_id: str, item_id: str = "", join: str = "") -> str:
    """Join link and the live list link."""
    lines = []
    if join:
        lines.append(f"Join: {join}")
    if _named(list_id):
        lines.append(f"List: {preview_url(list_id, item_id)}")
    return "\n".join(lines)


def _item_lines(conn: sqlite3.Connection, list_id: str, item_id: str = "") -> list[str]:
    rows = conn.execute(
        "SELECT id, text, depth FROM list_items WHERE list_id = ? "
        "ORDER BY COALESCE(order_key, printf('%020d', sort_order)), created_at",
        (list_id,),
    ).fetchall()
    items = [{"id": row["id"], "text": row["text"], "depth": int(row["depth"] or 0)} for row in rows]
    chosen = _scoped_items(items, item_id)
    if not chosen:
        return []
    base = int(chosen[0].get("depth") or 0)
    lines = []
    for item in chosen:
        text = str(item.get("text") or "").splitlines()[0][:200]
        if not text:
            continue
        depth = max(0, int(item.get("depth") or 0) - base)
        lines.append(("  " * depth) + text)
    return lines


def _group_list_titles(conn: sqlite3.Connection, group_id: str) -> list[str]:
    row = conn.execute(
        "SELECT owner_username FROM list_groups WHERE id = ?", (group_id,)
    ).fetchone()
    if not row:
        return []
    titles = []
    for item in conn.execute(
        """SELECT l.title FROM list_group_items i
           JOIN collab_lists l ON l.id = i.list_id
           WHERE i.owner_username = ? AND i.group_id = ?
           ORDER BY l.title COLLATE NOCASE""",
        (row["owner_username"], group_id),
    ):
        title = str(item["title"] or "").strip()
        if title and not _sealed(title):
            titles.append(title)
    return titles


def invite_text(
    conn: sqlite3.Connection,
    list_id: str = "",
    item_id: str = "",
    group_id: str = "",
    join: str = "",
) -> str:
    """Text the guest receives: the contained lines, then the links.

    An end-to-end list sends no lines and no titles (they are sealed): only
    "You're invited — open Aird" and the links.
    """
    lines: list[str] = []
    lid = _named(list_id)
    iid = _named(item_id)
    gid = _named(group_id)
    if lid and _e2e(conn, lid):
        from aird.next.lists import e2ee

        lines.append(e2ee.INVITE_TEXT)
    elif gid and not lid:
        titles = _group_list_titles(conn, gid)
        if titles:
            lines.append("Lists:")
            lines.extend(f"- {title}" for title in titles)
    elif lid:
        body = _item_lines(conn, lid, iid)
        if body:
            lines.append("Item:" if iid else "Items:")
            lines.extend(body)
    notice = event_notice(lid, iid, join)
    if notice:
        if lines:
            lines.append("")
        lines.append(notice)
    return "\n".join(lines)


def _scoped_items(items: list[dict], item_id: str) -> list[dict]:
    target = _named(item_id)
    if not target:
        return list(items)
    start = next((index for index, item in enumerate(items) if item.get("id") == target), -1)
    if start < 0:
        return []
    base = int(items[start].get("depth") or 0)
    chosen = [items[start]]
    for item in items[start + 1 :]:
        if int(item.get("depth") or 0) <= base:
            break
        chosen.append(item)
    return chosen


def list_preview(conn: sqlite3.Connection, list_id: str, username: str, item_id: str = "") -> dict | None:
    """Current list, for someone who can already open it (an end-to-end list's lines are sealed: none are shown)."""
    detail = list_detail(conn, list_id, username)
    if not detail:
        return None
    if _e2e(conn, list_id):
        return {"title": "", "open_path": f"/lists?id={list_id}", "items": [], "more": 0, "e2e": True}
    rows = _scoped_items(detail.get("items") or [], item_id)
    base = int(rows[0].get("depth") or 0) if rows else 0
    shown = []
    for item in rows[:40]:
        kind = _row_kind(item)
        text = str(item.get("text") or "").splitlines()[0][:500]
        shown.append({
            "text": text,
            "done": bool(item.get("done")),
            "kind": kind,
            "depth": max(0, int(item.get("depth") or 0) - base),
        })
    target = _named(item_id)
    open_path = f"/lists?id={list_id}"
    if target:
        from urllib.parse import quote

        open_path += "&note=" + quote(target, safe="")
    return {
        "title": str(detail.get("title") or "List"),
        "open_path": open_path,
        "items": shown,
        "more": max(0, len(rows) - len(shown)),
    }


def item_kind(value, fallback: str = "checkbox") -> str:
    return block_type(value, fallback)


def clip_item_text(kind: str, value) -> str:
    if _sealed(value):
        return str(value)
    body = str(value or "").strip()
    return body[:8000]


def _row_kind(item) -> str:
    if isinstance(item, sqlite3.Row):
        return item_kind(item["kind"]) if "kind" in item.keys() else "checkbox"
    return item_kind(item.get("kind") or item.get("type"))


def _preview_rows(items) -> list[dict]:
    out = []
    for item in items:
        if len(out) >= 3:
            break
        kind = _row_kind(item)
        raw = str(item["text"] or "").strip()
        title = raw.splitlines()[0][:80] if raw else ""
        if not title:
            continue
        out.append({"id": item["id"], "kind": kind, "type": kind, "title": title})
    return out


def _progress_from_items(items) -> dict:
    checks = []
    for item in items:
        kind = _row_kind(item)
        done = bool(item["done"] if isinstance(item, sqlite3.Row) else item.get("done"))
        if kind == "checkbox":
            checks.append(done)
    return {"done": sum(1 for done in checks if done), "total": len(checks)}


def _new_id() -> str:
    return secrets.token_urlsafe(12)


def _participants(conn: sqlite3.Connection, list_id: str) -> set[str]:
    rows = conn.execute(
        "SELECT username FROM list_participants WHERE list_id = ?", (list_id,)
    ).fetchall()
    return {str(r[0]) for r in rows}


def shared_with_usernames(conn: sqlite3.Connection, list_id: str) -> list[str]:
    """People invited on the list, plus people in chats the list was sent to."""
    row = conn.execute(
        "SELECT organizer FROM collab_lists WHERE id = ?", (list_id,)
    ).fetchone()
    if not row:
        return []
    organizer = str(row["organizer"] or "")
    names = set(_participants(conn, list_id))
    try:
        refs = conn.execute(
            "SELECT conversation_id, created_by FROM collab_conv_refs WHERE kind = 'list' AND artifact_id = ?",
            (list_id,),
        ).fetchall()
    except sqlite3.Error:
        refs = []
    try:
        from aird.plugins.chat import db as chat_db
    except Exception:
        chat_db = None
    if chat_db is not None:
        for ref in refs:
            cid = str(ref["conversation_id"] or "")
            actor = str(ref["created_by"] or "") or organizer
            if not cid or not actor:
                continue
            try:
                members = chat_db.members_of(actor, cid)
            except Exception:
                continue
            for member in members:
                name = str(member.get("username") or "").strip()
                if name:
                    names.add(name)
    names.discard(organizer)
    names.discard("")
    try:
        hidden = conn.execute(
            "SELECT username FROM list_share_exclusions WHERE list_id = ?",
            (list_id,),
        ).fetchall()
    except sqlite3.OperationalError:
        hidden = []
    excluded = {str(row[0]).lower() for row in hidden}
    names = {name for name in names if name.lower() not in excluded}
    return sorted(names, key=str.lower)


def _replace_participants(conn: sqlite3.Connection, list_id: str, organizer: str, participants: list[str]) -> list[str]:
    """Store the explicit share list. The organizer row stays so private lists still open; people kept keep their roles."""
    roles = _roles(conn, list_id)
    names: list[str] = []
    seen: set[str] = set()
    for raw in participants or []:
        name = str(raw or "").strip()
        key = name.lower()
        if not name or key == organizer.lower() or key in seen:
            continue
        seen.add(key)
        names.append(name)
    conn.execute("DELETE FROM list_participants WHERE list_id = ?", (list_id,))
    conn.execute(
        "INSERT OR IGNORE INTO list_participants (list_id, username) VALUES (?,?)",
        (list_id, organizer),
    )
    for name in names:
        conn.execute(
            "INSERT OR IGNORE INTO list_participants (list_id, username, role) VALUES (?,?,?)",
            (list_id, name, roles.get(name.casefold())),
        )
    return names


def _roles(conn: sqlite3.Connection, list_id: str) -> dict[str, str]:
    """Roles the owner gave (docs/planner-api.md §3), by casefolded name; people without one are editors."""
    try:
        rows = conn.execute(
            "SELECT username, role FROM list_participants WHERE list_id = ? AND role IS NOT NULL", (list_id,)
        ).fetchall()
    except sqlite3.OperationalError:
        return {}
    return {str(row[0]).casefold(): str(row[1]) for row in rows if str(row[1] or "") in ROLE_VALUES}


def _explicit_role(conn: sqlite3.Connection, list_id: str, username: str) -> str | None:
    name = _named(username)
    if not name:
        return None
    try:
        row = conn.execute(
            "SELECT role FROM list_participants WHERE list_id = ? AND lower(username) = lower(?) AND role IS NOT NULL LIMIT 1",
            (list_id, name),
        ).fetchone()
    except sqlite3.OperationalError:
        return None
    role = str(row[0] or "") if row is not None else ""
    return role if role in ROLE_VALUES else None


def list_role(conn: sqlite3.Connection, row: sqlite3.Row, username: str) -> str | None:
    """*username*'s role on the list (owner, editor, commenter, viewer), or None when they can't open it.

    Today's rules map to roles: the organizer is the owner; on a read-only list
    everyone else is a viewer; a role the owner gave wins; people who may edit
    the list are editors; line people (who may edit only their lines) are
    commenters elsewhere; everyone else who may open it is a viewer.
    """
    if row["organizer"] == username:
        return "owner"
    if not _user_may_view(conn, row, username):
        return None
    if _is_read_only(row):
        return "viewer"
    explicit = _explicit_role(conn, str(row["id"]), username)
    if explicit:
        return explicit
    if _user_may_edit_items(conn, row, username):
        return "editor"
    if _is_item_member_of_list(conn, str(row["id"]), username):
        return "commenter"
    return "viewer"


def participant_roles(conn: sqlite3.Connection, row: sqlite3.Row) -> dict[str, str]:
    """``{username: role}`` of the list's participants (the owner sees this)."""
    organizer = str(row["organizer"] or "")
    given = _roles(conn, str(row["id"]))
    out: dict[str, str] = {}
    for name in sorted(_participants(conn, str(row["id"])), key=str.casefold):
        if not name or _same_name(name, organizer):
            continue
        out[name] = "viewer" if _is_read_only(row) else given.get(name.casefold(), "editor")
    return out


def may_act(conn: sqlite3.Connection, row: sqlite3.Row, item_id: str, username: str) -> bool:
    """Take, drop, finish and comment: owners, editors, commenters and the line's own people (not viewers)."""
    role = list_role(conn, row, username)
    if role in ("owner", "editor", "commenter"):
        return True
    return role is not None and not _is_read_only(row) and _is_item_member(conn, item_id, username)


def set_roles(conn: sqlite3.Connection, list_id: str, username: str, roles: dict[str, str | None]) -> list[str] | None:
    """The owner gives roles (``{name: editor|commenter|viewer|None}``); people not on the list yet are added.

    Returns who was added, or None when *username* isn't the owner.
    """
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or row["organizer"] != username:
        return None
    organizer = str(row["organizer"] or "")
    have = {name.casefold(): name for name in _participants(conn, list_id)}
    added: list[str] = []
    conn.execute("INSERT OR IGNORE INTO list_participants (list_id, username) VALUES (?,?)", (list_id, organizer))
    for raw, role in roles.items():
        name = _named(raw)
        if not name or _same_name(name, organizer):
            continue
        value = role if role in ROLE_VALUES else None
        if name.casefold() in have:
            conn.execute(
                "UPDATE list_participants SET role = ? WHERE list_id = ? AND lower(username) = lower(?)", (value, list_id, name)
            )
            continue
        conn.execute("INSERT OR IGNORE INTO list_participants (list_id, username, role) VALUES (?,?,?)", (list_id, name, value))
        try:
            conn.execute("DELETE FROM list_share_exclusions WHERE list_id = ? AND lower(username) = lower(?)", (list_id, name))
        except sqlite3.OperationalError:
            pass
        have[name.casefold()] = name
        added.append(name)
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (_now(), list_id))
    conn.commit()
    if added:
        list_activity.tell_shared(conn, list_id, username, set(added))
        _members_changed(conn, list_id)
    return added


def set_planner_list(
    conn: sqlite3.Connection,
    list_id: str,
    *,
    view: str | None = None,
    hide_calendar_titles: bool | None = None,
    is_template: bool | None = None,
) -> bool:
    """The Planner's list settings (docs/planner-api.md §5, §7); the caller checked who may. Returns whether titles' hiding changed."""
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if row is None:
        return False
    keys = row.keys()
    hide_changed = False
    if view is not None:
        conn.execute("UPDATE collab_lists SET view = ? WHERE id = ?", (view, list_id))
    if is_template is not None:
        conn.execute("UPDATE collab_lists SET is_template = ? WHERE id = ?", (1 if is_template else 0, list_id))
    if hide_calendar_titles is not None:
        before = bool(row["hide_calendar_titles"]) if "hide_calendar_titles" in keys else False
        hide_changed = before != bool(hide_calendar_titles)
        conn.execute("UPDATE collab_lists SET hide_calendar_titles = ? WHERE id = ?", (1 if hide_calendar_titles else 0, list_id))
        if hide_calendar_titles:
            # The plain titles the device sent for calendars go: entries say "Aird task" now.
            conn.execute("UPDATE list_items SET calendar_title = NULL WHERE list_id = ?", (list_id,))
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (_now(), list_id))
    conn.commit()
    if hide_changed:
        _sync_list_tasks_calendar(conn, list_id)
    return hide_changed


def _sync_list_tasks_calendar(conn, list_id: str, actor: str = "") -> None:
    """The list's title or ``hideCalendarTitles`` changed: its dated tasks' calendar entries again (aird.mail.bridge)."""
    try:
        from aird.mail.bridge import on_list_tasks

        on_list_tasks(conn, list_id, actor=actor)
    except Exception:
        import logging

        logging.getLogger(__name__).debug("list calendar re-sync failed for %s", list_id, exc_info=True)


def _prune_assignees(conn: sqlite3.Connection, list_id: str) -> None:
    """People who can't open the list now come off its open tasks (docs/planner-api.md §3)."""
    try:
        from aird.next.lists import tasks

        tasks.prune_assignees(conn, list_id)
    except Exception:  # noqa: BLE001 - the change that took their access stands either way
        import logging

        logging.getLogger(__name__).warning("lists: could not take people off the tasks of %s", list_id, exc_info=True)


def _sync_share_exclusions(
    conn: sqlite3.Connection,
    list_id: str,
    organizer: str,
    previously_visible: set[str],
    kept: list[str],
) -> None:
    """Hide people who were listed and then removed, including names that arrived through chat."""
    kept_keys = {name.lower() for name in kept}
    for name in previously_visible:
        if not name or name.lower() == organizer.lower():
            continue
        if name.lower() in kept_keys:
            conn.execute(
                "DELETE FROM list_share_exclusions WHERE list_id = ? AND username = ?",
                (list_id, name),
            )
        else:
            conn.execute(
                "INSERT OR IGNORE INTO list_share_exclusions (list_id, username) VALUES (?,?)",
                (list_id, name),
            )
    for name in kept:
        conn.execute(
            "DELETE FROM list_share_exclusions WHERE list_id = ? AND lower(username) = lower(?)",
            (list_id, name),
        )


def _named(username: str) -> str:
    return str(username or "").strip()


def _same_name(left: str, right: str) -> bool:
    return _named(left).casefold() == _named(right).casefold()


def _has_name(username: str, names) -> bool:
    return any(_same_name(username, name) for name in names)


def _is_item_member_of_list(conn: sqlite3.Connection, list_id: str, username: str) -> bool:
    name = _named(username)
    if not name:
        return False
    try:
        row = conn.execute(
            "SELECT 1 FROM list_item_members WHERE list_id = ? AND username = ? COLLATE NOCASE LIMIT 1",
            (list_id, name),
        ).fetchone()
    except sqlite3.OperationalError:
        return False
    # Or one of my groups is on one of its lines' people.
    return row is not None or tag_groups.line_grants_in_list(conn, list_id, name)


def _is_item_member(conn: sqlite3.Connection, item_id: str, username: str) -> bool:
    name = _named(username)
    if not name:
        return False
    try:
        row = conn.execute(
            "SELECT 1 FROM list_item_members WHERE item_id = ? AND username = ? COLLATE NOCASE LIMIT 1",
            (item_id, name),
        ).fetchone()
    except sqlite3.OperationalError:
        return False
    # Or one of my groups is on the line's people.
    return row is not None or tag_groups.people_group_grants(conn, "line", item_id, name)


def _members_by_item(conn: sqlite3.Connection, list_id: str) -> dict[str, list[str]]:
    try:
        rows = conn.execute(
            "SELECT item_id, username FROM list_item_members WHERE list_id = ? ORDER BY username COLLATE NOCASE",
            (list_id,),
        ).fetchall()
    except sqlite3.OperationalError:
        return {}
    grouped: dict[str, list[str]] = {}
    for row in rows:
        grouped.setdefault(str(row["item_id"]), []).append(str(row["username"]))
    return grouped


def involved_usernames(conn: sqlite3.Connection, list_id: str) -> list[str]:
    """Organizer, people invited to the list, and people invited to any item."""
    row = conn.execute(
        "SELECT organizer FROM collab_lists WHERE id = ?", (list_id,)
    ).fetchone()
    if not row:
        return []
    names = {_named(row["organizer"])}
    names.update(shared_with_usernames(conn, list_id))
    for people in _members_by_item(conn, list_id).values():
        names.update(people)
    names.discard("")
    return sorted(names, key=str.lower)


def _group_grants_list(conn: sqlite3.Connection, list_id: str, username: str) -> bool:
    if not list_id or not username:
        return False
    try:
        row = conn.execute(
            """
            SELECT 1
            FROM list_group_items i
            JOIN list_groups g ON g.id = i.group_id AND g.owner_username = i.owner_username
            JOIN list_group_participants p ON p.group_id = g.id
            WHERE i.list_id = ? AND lower(p.username) = lower(?)
            LIMIT 1
            """,
            (list_id, username),
        ).fetchone()
    except sqlite3.OperationalError:
        return False
    return row is not None


def _filed_group_id(conn: sqlite3.Connection, list_id: str, username: str) -> str:
    """The viewer's own filing, or the shared group that lets them open this list."""
    filed = conn.execute(
        "SELECT group_id FROM list_group_items WHERE owner_username = ? AND list_id = ?",
        (username, list_id),
    ).fetchone()
    if filed and filed[0]:
        return str(filed[0])
    try:
        shared = conn.execute(
            """SELECT i.group_id FROM list_group_items i
               JOIN list_groups g ON g.id = i.group_id AND g.owner_username = i.owner_username
               JOIN list_group_participants p ON p.group_id = g.id
               WHERE i.list_id = ? AND lower(p.username) = lower(?)
               LIMIT 1""",
            (list_id, username),
        ).fetchone()
    except sqlite3.OperationalError:
        return ""
    return str(shared[0]) if shared else ""


def _groups_for_user(conn: sqlite3.Connection, username: str) -> list[dict]:
    """Groups this person owns, then groups shared with them."""
    rows: list[dict] = []
    seen: set[str] = set()
    for group in conn.execute(
        "SELECT * FROM list_groups WHERE owner_username = ? ORDER BY sort_order, name",
        (username,),
    ):
        seen.add(str(group["id"]))
        rows.append(
            {
                "id": group["id"],
                "name": group["name"],
                "sort_order": group["sort_order"],
                "can_edit": True,
            }
        )
    try:
        shared = conn.execute(
            """SELECT g.* FROM list_groups g
               JOIN list_group_participants p ON p.group_id = g.id
               WHERE lower(p.username) = lower(?)
               ORDER BY g.name COLLATE NOCASE""",
            (username,),
        ).fetchall()
    except sqlite3.OperationalError:
        shared = []
    for group in shared:
        if str(group["id"]) in seen:
            continue
        rows.append(
            {
                "id": group["id"],
                "name": group["name"],
                "sort_order": group["sort_order"],
                "can_edit": False,
            }
        )
    return rows


def _is_share_excluded(conn: sqlite3.Connection, list_id: str, username: str) -> bool:
    name = _named(username)
    if not name:
        return False
    try:
        row = conn.execute(
            "SELECT 1 FROM list_share_exclusions WHERE list_id = ? AND lower(username) = lower(?) LIMIT 1",
            (list_id, name),
        ).fetchone()
    except sqlite3.OperationalError:
        return False
    return row is not None


def _user_may_view(conn: sqlite3.Connection, row: sqlite3.Row, username: str) -> bool:
    if row["organizer"] == username:
        return True
    if _is_share_excluded(conn, row["id"], username):
        return False
    if can_access(
        visibility=row["visibility"],
        organizer=row["organizer"],
        username=username,
        participants=_participants(conn, row["id"]),
    ):
        return True
    if _is_item_member_of_list(conn, row["id"], username):
        return True
    if _group_grants_list(conn, row["id"], username):
        return True
    if chat_access.live_grant(conn, "list", str(row["id"]), username):
        return True
    # One of my groups (a chat group, an access tag, an organization group) is on the list's people.
    if tag_groups.people_group_grants(conn, "list", str(row["id"]), username):
        return True
    level = list_tag_access(conn, username, row["organizer"], row["id"])
    return level in (ACCESS_READ, ACCESS_WRITE)


def user_may_share(conn: sqlite3.Connection, list_id: str, username: str) -> bool:
    """Author can always pass a list on. Others only after the author enables forwarding."""
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return False
    if row["organizer"] == username:
        return True
    if "allow_forward" not in row.keys():
        return False
    return bool(row["allow_forward"])


def add_people(conn: sqlite3.Connection, list_id: str, username: str, names: list[str]) -> list[str] | None:
    """Give *names* access to a list the way sharing does ("Give people here access?").

    Anyone who may pass the list on (its owner, or anyone when the owner allows
    it) may add people; nobody is taken off. Returns who was added, or None when
    *username* may not share it.
    """
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not user_may_share(conn, list_id, username):
        return None
    organizer = str(row["organizer"] or "")
    have = {name.casefold() for name in _participants(conn, list_id)}
    added: list[str] = []
    for raw in names or []:
        name = _named(raw)
        if not name or name.casefold() in have or _same_name(name, organizer):
            continue
        have.add(name.casefold())
        added.append(name)
    if not added:
        return []
    conn.execute("INSERT OR IGNORE INTO list_participants (list_id, username) VALUES (?,?)", (list_id, organizer))
    for name in added:
        conn.execute("INSERT OR IGNORE INTO list_participants (list_id, username) VALUES (?,?)", (list_id, name))
        try:
            conn.execute("DELETE FROM list_share_exclusions WHERE list_id = ? AND lower(username) = lower(?)", (list_id, name))
        except sqlite3.OperationalError:
            pass
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (_now(), list_id))
    conn.commit()
    list_activity.tell_shared(conn, list_id, username, set(added))
    _members_changed(conn, list_id)
    return added


def _is_read_only(row: sqlite3.Row) -> bool:
    if "read_only" not in row.keys():
        return False
    return bool(row["read_only"])


def _user_may_edit_items(conn: sqlite3.Connection, row: sqlite3.Row, username: str) -> bool:
    """Organizer can always edit. Read-only blocks everyone else. A read tag cannot edit."""
    if row["organizer"] == username:
        return True
    if _is_read_only(row) or not _user_may_view(conn, row, username):
        return False
    if _explicit_role(conn, str(row["id"]), username) in ("commenter", "viewer"):
        # The owner made them a commenter or viewer (docs/planner-api.md §3).
        return False
    if can_access(
        visibility=row["visibility"],
        organizer=row["organizer"],
        username=username,
        participants=_participants(conn, row["id"]),
    ):
        return True
    # A group chat that includes people who join later: its members edit like people invited.
    if chat_access.live_grant(conn, "list", str(row["id"]), username):
        return True
    # A group on the list's people (a chat group, an access tag, an organization group): its members edit like people invited.
    if tag_groups.people_group_grants(conn, "list", str(row["id"]), username):
        return True
    return list_tag_access(conn, username, row["organizer"], row["id"]) == ACCESS_WRITE


def _user_may_edit_item(conn: sqlite3.Connection, row: sqlite3.Row, item_id: str, username: str) -> bool:
    """Full list editors can edit every item. An item invite can edit that item."""
    if _user_may_edit_items(conn, row, username):
        return True
    if _is_read_only(row) or _explicit_role(conn, str(row["id"]), username) == "viewer":
        return False
    return _is_item_member(conn, item_id, username)


def list_lists_for_user(conn: sqlite3.Connection, username: str) -> list[dict]:
    rows = conn.execute(
        "SELECT * FROM collab_lists ORDER BY updated_at DESC LIMIT 200"
    ).fetchall()
    out = []
    for row in rows:
        if _user_may_view(conn, row, username):
            out.append(_list_row(row))
    _mark_sealed(conn, out)
    return out


def _mark_sealed(conn: sqlite3.Connection, rows: list[dict]) -> None:
    """The old routes serve the old Android app: end-to-end lists say ``"e2e": "required-app-update"``."""
    from aird.next.lists import e2ee

    sealed = e2ee.e2e_ids(conn, [str(row.get("id") or "") for row in rows])
    for row in rows:
        if str(row.get("id") or "") in sealed:
            row["e2e"] = e2ee.REQUIRED_APP_UPDATE


def get_list(conn: sqlite3.Connection, list_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row:
        return None
    return _list_row(row)


def list_detail(conn: sqlite3.Connection, list_id: str, username: str) -> dict | None:
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return None
    data = _list_row(row)
    items = conn.execute(
        "SELECT * FROM list_items WHERE list_id = ? "
        "ORDER BY COALESCE(order_key, printf('%020d', sort_order)), created_at",
        (list_id,),
    ).fetchall()
    member_map = _members_by_item(conn, list_id)
    event_counts: dict[str, int] = {}
    list_events = 0
    for item_id, count in conn.execute(
        "SELECT COALESCE(item_id, ''), COUNT(*) FROM list_events WHERE list_id = ? GROUP BY COALESCE(item_id, '')",
        (list_id,),
    ):
        if item_id:
            event_counts[str(item_id)] = int(count)
        else:
            list_events += int(count)
    full_edit = _user_may_edit_items(conn, row, username)
    data["items"] = []
    planner = _planner_parts(conn, list_id, items)
    for item in items:
        packed = _item_row(item)
        if planner is not None:
            # The Planner's fields for the Android app (docs/planner-api.md §2); old apps ignore them.
            packed.update(planner.get(str(item["id"]), {}))
        packed["members"] = member_map.get(item["id"], [])
        packed["event_count"] = event_counts.get(item["id"], 0)
        packed["can_edit"] = full_edit or (
            not _is_read_only(row) and _has_name(username, packed["members"])
        )
        data["items"].append(packed)
    data["event_count"] = list_events
    data["participants"] = sorted(_participants(conn, list_id))
    data["involved"] = involved_usernames(conn, list_id)
    data["progress"] = _progress_from_items(data["items"])
    data["active"] = is_active("list", data)
    data["group_id"] = _filed_group_id(conn, list_id, username)
    data["may_share"] = user_may_share(conn, list_id, username)
    data["can_edit"] = _user_may_edit_items(conn, row, username)
    _mark_sealed(conn, [data])
    return data


def create_list(
    conn: sqlite3.Connection,
    *,
    organizer: str,
    title: str,
    kind: str,
    visibility: str,
    items: list[dict],
    participants: list[str] | None = None,
    slug: str | None = None,
    notes: str = "",
    list_id: str | None = None,
) -> dict:
    """A new list. *list_id*: an id claimed for an end-to-end list (its fields come sealed; see aird.next.lists.e2ee)."""
    list_id = list_id or _new_id()
    now = _now()
    k = "bullet" if str(kind).strip().lower() == "bullet" else "todo"
    vis = normalize_visibility(visibility)
    conn.execute(
        "INSERT INTO collab_lists (id, organizer, title, kind, visibility, created_at, updated_at, notes) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (list_id, organizer, title.strip(), k, vis, now, now, _note(notes)),
    )
    prev_key = None
    for i, raw in enumerate(items):
        text = str((raw or {}).get("text") or "").strip()
        if not text:
            continue
        labels = (raw or {}).get("labels") or []
        if not isinstance(labels, list):
            labels = []
        row_kind = item_kind(
            (raw or {}).get("type") or (raw or {}).get("kind"),
            "bullet" if k == "bullet" else "checkbox",
        )
        body = clip_item_text(row_kind, text)
        if not body:
            continue
        due = parse_stamp((raw or {}).get("due_at")) if row_kind == "checkbox" and (raw or {}).get("due_at") else None
        remind = parse_stamp((raw or {}).get("remind_at")) if row_kind == "checkbox" and (raw or {}).get("remind_at") else None
        order_key = (raw or {}).get("order_key") or mid_order(prev_key, None, organizer)
        prev_key = order_key
        conn.execute(
            "INSERT INTO list_items (id, list_id, text, done, sort_order, labels_json, notes, due_at, remind_at, created_at, updated_at, kind, depth, order_key, collapsed, version) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                _new_id(),
                list_id,
                body,
                1 if row_kind == "checkbox" and (raw or {}).get("done") else 0,
                i,
                json.dumps(labels),
                _note((raw or {}).get("notes")),
                due,
                remind or due,
                now,
                now,
                row_kind,
                max(0, min(5, int((raw or {}).get("depth") or 0))),
                order_key,
                1 if (raw or {}).get("collapsed") else 0,
                1,
            ),
        )
    if vis == "private":
        names = {organizer}
        for p in participants or []:
            if p and p != organizer:
                names.add(str(p).strip())
        for p in names:
            conn.execute(
                "INSERT OR IGNORE INTO list_participants (list_id, username) VALUES (?,?)",
                (list_id, p),
            )
    assign_slug(conn, "collab_lists", list_id, title if _sealed(title) else title.strip(), slug)
    conn.commit()
    for row in conn.execute("SELECT id FROM list_items WHERE list_id = ?", (list_id,)).fetchall():
        _sync_list_calendar(conn, organizer, row[0])
    if vis == "private" and participants:
        list_activity.tell_shared(conn, list_id, organizer, {str(p).strip() for p in participants if p})
    return get_list(conn, list_id) or {}


def update_list(
    conn: sqlite3.Connection,
    list_id: str,
    username: str,
    *,
    title: str | None = None,
    kind: str | None = None,
    visibility: str | None = None,
    participants: list[str] | None = None,
    slug: str | None = None,
    notes: str | None = None,
    allow_forward: bool | None = None,
    read_only: bool | None = None,
) -> dict | None:
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or row["organizer"] != username:
        return None
    new_title = row["title"] if title is None else (title if _sealed(title) else title.strip())
    if not new_title:
        return None
    if _e2e(conn, list_id) and (
        _plain_refused(conn, list_id, {"title": title, "notes": notes}) or normalize_visibility(visibility or "private") == "public"
    ):
        # An end-to-end list takes sealed text only and never goes public.
        return None
    k = row["kind"]
    if kind is not None:
        k = "bullet" if str(kind).strip().lower() == "bullet" else "todo"
    vis = row["visibility"] if visibility is None else normalize_visibility(visibility)
    now = _now()
    list_notes = row["notes"] if notes is None else _note(notes)
    forwarded = row["allow_forward"] if "allow_forward" in row.keys() else 0
    if allow_forward is not None:
        forwarded = 1 if allow_forward else 0
    locked = row["read_only"] if "read_only" in row.keys() else 0
    if read_only is not None:
        locked = 1 if read_only else 0
    conn.execute(
        "UPDATE collab_lists SET title = ?, kind = ?, visibility = ?, notes = ?, allow_forward = ?, read_only = ?, updated_at = ? WHERE id = ?",
        (new_title, k, vis, list_notes, forwarded, locked, now, list_id),
    )
    if new_title != row["title"]:
        list_activity.record_list(conn, list_id, username, "rename", before=str(row["title"] or ""), after=new_title)
        if _planner_on():
            # Calendar entries carry the list's title (docs/planner-api.md §5).
            conn.commit()
            _sync_list_tasks_calendar(conn, list_id, username)
    added: set[str] = set()
    if participants is not None:
        before = set(shared_with_usernames(conn, list_id))
        # People a chat gave access to stay: they come and go with that chat (its × and its
        # switch), not with this edit, so saving the people never hides a chat's members either.
        participants = sorted(set(participants) | chat_access.kept_people(conn, "list", list_id))
        from_chats = before - _participants(conn, list_id)
        kept = _replace_participants(conn, list_id, username, participants)
        _sync_share_exclusions(conn, list_id, username, before - from_chats, kept)
        added = {str(name) for name in kept or []} - before
    if slug is not None:
        assign_slug(conn, "collab_lists", list_id, new_title, slug)
    conn.commit()
    if added:
        list_activity.tell_shared(conn, list_id, username, added)
    if participants is not None or visibility is not None:
        _members_changed(conn, list_id)
        _prune_assignees(conn, list_id)
    return list_detail(conn, list_id, username)


def _members_changed(conn: sqlite3.Connection, list_id: str) -> None:
    """Who may open the list changed: its key space looks again (nothing with the ``e2ee`` flag off)."""
    from aird.next.lists import e2ee

    e2ee.changed(conn, list_id)


def add_item(
    conn: sqlite3.Connection,
    list_id: str,
    username: str,
    text: str,
    labels: list | None = None,
    *,
    notes: str = "",
    due_at: str | None = None,
    remind_at: str | None = None,
    kind: str | None = None,
) -> dict | None:
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_edit_items(conn, row, username):
        return None
    row_kind = item_kind(kind)
    body = clip_item_text(row_kind, text)
    if not body:
        return None
    if _plain_refused(conn, list_id, {"text": text, "notes": notes, "labels": labels}):
        return None
    now = _now()
    order = conn.execute(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM list_items WHERE list_id = ?",
        (list_id,),
    ).fetchone()[0]
    last = conn.execute(
        "SELECT order_key FROM list_items WHERE list_id = ? ORDER BY COALESCE(order_key, printf('%020d', sort_order)) DESC LIMIT 1",
        (list_id,),
    ).fetchone()
    order_key = mid_order(last["order_key"] if last else None, None, username)
    due = parse_stamp(due_at) if row_kind == "checkbox" and due_at else None
    remind = parse_stamp(remind_at) if row_kind == "checkbox" and remind_at else due
    item_id = _new_id()
    conn.execute(
        "INSERT INTO list_items (id, list_id, text, done, sort_order, labels_json, notes, due_at, remind_at, created_at, updated_at, kind, depth, order_key, collapsed, version) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (item_id, list_id, body, 0, order, json.dumps(labels or []), _note(notes), due, remind, now, now, row_kind, 0, order_key, 0, 1),
    )
    list_activity.record_item(conn, list_id, item_id, username, None)
    from aird.next.lists import tasks

    tasks.note_creator(conn, item_id, username)
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (now, list_id))
    conn.commit()
    _sync_list_calendar(conn, username, item_id)
    return list_detail(conn, list_id, username)


def delete_item(
    conn: sqlite3.Connection,
    list_id: str,
    item_id: str,
    username: str,
) -> dict | None:
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return None
    item = conn.execute(
        "SELECT id FROM list_items WHERE id = ? AND list_id = ?", (item_id, list_id)
    ).fetchone()
    if not item or not _user_may_edit_item(conn, row, item_id, username):
        return None
    before = list_activity.snapshot(conn, item_id)
    refs = _drop_collab_rows(conn, item_id=item_id)
    conn.execute("DELETE FROM list_items WHERE id = ? AND list_id = ?", (item_id, list_id))
    list_activity.record_item(conn, list_id, item_id, username, before)
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (_now(), list_id))
    conn.commit()
    _purge_collab_calendars(conn, refs)
    _drop_list_calendar(conn, item_id)
    forget_refs(conn, item_ids=[item_id])
    return list_detail(conn, list_id, username)


def forget_refs(conn: sqlite3.Connection, *, list_id: str = "", item_ids=()) -> None:
    """Lines or a list were deleted: unread mentions in them are taken back; their references and groups go."""
    try:
        from aird.next.lists import refs as list_refs

        list_refs.removed(conn, list_id=list_id, item_ids=list(item_ids))
    except Exception:  # noqa: BLE001 - the delete stands either way
        import logging

        logging.getLogger(__name__).warning("lists: could not forget the references of %s", list_id or item_ids, exc_info=True)


def patch_item(
    conn: sqlite3.Connection,
    list_id: str,
    item_id: str,
    username: str,
    *,
    done: bool | None = None,
    text: str | None = None,
    labels: list | None = None,
    notes: str | None = None,
    due_at: str | None = None,
    remind_at: str | None = None,
    due_set: bool = False,
    remind_set: bool = False,
    sort_order: int | None = None,
    kind: str | None = None,
    status: str | None = None,
    priority: str | None = None,
    start_at: str | None = None,
    start_set: bool = False,
    due_date: str | None = None,
    due_date_set: bool = False,
    repeat: str | None = None,
    repeat_set: bool = False,
    all_must_finish: bool | None = None,
    calendar_title: str | None = None,
    calendar_title_set: bool = False,
    finishing: bool = False,
    zone=None,
) -> dict | None:
    """Change one line's details (the old item route and the engine's ``set`` both come here).

    The Planner's fields (docs/planner-api.md §2) are only passed while the
    ``planner`` flag is on: ``status`` (done and status are one thing),
    ``priority``, ``start_at``, ``due_date`` (a day without a time; ``due_at``
    is then 09:00 that day in *zone* unless given), ``repeat`` (ticking a
    repeating task moves it to its next date instead), ``all_must_finish`` and
    ``calendar_title`` (end-to-end lists: the plain title calendars show).
    *finishing*: the tick comes from assignees finishing their parts, so the
    others' parts are kept when it is unticked.
    """
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return None
    item = conn.execute(
        "SELECT * FROM list_items WHERE id = ? AND list_id = ?", (item_id, list_id)
    ).fetchone()
    if not item:
        return None
    only_tick = text is None and labels is None and notes is None and not due_set and not remind_set and sort_order is None and kind is None
    only_tick = only_tick and not (priority is not None or start_set or due_date_set or repeat_set or all_must_finish is not None or calendar_title_set)
    if not _user_may_edit_item(conn, row, item_id, username) and not (only_tick and _may_tick(conn, row, item_id, username)):
        return None
    if _plain_refused(conn, list_id, {"text": text, "notes": notes, "labels": labels}):
        return None
    before = list_activity.snapshot(conn, item_id)
    now = _now()
    keys = item.keys()
    current_kind = item_kind(item["kind"]) if "kind" in keys else "checkbox"
    if kind is not None:
        current_kind = item_kind(kind)
        conn.execute(
            "UPDATE list_items SET kind = ?, updated_at = ? WHERE id = ?",
            (current_kind, now, item_id),
        )
        if current_kind != "checkbox":
            conn.execute(
                "UPDATE list_items SET done = 0, due_at = NULL, remind_at = NULL WHERE id = ?",
                (item_id,),
            )
            if "status" in keys:
                conn.execute(
                    "UPDATE list_items SET status = NULL, due_date = NULL, start_at = NULL, repeat_rule = NULL, "
                    "calendar_title = NULL WHERE id = ?",
                    (item_id,),
                )
    # Done and status are one thing (docs/planner-api.md §2).
    new_status = None
    if current_kind == "checkbox":
        if done is True:
            new_status = "done"
        elif done is False:
            new_status = status if status in ("todo", "doing", "blocked") else "todo"
        elif status is not None:
            new_status = status
            done = status == "done"
    was_done = bool(item["done"])
    if done is not None and current_kind == "checkbox":
        conn.execute(
            "UPDATE list_items SET done = ?, updated_at = ? WHERE id = ?",
            (1 if done else 0, now, item_id),
        )
    if new_status is not None and "status" in keys:
        conn.execute("UPDATE list_items SET status = ?, updated_at = ? WHERE id = ?", (new_status, now, item_id))
    if text is not None and (_sealed(text) or str(text).strip()):
        conn.execute(
            "UPDATE list_items SET text = ?, updated_at = ? WHERE id = ?",
            (clip_item_text(current_kind, text), now, item_id),
        )
    if labels is not None:
        clean = [str(x) if _sealed(x) else str(x).strip() for x in labels if str(x).strip()]
        conn.execute(
            "UPDATE list_items SET labels_json = ?, updated_at = ? WHERE id = ?",
            (json.dumps(clean), now, item_id),
        )
    if notes is not None:
        conn.execute(
            "UPDATE list_items SET notes = ?, updated_at = ? WHERE id = ?",
            (_note(notes), now, item_id),
        )
    if sort_order is not None:
        conn.execute(
            "UPDATE list_items SET sort_order = ?, updated_at = ? WHERE id = ?",
            (int(sort_order), now, item_id),
        )
    if current_kind != "checkbox":
        due_set = False
        remind_set = False
        due_date_set = False
        start_set = False
        repeat_set = False
        calendar_title_set = False
    planner_cols = "due_date" in keys
    if due_date_set and due_date and not due_set:
        # A day without a time: 09:00 that day in the setter's zone, as the web does.
        from aird.next.lists import tasks

        due_at = tasks.day_start(due_date, zone or tasks.zone_of(conn, username))
        due_set = True
    due = parse_stamp(due_at) if due_set else item["due_at"]
    remind = parse_stamp(remind_at) if remind_set else item["remind_at"]
    if due_set and not remind_set and not remind:
        remind = due
    elif due_set and not remind_set and due and remind == item["due_at"] and _planner_on():
        # A reminder at the due time (the default) goes with it when the task is moved
        # (My tasks, the calendar), instead of ringing on the old day.
        remind = due
    time_changed = (due_set and due != item["due_at"]) or (remind_set and remind != item["remind_at"])
    if due_set or remind_set:
        conn.execute(
            "UPDATE list_items SET due_at = ?, remind_at = ?, updated_at = ? WHERE id = ?",
            (due, remind, now, item_id),
        )
    if planner_cols:
        if due_date_set or (due_set and not due_date_set):
            # A due time without a day-only date (or none at all) clears the date; clearing dueAt clears dueDate.
            conn.execute("UPDATE list_items SET due_date = ? WHERE id = ?", (due_date if due_date_set and due else None, item_id))
        if start_set:
            conn.execute("UPDATE list_items SET start_at = ?, updated_at = ? WHERE id = ?", (parse_stamp(start_at), now, item_id))
        if priority is not None and current_kind == "checkbox":
            conn.execute("UPDATE list_items SET priority = ?, updated_at = ? WHERE id = ?", (priority, now, item_id))
        if repeat_set:
            conn.execute("UPDATE list_items SET repeat_rule = ?, updated_at = ? WHERE id = ?", (repeat or None, now, item_id))
        if all_must_finish is not None and current_kind == "checkbox":
            conn.execute("UPDATE list_items SET all_must_finish = ?, updated_at = ? WHERE id = ?", (1 if all_must_finish else 0, now, item_id))
        if not due:
            # A task without a due date repeats on nothing and has no calendar entry.
            conn.execute("UPDATE list_items SET repeat_rule = NULL, due_date = NULL, calendar_title = NULL WHERE id = ?", (item_id,))
        elif calendar_title_set:
            hidden = bool(row["hide_calendar_titles"]) if "hide_calendar_titles" in row.keys() else False
            title = None if hidden or not calendar_title or not _e2e(conn, list_id) else str(calendar_title)[:300]
            conn.execute("UPDATE list_items SET calendar_title = ? WHERE id = ?", (title, item_id))
    rolled = None
    if done and not was_done and current_kind == "checkbox" and planner_cols:
        rolled = _roll_forward(conn, list_id, item_id, username, zone)
    if rolled:
        done = False
    if done:
        conn.execute("UPDATE list_items SET reminded_at = ? WHERE id = ?", (now, item_id))
    elif time_changed or done is False:
        conn.execute("UPDATE list_items SET reminded_at = NULL WHERE id = ?", (item_id,))
    if planner_cols and current_kind == "checkbox" and done is not None and not rolled:
        from aird.next.lists import tasks

        if done and not was_done:
            # Ticked by someone who may: it is finished for everyone.
            tasks.finish_everyone(conn, item_id)
        elif not done and was_done and not finishing:
            tasks.clear_finishes(conn, item_id)
    list_activity.record_item(conn, list_id, item_id, username, before)
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (now, list_id))
    conn.commit()
    _sync_list_calendar(conn, username, item_id)
    return list_detail(conn, list_id, username)


def _may_tick(conn: sqlite3.Connection, row: sqlite3.Row, item_id: str, username: str) -> bool:
    """A commenter may tick or change the status of a task assigned to them (docs/planner-api.md §3)."""
    if list_role(conn, row, username) not in ("commenter", "editor", "owner"):
        return False
    try:
        found = conn.execute(
            "SELECT 1 FROM list_item_assignees WHERE item_id = ? AND lower(username) = lower(?) LIMIT 1", (item_id, username)
        ).fetchone()
    except sqlite3.OperationalError:
        return False
    return found is not None


def _roll_forward(conn: sqlite3.Connection, list_id: str, item_id: str, username: str, zone) -> bool:
    """A repeating task was ticked: it moves to its next date, unticked, everyone's part cleared (not committed)."""
    from aird.next.lists import tasks

    item = conn.execute("SELECT * FROM list_items WHERE id = ?", (item_id,)).fetchone()
    if item is None or not str(item["repeat_rule"] or "").strip():
        return False
    moved = tasks.roll_forward(item, zone or tasks.zone_of(conn, username))
    if moved is None:
        return False
    conn.execute(
        "UPDATE list_items SET due_at = ?, due_date = ?, start_at = ?, remind_at = ?, repeat_rule = ?, done = 0, "
        "status = 'todo', reminded_at = NULL WHERE id = ?",
        (moved["due_at"], moved["due_date"], moved["start_at"], moved["remind_at"], moved["repeat_rule"], item_id),
    )
    tasks.clear_finishes(conn, item_id)
    list_activity.record_list(
        conn, list_id, username, "repeat-done", item_id=item_id, before=moved["done_day"], after=str(moved["due_date"] or moved["due_at"] or ""),
        text=str(item["text"] or ""),
    )
    return True


def _planner_on() -> bool:
    try:
        from aird.next import planner

        return planner.on()
    except Exception:  # noqa: BLE001
        return False


def _sync_list_calendar(conn, actor: str, item_id: str) -> None:
    try:
        row = conn.execute("SELECT list_id FROM list_items WHERE id = ?", (item_id,)).fetchone()
        from aird.mail.bridge import on_task

        # End-to-end lists: the text is sealed, so on_task uses what the device sent (docs/planner-api.md §5).
        on_task(conn, item_id, actor=actor, e2e=bool(row is not None and _e2e(conn, str(row[0]))))
    except Exception:
        return


def _drop_list_calendar(conn, item_id: str) -> None:
    try:
        from aird.mail.bridge import on_list_item_removed

        on_list_item_removed(conn, item_id)
    except Exception:
        return


def _planner_parts(conn: sqlite3.Connection, list_id: str, items) -> dict[str, dict] | None:
    """Each line's Planner fields in the old routes' snake_case, or None while the ``planner`` flag is off."""
    if not _planner_on():
        return None
    from aird.next.lists import tasks

    found = tasks.parts(conn, [list_id])
    nested = tasks.subtasks(items)
    out: dict[str, dict] = {}
    for item in items:
        item_id = str(item["id"])
        kind = item_kind(item["kind"]) if "kind" in item.keys() else "checkbox"
        fields = tasks.fields(item, kind, found.get(item_id), nested.get(item_id))
        out[item_id] = {
            "status": fields["status"],
            "priority": fields["priority"],
            "start_at": fields["startAt"],
            "due_date": fields["dueDate"],
            "repeat": fields["repeat"],
            "assignees": [{"user": person["user"], "done_at": person["doneAt"]} for person in fields["assignees"]],
            "all_must_finish": fields["allMustFinish"],
            "blocked_by": fields["blockedBy"],
            "comment_count": fields["commentCount"],
            "subtasks": fields["subtasks"],
        }
    return out


def _list_row(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "organizer": row["organizer"],
        "title": row["title"],
        "kind": row["kind"],
        "visibility": row["visibility"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "slug": row["slug"] if "slug" in row.keys() else "",
        "notes": row["notes"] if "notes" in row.keys() else "",
        "allow_forward": bool(row["allow_forward"]) if "allow_forward" in row.keys() else False,
        "read_only": _is_read_only(row),
    }


def _item_row(row: sqlite3.Row) -> dict:
    try:
        labels = json.loads(row["labels_json"] or "[]")
    except json.JSONDecodeError:
        labels = []
    kind = item_kind(row["kind"]) if "kind" in row.keys() else "checkbox"
    return {
        "id": row["id"],
        "text": row["text"],
        "content": row["text"],
        "done": bool(row["done"]),
        "isChecked": bool(row["done"]),
        "sort_order": row["sort_order"],
        "labels": labels,
        "tags": labels,
        "notes": row["notes"] if "notes" in row.keys() else "",
        "due_at": row["due_at"] if "due_at" in row.keys() else None,
        "remind_at": row["remind_at"] if "remind_at" in row.keys() else None,
        "kind": kind,
        "type": kind,
        "depth": int(row["depth"] or 0) if "depth" in row.keys() else 0,
        "order_key": row["order_key"] if "order_key" in row.keys() else None,
        "order": row["order_key"] if "order_key" in row.keys() else None,
        "collapsed": bool(row["collapsed"]) if "collapsed" in row.keys() else False,
        "isCollapsed": bool(row["collapsed"]) if "collapsed" in row.keys() else False,
        "version": int(row["version"] or 1) if "version" in row.keys() else 1,
    }


def list_index(conn: sqlite3.Connection, username: str, query: str = "") -> dict:
    from aird.db.user_tag_collab import tags_for_resource_display
    from aird.db.user_tags import KIND_LIST

    needle = query.strip().casefold()
    item_shares: dict[str, int] = {}
    list_shares: dict[str, int] = {}
    try:
        for list_id, count in conn.execute(
            "SELECT list_id, COUNT(DISTINCT item_id) FROM list_item_members GROUP BY list_id"
        ):
            item_shares[str(list_id)] = int(count)
    except sqlite3.OperationalError:
        item_shares = {}
    try:
        for list_id, count in conn.execute(
            """SELECT p.list_id, COUNT(*)
               FROM list_participants p
               JOIN collab_lists l ON l.id = p.list_id
               WHERE lower(p.username) != lower(l.organizer)
               GROUP BY p.list_id"""
        ):
            list_shares[str(list_id)] = int(count)
    except sqlite3.OperationalError:
        list_shares = {}
    lists = []
    reminders = []
    tag_catalog: dict[str, dict] = {}
    now = _now()
    for row in conn.execute(
        "SELECT * FROM collab_lists ORDER BY updated_at DESC LIMIT 200"
    ).fetchall():
        if not _user_may_view(conn, row, username):
            continue
        data = _list_row(row)
        items = conn.execute(
            "SELECT * FROM list_items WHERE list_id = ?", (row["id"],)
        ).fetchall()
        data["progress"] = _progress_from_items(items)
        data["preview"] = _preview_rows(items)
        data["active"] = is_active("list", {**data, "kind": data["kind"], "progress": data["progress"]})
        open_due = [
            str(item["due_at"])
            for item in items
            if _row_kind(item) == "checkbox" and not item["done"] and item["due_at"]
        ]
        data["next_due"] = min(open_due) if open_due else ""
        data["group_id"] = _filed_group_id(conn, row["id"], username)
        data["may_share"] = data["organizer"] == username or bool(data.get("allow_forward"))
        data["can_edit"] = _user_may_edit_items(conn, row, username)
        data["share_count"] = list_shares.get(str(row["id"]), 0)
        data["item_share_count"] = item_shares.get(str(row["id"]), 0)
        data["tags"] = tags_for_resource_display(
            conn, data["organizer"], KIND_LIST, data["id"], username
        )
        for tag in data["tags"]:
            key = str(tag.get("name") or "")
            if key and key not in tag_catalog:
                tag_catalog[key] = {
                    "name": tag["name"],
                    "color": tag.get("color") or "",
                    "display_name": tag.get("display_name") or tag["name"],
                }
        if needle and not _matches(data, items, needle):
            continue
        lists.append(data)
        for item in items:
            if item["done"] or item["reminded_at"]:
                continue
            when = item["remind_at"] or item["due_at"]
            if not when or when < now:
                continue
            reminders.append(
                {
                    "list_id": row["id"],
                    "item_id": item["id"],
                    "text": str(item["text"] or "").splitlines()[0][:120],
                    "title": data["title"],
                    "remind_at": when,
                }
            )
    groups = _groups_for_user(conn, username)
    catalog = sorted(tag_catalog.values(), key=lambda t: str(t.get("name") or "").casefold())
    return {"lists": lists, "groups": groups, "reminders": reminders, "tag_catalog": catalog}


def _matches(data: dict, items, needle: str) -> bool:
    hay = [data.get("title") or "", data.get("notes") or ""]
    for item in items:
        hay.append(item["text"] or "")
        hay.append(item["notes"] or "")
    return any(needle in str(part).casefold() for part in hay)


def create_group(conn: sqlite3.Connection, owner: str, name: str) -> dict | None:
    title = name.strip()[:80]
    if not owner or not title:
        return None
    order = conn.execute(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM list_groups WHERE owner_username = ?",
        (owner,),
    ).fetchone()[0]
    group_id = _new_id()
    conn.execute(
        "INSERT INTO list_groups (id, owner_username, name, sort_order, created_at) VALUES (?,?,?,?,?)",
        (group_id, owner, title, order, _now()),
    )
    conn.commit()
    return {"id": group_id, "name": title, "sort_order": order}


def update_group(conn: sqlite3.Connection, owner: str, group_id: str, *, name: str | None, sort_order: int | None) -> dict | None:
    row = conn.execute(
        "SELECT * FROM list_groups WHERE id = ? AND owner_username = ?",
        (group_id, owner),
    ).fetchone()
    if not row:
        return None
    title = row["name"] if name is None else name.strip()[:80]
    if not title:
        return None
    order = row["sort_order"] if sort_order is None else int(sort_order)
    conn.execute(
        "UPDATE list_groups SET name = ?, sort_order = ? WHERE id = ?",
        (title, order, group_id),
    )
    conn.commit()
    return {"id": group_id, "name": title, "sort_order": order}


def leave_shared_list(conn: sqlite3.Connection, list_id: str, username: str) -> bool:
    """Drop the caller's access. The list stays for the organizer and everyone else."""
    name = _named(username)
    if not name:
        return False
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or row["organizer"] == name:
        return False
    if not _user_may_view(conn, row, name):
        return False
    conn.execute(
        "DELETE FROM list_participants WHERE list_id = ? AND lower(username) = lower(?)",
        (list_id, name),
    )
    conn.execute(
        "INSERT OR IGNORE INTO list_share_exclusions (list_id, username) VALUES (?,?)",
        (list_id, name),
    )
    try:
        conn.execute(
            "DELETE FROM list_item_members WHERE list_id = ? AND lower(username) = lower(?)",
            (list_id, name),
        )
    except sqlite3.OperationalError:
        pass
    conn.commit()
    _members_changed(conn, list_id)
    _prune_assignees(conn, list_id)
    return True


def delete_list(conn: sqlite3.Connection, list_id: str, username: str) -> bool:
    row = conn.execute("SELECT organizer FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or row["organizer"] != username:
        return False
    item_ids = [
        str(item["id"])
        for item in conn.execute("SELECT id FROM list_items WHERE list_id = ?", (list_id,)).fetchall()
    ]
    refs = _drop_collab_rows(conn, list_id=list_id)
    conn.execute("DELETE FROM list_items WHERE list_id = ?", (list_id,))
    conn.execute("DELETE FROM list_participants WHERE list_id = ?", (list_id,))
    try:
        conn.execute("DELETE FROM list_share_exclusions WHERE list_id = ?", (list_id,))
    except sqlite3.Error:
        pass
    conn.execute("DELETE FROM list_group_items WHERE list_id = ?", (list_id,))
    conn.execute(
        "DELETE FROM collab_conv_refs WHERE kind = 'list' AND artifact_id = ?",
        (list_id,),
    )
    try:
        conn.execute(
            "DELETE FROM user_tag_links WHERE kind = 'list' AND resource_key = ?",
            (list_id,),
        )
    except sqlite3.Error:
        pass
    conn.execute("DELETE FROM collab_lists WHERE id = ?", (list_id,))
    conn.commit()
    _purge_collab_calendars(conn, refs)
    for item_id in item_ids:
        _drop_list_calendar(conn, item_id)
    forget_refs(conn, list_id=list_id, item_ids=item_ids)
    from aird.next.lists import e2ee

    e2ee.forget(conn, list_id)
    return True


def delete_group(conn: sqlite3.Connection, owner: str, group_id: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM list_groups WHERE id = ? AND owner_username = ?",
        (group_id, owner),
    ).fetchone()
    if not row:
        return False
    try:
        refs = [
            (str(item["id"]), str(item["meet_id"] or ""))
            for item in conn.execute(
                "SELECT id, meet_id FROM list_events WHERE group_id = ?", (group_id,)
            ).fetchall()
        ]
        conn.execute("DELETE FROM list_events WHERE group_id = ?", (group_id,))
    except sqlite3.OperationalError:
        refs = []
    try:
        conn.execute("DELETE FROM list_group_participants WHERE group_id = ?", (group_id,))
    except sqlite3.OperationalError:
        pass
    conn.execute(
        "DELETE FROM list_group_items WHERE owner_username = ? AND group_id = ?",
        (owner, group_id),
    )
    conn.execute("DELETE FROM list_groups WHERE id = ? AND owner_username = ?", (group_id, owner))
    conn.commit()
    _purge_collab_calendars(conn, refs)
    return True


def _group_row(conn: sqlite3.Connection, group_id: str):
    return conn.execute("SELECT * FROM list_groups WHERE id = ?", (group_id,)).fetchone()


def _group_participants(conn: sqlite3.Connection, group_id: str) -> list[str]:
    try:
        rows = conn.execute(
            "SELECT username FROM list_group_participants WHERE group_id = ? ORDER BY username COLLATE NOCASE",
            (group_id,),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    return [_named(row["username"]) for row in rows if _named(row["username"])]


def user_may_view_group(conn: sqlite3.Connection, group_id: str, username: str) -> bool:
    row = _group_row(conn, group_id)
    if not row or not username:
        return False
    if _same_name(row["owner_username"], username):
        return True
    return _has_name(username, _group_participants(conn, group_id))


def set_group_participants(
    conn: sqlite3.Connection, group_id: str, owner: str, names: list[str]
) -> list[str] | None:
    row = _group_row(conn, group_id)
    if not row or not _same_name(row["owner_username"], owner):
        return None
    clean: list[str] = []
    seen: set[str] = set()
    for raw in names or []:
        person = _named(raw)
        key = person.casefold()
        if not person or _same_name(person, owner) or key in seen:
            continue
        seen.add(key)
        clean.append(person)
    conn.execute("DELETE FROM list_group_participants WHERE group_id = ?", (group_id,))
    for person in clean:
        conn.execute(
            "INSERT INTO list_group_participants (group_id, username) VALUES (?,?)",
            (group_id, person),
        )
    conn.commit()
    return clean


def lists_in_group(conn: sqlite3.Connection, group_id: str) -> list[dict]:
    row = _group_row(conn, group_id)
    if not row:
        return []
    out = []
    for item in conn.execute(
        """SELECT l.id, l.title FROM list_group_items i
           JOIN collab_lists l ON l.id = i.list_id
           WHERE i.owner_username = ? AND i.group_id = ?
           ORDER BY l.title COLLATE NOCASE""",
        (row["owner_username"], group_id),
    ):
        out.append({
            "id": str(item["id"]),
            "title": str(item["title"] or "List"),
            "shared_with": shared_with_usernames(conn, str(item["id"])),
        })
    return out


def set_list_group(conn: sqlite3.Connection, list_id: str, username: str, group_id: str) -> bool:
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return False
    if not group_id:
        conn.execute(
            "DELETE FROM list_group_items WHERE owner_username = ? AND list_id = ?",
            (username, list_id),
        )
        conn.commit()
        return True
    owned = conn.execute(
        "SELECT 1 FROM list_groups WHERE id = ? AND owner_username = ?",
        (group_id, username),
    ).fetchone()
    if not owned:
        return False
    conn.execute(
        """INSERT INTO list_group_items (owner_username, list_id, group_id) VALUES (?,?,?)
           ON CONFLICT(owner_username, list_id) DO UPDATE SET group_id = excluded.group_id""",
        (username, list_id, group_id),
    )
    conn.commit()
    return True


def reorder_items(conn: sqlite3.Connection, list_id: str, username: str, ids: list[str]) -> dict | None:
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_edit_items(conn, row, username):
        return None
    for index, item_id in enumerate(ids):
        conn.execute(
            "UPDATE list_items SET sort_order = ?, order_key = ? WHERE id = ? AND list_id = ?",
            (index, f"{index:08d}#0000", str(item_id), list_id),
        )
    if ids:
        list_activity.record_list(conn, list_id, username, "move")
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (_now(), list_id))
    conn.commit()
    return list_detail(conn, list_id, username)


def claim_due_reminders(conn: sqlite3.Connection, allow=None) -> list[dict]:
    """Reminders whose time has come, claimed once. *allow* (organizer -> bool): only lists it says yes to (the rest wait)."""
    now = _now()
    conn.execute("BEGIN IMMEDIATE")
    try:
        rows = conn.execute(
            """
            SELECT i.id, i.list_id, i.text, l.title, l.organizer
            FROM list_items i
            JOIN collab_lists l ON l.id = i.list_id
            WHERE i.done = 0
              AND (i.reminded_at IS NULL OR i.reminded_at = '')
              AND (
                (i.remind_at IS NOT NULL AND i.remind_at != '' AND i.remind_at <= ?)
                OR (
                  (i.remind_at IS NULL OR i.remind_at = '')
                  AND i.due_at IS NOT NULL AND i.due_at != '' AND i.due_at <= ?
                )
              )
            """,
            (now, now),
        ).fetchall()
        claimed = []
        allowed: dict[str, bool] = {}
        for row in rows:
            organizer = str(row["organizer"] or "")
            if allow is not None:
                if organizer not in allowed:
                    allowed[organizer] = bool(allow(organizer))
                if not allowed[organizer]:
                    continue
            cur = conn.execute(
                """UPDATE list_items SET reminded_at = ?
                   WHERE id = ? AND (reminded_at IS NULL OR reminded_at = '')""",
                (now, row["id"]),
            )
            if cur.rowcount:
                claimed.append(
                    {
                        "list_id": row["list_id"],
                        "item_id": row["id"],
                        "text": row["text"],
                        "title": row["title"],
                        "organizer": organizer,
                    }
                )
        conn.commit()
        return claimed
    except Exception:
        conn.rollback()
        raise


def _collab_refs(conn: sqlite3.Connection, *, list_id: str = "", item_id: str = "") -> list[tuple[str, str]]:
    try:
        if item_id:
            rows = conn.execute(
                "SELECT id, meet_id FROM list_events WHERE item_id = ?", (item_id,)
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT id, meet_id FROM list_events WHERE list_id = ?", (list_id,)
            ).fetchall()
    except sqlite3.OperationalError:
        return []
    return [(str(row["id"]), str(row["meet_id"] or "")) for row in rows]


def _drop_collab_rows(conn: sqlite3.Connection, *, list_id: str = "", item_id: str = "") -> list[tuple[str, str]]:
    refs = _collab_refs(conn, list_id=list_id, item_id=item_id)
    from aird.next.lists import tasks

    # Assignees, dependencies and comments (docs/planner-api.md §2, §4).
    tasks.drop_rows(conn, item_ids=[item_id] if item_id else [], list_id=list_id if not item_id else "")
    try:
        if item_id:
            conn.execute("DELETE FROM list_item_members WHERE item_id = ?", (item_id,))
            conn.execute("DELETE FROM list_events WHERE item_id = ?", (item_id,))
        elif list_id:
            conn.execute("DELETE FROM list_item_members WHERE list_id = ?", (list_id,))
            conn.execute("DELETE FROM list_events WHERE list_id = ?", (list_id,))
    except sqlite3.OperationalError:
        pass
    return refs


def _purge_collab_calendars(conn: sqlite3.Connection, refs: list[tuple[str, str]]) -> None:
    if not refs:
        return
    try:
        from aird.mail.calendar import remove_source
    except Exception:
        return
    for event_id, meet_id in refs:
        if meet_id:
            try:
                conn.execute(
                    "UPDATE meets SET ended_at = ? WHERE id = ? AND (ended_at IS NULL OR ended_at = '')",
                    (_now(), meet_id),
                )
                conn.commit()
            except sqlite3.Error:
                pass
            remove_source(conn, "meet", meet_id)
        remove_source(conn, "list-event", event_id)


def set_item_members(
    conn: sqlite3.Connection,
    list_id: str,
    item_id: str,
    username: str,
    members: list[str],
) -> dict | None:
    """Replace who is invited to one item. The organizer is always involved without a row."""
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_edit_items(conn, row, username):
        return None
    item = conn.execute(
        "SELECT id FROM list_items WHERE id = ? AND list_id = ?", (item_id, list_id)
    ).fetchone()
    if not item:
        return None
    organizer = str(row["organizer"] or "")
    names: list[str] = []
    seen: set[str] = set()
    for raw in members or []:
        name = _named(raw)
        key = name.casefold()
        if not name or _same_name(name, organizer) or key in seen:
            continue
        seen.add(key)
        names.append(name)
    conn.execute("DELETE FROM list_item_members WHERE item_id = ?", (item_id,))
    for name in names:
        conn.execute(
            "INSERT INTO list_item_members (item_id, list_id, username) VALUES (?,?,?)",
            (item_id, list_id, name),
        )
    text_row = conn.execute("SELECT text FROM list_items WHERE id = ?", (item_id,)).fetchone()
    list_activity.record_list(conn, list_id, username, "members", item_id=item_id, text=str(text_row[0] or "") if text_row else "")
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (_now(), list_id))
    conn.commit()
    _members_changed(conn, list_id)
    _prune_assignees(conn, list_id)
    if _planner_on():
        # The line's people are its calendar's people when it has no assignees (docs/planner-api.md §5).
        _sync_list_calendar(conn, username, item_id)
    return list_detail(conn, list_id, username)


def _out_title(conn: sqlite3.Connection, list_id: str, title: str, fallback: str = "Event") -> str:
    """An event's title as it leaves Aird (calendar copies, invites): "Aird list item" for an end-to-end list."""
    if _sealed(title) or (list_id and _e2e(conn, list_id)):
        from aird.next.lists import e2ee

        return e2ee.CALENDAR_TITLE
    return str(title or fallback)


def _copy_event_to_calendars(conn: sqlite3.Connection, event_id: str, people: list[str]) -> None:
    row = conn.execute("SELECT * FROM list_events WHERE id = ?", (event_id,)).fetchone()
    if not row:
        return
    try:
        from aird.mail.calendar import remove_source, save_event
    except Exception:
        return
    group_id = str(row["group_id"] or "") if "group_id" in row.keys() else ""
    description = invite_text(
        conn, str(row["list_id"] or ""), str(row["item_id"] or ""), group_id
    )
    remove_source(conn, "list-event", event_id)
    for name in people:
        if not _named(name):
            continue
        save_event(
            conn,
            username=name,
            source="list-event",
            source_id=event_id,
            title=_out_title(conn, str(row["list_id"] or ""), str(row["title"] or "")),
            starts_at=str(row["starts_at"]),
            ends_at=str(row["ends_at"]),
            description=description,
            location="",
            rrule=str(row["rrule"] or "") if "rrule" in row.keys() else "",
        )


def _place_meet_on_calendars(
    conn,
    meet: dict,
    people: list[str],
    title: str,
    start: str,
    end: str,
    rule: str = "",
    list_id: str = "",
    item_id: str = "",
    group_id: str = "",
) -> None:
    """Meet rows are copied at creation time. Rewrite them onto the scheduled window."""
    meet_id = str(meet.get("id") or "")
    if not meet_id:
        return
    try:
        from aird.mail.calendar import save_event
    except Exception:
        return
    slug = str(meet.get("slug") or "")
    try:
        from aird.services.email_service import public_base_url

        base = public_base_url().rstrip("/")
    except Exception:
        base = ""
    link = f"{base}/meet/{slug}" if slug else ""
    if not list_id and not group_id:
        parent = conn.execute(
            "SELECT list_id, item_id, group_id FROM list_events WHERE meet_id = ?", (meet_id,)
        ).fetchone()
        if parent:
            list_id = str(parent["list_id"] or "")
            item_id = str(parent["item_id"] or "")
            group_id = str(parent["group_id"] or "") if "group_id" in parent.keys() else ""
    title = _out_title(conn, list_id, title)
    description = invite_text(conn, list_id, item_id, group_id, link) if (list_id or group_id) else (f"Join: {link}" if link else title)
    for name in people:
        if not _named(name):
            continue
        save_event(
            conn,
            username=name,
            source="meet",
            source_id=meet_id,
            title=title,
            starts_at=start,
            ends_at=end,
            description=description,
            location=link,
            rrule=rule,
        )


def _meet_window(start: str, end: str) -> tuple[datetime, datetime]:
    """A list event's times for its room; a missing or zero length counts as half an hour."""
    try:
        begin = datetime.fromisoformat(start)
    except (TypeError, ValueError):
        begin = datetime.now(timezone.utc)
    if begin.tzinfo is None:
        begin = begin.replace(tzinfo=timezone.utc)
    try:
        finish = datetime.fromisoformat(end)
    except (TypeError, ValueError):
        finish = begin
    if finish.tzinfo is None:
        finish = finish.replace(tzinfo=timezone.utc)
    return begin, finish if finish > begin else begin + timedelta(minutes=30)


def _hold_meet_open(conn, meet_id: str, start: str, end: str, rule: str) -> None:
    """Keep the room working until 6 hours after the last occurrence (docs/meetings-plan.md).

    A series with no end keeps its room while the list event exists.
    """
    if not meet_id:
        return
    begin, finish = _meet_window(start, end)
    from aird.plugins.collab import meet_db
    from aird.plugins.collab.recurrence import series_deadline

    text = (rule or "").upper()
    open_ended = bool(text) and "UNTIL=" not in text and "COUNT=" not in text
    last = None
    if not open_ended:
        # series_deadline is a day after the last end (after UNTIL, a start, for UNTIL rules).
        last = series_deadline(begin, finish, rule) - timedelta(days=1)
        if "UNTIL=" in text:
            last += finish - begin
    try:
        meet_db.set_window(conn, meet_id, starts_at=begin, ends_at=finish, last_end=last, no_expiry=open_ended)
    except sqlite3.Error:
        return


def schedule_event(
    conn: sqlite3.Connection,
    list_id: str,
    username: str,
    *,
    title: str,
    starts_at: str,
    ends_at: str,
    item_id: str | None = None,
    meet: bool = False,
    repeat: dict | None = None,
) -> dict | None:
    """Put one event on the calendar of everyone involved in the list."""
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return None
    target = _named(item_id)
    if target:
        item = conn.execute(
            "SELECT id FROM list_items WHERE id = ? AND list_id = ?", (target, list_id)
        ).fetchone()
        if not item:
            raise ValueError("Item not found")
        if not _user_may_edit_item(conn, row, target, username):
            return None
    elif not _user_may_edit_items(conn, row, username):
        return None
    # An end-to-end list's event titles come sealed (field ``event:title``).
    if _plain_refused(conn, list_id, {"title": title}):
        return None
    label = str(title) if _sealed(title) else str(title or "").strip()[:200]
    if not label:
        raise ValueError("Title required")
    start = parse_stamp(starts_at)
    end = parse_stamp(ends_at)
    if not start or not end:
        raise ValueError("Start and end required")
    if end <= start:
        raise ValueError("End must be after the start")
    from aird.plugins.collab.recurrence import build_rrule

    rule = build_rrule(repeat)
    people = involved_usernames(conn, list_id)
    if not _has_name(username, people):
        people.append(username)
    meet_id = ""
    # An end-to-end list's meeting is made as an end-to-end draft (no title): the
    # device seals the title in meet:<id> and PATCHes it (docs/build-notes/e2ee-built-G.md).
    sealed_meet = meet and _e2e(conn, list_id)
    if meet:
        from aird.plugins.collab.meet_db import create_meet

        created = create_meet(
            conn,
            organizer=username,
            title=_out_title(conn, list_id, label),
            visibility="private",
            participants=[name for name in people if not _same_name(name, username)],
            starts_at=_meet_window(start, end)[0],
            ends_at=_meet_window(start, end)[1],
            kind="scheduled",
            **({"e2e": True} if sealed_meet else {}),
        )
        meet_id = str(created.get("id") or "")
        _hold_meet_open(conn, meet_id, start, end, rule)
        _place_meet_on_calendars(conn, created, people, _out_title(conn, list_id, label), start, end, rule, list_id, target or "")
    event_id = _new_id()
    conn.execute(
        "INSERT INTO list_events (id, list_id, item_id, organizer, title, starts_at, ends_at, meet_id, rrule, created_at, group_id) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (event_id, list_id, target or None, username, label, start, end, meet_id or None, rule, _now(), ""),
    )
    conn.commit()
    if not meet:
        _copy_event_to_calendars(conn, event_id, people)
    out = _event_public(conn, event_id)
    if sealed_meet and meet_id and out is not None:
        out["meet_draft"] = True
        try:
            from aird.plugins.meet import e2ee as meet_e2ee

            meet_e2ee.changed(conn, meet_id)  # its people: who may hold meet:<id>
            out["meet_e2e_ready"] = bool(meet_e2ee.ready(conn, meet_id))
        except Exception:  # noqa: BLE001 - the device makes the space when it seals
            import logging

            logging.getLogger(__name__).debug("lists: meet space of %s not synced", meet_id, exc_info=True)
    return out


def schedule_group_event(
    conn: sqlite3.Connection,
    group_id: str,
    username: str,
    *,
    title: str,
    starts_at: str,
    ends_at: str,
    meet: bool = False,
    repeat: dict | None = None,
) -> dict | None:
    """Put one event on the group. Guests are the owner and the people the group is shared with."""
    row = _group_row(conn, group_id)
    if not row or not _same_name(row["owner_username"], username):
        return None
    label = str(title or "").strip()[:200]
    if not label:
        raise ValueError("Title required")
    start = parse_stamp(starts_at)
    end = parse_stamp(ends_at)
    if not start or not end:
        raise ValueError("Start and end required")
    if end <= start:
        raise ValueError("End must be after the start")
    from aird.plugins.collab.recurrence import build_rrule

    rule = build_rrule(repeat)
    people = [_named(row["owner_username"])]
    for person in _group_participants(conn, group_id):
        if not _has_name(person, people):
            people.append(person)
    meet_id = ""
    if meet:
        from aird.plugins.collab.meet_db import create_meet

        created = create_meet(
            conn,
            organizer=username,
            title=label,
            visibility="private",
            participants=[name for name in people if not _same_name(name, username)],
            starts_at=_meet_window(start, end)[0],
            ends_at=_meet_window(start, end)[1],
            kind="scheduled",
        )
        meet_id = str(created.get("id") or "")
        _hold_meet_open(conn, meet_id, start, end, rule)
        _place_meet_on_calendars(
            conn, created, people, label, start, end, rule, "", "", group_id
        )
    event_id = _new_id()
    conn.execute(
        "INSERT INTO list_events (id, list_id, item_id, organizer, title, starts_at, ends_at, meet_id, rrule, created_at, group_id) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (event_id, "", None, username, label, start, end, meet_id or None, rule, _now(), group_id),
    )
    conn.commit()
    if not meet:
        _copy_event_to_calendars(conn, event_id, people)
    return _event_public(conn, event_id)


def _event_for_actor(conn: sqlite3.Connection, list_id: str, event_id: str, username: str):
    """The event row when this person may manage it, else None."""
    if list_id:
        row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
        event = conn.execute(
            "SELECT * FROM list_events WHERE id = ? AND list_id = ?", (event_id, list_id)
        ).fetchone()
        if not row or not event or not _user_may_view(conn, row, username):
            return None
        if not _same_name(event["organizer"], username) and not _same_name(row["organizer"], username):
            return None
        return event
    event = conn.execute("SELECT * FROM list_events WHERE id = ?", (event_id,)).fetchone()
    if not event or _named(event["list_id"]):
        return None
    group_id = str(event["group_id"] or "") if "group_id" in event.keys() else ""
    group = _group_row(conn, group_id)
    if not group:
        return None
    if not _same_name(event["organizer"], username) and not _same_name(group["owner_username"], username):
        return None
    return event


def set_event_attendees(
    conn: sqlite3.Connection,
    list_id: str,
    event_id: str,
    username: str,
    names: list[str],
) -> dict | None:
    """Replace who has this event on their calendar. The organizer always stays."""
    event = _event_for_actor(conn, list_id, event_id, username)
    if not event:
        return None
    organizer = _named(event["organizer"])
    clean: list[str] = []
    seen: set[str] = set()
    for raw in names or []:
        person = _named(raw)
        key = person.casefold()
        if not person or key in seen:
            continue
        seen.add(key)
        clean.append(person)
    if organizer and organizer.casefold() not in seen:
        clean.insert(0, organizer)
    meet_id = str(event["meet_id"] or "")
    if meet_id:
        conn.execute("DELETE FROM meet_participants WHERE meet_id = ?", (meet_id,))
        for person in clean:
            conn.execute(
                "INSERT OR IGNORE INTO meet_participants (meet_id, username) VALUES (?,?)",
                (meet_id, person),
            )
        conn.commit()
        meet = conn.execute("SELECT id, slug FROM meets WHERE id = ?", (meet_id,)).fetchone()
        try:
            from aird.mail.calendar import remove_source

            remove_source(conn, "meet", meet_id)
        except Exception:
            pass
        if meet:
            rule = str(event["rrule"] or "") if "rrule" in event.keys() else ""
            _place_meet_on_calendars(
                conn,
                {"id": meet["id"], "slug": meet["slug"]},
                clean,
                _out_title(conn, str(event["list_id"] or ""), str(event["title"] or "")),
                str(event["starts_at"]),
                str(event["ends_at"]),
                rule,
            )
    else:
        _copy_event_to_calendars(conn, event_id, clean)
    return _event_public(conn, event_id)


def send_event_invites(
    conn: sqlite3.Connection,
    list_id: str,
    event_id: str,
    username: str,
) -> dict | None:
    """Email a calendar invite to everyone on the event except the organizer, and republish calendars."""
    event = _event_for_actor(conn, list_id, event_id, username)
    if not event:
        return None
    organizer = _named(event["organizer"])
    meet_id = str(event["meet_id"] or "")
    source, source_id = ("meet", meet_id) if meet_id else ("list-event", event_id)
    people = _event_copy_names(conn, source, source_id)
    if not _has_name(organizer, people):
        people.insert(0, organizer)
        if meet_id:
            meet = conn.execute("SELECT id, slug FROM meets WHERE id = ?", (meet_id,)).fetchone()
            if meet:
                _place_meet_on_calendars(
                    conn,
                    {"id": meet["id"], "slug": meet["slug"]},
                    people,
                    _out_title(conn, str(event["list_id"] or ""), str(event["title"] or "")),
                    str(event["starts_at"]),
                    str(event["ends_at"]),
                    str(event["rrule"] or "") if "rrule" in event.keys() else "",
                )
        else:
            _copy_event_to_calendars(conn, event_id, people)
    sample = {
        "username": organizer,
        "source": source,
        "source_id": source_id,
        # An end-to-end list's invite carries no title (docs/build-notes/e2ee-built-E.md): "Aird list item".
        "title": _out_title(conn, str(event["list_id"] or ""), str(event["title"] or "")),
        "starts_at": str(event["starts_at"] or ""),
        "ends_at": str(event["ends_at"] or ""),
        "description": "",
        "location": "",
        "rrule": str(event["rrule"] or "") if "rrule" in event.keys() else "",
    }
    try:
        from aird.mail.calendar import publish, render_request
        from aird.mail.store import get_event

        for person in people:
            stored = get_event(conn, person, source, source_id)
            if stored:
                if _same_name(person, organizer):
                    sample["description"] = stored.get("description") or ""
                    sample["location"] = stored.get("location") or ""
                publish(conn, stored)
    except Exception:
        publish = None
        render_request = None
    guests = [person for person in people if person and not _same_name(person, organizer)]
    emailed: list[str] = []
    failed: list[str] = []
    error = ""
    if not guests:
        return {"emailed": [], "failed": [], "error": "No one else is on this event"}
    try:
        from aird.mail.address import mailbox_address
        from aird.mail.calendar import render_request as build_request
        from aird.mail.identity import delivery_mailbox
        from aird.mail.send import send_from_mailbox
    except Exception:
        return {"emailed": [], "failed": guests, "error": "Mail is not available"}

    def _addr(name: str) -> str:
        row = delivery_mailbox(conn, name)
        if row and row.get("address"):
            return str(row["address"])
        return mailbox_address(name) or ""

    addresses = {person: _addr(person) for person in [organizer, *guests]}
    sender = addresses.get(organizer) or ""
    if not sender:
        return {"emailed": [], "failed": guests, "error": "The organizer has no mailbox"}
    group_id = str(event["group_id"] or "") if "group_id" in event.keys() else ""
    notice = invite_text(
        conn,
        str(event["list_id"] or ""),
        str(event["item_id"] or ""),
        group_id,
        str(sample.get("location") or ""),
    )
    sample["description"] = notice or str(sample.get("description") or "")
    ics = build_request(sample, organizer, [organizer, *guests], addresses)
    when = f"{sample['starts_at']} – {sample['ends_at']}".strip(" –")
    body = f"{organizer} invited you to {sample['title']}.\n\n{when}"
    if notice:
        body += f"\n\n{notice}"
    body += "\n\nThe calendar invite is attached."
    for person in guests:
        addr = addresses.get(person) or ""
        if not addr:
            failed.append(person)
            continue
        if send_from_mailbox(
            conn,
            organizer,
            addr,
            f"Invite: {sample['title']}",
            body,
            calendar_ics=ics,
        ):
            emailed.append(person)
        else:
            failed.append(person)
    if failed and not emailed:
        error = "Invite was not sent"
    elif failed:
        error = "Some invites were not sent"
    return {"emailed": emailed, "failed": failed, "error": error}


def cancel_event(conn: sqlite3.Connection, list_id: str, event_id: str, username: str) -> bool:
    event = _event_for_actor(conn, list_id, event_id, username)
    if not event:
        return False
    refs = [(str(event["id"]), str(event["meet_id"] or ""))]
    conn.execute("DELETE FROM list_events WHERE id = ?", (event_id,))
    conn.commit()
    _purge_collab_calendars(conn, refs)
    return True


def _event_public(conn: sqlite3.Connection, event_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM list_events WHERE id = ?", (event_id,)).fetchone()
    if not row:
        return None
    data = {
        "id": row["id"],
        "list_id": row["list_id"] or "",
        "item_id": row["item_id"] or "",
        "group_id": str(row["group_id"] or "") if "group_id" in row.keys() else "",
        "organizer": row["organizer"],
        "title": row["title"],
        "starts_at": row["starts_at"],
        "ends_at": row["ends_at"],
        "meet_id": row["meet_id"] or "",
        "rrule": row["rrule"] if "rrule" in row.keys() else "",
        "created_at": row["created_at"],
    }
    if data["rrule"]:
        from aird.plugins.collab.recurrence import describe_rrule

        data["repeat_label"] = describe_rrule(data["rrule"])
    if data["meet_id"]:
        meet = conn.execute(
            "SELECT slug, ended_at FROM meets WHERE id = ?", (data["meet_id"],)
        ).fetchone()
        if meet:
            data["join_path"] = f"/meet/{meet['slug']}"
            data["live"] = not bool(meet["ended_at"])
    return data


def _expand_calendar(events: list[dict]) -> list[dict]:
    from aird.plugins.collab.recurrence import expand_between

    out: list[dict] = []
    for event in events:
        rule = str(event.get("rrule") or "")
        if not rule:
            out.append(event)
            continue
        try:
            start = datetime.fromisoformat(str(event.get("starts_at") or ""))
            finish = datetime.fromisoformat(str(event.get("ends_at") or ""))
        except ValueError:
            out.append(event)
            continue
        for begin, end in expand_between(start, finish, rule):
            copy = dict(event)
            copy["starts_at"] = begin.isoformat()
            copy["ends_at"] = end.isoformat()
            out.append(copy)
    return out


def _event_source(public: dict) -> tuple[str, str]:
    if public.get("meet_id"):
        return "meet", str(public["meet_id"])
    return "list-event", str(public["id"])


def _event_copy_names(conn: sqlite3.Connection, source: str, source_id: str) -> list[str]:
    if not source or not source_id:
        return []
    try:
        rows = conn.execute(
            "SELECT username FROM calendar_events WHERE source = ? AND source_id = ? "
            "ORDER BY username COLLATE NOCASE",
            (source, source_id),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    names: list[str] = []
    seen: set[str] = set()
    for row in rows:
        person = _named(row["username"])
        key = person.casefold()
        if not person or key in seen:
            continue
        seen.add(key)
        names.append(person)
    return names


def _soonest(copies: list[dict]) -> dict | None:
    if not copies:
        return None
    now = datetime.now(timezone.utc)
    parsed: list[tuple[datetime, dict]] = []
    for event in copies:
        try:
            start = datetime.fromisoformat(str(event.get("starts_at") or ""))
        except ValueError:
            continue
        if start.tzinfo is None:
            start = start.replace(tzinfo=timezone.utc)
        parsed.append((start, event))
    if not parsed:
        return copies[0]
    upcoming = [item for item in parsed if item[0] >= now]
    pool = upcoming or parsed
    pool.sort(key=lambda item: item[0])
    return pool[0][1] if upcoming else pool[-1][1]


def _order_people(names: list[str], organizer: str) -> list[str]:
    rest = [name for name in names if name and not _same_name(name, organizer)]
    rest.sort(key=str.casefold)
    lead = next((name for name in names if _same_name(name, organizer)), "")
    return ([lead] if lead else []) + rest


def _card_from(sched: dict | None, people: list[str], copies: list[dict], viewer: str, list_organizer: str) -> dict:
    sample = _soonest(copies) or {}
    location = str(sample.get("location") or "")
    join = ""
    if sched and sched.get("join_path"):
        join = str(sched["join_path"])
    elif location.startswith("http"):
        join = location
    organizer = str((sched or {}).get("organizer") or "")
    return {
        "id": str((sched or {}).get("id") or ""),
        "title": str((sched or {}).get("title") or sample.get("title") or "Event"),
        "starts_at": str(sample.get("starts_at") or (sched or {}).get("starts_at") or ""),
        "ends_at": str(sample.get("ends_at") or (sched or {}).get("ends_at") or ""),
        "repeat_label": str((sched or {}).get("repeat_label") or ""),
        "join": join,
        "item_id": str((sched or {}).get("item_id") or ""),
        "list_url": preview_url(
            str((sched or {}).get("list_id") or ""),
            str((sched or {}).get("item_id") or ""),
        ) if sched else "",
        "organizer": organizer,
        "can_manage": bool(sched) and (
            _same_name(organizer, viewer) or _same_name(list_organizer, viewer)
        ),
        "people": _order_people(people, organizer),
    }


def _calendar_cards(events: list[dict], scheduled: list[dict], viewer: str, list_organizer: str) -> list[dict]:
    groups: dict[tuple, dict] = {}
    for event in events:
        source = str(event.get("source") or "")
        source_id = str(event.get("source_id") or "")
        key = (source, source_id) if source_id else ("once", str(event.get("id") or ""), str(event.get("username") or ""))
        bucket = groups.get(key)
        if bucket is None:
            bucket = {"events": [], "people": []}
            groups[key] = bucket
        bucket["events"].append(event)
        person = _named(event.get("username") or "")
        if person and not _has_name(person, bucket["people"]):
            bucket["people"].append(person)
    by_id = {str(item["id"]): item for item in scheduled}
    by_meet = {str(item["meet_id"]): item for item in scheduled if item.get("meet_id")}
    covered: set[str] = set()
    cards: list[dict] = []
    for key, bucket in groups.items():
        source = key[0]
        source_id = key[1] if source in ("list-event", "meet") else ""
        sched = by_id.get(source_id) if source == "list-event" else by_meet.get(source_id) if source == "meet" else None
        if sched:
            covered.add(str(sched["id"]))
        cards.append(_card_from(sched, bucket["people"], bucket["events"], viewer, list_organizer))
    for sched in scheduled:
        if str(sched["id"]) in covered:
            continue
        cards.append(_card_from(sched, [str(sched.get("organizer") or "")], [], viewer, list_organizer))
    cards.sort(key=lambda card: str(card.get("starts_at") or ""))
    return cards


def list_calendar(conn: sqlite3.Connection, list_id: str, username: str) -> dict | None:
    """Meetings scheduled on this list or one of its items. Only involved people can open it."""
    row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return None
    people = involved_usernames(conn, list_id)
    if not _has_name(username, people) and not _group_grants_list(conn, list_id, username):
        return None
    scheduled = []
    try:
        rows = conn.execute(
            "SELECT id FROM list_events WHERE list_id = ? ORDER BY starts_at",
            (list_id,),
        ).fetchall()
    except sqlite3.OperationalError:
        rows = []
    for item in rows:
        public = _event_public(conn, item["id"])
        if public:
            scheduled.append(public)
    events: list[dict] = []
    present: set[tuple[str, str, str]] = set()
    try:
        from aird.mail.store import get_event
    except Exception:
        get_event = None
    if get_event is not None:
        for public in scheduled:
            source, source_id = _event_source(public)
            for person in _event_copy_names(conn, source, source_id):
                key = (source, source_id, person.casefold())
                if key in present:
                    continue
                try:
                    copied = get_event(conn, person, source, source_id)
                except Exception:
                    copied = None
                if copied:
                    events.append(copied)
                    present.add(key)
    events = _expand_calendar(events)
    events.sort(key=lambda item: str(item.get("starts_at") or ""))
    cards = _calendar_cards(events, scheduled, username, str(row["organizer"] or ""))
    return {"people": people, "events": events, "scheduled": scheduled, "cards": cards}


def group_calendar(conn: sqlite3.Connection, group_id: str, username: str) -> dict | None:
    """People, lists, and events stored on this group."""
    row = _group_row(conn, group_id)
    if not row or not user_may_view_group(conn, group_id, username):
        return None
    owner = _named(row["owner_username"])
    people = [owner] if owner else []
    for person in _group_participants(conn, group_id):
        if not _has_name(person, people):
            people.append(person)
    scheduled = []
    try:
        rows = conn.execute(
            "SELECT id FROM list_events WHERE group_id = ? AND (list_id = '' OR list_id IS NULL) ORDER BY starts_at",
            (group_id,),
        ).fetchall()
    except sqlite3.OperationalError:
        rows = []
    for item in rows:
        public = _event_public(conn, item["id"])
        if public:
            scheduled.append(public)
    events: list[dict] = []
    present: set[tuple[str, str, str]] = set()
    try:
        from aird.mail.store import get_event
    except Exception:
        get_event = None
    if get_event is not None:
        for public in scheduled:
            source, source_id = _event_source(public)
            for person in _event_copy_names(conn, source, source_id):
                key = (source, source_id, person.casefold())
                if key in present:
                    continue
                try:
                    copied = get_event(conn, person, source, source_id)
                except Exception:
                    copied = None
                if copied:
                    events.append(copied)
                    present.add(key)
    events = _expand_calendar(events)
    events.sort(key=lambda item: str(item.get("starts_at") or ""))
    cards = _calendar_cards(events, scheduled, username, owner)
    return {
        "id": group_id,
        "name": str(row["name"] or ""),
        "owner": owner,
        "can_edit": _same_name(owner, username),
        "participants": [person for person in people if not _same_name(person, owner)],
        "lists": lists_in_group(conn, group_id),
        "people": people,
        "cards": cards,
    }


def list_snapshot(conn: sqlite3.Connection, list_id: str, username: str) -> dict:
    detail = list_detail(conn, list_id, username)
    if not detail:
        return {}
    prog = detail.get("progress") or {}
    return {
        "title": detail["title"],
        "kind": detail["kind"],
        "done": prog.get("done", 0),
        "total": prog.get("total", 0),
    }
