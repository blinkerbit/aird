"""Enhanced Secure Chats.

A room relays ciphertext and acknowledgements between two browser tabs.
Private keys never reach this process. Workers share the waiting room so the
other person can accept. Message contents never touch the disk: a relayed
message waits in the sending worker's memory until the other tab confirms it,
so a phone that sleeps or switches networks for a moment still gets it. That
memory is dropped when the room ends.
"""

from __future__ import annotations

import json
import logging
import os
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass, field

from aird.plugins.chat.e2e import _MAX_ENHANCED_CT_CHARS, parse_e2e_payload, validate_public_jwk

logger = logging.getLogger(__name__)

# PWA/mobile often background the tab for several minutes with a half-open socket.
# Keep rooms alive long enough for wake + rejoin before tearing them down: a
# phone locked or switched to another app for a while must not end the chat.
_GRACE_SEC = 30 * 60
_WAIT_SEC = 15 * 60
_PRESENCE_WINDOW = 60.0
# A room whose inviter already published a key is older than this when a new
# invite from them means their tab lost it (closed, reloaded away, discarded).
_STALE_AFTER_SEC = 10.0

# Messages waiting for the other tab, per room, in one worker's memory.
_HOLD_MAX_FRAMES = 200
_HOLD_MAX_BYTES = 8 * 1024 * 1024
# A held message never outlives the room's offline grace by much.
_HOLD_TTL_SEC = _GRACE_SEC + 120


class RoomGone(ValueError):
    """The room ended, or this user is not in it."""


@dataclass
class EnhancedSecureRoom:
    room_id: str
    host: str
    peer: str
    pubs: dict[str, dict] = field(default_factory=dict)
    sigs: dict[str, str] = field(default_factory=dict)
    created: float = field(default_factory=time.monotonic)

    def other(self, username: str) -> str:
        return self.peer if username == self.host else self.host

    def has(self, username: str) -> bool:
        return username in (self.host, self.peer)

    def ready(self) -> bool:
        return self.host in self.pubs and self.peer in self.pubs


def _require_sig(sig: str | None) -> str:
    from aird.plugins.chat.e2e import _b64_ok

    signature = str(sig or "").strip()
    if not _b64_ok(signature, min_len=20, max_len=200):
        raise ValueError("Missing key signature")
    return signature


def _pack_epk(pub: dict, sig: str) -> str:
    return json.dumps({"jwk": pub, "sig": sig}, separators=(",", ":"))


def _unpack_epk(raw: str) -> tuple[dict | None, str]:
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None, ""
    if isinstance(data, dict) and isinstance(data.get("jwk"), dict):
        return data["jwk"], str(data.get("sig") or "")
    if isinstance(data, dict) and data.get("kty"):
        return data, ""
    return None, ""


def _view(room: EnhancedSecureRoom) -> dict:
    return {
        "room_id": room.room_id,
        "host": room.host,
        "peer": room.peer,
        "pubs": dict(room.pubs),
        "sigs": dict(room.sigs),
        "ready": room.ready(),
    }


_SHARED_SCHEMA = """
CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    peer TEXT NOT NULL,
    pair_key TEXT NOT NULL UNIQUE,
    host_epk TEXT,
    peer_epk TEXT,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    payload TEXT NOT NULL,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS presence (
    username TEXT PRIMARY KEY,
    seen REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_enhanced_outbox_user ON outbox (username);
"""


