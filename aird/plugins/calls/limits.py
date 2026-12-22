"""Limits on every call (docs/meetings-plan.md): 24 hours at most, and an hour alone.

Once a minute, on worker 0, :func:`check_once` looks at every open Aird room in
LiveKit: meeting rooms (``aird-meet-*``) and chat calls (``aird-call-*``).

- **24 hours.** Ten minutes before, everyone in the call gets ``call_limit``.
  At 24 hours the room is closed and everyone gets ``call_closed`` with
  ``max_length``. Joining again makes a new room with a new 24 hours.
- **Alone.** Clients ask "Are you still there?" after an hour alone, and
  "Stay" calls :func:`still_here`, which starts the hour again. As a backstop
  for frozen tabs and old apps, a room with one person for ``ALONE_CLOSE_S``
  since then is closed (``alone``).
- **Meetings.** It records when calls start and stop (``meet_db.note_call_*``),
  which keeps Meet now links alive and drives the "in a call" state.

Blocking work (LiveKit and sqlite) runs in a thread. Socket frames and
"meeting changed" notices go out on the IO loop.
"""

from __future__ import annotations

import logging
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone

from aird.plugins.calls import livekit_admin as lk

logger = logging.getLogger(__name__)

MAX_CALL_S = 24 * 3600
WARN_BEFORE_S = 600
ALONE_CHECK_S = 3600
ALONE_ANSWER_S = 120
ALONE_CLOSE_S = 65 * 60
CHECK_EVERY_S = 60
PREFIXES = ("aird-call-", "aird-meet-")

_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="aird-call-limits")


def limits_payload() -> dict:
    """What clients need to warn people (sent with every call token)."""
    return {
        "max_call_s": MAX_CALL_S,
        "warn_before_s": WARN_BEFORE_S,
        "alone_check_s": ALONE_CHECK_S,
        "alone_answer_s": ALONE_ANSWER_S,
    }


def _conn() -> sqlite3.Connection | None:
    import aird.constants as constants

    path = getattr(constants, "DB_PATH", None)
    if not path:
        return None
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """CREATE TABLE IF NOT EXISTS call_rooms (
            room TEXT PRIMARY KEY,
            alone_since REAL,
            warned INTEGER NOT NULL DEFAULT 0,
            seen REAL NOT NULL
        )"""
    )
    return conn


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


@dataclass
class Outcome:
    """What one check decided; sent out on the IO loop."""

    frames: list[tuple[list[str], dict]] = field(default_factory=list)
    changed_meets: list[str] = field(default_factory=list)
    closed: list[tuple[str, str]] = field(default_factory=list)


def _names(people: list[dict]) -> list[str]:
    return sorted({p["username"] for p in people if p.get("username")})


def _close(api, out: Outcome, room: str, people: list[dict], reason: str) -> None:
    try:
        api.delete_room(room)
    except lk.LiveKitError:
        logger.warning("Call limit: could not close %s (%s)", room, reason, exc_info=True)
        return
    logger.info("Call closed by the limit check: %s (%s, %d people)", room, reason, len(people))
    out.closed.append((room, reason))
    out.frames.append((_names(people), {"type": "call_closed", "room": room, "reason": reason}))


def _limit_room(api, conn, out: Outcome, room: dict, people: list[dict], now: float) -> bool:
    """Apply the 24-hour and alone limits to one room. Returns whether it stays open."""
    name = room["name"]
    state = conn.execute("SELECT * FROM call_rooms WHERE room = ?", (name,)).fetchone()
    alone_since = state["alone_since"] if state else None
    warned = bool(state["warned"]) if state else False
    created = float(room.get("created") or 0)
    if created and now - created >= MAX_CALL_S:
        _close(api, out, name, people, "max_length")
        return False
    if created and now - created >= MAX_CALL_S - WARN_BEFORE_S and not warned and people:
        out.frames.append((
            _names(people),
            {"type": "call_limit", "room": name, "reason": "max_length", "ends_at": _iso(created + MAX_CALL_S)},
        ))
        warned = True
    if len(people) == 1:
        alone_since = alone_since or now
        if now - alone_since >= ALONE_CLOSE_S:
            _close(api, out, name, people, "alone")
            return False
    else:
        alone_since = None
    conn.execute(
        "INSERT INTO call_rooms (room, alone_since, warned, seen) VALUES (?,?,?,?) "
        "ON CONFLICT(room) DO UPDATE SET alone_since = excluded.alone_since, warned = excluded.warned, seen = excluded.seen",
        (name, alone_since, 1 if warned else 0, now),
    )
    return True


def _track_meets(out: Outcome, running: dict[str, int]) -> None:
    """Record which meeting rooms have a call now, and which stopped."""
    from aird.plugins.collab import meet_db
    from aird.plugins.collab.schema import collab_conn

    collab = collab_conn()
    if collab is None:
        return
    try:
        for room, count in running.items():
            row = meet_db.meet_by_room(collab, room)
            if row and meet_db.note_call_running(collab, str(row["id"]), count):
                out.changed_meets.append(str(row["id"]))
        for room, meet_id in meet_db.rooms_in_call(collab).items():
            if room not in running and meet_db.note_call_stopped(collab, meet_id):
                out.changed_meets.append(meet_id)
    finally:
        collab.close()


