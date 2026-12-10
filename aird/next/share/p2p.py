"""P2P signalling on ``/p2p/signal``, with rooms that work across Aird's workers.

A drop-in for ``aird.handlers.p2p_handlers.P2PSignalingHandler``: the same
messages, guest rules, origin check and 64 KiB cap, so the old ``/p2p`` page and
the new one (``web/src/apps/share/p2p``, ``web/src/public/share``) still meet.
What changed: a room is a row in Aird's database instead of an object in one
worker's memory, and messages between its two people go over the chat hub bus
when their sockets sit on different workers. Production forks several workers,
so before this a guest reached the sender's room only when both happened to
land on the same one.

Client to server (JSON text frames)::

    create_room {file_info, allow_anonymous}    join_room {room_id}    leave_room
    offer {sdp}    answer {sdp}    ice_candidate {candidate}
    file_info {file_info}    restart_connection

Server to client::

    connected {peer_id, username, is_anonymous, pending_room}
    room_created {room_id, file_info, allow_anonymous}
    room_joined {room_id, file_info, peer_count, allow_anonymous}
    peer_joined {peer_id, username, is_anonymous}    peer_left {peer_id, username}
    offer {sdp, from_peer}    answer {sdp, from_peer}    ice_candidate {candidate, from_peer}
    file_info_updated {file_info}    restart_connection {from_peer, username}
    error {message, code?}

The files themselves never touch the server: they go over a WebRTC data channel
between the two browsers. An empty room is kept for :data:`EMPTY_GRACE_S`, so
someone whose connection dropped can come back to it; no room outlives
:data:`MAX_AGE_S`.
"""

from __future__ import annotations

import json
import logging
import os
import secrets
import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import tornado.ioloop
import tornado.websocket

logger = logging.getLogger(__name__)

BUS_OP = "next_share_p2p"
FLAG = "p2p_transfer"
#: How long an empty room waits for its people to come back.
EMPTY_GRACE_S = 600
#: No room lives longer than this.
MAX_AGE_S = 24 * 3600
MAX_PEERS = 2
ROOM_ID_BYTES = 32
PEER_ID_BYTES = 32
#: The room's file summary is stored; anything bigger than this is not.
FILE_INFO_MAX = 8 * 1024

SCHEMA = """
CREATE TABLE IF NOT EXISTS share_p2p_rooms (
    room_id TEXT PRIMARY KEY,
    created_by TEXT NOT NULL,
    allow_anonymous INTEGER NOT NULL DEFAULT 0,
    file_info TEXT,
    created_at REAL NOT NULL,
    empty_since REAL
);
CREATE TABLE IF NOT EXISTS share_p2p_peers (
    peer_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    username TEXT NOT NULL,
    is_anonymous INTEGER NOT NULL DEFAULT 0,
    worker TEXT NOT NULL,
    joined_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_p2p_peers_room ON share_p2p_peers (room_id);
"""

NOT_FOUND = "Share room not found. It may have expired, or the server was restarted. Ask the sender for a new link."
NEEDS_LOGIN = "This share link requires an Aird login. Sign in, then open the link again."
NEEDS_LOGIN_JOIN = "This share link requires login. Please log in to receive the file."


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


# ------------------------------------------------------------------------- workers

_worker: str | None = None


def worker_id() -> str:
    """This process's name on the bus: its pid plus a random part (pids get reused after restarts)."""
    global _worker
    pid = os.getpid()
    if _worker is None or not _worker.startswith(f"{pid}."):
        _worker = f"{pid}.{secrets.token_hex(4)}"
    return _worker


def _alive(worker: str) -> bool:
    try:
        pid = int(worker.split(".", 1)[0])
    except ValueError:
        return False
    if pid == os.getpid():
        return worker == worker_id()
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


# ---------------------------------------------------------------------------- rooms


@dataclass(frozen=True)
class Room:
    room_id: str
    allow_anonymous: bool
    file_info: Any
    peer_count: int = 0


@dataclass(frozen=True)
class Peer:
    peer_id: str
    username: str
    is_anonymous: bool
    worker: str