class EnhancedSecureHub:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._rooms: dict[str, EnhancedSecureRoom] = {}
        self._pair: dict[tuple[str, str], str] = {}
        self._offline: dict[str, int] = {}
        # room_id → {username: session_id} — tab-scoped; never durable across devices.
        self._sessions: dict[str, dict[str, str]] = {}
        self._db_path: str | None = None
        self._conn: sqlite3.Connection | None = None

    def bind_session(
        self,
        room_id: str,
        username: str,
        session_id: str | None,
        *,
        replace: bool = False,
    ) -> None:
        sid = str(session_id or "").strip()[:80]
        if not room_id or not username or not sid:
            return
        with self._lock:
            bag = self._sessions.setdefault(room_id, {})
            current = bag.get(username)
            if current and current != sid and not replace:
                raise ValueError("Enhanced Secure Chat is already open in another tab")
            bag[username] = sid

    def session_for(self, room_id: str, username: str) -> str | None:
        with self._lock:
            return (self._sessions.get(room_id) or {}).get(username)

    def clear_room_sessions(self, room_id: str) -> None:
        with self._lock:
            self._sessions.pop(room_id, None)

    def use_shared(self, path: str) -> None:
        self._db_path = path

    def shares_state(self) -> bool:
        return self._db_path is not None

    def _db(self) -> sqlite3.Connection:
        if self._conn is None:
            folder = os.path.dirname(self._db_path or "")
            if folder:
                os.makedirs(folder, exist_ok=True)
            conn = sqlite3.connect(self._db_path, check_same_thread=False, timeout=5)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA busy_timeout=3000")
            conn.executescript(_SHARED_SCHEMA)
            conn.commit()
            self._conn = conn
        return self._conn

    def enqueue(self, username: str, payload: dict) -> None:
        if not self._db_path or not username:
            return
        with self._lock:
            db = self._db()
            db.execute(
                "INSERT INTO outbox (username, payload, created) VALUES (?, ?, ?)",
                (username, json.dumps(payload), time.time()),
            )
            db.commit()

    def take_outbox(self, usernames: set[str]) -> list[tuple[str, dict]]:
        if not self._db_path or not usernames:
            return []
        names = tuple(usernames)
        with self._lock:
            db = self._db()
            db.execute("BEGIN IMMEDIATE")
            try:
                self._sweep_shared(db, time.time())
                marks = ",".join("?" * len(names))
                rows = db.execute(
                    f"SELECT id, username, payload FROM outbox WHERE username IN ({marks}) ORDER BY id",
                    names,
                ).fetchall()
                if rows:
                    ids = [int(row["id"]) for row in rows]
                    id_marks = ",".join("?" * len(ids))
                    db.execute(f"DELETE FROM outbox WHERE id IN ({id_marks})", ids)
                db.commit()
            except Exception:
                db.rollback()
                raise
        notes: list[tuple[str, dict]] = []
        for row in rows:
            try:
                notes.append((str(row["username"]), json.loads(row["payload"])))
            except (TypeError, ValueError):
                continue
        return notes

    def touch_presence(self, usernames: set[str]) -> None:
        if not self._db_path or not usernames:
            return
        now = time.time()
        with self._lock:
            db = self._db()
            db.executemany(
                "INSERT INTO presence (username, seen) VALUES (?, ?) "
                "ON CONFLICT(username) DO UPDATE SET seen=excluded.seen",
                [(name, now) for name in usernames],
            )
            db.commit()

    def recently_online(self, username: str, window: float = _PRESENCE_WINDOW) -> bool:
        if not self._db_path or not username:
            return False
        with self._lock:
            row = self._db().execute(
                "SELECT seen FROM presence WHERE username=?", (username,)
            ).fetchone()
        return row is not None and (time.time() - float(row["seen"])) <= window

    def invite(self, host: str, peer: str) -> dict:
        if not host or not peer or host == peer:
            raise ValueError("Choose someone else")
        if self._db_path:
            return self._invite_shared(host, peer)
        key = tuple(sorted((host, peer)))
        with self._lock:
            self._sweep_waiting()
            existing = self._rooms.get(self._pair.get(key, ""))
            if existing:
                return _view(existing)
            room = EnhancedSecureRoom(room_id=secrets.token_urlsafe(18), host=host, peer=peer)
            self._rooms[room.room_id] = room
            self._pair[key] = room.room_id
            return _view(room)

    def replace_stale(self, inviter: str, other: str) -> list[tuple[str, str]]:
        """End the pair's old room when a new invite shows the inviter's tab lost it.

        The engine sends an invite only from a tab with no room for that
        person. If the pair's room already holds the inviter's key (and is not
        brand new), that key belongs to a tab that is gone, and reusing the room
        would "open" it towards sessions that no longer exist, so the invite
        never shows. Returns ``[(room_id, other)]`` for the room it ended.
        """
        if not inviter or not other or inviter == other:
            return []
        if self._db_path:
            return self._replace_stale_shared(inviter, other)
        key = tuple(sorted((inviter, other)))
        with self._lock:
            room = self._rooms.get(self._pair.get(key, ""))
            if room is None or inviter not in room.pubs:
                return []
            if time.monotonic() - room.created < _STALE_AFTER_SEC:
                return []
            self._forget(room)
            return [(room.room_id, other)]

    def invites_for(self, username: str) -> list[dict]:
        """Invites waiting for *username*: the inviter's key is in, theirs isn't.

        Sent to a tab that loads Secure Chat, so an invite made while the
        person was on another page, or away, still shows up.
        """
        if not username:
            return []
        if self._db_path:
            return self._invites_shared(username)
        now = time.monotonic()
        out: list[dict] = []
        with self._lock:
            for room in self._rooms.values():
                if room.peer != username or room.host not in room.pubs or room.ready():
                    continue
                if now - room.created > _WAIT_SEC:
                    continue
                out.append({
                    "room_id": room.room_id,
                    "from": room.host,
                    "epk": room.pubs[room.host],
                    "sig": room.sigs.get(room.host, ""),
                })
        return out

    def has_epk(self, username: str, room_id: str) -> bool:
        """True if this member already published a room key (rejoin safe)."""
        if not username or not room_id:
            return False
        if self._db_path:
            with self._lock:
                row = self._db().execute(
                    "SELECT host, peer, host_epk, peer_epk FROM rooms WHERE room_id=?",
                    (room_id,),
                ).fetchone()
            if row is None or username not in (row["host"], row["peer"]):
                return False
            raw = row["host_epk"] if username == row["host"] else row["peer_epk"]
            return bool(raw)
        with self._lock:
            room = self._rooms.get(room_id)
            return bool(room and room.has(username) and username in room.pubs)

    def join(self, username: str, room_id: str, epk, sig: str | None = None) -> dict:
        pub = validate_public_jwk(epk)
        signature = _require_sig(sig)
        if self._db_path:
            return self._join_shared(username, room_id, pub, signature)
        with self._lock:
            room = self._rooms.get(room_id)
            if room is None or not room.has(username):
                raise RoomGone("This Enhanced Secure Chat has ended")
            room.pubs[username] = pub
            room.sigs[username] = signature
            return _view(room)

    def relay(self, username: str, room_id: str, payload) -> tuple[str, dict]:
        blob = parse_e2e_payload(payload, max_ct_chars=_MAX_ENHANCED_CT_CHARS)
        if self._db_path:
            return self._peer_shared(username, room_id)[0], blob
        return self._peer_local(username, room_id), blob

    def peer_for(self, username: str, room_id: str) -> str:
        if self._db_path:
            return self._peer_shared(username, room_id)[0]
        return self._peer_local(username, room_id)

    def _peer_local(self, username: str, room_id: str) -> str:
        with self._lock:
            room = self._rooms.get(room_id)
            if room is None or not room.has(username):
                raise RoomGone("This Enhanced Secure Chat has ended")
            if not room.ready():
                raise ValueError("Enhanced Secure Chat is not open")
            return room.other(username)

    def close(self, username: str, room_id: str) -> dict | None:
        if self._db_path:
            return self._close_shared(username, room_id)
        with self._lock:
            room = self._rooms.get(room_id)
            if room is None or not room.has(username):
                return None
            view = _view(room)
            self._forget(room)
            return view

    def drop_user(self, username: str) -> list[tuple[str, str]]:
        if self._db_path:
            return self._drop_shared(username)
        with self._lock:
            ended: list[tuple[str, str]] = []
            for room in tuple(self._rooms.values()):
                if room.has(username):
                    ended.append((room.room_id, room.other(username)))
                    self._forget(room)
            return ended

    def pending_for(self, username: str) -> list[dict]:
        # Tab-scoped Secure Chat must not resurrect onto other devices/tabs.
        return []

    def mark_offline(self, username: str) -> int:
        with self._lock:
            token = self._offline.get(username, 0) + 1
            self._offline[username] = token
            return token

    def clear_offline(self, username: str) -> None:
        with self._lock:
            self._offline[username] = self._offline.get(username, 0) + 1

    def offline_token(self, username: str) -> int:
        with self._lock:
            return self._offline.get(username, 0)

    def _sweep_waiting(self) -> None:
        now = time.monotonic()
        for room in tuple(self._rooms.values()):
            if not room.ready() and (now - room.created) > _WAIT_SEC:
                self._forget(room)

    def _forget(self, room: EnhancedSecureRoom) -> None:
        self._rooms.pop(room.room_id, None)
        self._pair.pop(tuple(sorted((room.host, room.peer))), None)
        self._sessions.pop(room.room_id, None)

    def _invite_shared(self, host: str, peer: str) -> dict:
        key = "\0".join(sorted((host, peer)))
        with self._lock:
            db = self._db()
            self._sweep_shared(db, time.time())
            row = db.execute("SELECT * FROM rooms WHERE pair_key=?", (key,)).fetchone()
            if row is None:
                room_id = secrets.token_urlsafe(18)
                db.execute(
                    "INSERT INTO rooms (room_id, host, peer, pair_key, created) VALUES (?, ?, ?, ?, ?)",
                    (room_id, host, peer, key, time.time()),
                )
                db.commit()
                row = db.execute("SELECT * FROM rooms WHERE room_id=?", (room_id,)).fetchone()
            return self._row_view(row)

    def _join_shared(self, username: str, room_id: str, pub: dict, sig: str) -> dict:
        with self._lock:
            db = self._db()
            row = db.execute("SELECT * FROM rooms WHERE room_id=?", (room_id,)).fetchone()
            if row is None or username not in (row["host"], row["peer"]):
                raise RoomGone("This Enhanced Secure Chat has ended")
            column = "host_epk" if username == row["host"] else "peer_epk"
            db.execute(
                f"UPDATE rooms SET {column}=? WHERE room_id=?",
                (_pack_epk(pub, sig), room_id),
            )
            db.commit()
            row = db.execute("SELECT * FROM rooms WHERE room_id=?", (room_id,)).fetchone()
            return self._row_view(row)

    def _peer_shared(self, username: str, room_id: str) -> tuple[str, dict]:
        with self._lock:
            row = self._db().execute(
                "SELECT * FROM rooms WHERE room_id=?", (room_id,)
            ).fetchone()
            if row is None or username not in (row["host"], row["peer"]):
                raise RoomGone("This Enhanced Secure Chat has ended")
            view = self._row_view(row)
            if not view["ready"]:
                raise ValueError("Enhanced Secure Chat is not open")
            other = view["peer"] if username == view["host"] else view["host"]
            return other, view

    def _close_shared(self, username: str, room_id: str) -> dict | None:
        with self._lock:
            db = self._db()
            row = db.execute("SELECT * FROM rooms WHERE room_id=?", (room_id,)).fetchone()
            if row is None or username not in (row["host"], row["peer"]):
                return None
            view = self._row_view(row)
            db.execute("DELETE FROM rooms WHERE room_id=?", (room_id,))
            db.commit()
            self._sessions.pop(room_id, None)
            return view

    def _replace_stale_shared(self, inviter: str, other: str) -> list[tuple[str, str]]:
        key = "\0".join(sorted((inviter, other)))
        with self._lock:
            db = self._db()
            row = db.execute("SELECT * FROM rooms WHERE pair_key=?", (key,)).fetchone()
            if row is None:
                return []
            mine = row["host_epk"] if inviter == row["host"] else row["peer_epk"]
            if not mine or time.time() - float(row["created"]) < _STALE_AFTER_SEC:
                return []
            room_id = str(row["room_id"])
            db.execute("DELETE FROM rooms WHERE room_id=?", (room_id,))
            db.commit()
            self._sessions.pop(room_id, None)
            return [(room_id, other)]

    def _invites_shared(self, username: str) -> list[dict]:
        cutoff = time.time() - _WAIT_SEC
        with self._lock:
            rows = self._db().execute(
                "SELECT * FROM rooms WHERE peer=? AND host_epk IS NOT NULL "
                "AND peer_epk IS NULL AND created >= ?",
                (username, cutoff),
            ).fetchall()
        out: list[dict] = []
        for row in rows:
            view = self._row_view(row)
            host = view["host"]
            if host not in view["pubs"]:
                continue
            out.append({
                "room_id": view["room_id"],
                "from": host,
                "epk": view["pubs"][host],
                "sig": view["sigs"].get(host, ""),
            })
        return out

    def _drop_shared(self, username: str) -> list[tuple[str, str]]:
        with self._lock:
            db = self._db()
            rows = db.execute(
                "SELECT * FROM rooms WHERE host=? OR peer=?", (username, username)
            ).fetchall()
            ended = []
            for row in rows:
                other = row["peer"] if username == row["host"] else row["host"]
                ended.append((str(row["room_id"]), str(other)))
                self._sessions.pop(str(row["room_id"]), None)
            if rows:
                db.execute("DELETE FROM rooms WHERE host=? OR peer=?", (username, username))
                db.commit()
            return ended

    def _sweep_shared(self, db: sqlite3.Connection, now: float) -> None:
        cutoff = now - _WAIT_SEC
        db.execute("DELETE FROM rooms WHERE created < ? AND (host_epk IS NULL OR peer_epk IS NULL)", (cutoff,))
        db.execute("DELETE FROM outbox WHERE created < ?", (cutoff,))

    def _row_view(self, row: sqlite3.Row) -> dict:
        pubs: dict[str, dict] = {}
        sigs: dict[str, str] = {}
        for user, raw in ((row["host"], row["host_epk"]), (row["peer"], row["peer_epk"])):
            if not raw:
                continue
            pub, sig = _unpack_epk(raw)
            if not pub:
                continue
            pubs[str(user)] = pub
            if sig:
                sigs[str(user)] = sig
        return {
            "room_id": str(row["room_id"]),
            "host": str(row["host"]),
            "peer": str(row["peer"]),
            "pubs": pubs,
            "sigs": sigs,
            "ready": len(pubs) == 2 and len(sigs) == 2,
        }