_health = {"ok": None}


def _note_health(ok: bool, detail: str = "") -> None:
    """Log when the check starts working, stops, or comes back; not every minute."""
    if _health["ok"] is ok:
        return
    if ok:
        logger.info("Call limit check: reading LiveKit rooms (%s)", detail)
    else:
        logger.warning("Call limit check: LiveKit rooms unavailable (%s)", detail)
    _health["ok"] = ok


def check_once(api=lk, now: float | None = None) -> Outcome:
    """One look at every open Aird room (blocking). LiveKit down: nothing changes."""
    out = Outcome()
    now = time.time() if now is None else now
    try:
        rooms = [room for room in api.list_rooms() if room["name"].startswith(PREFIXES)]
    except lk.LiveKitError as exc:
        _note_health(False, str(exc))
        return out
    _note_health(True, f"{len(rooms)} open")
    conn = _conn()
    if conn is None:
        return out
    running: dict[str, int] = {}
    try:
        for room in rooms:
            try:
                people = api.list_people(room["name"])
            except lk.LiveKitError:
                logger.warning("Call limit check: people in %s unavailable", room["name"], exc_info=True)
                continue
            if _limit_room(api, conn, out, room, people, now) and people and room["name"].startswith("aird-meet-"):
                running[room["name"]] = len(people)
        open_names = [room["name"] for room in rooms if room["name"] not in {c[0] for c in out.closed}]
        marks = ",".join("?" for _ in open_names)
        if open_names:
            conn.execute(f"DELETE FROM call_rooms WHERE room NOT IN ({marks})", open_names)
        else:
            conn.execute("DELETE FROM call_rooms")
        conn.commit()
    finally:
        conn.close()
    _track_meets(out, running)
    return out


def still_here(room: str, username: str, api=lk) -> bool:
    """"Are you still there?" → Stay: the hour alone starts again. False when *username* isn't in the call."""
    if not room.startswith(PREFIXES) or not username:
        return False
    people = api.list_people(room)
    if not any(p["username"] == username for p in people):
        return False
    conn = _conn()
    if conn is None:
        return False
    try:
        now = time.time()
        conn.execute(
            "INSERT INTO call_rooms (room, alone_since, warned, seen) VALUES (?,?,0,?) "
            "ON CONFLICT(room) DO UPDATE SET alone_since = CASE WHEN alone_since IS NULL THEN NULL ELSE ? END",
            (room, now, now, now),
        )
        conn.commit()
    finally:
        conn.close()
    return True


def close_room(room: str, reason: str, api=lk) -> list[str]:
    """Close *room* now (the organiser ended the call or deleted the meeting). Returns who was in it."""
    try:
        people = api.list_people(room)
    except lk.LiveKitError:
        people = []
    try:
        api.delete_room(room)
    except lk.LiveKitError:
        logger.warning("Could not close call room %s (%s)", room, reason, exc_info=True)
    return _names(people)


def send_frames(frames: list[tuple[list[str], dict]]) -> None:
    """On the IO loop: send each frame to the named people's chat sockets."""
    if not frames:
        return
    import aird.constants as constants
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.service import get_chat_hub

    main = getattr(constants, "DB_CONN", None)
    hub = get_chat_hub()
    for names, payload in frames:
        ids = []
        for name in names:
            try:
                uid = chat_db.resolve_user_id(main, name) if main is not None else None
            except Exception:
                uid = None
            if uid is not None:
                ids.append(int(uid))
        if ids:
            hub.broadcast_user_ids(ids, payload)


def _announce(out: Outcome) -> None:
    send_frames(out.frames)
    if not out.changed_meets:
        return
    from aird.plugins.collab.live import notify_changed
    from aird.plugins.collab.schema import collab_conn

    collab = collab_conn()
    if collab is None:
        return
    try:
        for meet_id in out.changed_meets:
            notify_changed(collab, "meet", meet_id)
    finally:
        collab.close()


def start_call_check(io_loop=None) -> None:
    """Run :func:`check_once` every minute on this worker (worker 0)."""
    from aird.plugins.calls.config import livekit_configured

    if io_loop is None:
        import tornado.ioloop

        io_loop = tornado.ioloop.IOLoop.current()

    async def tick() -> None:
        try:
            if livekit_configured():
                out = await io_loop.run_in_executor(_pool, check_once)
                _announce(out)
        except Exception:
            logger.exception("Call limit check failed")
        finally:
            io_loop.call_later(CHECK_EVERY_S, lambda: io_loop.add_callback(tick))

    io_loop.call_later(20, lambda: io_loop.add_callback(tick))
