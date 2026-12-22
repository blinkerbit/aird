"""Meet rooms: Meet now, scheduled and booked meetings (docs/meetings-plan.md).

Each kind's link works for a different time:
- ``now``: until it has gone unused for ``NOW_IDLE_HOURS``. A running call
  keeps it alive; the call check (:mod:`aird.plugins.calls.limits`) stamps
  ``last_used_at`` while a call runs.
- ``scheduled``: tied to a calendar event (``calendar_uid``) or a list event.
  It works until ``SCHEDULED_GRACE_HOURS`` after the event, or its last
  occurrence, ends. A series with no end has ``no_expiry``: it works while the
  event exists.
- ``booking``: made by a booking page. Same rule as scheduled. A cancelled
  booking sets ``ended_at``, which kills the link at once.

``state`` is worked out on every read: ``in_call``, ``upcoming``, ``ready`` or
``past``. Only Meet now rooms used to get a mailbox calendar copy. They no
longer do (``aird.mail.bridge.on_meet`` removes old copies). Scheduled rooms
are in a real calendar event.
"""

from __future__ import annotations

import re
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone

from aird.plugins.collab.acl import can_access, normalize_visibility
from aird.services.user_tag_access import ACCESS_READ, ACCESS_WRITE, meet_tag_access
from aird.plugins.collab.status import is_active
from aird.plugins.collab.slugs import assign_slug, unique_slug
from aird.plugins.meet import e2ee as meet_e2ee

NOW_IDLE_HOURS = 24
SCHEDULED_GRACE_HOURS = 6
# Older imports. A Meet now link's lifetime.
MEET_TTL_HOURS = NOW_IDLE_HOURS
FAR_FUTURE = "9999-12-31T23:59:59+00:00"
KINDS = ("now", "scheduled", "booking")

MEET_SCHEMA = """
CREATE TABLE IF NOT EXISTS meets (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    organizer TEXT NOT NULL,
    title TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'public',
    livekit_room TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    ended_at TEXT,
    session_started_at TEXT,
    starts_at TEXT,
    ends_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_meets_slug ON meets(slug);
CREATE TABLE IF NOT EXISTS meet_participants (
    meet_id TEXT NOT NULL,
    username TEXT NOT NULL,
    UNIQUE(meet_id, username)
);
CREATE TABLE IF NOT EXISTS meet_seen (
    meet_id TEXT NOT NULL,
    username TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    UNIQUE(meet_id, username)
);
CREATE TABLE IF NOT EXISTS meet_hidden (
    meet_id TEXT NOT NULL,
    username TEXT NOT NULL,
    hidden_at TEXT NOT NULL,
    UNIQUE(meet_id, username)
);
"""


SCHEDULE_COLUMNS = ("starts_at", "ends_at")
# Added after the first release, in this order. (name, declaration)
ADDED_COLUMNS = (
    ("session_started_at", "TEXT"),
    ("starts_at", "TEXT"),
    ("ends_at", "TEXT"),
    ("kind", "TEXT NOT NULL DEFAULT 'now'"),
    ("last_used_at", "TEXT"),
    ("calendar_uid", "TEXT"),
    ("no_expiry", "INTEGER NOT NULL DEFAULT 0"),
    ("call_people", "INTEGER NOT NULL DEFAULT 0"),
    # The calendar check found the event at least once (only then does "gone" delete the meeting).
    ("calendar_seen", "INTEGER NOT NULL DEFAULT 0"),
    # End-to-end (aird.plugins.meet.e2ee): made without its title, which the device seals and sends next.
    ("e2e_draft", "INTEGER NOT NULL DEFAULT 0"),
)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _add_column(conn: sqlite3.Connection, name: str, declaration: str) -> bool:
    try:
        conn.execute(f"ALTER TABLE meets ADD COLUMN {name} {declaration}")
        return True
    except sqlite3.OperationalError as exc:  # another worker added it first
        if "duplicate column" not in str(exc).lower():
            raise
        return False