class JoinError(Exception):
    def __init__(self, message: str, code: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def _db_path() -> str:
    import aird.constants as constants

    path = str(getattr(constants, "DB_PATH", "") or "")
    if not path:
        raise RuntimeError("Aird's database is not configured")
    return path


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(_db_path(), timeout=5.0, isolation_level=None)
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


class _Write:
    """One write transaction holding SQLite's write lock from its first statement."""

    def __init__(self) -> None:
        self.conn = _connect()

    def __enter__(self) -> sqlite3.Connection:
        self.conn.execute("BEGIN IMMEDIATE")
        return self.conn

    def __exit__(self, kind: Any, *_rest: Any) -> None:
        try:
            self.conn.execute("COMMIT" if kind is None else "ROLLBACK")
        finally:
            self.conn.close()


def _load_info(raw: Any) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


def _dump_info(info: Any) -> str | None:
    if info is None:
        return None
    try:
        text = json.dumps(info, separators=(",", ":"))
    except (TypeError, ValueError):
        return None
    return text if len(text) <= FILE_INFO_MAX else None


def _live_room(conn: sqlite3.Connection, room_id: str, now: float) -> tuple[Any, ...] | None:
    row = conn.execute(
        "SELECT room_id, allow_anonymous, file_info, created_at, empty_since FROM share_p2p_rooms WHERE room_id = ?",
        (room_id,),
    ).fetchone()
    if row is None or now - float(row[3]) > MAX_AGE_S:
        return None
    if row[4] is not None and now - float(row[4]) > EMPTY_GRACE_S:
        return None
    return row


def _prune(conn: sqlite3.Connection, now: float) -> None:
    """Forget people whose worker is gone, then rooms nobody came back to."""
    for (worker,) in conn.execute("SELECT DISTINCT worker FROM share_p2p_peers").fetchall():
        if not _alive(str(worker)):
            conn.execute("DELETE FROM share_p2p_peers WHERE worker = ?", (worker,))
    conn.execute(
        "UPDATE share_p2p_rooms SET empty_since = ? WHERE empty_since IS NULL "
        "AND NOT EXISTS (SELECT 1 FROM share_p2p_peers p WHERE p.room_id = share_p2p_rooms.room_id)",
        (now,),
    )
    conn.execute(
        "DELETE FROM share_p2p_rooms WHERE created_at < ? OR (empty_since IS NOT NULL AND empty_since < ?)",
        (now - MAX_AGE_S, now - EMPTY_GRACE_S),
    )
    conn.execute("DELETE FROM share_p2p_peers WHERE room_id NOT IN (SELECT room_id FROM share_p2p_rooms)")


def find_room(room_id: str | None) -> Room | None:
    """The live room *room_id*, for the /p2p page (guest checks, access policy); None when unknown."""
    if not room_id or len(room_id) > 200:
        return None
    try:
        conn = _connect()
    except (sqlite3.Error, RuntimeError):
        return None
    try:
        row = _live_room(conn, room_id, time.time())
        if row is None:
            return None
        count = conn.execute("SELECT COUNT(*) FROM share_p2p_peers WHERE room_id = ?", (room_id,)).fetchone()[0]
        return Room(room_id=row[0], allow_anonymous=bool(row[1]), file_info=_load_info(row[2]), peer_count=int(count))
    except sqlite3.Error:
        logger.debug("p2p: room lookup failed", exc_info=True)
        return None
    finally:
        conn.close()


def room_join_error(room_id: str | None) -> str | None:
    """What stops a guest joining *room_id* from the /p2p page: 'not_found', 'requires_login' or None."""
    if not room_id:
        return None
    room = find_room(room_id)
    if room is None:
        return "not_found"
    return None if room.allow_anonymous else "requires_login"


def room_file_size(room_id: str | None) -> int | None:
    """The size the sender announced for *room_id*, for the access policy; None when unknown."""
    room = find_room(room_id)
    info = room.file_info if room else None
    size = info.get("size") if isinstance(info, dict) else None
    return size if isinstance(size, int) and not isinstance(size, bool) and size > 0 else None


def create_room(peer: Peer, allow_anonymous: bool, file_info: Any) -> Room:
    now = time.time()
    with _Write() as conn:
        _prune(conn, now)
        room_id = secrets.token_urlsafe(ROOM_ID_BYTES)
        while conn.execute("SELECT 1 FROM share_p2p_rooms WHERE room_id = ?", (room_id,)).fetchone():
            room_id = secrets.token_urlsafe(ROOM_ID_BYTES)
        conn.execute(
            "INSERT INTO share_p2p_rooms (room_id, created_by, allow_anonymous, file_info, created_at) VALUES (?, ?, ?, ?, ?)",
            (room_id, peer.username, 1 if allow_anonymous else 0, _dump_info(file_info), now),
        )
        _insert_peer(conn, peer, room_id, now)
    return Room(room_id=room_id, allow_anonymous=allow_anonymous, file_info=file_info, peer_count=1)


def _insert_peer(conn: sqlite3.Connection, peer: Peer, room_id: str, now: float) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO share_p2p_peers (peer_id, room_id, username, is_anonymous, worker, joined_at) VALUES (?, ?, ?, ?, ?, ?)",
        (peer.peer_id, room_id, peer.username, 1 if peer.is_anonymous else 0, peer.worker, now),
    )