_hub = EnhancedSecureHub()


def get_enhanced_secure_hub() -> EnhancedSecureHub:
    if _hub._db_path is None:
        try:
            from aird.database.db import get_data_dir

            _hub.use_shared(os.path.join(get_data_dir(), "enhanced-secure.sqlite3"))
        except Exception:
            pass
    return _hub


def grace_seconds() -> int:
    return _GRACE_SEC


class HeldFrames:
    """Relayed ciphertext waiting for the other tab, in this worker's memory only.

    A frame is dropped when that tab confirms it, when the room ends, or after
    _HOLD_TTL_SEC. Nothing here is written to disk.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # room_id -> message_id -> (to_user, frame, expires_at, size)
        self._rooms: dict[str, dict[str, tuple[str, dict, float, int]]] = {}

    def hold(
        self,
        room_id: str,
        message_id: str,
        to_user: str,
        frame: dict,
        *,
        now: float | None = None,
    ) -> bool:
        """Keep a frame for to_user. False when the room's allowance is used up."""
        if not room_id or not message_id or not to_user:
            return False
        now = time.monotonic() if now is None else now
        size = len(str(frame.get("ct") or "")) + len(str(frame.get("iv") or ""))
        with self._lock:
            self._sweep_locked(now)
            bag = self._rooms.setdefault(room_id, {})
            if message_id in bag:
                return True
            used = sum(item[3] for item in bag.values())
            if len(bag) >= _HOLD_MAX_FRAMES or used + size > _HOLD_MAX_BYTES:
                if not bag:
                    self._rooms.pop(room_id, None)
                return False
            bag[message_id] = (to_user, dict(frame), now + _HOLD_TTL_SEC, size)
            return True

    def waiting_for(self, room_id: str, to_user: str, *, now: float | None = None) -> list[dict]:
        """Frames still waiting for to_user, oldest first."""
        now = time.monotonic() if now is None else now
        with self._lock:
            self._sweep_locked(now)
            bag = self._rooms.get(room_id) or {}
            return [dict(item[1]) for item in bag.values() if item[0] == to_user]

    def forget(self, room_id: str, message_id: str, by_user: str | None = None) -> bool:
        """Drop one frame. by_user, when given, must be the frame's recipient."""
        with self._lock:
            bag = self._rooms.get(room_id)
            item = bag.get(message_id) if bag else None
            if item is None or (by_user and item[0] != by_user):
                return False
            del bag[message_id]
            if not bag:
                self._rooms.pop(room_id, None)
            return True

    def forget_room(self, room_id: str) -> None:
        with self._lock:
            self._rooms.pop(room_id, None)

    def count(self) -> int:
        with self._lock:
            return sum(len(bag) for bag in self._rooms.values())

    def sweep(self, now: float | None = None) -> None:
        with self._lock:
            self._sweep_locked(time.monotonic() if now is None else now)

    def _sweep_locked(self, now: float) -> None:
        for room_id in tuple(self._rooms):
            bag = self._rooms[room_id]
            for message_id in [mid for mid, item in bag.items() if item[2] <= now]:
                del bag[message_id]
            if not bag:
                del self._rooms[room_id]