def ensure_meet_columns(conn: sqlite3.Connection) -> None:
    """Bring an older ``meets`` table up to date. Safe to repeat, and on many workers at once."""
    cols = {row[1] for row in conn.execute("PRAGMA table_info(meets)")}
    if not cols:
        return
    for name, declaration in ADDED_COLUMNS:
        if name in cols:
            continue
        if _add_column(conn, name, declaration) and name == "kind":
            _set_old_kinds(conn)
    for table, stamp in (("meet_seen", "seen_at"), ("meet_hidden", "hidden_at")):
        if not _has_table(conn, table):
            conn.execute(
                f"CREATE TABLE IF NOT EXISTS {table} (meet_id TEXT NOT NULL, username TEXT NOT NULL, "
                f"{stamp} TEXT NOT NULL, UNIQUE(meet_id, username))"
            )


def _set_old_kinds(conn: sqlite3.Connection) -> None:
    """Before kinds, a room with times came from a booking page, and a list event's room had none."""
    conn.execute("UPDATE meets SET kind = 'booking' WHERE starts_at IS NOT NULL AND starts_at != ''")
    if _has_table(conn, "list_events"):
        conn.execute(
            "UPDATE meets SET kind = 'scheduled' WHERE kind = 'now' AND id IN "
            "(SELECT meet_id FROM list_events WHERE meet_id IS NOT NULL)"
        )


def ensure_schedule_columns(conn: sqlite3.Connection) -> None:
    """Older name, kept for booking's schema step."""
    ensure_meet_columns(conn)


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def _cell(row: sqlite3.Row, key: str):
    try:
        return row[key] if key in row.keys() else None
    except (AttributeError, TypeError):
        return None


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _parse(value) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        return _aware(datetime.fromisoformat(raw))
    except ValueError:
        return None


def scheduled_expiry(ends_at: datetime, now: datetime | None = None) -> datetime:
    """When a room for a meeting ending at *ends_at* stops working."""
    current = now or _now()
    return max(current, _aware(ends_at)) + timedelta(hours=SCHEDULED_GRACE_HOURS)


def now_expiry(created_at, last_used_at=None) -> datetime:
    """When a Meet now link stops working: a day after it was last used, or made."""
    base = _parse(created_at) or _now()
    used = _parse(last_used_at)
    if used and used > base:
        base = used
    return base + timedelta(hours=NOW_IDLE_HOURS)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _new_id() -> str:
    return secrets.token_urlsafe(10)


def _participants(conn: sqlite3.Connection, meet_id: str) -> set[str]:
    rows = conn.execute(
        "SELECT username FROM meet_participants WHERE meet_id = ?", (meet_id,)
    ).fetchall()
    return {str(r[0]) for r in rows}


def _user_may_view(conn: sqlite3.Connection, row: sqlite3.Row, username: str) -> bool:
    if can_access(
        visibility=row["visibility"],
        organizer=row["organizer"],
        username=username,
        participants=_participants(conn, row["id"]),
    ):
        return True
    level = meet_tag_access(conn, username, row["organizer"], row["id"])
    return level in (ACCESS_READ, ACCESS_WRITE)


def _kind(row: sqlite3.Row) -> str:
    kind = str(_cell(row, "kind") or "")
    if kind in KINDS:
        return kind
    return "booking" if _cell(row, "starts_at") else "now"


def _is_live(row: sqlite3.Row) -> bool:
    """The link works: not ended and not expired (a series with no end never expires)."""
    if row["ended_at"]:
        return False
    if _cell(row, "no_expiry"):
        return True
    exp = _parse(row["expires_at"])
    return exp is not None and _now() < exp


def _in_call(row: sqlite3.Row) -> bool:
    return bool(_cell(row, "session_started_at"))


def meet_state(row: sqlite3.Row) -> str:
    """``in_call``, ``upcoming``, ``ready`` or ``past`` (see the module docstring)."""
    if not _is_live(row):
        return "past"
    if _in_call(row):
        return "in_call"
    start = _parse(_cell(row, "starts_at"))
    if _kind(row) != "now" and start is not None and _now() < start:
        return "upcoming"
    return "ready"