def join_room(peer: Peer, room_id: str) -> tuple[Room, list[Peer]]:
    """Put *peer* in *room_id*; returns the room and the people already in it. Raises JoinError."""
    now = time.time()
    with _Write() as conn:
        _prune(conn, now)
        row = _live_room(conn, room_id, now)
        if row is None:
            raise JoinError("Room not found")
        if peer.is_anonymous and not row[1]:
            raise JoinError(NEEDS_LOGIN_JOIN, "requires_login")
        others = [
            Peer(peer_id=r[0], username=r[1], is_anonymous=bool(r[2]), worker=r[3])
            for r in conn.execute(
                "SELECT peer_id, username, is_anonymous, worker FROM share_p2p_peers WHERE room_id = ? AND peer_id != ? ORDER BY joined_at",
                (room_id, peer.peer_id),
            ).fetchall()
        ]
        if len(others) >= MAX_PEERS:
            raise JoinError("Room is full")
        _insert_peer(conn, peer, room_id, now)
        conn.execute("UPDATE share_p2p_rooms SET empty_since = NULL WHERE room_id = ?", (room_id,))
    room = Room(room_id=row[0], allow_anonymous=bool(row[1]), file_info=_load_info(row[2]), peer_count=len(others) + 1)
    return room, others


def leave_room(peer_id: str) -> tuple[str, list[Peer]] | None:
    """Take *peer_id* out of its room; returns the room and who is left (None when it was in none)."""
    now = time.time()
    with _Write() as conn:
        row = conn.execute("SELECT room_id FROM share_p2p_peers WHERE peer_id = ?", (peer_id,)).fetchone()
        if row is None:
            return None
        room_id = row[0]
        conn.execute("DELETE FROM share_p2p_peers WHERE peer_id = ?", (peer_id,))
        left = [
            Peer(peer_id=r[0], username=r[1], is_anonymous=bool(r[2]), worker=r[3])
            for r in conn.execute(
                "SELECT peer_id, username, is_anonymous, worker FROM share_p2p_peers WHERE room_id = ?", (room_id,)
            ).fetchall()
        ]
        if not left:
            conn.execute("UPDATE share_p2p_rooms SET empty_since = ? WHERE room_id = ?", (now, room_id))
    return room_id, left


def set_file_info(room_id: str, file_info: Any) -> None:
    with _Write() as conn:
        conn.execute("UPDATE share_p2p_rooms SET file_info = ? WHERE room_id = ?", (_dump_info(file_info), room_id))


def forget_worker(worker: str) -> None:
    """Drop rows a previous process left under this worker's pid (it restarted)."""
    pid = worker.split(".", 1)[0]
    with _Write() as conn:
        conn.execute("DELETE FROM share_p2p_peers WHERE worker LIKE ? AND worker != ?", (f"{pid}.%", worker))


# ------------------------------------------------------------------------ delivery

#: peer id -> the socket on this worker
_local: dict[str, P2PSignalHandler] = {}
_loop: tornado.ioloop.IOLoop | None = None
_forgotten = False


def _publish_bus(frame: dict[str, Any]) -> bool:
    from aird.plugins.chat.hub_bus import publish

    return bool(publish(frame))


#: Tests swap this for a fake bus.
publish_bus: Callable[[dict[str, Any]], bool] = _publish_bus


def deliver(to: Peer, payload: dict[str, Any], *, peer: Peer | None = None, gone: str = "") -> None:
    """Send *payload* to *to*'s socket, here or on its worker. *peer*/*gone* tell it who it now talks to."""
    meta = {"peer": _peer_meta(peer) if peer else None, "gone": gone}
    if to.worker == worker_id():
        _deliver_local(to.peer_id, payload, meta)
        return
    sent = publish_bus({"op": BUS_OP, "to": to.peer_id, "worker": to.worker, "payload": payload, "meta": meta})
    if not sent:
        logger.debug("p2p: bus unavailable; a message for another worker was dropped")


def _peer_meta(peer: Peer) -> dict[str, Any]:
    return {"id": peer.peer_id, "username": peer.username, "anon": peer.is_anonymous, "worker": peer.worker}


def _peer_from(meta: Any) -> Peer | None:
    if not isinstance(meta, dict) or not isinstance(meta.get("id"), str) or not isinstance(meta.get("worker"), str):
        return None
    return Peer(peer_id=meta["id"], username=str(meta.get("username") or ""), is_anonymous=bool(meta.get("anon")), worker=meta["worker"])


