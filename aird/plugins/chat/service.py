"""Online user tracking and chat message dispatch."""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from typing import TYPE_CHECKING

import tornado.ioloop

from aird.plugins.chat.files import attachment_entries
from aird.plugins.chat.sanitize import plain_preview

if TYPE_CHECKING:
    from aird.plugins.chat.ws import ChatWebSocketHandler

logger = logging.getLogger(__name__)

# Each worker repeats its presence every 15 s (the chat socket's presence tick).
# A worker not heard from for this long has gone, or its frames were lost: what
# it last said is dropped, so nobody stays online on its word.
REMOTE_PRESENCE_TTL_S = 50.0


class ChatHub:
    """Track WebSocket connections per user id.

    Sockets stay in the worker that accepted them. Presence and deliveries
    are repeated to other workers through the chat hub bus.
    """

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._by_user: dict[int, set[ChatWebSocketHandler]] = {}
        self._username: dict[int, str] = {}
        self._remote: dict[int, dict[int, str]] = {}
        self._remote_visible: dict[int, set[int]] = {}
        # When each worker was last heard from, and the number of its newest
        # frame: an older snapshot that arrives late must not undo a newer one.
        self._remote_seen: dict[int, float] = {}
        self._remote_seq: dict[int, int] = {}
        self._seq = 0
        self._loop: tornado.ioloop.IOLoop | None = None

    def add(self, user_id: int, handler: ChatWebSocketHandler, username: str = "") -> None:
        try:
            loop = tornado.ioloop.IOLoop.current(instance=False)
            if loop is not None and loop.asyncio_loop.is_running():
                self._loop = loop
        except Exception:
            pass
        with self._lock:
            self._by_user.setdefault(user_id, set()).add(handler)
            if username:
                self._username[user_id] = username
        self.publish_presence()

    def remove(self, user_id: int, handler: ChatWebSocketHandler) -> None:
        with self._lock:
            bucket = self._by_user.get(user_id)
            if not bucket:
                return
            bucket.discard(handler)
            if not bucket:
                self._by_user.pop(user_id, None)
        self.publish_presence()

    def dead_sockets(self, grace_s: float = 10.0) -> list[ChatWebSocketHandler]:
        """Sockets that closed without on_close, closed for over *grace_s*.

        A safety net: such a socket would keep its owner online until restart.
        """
        now = time.monotonic()
        dead = []
        with self._lock:
            for bucket in self._by_user.values():
                for handler in bucket:
                    if not hasattr(handler, "ws_connection"):
                        continue
                    ws = handler.ws_connection
                    if ws is not None and not ws.is_closing():
                        handler._dead_since = None
                        continue
                    since = getattr(handler, "_dead_since", None)
                    if since is None:
                        handler._dead_since = now
                    elif now - since >= grace_s:
                        dead.append(handler)
        return dead

    def _prune_remote_locked(self) -> None:
        """Forget workers that stopped saying who is online. Call with the lock held."""
        cutoff = time.monotonic() - REMOTE_PRESENCE_TTL_S
        for worker in [w for w, seen in self._remote_seen.items() if seen < cutoff]:
            self._remote.pop(worker, None)
            self._remote_visible.pop(worker, None)
            self._remote_seen.pop(worker, None)
            self._remote_seq.pop(worker, None)

    def _remote_has(self, user_id: int) -> bool:
        self._prune_remote_locked()
        return any(user_id in bucket for bucket in self._remote.values())

    def is_online(self, user_id: int) -> bool:
        with self._lock:
            return bool(self._by_user.get(user_id)) or self._remote_has(user_id)

    def connected_user_ids(self) -> set[int]:
        """Every signed-in socket, including a phone that is not on screen."""
        with self._lock:
            self._prune_remote_locked()
            ids = {uid for uid, sockets in self._by_user.items() if sockets}
            for bucket in self._remote.values():
                ids.update(bucket)
            return ids

    def online_user_ids(self) -> set[int]:
        """Users shown as online. A connected phone with a locked screen is not included."""
        with self._lock:
            self._prune_remote_locked()
            ids = {uid for uid, bucket in self._by_user.items() if self._bucket_visible(bucket)}
            for bucket in self._remote_visible.values():
                ids.update(bucket)
            return ids

    def is_visible(self, user_id: int) -> bool:
        with self._lock:
            return self._visible_locked(user_id)

    def set_available(self, handler: ChatWebSocketHandler, available: bool) -> tuple[bool, bool]:
        """Mark one socket available. Return whether this user was and is shown online."""
        with self._lock:
            user_id = next(
                (uid for uid, bucket in self._by_user.items() if handler in bucket),
                None,
            )
            was = self._visible_locked(user_id) if user_id is not None else False
            handler._available = bool(available)
            now = self._visible_locked(user_id) if user_id is not None else False
        self.publish_presence()
        return was, now

    @staticmethod
    def _bucket_visible(bucket) -> bool:
        return any(getattr(handler, "_available", True) for handler in bucket)

    def _visible_locked(self, user_id: int | None) -> bool:
        if user_id is None:
            return False
        if self._bucket_visible(self._by_user.get(user_id, ())):
            return True
        self._prune_remote_locked()
        return any(user_id in bucket for bucket in self._remote_visible.values())

    def username_for(self, user_id: int) -> str | None:
        with self._lock:
            name = self._username.get(user_id)
            if name:
                return name
            self._prune_remote_locked()
            for bucket in self._remote.values():
                found = bucket.get(user_id)
                if found:
                    return found
            return None

    def local_usernames(self) -> set[str]:
        """Usernames whose sockets are on this worker."""
        with self._lock:
            return {
                self._username[user_id]
                for user_id, sockets in self._by_user.items()
                if sockets and user_id in self._username
            }

    def online_usernames(self) -> set[str]:
        with self._lock:
            names = self.local_usernames()
            self._prune_remote_locked()
            for bucket in self._remote.values():
                names.update(name for name in bucket.values() if name)
            return names

    def publish_presence(self) -> None:
        with self._lock:
            # The system's monotonic clock, so a new worker that gets a gone
            # worker's pid still counts as newer.
            self._seq = max(self._seq + 1, time.monotonic_ns())
            seq = self._seq
            online = [
                {"id": uid, "username": self._username.get(uid, "")}
                for uid, sockets in self._by_user.items()
                if sockets
            ]
            visible = [
                uid
                for uid, sockets in self._by_user.items()
                if self._bucket_visible(sockets)
            ]
        self._bus({
            "op": "presence",
            "worker": os.getpid(),
            "seq": seq,
            "online": online,
            "visible": visible,
        })

    def on_bus_connect(self) -> None:
        """Joined (or rejoined) the bus: say who is here, and ask the others.

        Frames sent while this worker was away are lost, so what it knew about
        the other workers may be old.
        """
        self.publish_presence()
        self._bus({"op": "presence_sync", "worker": os.getpid()})

    def handle_bus_frame(self, frame: dict) -> None:
        op = frame.get("op")
        if isinstance(op, str) and op.startswith("next_"):
            from aird.next.core.socket import on_bus_frame

            on_bus_frame(frame)
            return
        if isinstance(op, str) and op.startswith("enhanced_"):
            from aird.plugins.chat.secret import on_bus_frame

            on_bus_frame(frame)
            return
        if op == "presence_sync":
            if frame.get("worker") != os.getpid():
                self.publish_presence()
            return
        if op == "presence":
            worker = frame.get("worker")
            if worker == os.getpid():
                return
            seq = frame.get("seq")
            mapped: dict[int, str] = {}
            for item in frame.get("online") or []:
                if not isinstance(item, dict):
                    continue
                try:
                    mapped[int(item["id"])] = str(item.get("username") or "")
                except (KeyError, TypeError, ValueError):
                    continue
            if "visible" in frame:
                shown: set[int] = set()
                for uid in frame.get("visible") or []:
                    try:
                        shown.add(int(uid))
                    except (TypeError, ValueError):
                        continue
            else:
                shown = set(mapped)
            with self._lock:
                if isinstance(seq, int):
                    if seq <= self._remote_seq.get(worker, 0):
                        return
                    self._remote_seq[worker] = seq
                self._remote[worker] = mapped
                self._remote_visible[worker] = shown
                self._remote_seen[worker] = time.monotonic()
            return
        if op != "deliver":
            return
        payload = frame.get("payload")
        if not isinstance(payload, dict):
            return
        ids: list[int] = []
        for uid in frame.get("user_ids") or []:
            try:
                ids.append(int(uid))
            except (TypeError, ValueError):
                continue
        self._deliver_local(ids, payload)

    def _bus(self, frame: dict) -> None:
        from aird.plugins.chat.hub_bus import publish

        publish(frame)

    def _schedule_send(self, handler: ChatWebSocketHandler, raw: str) -> None:
        """Always write on the worker's IOLoop thread.

        Bus frames arrive on a helper thread. Tornado sockets are not thread
        safe, and writing from another thread does not wake the loop, so the
        frame would sit until some unrelated event arrived.
        """

        def _write() -> None:
            try:
                handler.write_message(raw)
            except Exception:
                logger.debug("chat ws send failed", exc_info=True)

        loop = self._loop
        if loop is None:
            try:
                loop = tornado.ioloop.IOLoop.current(instance=False)
            except Exception:
                loop = None
        if loop is None:
            _write()
            return
        try:
            if not loop.asyncio_loop.is_running():
                _write()
                return
            loop.add_callback(_write)
        except RuntimeError:
            _write()

    def claim_session(self, user_id: int, session_id: str, keep) -> None:
        """Mobile data opens a new socket before the old one dies. Keep the new one."""
        if not session_id:
            return
        stale = []
        with self._lock:
            for handler in self._by_user.get(int(user_id), ()):
                if handler is keep:
                    continue
                if getattr(handler, "_session_id", None) == session_id:
                    stale.append(handler)
        for handler in stale:
            try:
                handler.close(code=1000, reason="replaced")
            except Exception:
                logger.debug("stale chat socket close failed", exc_info=True)

    def _deliver_local(self, user_ids: list[int], payload: dict) -> None:
        to_session = str(payload.get("to_session") or "")
        raw = json.dumps(payload)
        targets: list[ChatWebSocketHandler] = []
        with self._lock:
            for uid in user_ids:
                targets.extend(self._by_user.get(uid, ()))
        if not to_session:
            deliver_to = targets
        else:
            now = time.monotonic()
            matched = [
                handler for handler in targets
                if getattr(handler, "_session_id", None) == to_session
            ]
            # A phone that just reconnected has no session id for a moment.
            # Do not also send to a different device that already has its own id.
            fresh = [
                handler for handler in targets
                if not getattr(handler, "_session_id", None)
                and now - float(getattr(handler, "_opened_at", 0) or 0) < 30
            ]
            deliver_to = matched + [handler for handler in fresh if handler not in matched]
        for handler in deliver_to:
            self._schedule_send(handler, raw)

    def _publish_deliver(self, user_ids: list[int], payload: dict) -> None:
        if not user_ids:
            return
        self._bus({"op": "deliver", "user_ids": user_ids, "payload": payload})

    def send_to_user(self, user_id: int, payload: dict) -> None:
        ids = [int(user_id)]
        self._deliver_local(ids, payload)
        self._publish_deliver(ids, payload)

    def broadcast_user_ids(
        self,
        user_ids: list[int],
        payload: dict,
        *,
        exclude_user_id: int | None = None,
    ) -> None:
        ids: list[int] = []
        for uid in user_ids:
            parsed = int(uid)
            if exclude_user_id is not None and parsed == int(exclude_user_id):
                continue
            ids.append(parsed)
        if not ids:
            return
        self._deliver_local(ids, payload)
        self._publish_deliver(ids, payload)