_held = HeldFrames()


def held_frames() -> HeldFrames:
    return _held


def _publish(frame: dict) -> None:
    try:
        from aird.plugins.chat.hub_bus import publish

        publish(frame)
    except Exception:
        logger.debug("enhanced hold event not published", exc_info=True)


def _send_held_local(
    room_id: str, username: str, user_id: int, session_id: str | None
) -> int:
    frames = _held.waiting_for(room_id, username)
    if not frames:
        return 0
    from aird.plugins.chat.service import get_chat_hub

    hub = get_chat_hub()
    for frame in frames:
        out = dict(frame)
        if session_id:
            out["to_session"] = session_id
        else:
            out.pop("to_session", None)
        hub.send_to_user(int(user_id), out)
    return len(frames)


def resume_held(
    room_id: str, username: str, user_id: int, session_id: str | None
) -> int:
    """Send a tab that just (re)joined every message still waiting for it.

    Each worker holds what its own sockets sent, so the others are asked too.
    """
    sent = _send_held_local(room_id, username, user_id, session_id)
    _publish({
        "op": "enhanced_resume",
        "room_id": room_id,
        "user": username,
        "user_id": int(user_id),
        "session_id": session_id or "",
    })
    return sent


def forget_held(room_id: str, message_id: str, by_user: str) -> None:
    """The recipient's tab confirmed this message, so no worker keeps it."""
    _held.forget(room_id, message_id, by_user)
    _publish({
        "op": "enhanced_forget",
        "room_id": room_id,
        "message_id": message_id,
        "user": by_user,
    })


def forget_held_room(room_id: str) -> None:
    _held.forget_room(room_id)
    _publish({"op": "enhanced_forget_room", "room_id": room_id})


def on_bus_frame(frame: dict) -> None:
    """Hold events from other workers. They never carry message contents."""
    op = frame.get("op")
    room_id = str(frame.get("room_id") or "")
    if not room_id:
        return
    if op == "enhanced_forget":
        by_user = str(frame.get("user") or "")
        if by_user:
            _held.forget(room_id, str(frame.get("message_id") or ""), by_user)
    elif op == "enhanced_forget_room":
        _held.forget_room(room_id)
    elif op == "enhanced_resume":
        try:
            user_id = int(frame.get("user_id"))
        except (TypeError, ValueError):
            return
        username = str(frame.get("user") or "")
        if username:
            _send_held_local(
                room_id, username, user_id, str(frame.get("session_id") or "") or None
            )