def _deliver_local(peer_id: str, payload: dict[str, Any], meta: dict[str, Any]) -> None:
    handler = _local.get(peer_id)
    if handler is None:
        return
    handler.heard(payload, _peer_from(meta.get("peer")), str(meta.get("gone") or ""))


def on_bus_frame(frame: dict[str, Any]) -> None:
    """A frame from another worker; may be called on the bus thread."""
    if frame.get("op") != BUS_OP or frame.get("worker") != worker_id():
        return
    to, payload, meta = frame.get("to"), frame.get("payload"), frame.get("meta")
    if not isinstance(to, str) or not isinstance(payload, dict):
        return
    meta = meta if isinstance(meta, dict) else {}
    loop = _loop
    if loop is None:
        return
    loop.add_callback(_deliver_local, to, payload, meta)


# ------------------------------------------------------------------------- handler


def _offload(work: Callable[..., Any], *args: Any) -> Any:
    """Database work off the IO loop (SQLite may wait for another worker's write lock)."""
    return tornado.ioloop.IOLoop.current().run_in_executor(None, work, *args)


class P2PSignalHandler(tornado.websocket.WebSocketHandler):
    """``/p2p/signal``. See the module docstring."""

    def initialize(self) -> None:
        self.peer: Peer | None = None
        self.room_id: str | None = None
        #: The other person in the room, once known.
        self.other: Peer | None = None
        self._event_bus = self.settings.get("event_bus")

    # --- auth and origin, as the old handler --------------------------------------

    def get_current_user(self) -> Any:
        from aird.handlers.base_handler import authenticate_handler

        return authenticate_handler(self)

    def check_origin(self, origin: str) -> bool:
        from aird.core.security import is_valid_websocket_origin

        return bool(is_valid_websocket_origin(self, origin))

    def _send(self, payload: dict[str, Any]) -> None:
        try:
            self.write_message(json.dumps(payload))
        except tornado.websocket.WebSocketClosedError:
            pass

    def _refuse(self, message: str, code: str, reason: str) -> None:
        self._send({"type": "error", "message": message, "code": code})
        self.close(code=1008, reason=reason)

    async def open(self) -> None:
        global _loop, _forgotten
        from aird.utils.util import is_feature_enabled

        if not is_feature_enabled(FLAG, True):
            self._send({"type": "error", "message": "P2P Transfer is currently disabled by administrator"})
            self.close(code=1008, reason="Feature disabled")
            return
        _loop = tornado.ioloop.IOLoop.current()
        worker = worker_id()
        if not _forgotten:
            _forgotten = True
            try:
                await _offload(forget_worker, worker)
            except Exception:
                logger.debug("p2p: could not clear this worker's old rows", exc_info=True)
        user = self.get_current_user()
        pending = None
        if user:
            name = str(user.get("username") or "anonymous") if isinstance(user, dict) else str(user)
            self.peer = Peer(peer_id=secrets.token_urlsafe(PEER_ID_BYTES), username=name, is_anonymous=False, worker=worker)
        else:
            room_id = self.get_argument("room", None)
            if room_id:
                room = await _offload(find_room, room_id)
                if room is None:
                    self._refuse(NOT_FOUND, "room_not_found", "Room not found")
                    return
                if not room.allow_anonymous:
                    self._refuse(NEEDS_LOGIN, "requires_login", "Authentication required for room")
                    return
                pending = room_id
            self.peer = Peer(
                peer_id=secrets.token_urlsafe(PEER_ID_BYTES),
                username=f"Guest_{secrets.token_hex(4)}",
                is_anonymous=True,
                worker=worker,
            )
        _local[self.peer.peer_id] = self
        self._send(
            {
                "type": "connected",
                "peer_id": self.peer.peer_id,
                "username": self.peer.username,
                "is_anonymous": self.peer.is_anonymous,
                "pending_room": pending,
            }
        )

    async def on_message(self, message: str | bytes) -> None:
        from aird import constants

        if self.peer is None or isinstance(message, bytes):
            return
        if len(message.encode("utf-8", errors="replace")) > constants.WS_JSON_MESSAGE_MAX_BYTES:
            self._send({"type": "error", "message": "Message too large"})
            return
        try:
            data = json.loads(message)
        except ValueError:
            self._send({"type": "error", "message": "Invalid JSON"})
            return
        if not isinstance(data, dict):
            return
        kind = data.get("type")
        try:
            if kind == "create_room":
                await self._create(data)
            elif kind == "join_room":
                await self._join(data)
            elif kind == "leave_room":
                await self._leave()
            elif kind in ("offer", "answer"):
                self._relay({"type": kind, "sdp": data.get("sdp"), "from_peer": self.peer.peer_id})
            elif kind == "ice_candidate":
                self._relay({"type": "ice_candidate", "candidate": data.get("candidate"), "from_peer": self.peer.peer_id})
            elif kind == "file_info":
                await self._file_info(data)
            elif kind == "restart_connection":
                self._relay({"type": "restart_connection", "from_peer": self.peer.peer_id, "username": self.peer.username})
        except Exception:
            logger.exception("p2p: %s failed", kind)
            self._send({"type": "error", "message": "Something went wrong. Try again."})

    async def _create(self, data: dict[str, Any]) -> None:
        assert self.peer is not None
        if self.room_id:
            await self._leave()
        allow_anonymous = data.get("allow_anonymous") is True
        file_info = data.get("file_info")
        room = await _offload(create_room, self.peer, allow_anonymous, file_info)
        self.room_id = room.room_id
        self.other = None
        self._send({"type": "room_created", "room_id": room.room_id, "file_info": file_info, "allow_anonymous": allow_anonymous})
        if self._event_bus is not None:
            from aird.core.events import TransferStartedEvent, now_ts

            try:
                self._event_bus.publish(
                    TransferStartedEvent(room_id=room.room_id, initiator=self.peer.username or "unknown", allow_anonymous=allow_anonymous, started_at=now_ts())
                )
            except Exception:
                logger.debug("p2p: event publish failed", exc_info=True)
        logger.info("P2P room created by %s (anonymous access: %s)", self.peer.username, allow_anonymous)

    async def _join(self, data: dict[str, Any]) -> None:
        assert self.peer is not None
        room_id = data.get("room_id")
        if not isinstance(room_id, str) or not room_id:
            self._send({"type": "error", "message": "Room ID required"})
            return
        if room_id == self.room_id:
            # Already in it (a client that re-sent join): say so again.
            same = await _offload(find_room, room_id)
            if same is not None:
                self._send(
                    {"type": "room_joined", "room_id": same.room_id, "file_info": same.file_info, "peer_count": same.peer_count, "allow_anonymous": same.allow_anonymous}
                )
            return
        if self.room_id:
            await self._leave()
        try:
            room, others = await _offload(join_room, self.peer, room_id)
        except JoinError as refused:
            payload = {"type": "error", "message": refused.message}
            if refused.code:
                payload["code"] = refused.code
            self._send(payload)
            return
        self.room_id = room.room_id
        self.other = others[0] if others else None
        self._send(
            {"type": "room_joined", "room_id": room.room_id, "file_info": room.file_info, "peer_count": room.peer_count, "allow_anonymous": room.allow_anonymous}
        )
        joined = {"type": "peer_joined", "peer_id": self.peer.peer_id, "username": self.peer.username, "is_anonymous": self.peer.is_anonymous}
        for other in others:
            deliver(other, joined, peer=self.peer)

    async def _leave(self) -> None:
        if self.peer is None or not self.room_id:
            return
        self.room_id = None
        self.other = None
        found = await _offload(leave_room, self.peer.peer_id)
        if found is None:
            return
        _room, left = found
        gone = {"type": "peer_left", "peer_id": self.peer.peer_id, "username": self.peer.username}
        for other in left:
            deliver(other, gone, gone=self.peer.peer_id)

    def _relay(self, payload: dict[str, Any]) -> None:
        if self.room_id and self.other is not None:
            deliver(self.other, payload)

    async def _file_info(self, data: dict[str, Any]) -> None:
        if not self.room_id:
            return
        info = data.get("file_info")
        await _offload(set_file_info, self.room_id, info)
        if self.other is not None:
            deliver(self.other, {"type": "file_info_updated", "file_info": info})

    def heard(self, payload: dict[str, Any], peer: Peer | None, gone: str) -> None:
        """A message for this socket from the other person (via :func:`deliver`)."""
        if peer is not None:
            self.other = peer
        if gone and self.other is not None and self.other.peer_id == gone:
            self.other = None
        self._send(payload)

    def on_close(self) -> None:
        if self.peer is None:
            return
        _local.pop(self.peer.peer_id, None)
        if self.room_id:
            loop = tornado.ioloop.IOLoop.current()
            loop.add_callback(self._leave_after_close)

    async def _leave_after_close(self) -> None:
        try:
            await self._leave()
        except Exception:
            logger.debug("p2p: leaving after close failed", exc_info=True)