_chat_hub = ChatHub()


def get_chat_hub() -> ChatHub:
    return _chat_hub


def _attachment_names(meta: dict) -> list[str]:
    names = [str(a.get("original_name") or "") for a in attachment_entries(meta)]
    return [n for n in names if n]


def _preview_with_attachments(body: str, names: list[str], meta: dict) -> str:
    entries = attachment_entries(meta)
    kind = (entries[0] or {}).get("media_kind") if len(entries) == 1 else None
    if kind == "voice":
        return f"{body} · Voice message" if body else "Voice message"
    if body:
        if len(names) == 1:
            return f"{body} · {names[0]}"
        return f"{body} · {len(names)} files"
    if len(names) == 1:
        folder = kind == "folder"
        return f"Shared {names[0]}{'/' if folder else ''}"
    return f"Shared {len(names)} files"


def _preview_by_msg_type(msg_type: str | None, body: str) -> str:
    if msg_type == "text" or msg_type == "missed":
        return body
    if msg_type == "gif":
        return "Sent a GIF"
    if msg_type == "file":
        return "Shared a file"
    if msg_type == "card":
        return "Shared a card"
    return "New message"


def message_preview(msg: dict) -> str:
    from aird.plugins.chat.e2e import ENCRYPTED_PREVIEW, is_e2e_meta

    meta = msg.get("metadata") or {}
    if msg.get("msg_type") == "card":
        card = meta.get("card") if isinstance(meta, dict) else None
        if isinstance(card, dict):
            kind = str(card.get("kind") or "").strip().lower()
            title = str(card.get("title") or "").strip()
            prefix = {"poll": "Poll", "list": "List", "meet": "Meet", "line": "Task"}.get(kind, "Card")
            return f"{prefix}: {title}" if title else prefix
    if is_e2e_meta(meta) or msg.get("e2e"):
        return ENCRYPTED_PREVIEW
    names = _attachment_names(meta)
    body = plain_preview(msg.get("body") or "")
    if names:
        return _preview_with_attachments(body, names, meta)
    return _preview_by_msg_type(msg.get("msg_type"), body)