def _visible_rows(conn: sqlite3.Connection, username: str) -> list[sqlite3.Row]:
    """Rooms for this person's list: organised, invited to, or opened; minus the ones they hid."""
    return conn.execute(
        """SELECT * FROM meets m
           WHERE (m.organizer = ?
                  OR m.id IN (SELECT meet_id FROM meet_participants WHERE username = ?)
                  OR m.id IN (SELECT meet_id FROM meet_seen WHERE username = ?))
             AND m.id NOT IN (SELECT meet_id FROM meet_hidden WHERE username = ?)
           ORDER BY m.created_at DESC LIMIT 200""",
        (username, username, username, username),
    ).fetchall()


def list_meets_for_user(conn: sqlite3.Connection, username: str) -> list[dict]:
    out = []
    for row in _visible_rows(conn, username):
        if _user_may_view(conn, row, username):
            out.append(_meet_row(row, username))
    return out


def get_meet_by_slug(conn: sqlite3.Connection, slug: str) -> dict | None:
    row = conn.execute("SELECT * FROM meets WHERE slug = ?", (slug,)).fetchone()
    if not row:
        return None
    return _meet_row(row)


def get_meet(conn: sqlite3.Connection, meet_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row:
        return None
    return _meet_row(row)


def meet_by_room(conn: sqlite3.Connection, room: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM meets WHERE livekit_room = ?", (room,)).fetchone()


def meet_detail(conn: sqlite3.Connection, meet_id: str, username: str) -> dict | None:
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return None
    data = _meet_row(row, username)
    data["participants"] = sorted(_participants(conn, meet_id))
    data["active"] = is_active("meet", data)
    return data


def meet_detail_slug(conn: sqlite3.Connection, slug: str, username: str) -> dict | None:
    row = conn.execute("SELECT * FROM meets WHERE slug = ?", (slug,)).fetchone()
    if not row:
        return None
    return meet_detail(conn, row["id"], username)


def mark_seen(conn: sqlite3.Connection, meet_id: str, username: str, *, unhide: bool = False) -> None:
    """Remember that *username* opened this room, so it stays in their list."""
    if not meet_id or not username:
        return
    conn.execute(
        "INSERT INTO meet_seen (meet_id, username, seen_at) VALUES (?,?,?) "
        "ON CONFLICT(meet_id, username) DO UPDATE SET seen_at = excluded.seen_at",
        (meet_id, username, _iso(_now())),
    )
    if unhide:
        conn.execute("DELETE FROM meet_hidden WHERE meet_id = ? AND username = ?", (meet_id, username))
    conn.commit()


def hide_meet(conn: sqlite3.Connection, meet_id: str, username: str) -> bool:
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row or not _user_may_view(conn, row, username):
        return False
    conn.execute(
        "INSERT OR IGNORE INTO meet_hidden (meet_id, username, hidden_at) VALUES (?,?,?)",
        (meet_id, username, _iso(_now())),
    )
    conn.commit()
    return True


def past_for_clearing(conn: sqlite3.Connection, username: str) -> tuple[list[str], list[str]]:
    """(rooms *username* organises that are past, other people's past rooms in their list)."""
    mine: list[str] = []
    others: list[str] = []
    for row in _visible_rows(conn, username):
        if meet_state(row) != "past":
            continue
        (mine if row["organizer"] == username else others).append(str(row["id"]))
    return mine, others


def create_meet(
    conn: sqlite3.Connection,
    *,
    organizer: str,
    title: str,
    visibility: str,
    participants: list[str] | None = None,
    slug: str | None = None,
    starts_at: datetime | None = None,
    ends_at: datetime | None = None,
    kind: str | None = None,
    calendar_uid: str | None = None,
    e2e: bool = False,
) -> dict:
    """Make a room. With *starts_at* and *ends_at* it is scheduled (or *kind* ``booking``).

    With *e2e* (the ``e2ee`` flag on, asked for by the device) the room is made
    without its title: the device seals it in the room's space and sends it next
    (``e2e_draft``). A sealed or missing title never names the room: its short
    name is random unless one was typed.
    """
    if (starts_at is None) != (ends_at is None):
        raise ValueError("starts_at and ends_at go together")
    ensure_meet_columns(conn)
    meet_id = _new_id()
    if e2e:
        title = ""
    slug = _slug_for(conn, title, slug, hidden=e2e)
    now = _now()
    vis = normalize_visibility(visibility)
    room = f"aird-meet-{meet_id}"
    if starts_at is not None and ends_at is not None:
        if _aware(ends_at) <= _aware(starts_at):
            raise ValueError("ends_at must be after starts_at")
        chosen = kind if kind in ("scheduled", "booking") else "scheduled"
        conn.execute(
            "INSERT INTO meets (id, slug, organizer, title, visibility, livekit_room, created_at, expires_at, "
            "starts_at, ends_at, kind, calendar_uid) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                meet_id, slug, organizer, title.strip(), vis, room, _iso(now),
                _iso(scheduled_expiry(ends_at, now)),
                _iso(_aware(starts_at)), _iso(_aware(ends_at)), chosen, calendar_uid or None,
            ),
        )
    else:
        conn.execute(
            "INSERT INTO meets (id, slug, organizer, title, visibility, livekit_room, created_at, expires_at, kind) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            (meet_id, slug, organizer, title.strip(), vis, room, _iso(now), _iso(now_expiry(now)), "now"),
        )
    if e2e:
        conn.execute("UPDATE meets SET e2e_draft = 1 WHERE id = ?", (meet_id,))
    if vis == "private":
        names = {organizer}
        for p in participants or []:
            if p and p != organizer:
                names.add(str(p).strip())
        for p in names:
            conn.execute(
                "INSERT OR IGNORE INTO meet_participants (meet_id, username) VALUES (?,?)",
                (meet_id, p),
            )
    conn.commit()
    meet_e2ee.changed(conn, meet_id)
    _sync_meet_calendar(conn, meet_id)
    return get_meet(conn, meet_id) or {}


def _slug_for(conn: sqlite3.Connection, title: str, preferred: str | None, *, hidden: bool = False, except_id: str | None = None) -> str:
    """The short name: from the title, or, when the title is sealed or not sent (end-to-end), the one
    the person typed or a random one; never one made from the title."""
    if hidden or meet_e2ee.sealed(title):
        typed = re.sub(r"[^a-z0-9]+", "-", str(preferred or "").lower()).strip("-")[:40]
        if typed:
            return unique_slug(conn, "meets", "", typed, except_id=except_id)
        return meet_e2ee.random_slug(conn)
    return unique_slug(conn, "meets", title, preferred, except_id=except_id)


def update_meet(
    conn: sqlite3.Connection,
    meet_id: str,
    username: str,
    *,
    title: str | None = None,
    visibility: str | None = None,
    participants: list[str] | None = None,
    slug: str | None = None,
) -> dict | None:
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row or row["organizer"] != username:
        return None
    new_title = row["title"] if title is None else title.strip()
    if not new_title and (title is not None or not _cell(row, "e2e_draft")):
        return None
    vis = row["visibility"] if visibility is None else normalize_visibility(visibility)
    conn.execute(
        "UPDATE meets SET title = ?, visibility = ? WHERE id = ?",
        (new_title, vis, meet_id),
    )
    if title is not None and _cell(row, "e2e_draft"):
        conn.execute("UPDATE meets SET e2e_draft = 0 WHERE id = ?", (meet_id,))
    if visibility is not None or participants is not None:
        if vis == "private":
            names = {username}
            source = participants if participants is not None else _participants(conn, meet_id)
            for p in source:
                if p and str(p).strip() and str(p).strip() != username:
                    names.add(str(p).strip())
            conn.execute("DELETE FROM meet_participants WHERE meet_id = ?", (meet_id,))
            for p in names:
                conn.execute(
                    "INSERT OR IGNORE INTO meet_participants (meet_id, username) VALUES (?,?)",
                    (meet_id, p),
                )
        else:
            conn.execute("DELETE FROM meet_participants WHERE meet_id = ?", (meet_id,))
    if slug is not None:
        if meet_e2ee.sealed(new_title):
            conn.execute("UPDATE meets SET slug = ? WHERE id = ?", (_slug_for(conn, new_title, slug, except_id=meet_id), meet_id))
        else:
            assign_slug(conn, "meets", meet_id, new_title, slug)
    conn.commit()
    if visibility is not None or participants is not None:
        meet_e2ee.changed(conn, meet_id)
    _sync_meet_calendar(conn, meet_id)
    return meet_detail(conn, meet_id, username)


def end_meet(conn: sqlite3.Connection, meet_id: str, username: str) -> bool:
    """Kill the link now (a cancelled booking or list event). Organizer only."""
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row or row["organizer"] != username:
        return False
    conn.execute(
        "UPDATE meets SET ended_at = ?, session_started_at = NULL, call_people = 0 WHERE id = ?",
        (_iso(_now()), meet_id),
    )
    conn.commit()
    _sync_meet_calendar(conn, meet_id)
    return True


def schedule_meet(
    conn: sqlite3.Connection,
    meet_id: str,
    username: str,
    *,
    starts_at: datetime,
    ends_at: datetime,
) -> dict | None:
    """Move a scheduled room to a new time (a rescheduled booking). Organizer only.

    The room works until ``SCHEDULED_GRACE_HOURS`` after the new end, and an
    ended room is opened again. Returns the room, or None when not allowed.
    """
    if _aware(ends_at) <= _aware(starts_at):
        raise ValueError("ends_at must be after starts_at")
    ensure_meet_columns(conn)
    row = conn.execute("SELECT organizer FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row or row["organizer"] != username:
        return None
    conn.execute(
        "UPDATE meets SET starts_at = ?, ends_at = ?, expires_at = ?, ended_at = NULL, no_expiry = 0 WHERE id = ?",
        (_iso(_aware(starts_at)), _iso(_aware(ends_at)), _iso(scheduled_expiry(ends_at)), meet_id),
    )
    conn.commit()
    return get_meet(conn, meet_id)


def set_window(
    conn: sqlite3.Connection,
    meet_id: str,
    *,
    starts_at: datetime,
    ends_at: datetime,
    last_end: datetime | None = None,
    no_expiry: bool = False,
    calendar_uid: str | None = None,
    seen: bool = False,
) -> dict | None:
    """Line a scheduled room up with its event: the next (or only) time, and the series' last end.

    *seen* records that the event was found, so that its later absence means it was deleted.
    """
    ensure_meet_columns(conn)
    finish = last_end or ends_at
    expires = FAR_FUTURE if no_expiry else _iso(_aware(finish) + timedelta(hours=SCHEDULED_GRACE_HOURS))
    sets = "starts_at = ?, ends_at = ?, expires_at = ?, no_expiry = ?, kind = CASE WHEN kind = 'booking' THEN kind ELSE 'scheduled' END"
    args: list = [_iso(_aware(starts_at)), _iso(_aware(ends_at)), expires, 1 if no_expiry else 0]
    if calendar_uid:
        sets += ", calendar_uid = ?"
        args.append(calendar_uid)
    if seen:
        sets += ", calendar_seen = 1"
    conn.execute(f"UPDATE meets SET {sets} WHERE id = ?", (*args, meet_id))
    conn.commit()
    return get_meet(conn, meet_id)


def is_scheduled(row: sqlite3.Row | dict | None) -> bool:
    if row is None:
        return False
    if isinstance(row, dict):
        return bool(row.get("starts_at")) or row.get("kind") in ("scheduled", "booking")
    return bool(_cell(row, "starts_at")) or _kind(row) != "now"


def _sync_meet_calendar(conn, meet_id: str) -> None:
    # Meet now rooms are not calendar events any more: take away the copies
    # older releases made. Scheduled rooms live in a real event (or, for list
    # events, in copies the list writes), so leave those alone.
    try:
        row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    except sqlite3.Error:
        row = None
    if is_scheduled(row):
        return
    try:
        from aird.mail.bridge import on_meet

        on_meet(conn, meet_id)
    except Exception:
        return


def _user_may_join(conn: sqlite3.Connection, row: sqlite3.Row, username: str) -> bool:
    if row["organizer"] == username:
        return True
    if can_access(
        visibility=row["visibility"],
        organizer=row["organizer"],
        username=username,
        participants=_participants(conn, row["id"]),
    ):
        return True
    return meet_tag_access(conn, username, row["organizer"], row["id"]) == ACCESS_WRITE


def claim_session_start(conn: sqlite3.Connection, meet_id: str, username: str) -> bool:
    """True when this join starts a call (none was running). A dead link never reopens."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
        if (
            not row
            or not _user_may_view(conn, row, username)
            or not _user_may_join(conn, row, username)
            or not _is_live(row)
        ):
            conn.rollback()
            return False
        now = _now()
        cur = conn.execute(
            """UPDATE meets SET session_started_at = ?
               WHERE id = ? AND (session_started_at IS NULL OR session_started_at = '')""",
            (_iso(now), meet_id),
        )
        _stamp_used(conn, row, now)
        conn.commit()
        return cur.rowcount == 1
    except Exception:
        conn.rollback()
        raise


def _stamp_used(conn: sqlite3.Connection, row: sqlite3.Row, now: datetime) -> None:
    """A call ran in this room at *now*: a Meet now link lives another day from here."""
    if _kind(row) == "now":
        conn.execute(
            "UPDATE meets SET last_used_at = ?, expires_at = ? WHERE id = ?",
            (_iso(now), _iso(now + timedelta(hours=NOW_IDLE_HOURS)), row["id"]),
        )
    else:
        conn.execute("UPDATE meets SET last_used_at = ? WHERE id = ?", (_iso(now), row["id"]))


def note_call_running(conn: sqlite3.Connection, meet_id: str, people: int) -> bool:
    """The call check saw a call in this room. True when the room was not in a call before."""
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row:
        return False
    now = _now()
    was = _in_call(row)
    conn.execute(
        "UPDATE meets SET session_started_at = COALESCE(NULLIF(session_started_at, ''), ?), call_people = ? WHERE id = ?",
        (_iso(now), max(0, int(people)), meet_id),
    )
    _stamp_used(conn, row, now)
    conn.commit()
    return not was or int(_cell(row, "call_people") or 0) != int(people)


def note_call_stopped(conn: sqlite3.Connection, meet_id: str) -> bool:
    """No call runs in this room any more. True when one was running."""
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row or not _in_call(row):
        return False
    conn.execute(
        "UPDATE meets SET session_started_at = NULL, call_people = 0 WHERE id = ?", (meet_id,)
    )
    _stamp_used(conn, row, _now())
    conn.commit()
    return True


def rooms_in_call(conn: sqlite3.Connection) -> dict[str, str]:
    """{LiveKit room: meet id} for rooms the database thinks are in a call."""
    rows = conn.execute(
        "SELECT id, livekit_room FROM meets WHERE session_started_at IS NOT NULL AND session_started_at != ''"
    ).fetchall()
    return {str(r["livekit_room"]): str(r["id"]) for r in rows}


def calendar_linked(conn: sqlite3.Connection) -> list[dict]:
    """Scheduled rooms tied to a calendar event that still work, for the calendar check."""
    ensure_meet_columns(conn)
    rows = conn.execute(
        "SELECT * FROM meets WHERE kind = 'scheduled' AND calendar_uid IS NOT NULL AND calendar_uid != '' "
        "AND (ended_at IS NULL OR ended_at = '')"
    ).fetchall()
    return [
        _meet_row(row) | {"calendar_uid": str(row["calendar_uid"]), "calendar_seen": bool(row["calendar_seen"])}
        for row in rows
        if _is_live(row)
    ]


def link_calendar(conn: sqlite3.Connection, meet_id: str, uid: str) -> None:
    """The event with *uid* now holds this room's link (the calendar editor's Add Aird Meet)."""
    ensure_meet_columns(conn)
    conn.execute(
        "UPDATE meets SET calendar_uid = ?, calendar_seen = 0, kind = 'scheduled' WHERE id = ? "
        "AND COALESCE(calendar_uid, '') != ?",
        (uid, meet_id, uid),
    )
    conn.commit()


def calendar_state(conn: sqlite3.Connection, meet_id: str) -> tuple[str, bool]:
    """(the event UID, whether the event was ever found) for a room."""
    row = conn.execute("SELECT calendar_uid, calendar_seen FROM meets WHERE id = ?", (meet_id,)).fetchone()
    return (str(row["calendar_uid"] or ""), bool(row["calendar_seen"])) if row else ("", False)


def meet_join_allowed(conn: sqlite3.Connection, meet_id: str, username: str) -> tuple[bool, str]:
    row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row:
        return False, "Not found"
    if not _user_may_view(conn, row, username):
        return False, "Forbidden"
    if not _user_may_join(conn, row, username):
        return False, "Write access required to join"
    if row["ended_at"]:
        return False, "Meeting ended"
    if not _is_live(row):
        return False, "Meeting expired"
    return True, ""


def delete_meet(conn: sqlite3.Connection, meet_id: str, username: str) -> bool:
    row = conn.execute("SELECT organizer FROM meets WHERE id = ?", (meet_id,)).fetchone()
    if not row or row["organizer"] != username:
        return False
    conn.execute("DELETE FROM meet_participants WHERE meet_id = ?", (meet_id,))
    conn.execute("DELETE FROM meet_seen WHERE meet_id = ?", (meet_id,))
    conn.execute("DELETE FROM meet_hidden WHERE meet_id = ?", (meet_id,))
    conn.execute(
        "DELETE FROM collab_conv_refs WHERE kind = 'meet' AND artifact_id = ?",
        (meet_id,),
    )
    try:
        conn.execute(
            "DELETE FROM user_tag_links WHERE kind = 'meet' AND resource_key = ?",
            (meet_id,),
        )
    except sqlite3.Error:
        pass
    conn.execute("DELETE FROM meets WHERE id = ?", (meet_id,))
    conn.commit()
    meet_e2ee.forget(conn, meet_id)
    try:
        from aird.mail.calendar import remove_source

        remove_source(conn, "meet", meet_id)  # copies older releases or list events made
    except Exception:
        pass
    return True


def _meet_row(row: sqlite3.Row, viewer: str = "") -> dict:
    live = _is_live(row)
    no_expiry = bool(_cell(row, "no_expiry"))
    return {
        "id": row["id"],
        "slug": row["slug"],
        "organizer": row["organizer"],
        "title": row["title"],
        "visibility": row["visibility"],
        "livekit_room": row["livekit_room"],
        "kind": _kind(row),
        "state": meet_state(row),
        "created_at": row["created_at"],
        "expires_at": FAR_FUTURE if no_expiry else row["expires_at"],
        "no_expiry": no_expiry,
        "ended_at": row["ended_at"],
        "starts_at": _cell(row, "starts_at"),
        "ends_at": _cell(row, "ends_at"),
        "last_used_at": _cell(row, "last_used_at"),
        "in_call": _in_call(row) and live,
        "people_in_call": int(_cell(row, "call_people") or 0) if _in_call(row) else 0,
        "calendar_event": bool(_cell(row, "calendar_uid")),
        "can_delete": bool(viewer) and viewer == row["organizer"],
        "live": live,
        "join_path": f"/meet/{row['slug']}",
        **meet_e2ee.row_fields(row["title"], _cell(row, "e2e_draft")),
    }


def meet_snapshot(conn: sqlite3.Connection, meet_id: str, username: str) -> dict:
    detail = meet_detail(conn, meet_id, username)
    if not detail:
        return {}
    snap = {
        "title": detail["title"],
        "live": detail.get("live"),
        "slug": detail.get("slug"),
    }
    if detail.get("e2e") is True:
        # A sealed title opens with the meeting's own space (docs/build-notes/e2ee-built-G.md).
        snap["space"] = meet_e2ee.space_of(meet_id)
    return snap


meet_e2ee.register()  # the meet space kind (docs/build-notes/e2ee-built-G.md); inert while the e2ee flag is off
