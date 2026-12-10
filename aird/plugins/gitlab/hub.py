"""Fan-out for file comment WebSockets, on this worker and the others.

Aird runs several worker processes. A comment saved on one reaches sockets on
the others through the chat hub bus (op "next_gitlab_comments", routed by
aird.next.core.socket.BUS_ROUTES to on_bus_frame() here).
"""

from __future__ import annotations

import json
import logging
import threading

import tornado.ioloop

logger = logging.getLogger(__name__)

_hub = None
_lock = threading.Lock()


BUS_OP = "next_gitlab_comments"


class CommentHub:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._by_key: dict[str, set] = {}
        # The loop this worker's sockets live on, for frames from the bus thread.
        self._loop: tornado.ioloop.IOLoop | None = None

    @staticmethod
    def key(owner: str, path: str) -> str:
        return f"{owner}\0{(path or '').replace(chr(92), '/').strip('/')}"

    def add(self, owner: str, path: str, handler) -> None:
        k = self.key(owner, path)
        with self._lock:
            self._by_key.setdefault(k, set()).add(handler)
            if self._loop is None:
                self._loop = tornado.ioloop.IOLoop.current(instance=False)

    def remove(self, owner: str, path: str, handler) -> None:
        k = self.key(owner, path)
        with self._lock:
            bucket = self._by_key.get(k)
            if not bucket:
                return
            bucket.discard(handler)
            if not bucket:
                self._by_key.pop(k, None)

    def publish(self, owner: str, path: str, payload: dict) -> None:
        """Send *payload* to every socket on (owner, path): this worker's, then the others'."""
        self.deliver_local(owner, path, payload)
        try:
            from aird.plugins.chat.hub_bus import publish as bus_publish

            bus_publish({"op": BUS_OP, "owner": owner, "path": path, "payload": payload})
        except Exception:
            logger.debug("file comment bus publish failed", exc_info=True)

    def from_bus(self, owner: str, path: str, payload: dict) -> None:
        """A frame another worker published (called on the bus thread)."""
        loop = self._loop
        if loop is None:
            return  # no comment socket has opened on this worker
        try:
            loop.add_callback(self.deliver_local, owner, path, payload)
        except RuntimeError:
            logger.debug("file comment delivery after the loop closed", exc_info=True)

    def deliver_local(self, owner: str, path: str, payload: dict) -> None:
        k = self.key(owner, path)
        with self._lock:
            targets = list(self._by_key.get(k, ()))
        raw = json.dumps(payload)
        loop = tornado.ioloop.IOLoop.current(instance=False)

        def _write(handler, body: str) -> None:
            try:
                handler.write_message(body)
            except Exception:
                logger.debug("file comment ws send failed", exc_info=True)
                return
            # A socket that gets comments is in use: keep it from the idle cleanup.
            manager = getattr(handler, "connection_manager", None)
            if manager is not None:
                manager.update_activity(handler)

        for handler in targets:
            if loop is None:
                _write(handler, raw)
            else:
                loop.add_callback(_write, handler, raw)


def get_comment_hub() -> CommentHub:
    global _hub
    with _lock:
        if _hub is None:
            _hub = CommentHub()
        return _hub


def on_bus_frame(frame: dict) -> None:
    """Bus route for BUS_OP (see aird.next.core.socket.BUS_ROUTES)."""
    owner, path, payload = frame.get("owner"), frame.get("path"), frame.get("payload")
    if isinstance(owner, str) and isinstance(path, str) and isinstance(payload, dict):
        get_comment_hub().from_bus(owner, path, payload)
