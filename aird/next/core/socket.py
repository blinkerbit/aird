"""Live updates of the new web app on ``/ws/chat`` sockets.

``aird/plugins/chat/ws.py`` hands every frame whose type starts with ``live_``
to :func:`on_message`, and tells :func:`on_close` when a socket ends. A socket
that sends ``live_subscribe {topics}`` is registered with the topics
:func:`aird.next.live.accept_topics` allows and answered with
``live_subscribed {topics}``; a later ``live_subscribe`` replaces the list.
``live_presence {topic, state, ref?}`` from a socket following *topic* goes, as
``live_presence`` with the sender as ``user``, to everyone else following it
(they were all allowed to follow it), at most once a second per socket and topic.

:func:`deliver` is the transport of :mod:`aird.next.live`: it writes to the
person's registered sockets on this worker and sends the message over the chat
hub bus (op ``next_live``) to the other workers. ``live_state`` and
``live_presence`` go only to sockets following their topic; ``notify`` goes to
every registered socket. Old clients never subscribe, so they get none of this.

While ``next_shell`` is on, people without chat keep their socket open for these
updates only (``live_ready`` instead of ``chat_ready``); see :func:`live_only_allowed`.
All registry work happens on the worker's IOLoop thread; bus frames hop onto it.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any

from aird.next import flags, live

logger = logging.getLogger(__name__)

#: username -> {socket handler: topics it follows}
_sockets: dict[str, dict[Any, frozenset[str]]] = {}
_loop: Any = None
PRESENCE_MIN_GAP_S = 1.0
_REF_KEYS = 8


def live_only_allowed() -> bool:
    """Whether a signed-in person without chat may keep a socket for live updates."""
    return flags.enabled(flags.NEXT_SHELL)


def _remember_loop() -> None:
    global _loop
    if _loop is None:
        import tornado.ioloop

        _loop = tornado.ioloop.IOLoop.current()


def _username(handler: Any) -> str:
    return str(getattr(handler, "_username", "") or "")


def on_message(handler: Any, message: Any) -> bool:
    """Handle a ``live_*`` frame. Returns True when the frame was one (consumed)."""
    if not isinstance(message, str) or '"live_' not in message:
        return False
    try:
        data = json.loads(message)
    except (TypeError, ValueError):
        return False
    kind = data.get("type") if isinstance(data, dict) else None
    if not isinstance(kind, str) or not kind.startswith("live_"):
        return False
    username = _username(handler)
    if not username:
        return True
    if kind == "live_subscribe":
        topics = data.get("topics")
        if not isinstance(topics, list):
            topics = []
        conn = handler.application.settings.get("db_conn")
        accepted = live.accept_topics(username, topics, conn)
        _remember_loop()
        _sockets.setdefault(username, {})[handler] = frozenset(accepted)
        _write(handler, json.dumps({"type": "live_subscribed", "topics": accepted}))
    elif kind == "live_presence":
        _presence_from(handler, username, data)
    return True


def _clean_ref(ref: Any) -> dict[str, str] | None:
    if not isinstance(ref, dict) or not ref or len(ref) > _REF_KEYS:
        return None
    if not all(isinstance(k, str) and isinstance(v, str) and len(k) <= 40 and len(v) <= 256 for k, v in ref.items()):
        return None
    return dict(ref)


def _presence_from(handler: Any, username: str, data: dict[str, Any]) -> None:
    topic = data.get("topic")
    state = data.get("state")
    if not isinstance(topic, str) or state not in live.PRESENCE_STATES:
        return
    if topic not in _sockets.get(username, {}).get(handler, frozenset()):
        return
    sent: dict[str, float] = handler.__dict__.setdefault("_next_presence_sent", {})
    now = time.monotonic()
    if now - sent.get(topic, -PRESENCE_MIN_GAP_S) < PRESENCE_MIN_GAP_S:
        return
    sent[topic] = now
    payload: dict[str, Any] = {
        "type": "live_presence",
        "topic": topic,
        "user": {"username": username},
        "state": state,
        "at": int(time.time() * 1000),
    }
    ref = _clean_ref(data.get("ref"))
    if ref:
        payload["ref"] = ref
    _presence_local(topic, username, payload)
    try:
        from aird.plugins.chat.hub_bus import publish

        publish({"op": "next_presence", "topic": topic, "from": username, "payload": payload})
    except Exception:
        logger.debug("presence bus publish failed", exc_info=True)


def _presence_local(topic: str, sender: str, payload: dict[str, Any]) -> None:
    raw = json.dumps(payload, separators=(",", ":"))
    for username, targets in list(_sockets.items()):
        if username == sender:
            continue
        for handler, topics in list(targets.items()):
            if topic in topics:
                _write(handler, raw)


def on_close(handler: Any) -> None:
    username = _username(handler)
    mine = _sockets.get(username)
    if mine is None:
        return
    mine.pop(handler, None)
    if not mine:
        _sockets.pop(username, None)


def subscribed(username: str) -> dict[Any, frozenset[str]]:
    """This worker's registered sockets for *username* (tests and diagnostics)."""
    return dict(_sockets.get(username, {}))


def _write(handler: Any, raw: str) -> None:
    try:
        handler.write_message(raw)
    except Exception:
        logger.debug("live socket write failed", exc_info=True)


def _deliver_local(username: str, payload: dict[str, Any]) -> None:
    targets = _sockets.get(username)
    if not targets:
        return
    topic = payload.get("topic")
    raw = json.dumps(payload, separators=(",", ":"))
    for handler, topics in list(targets.items()):
        if topic is None or topic in topics:
            _write(handler, raw)


def _on_loop(fn: Any, *args: Any) -> None:
    loop = _loop
    if loop is None:
        return  # no socket has subscribed on this worker yet
    try:
        loop.add_callback(fn, *args)
    except RuntimeError:
        logger.debug("live delivery after the loop closed", exc_info=True)


def deliver(username: str, payload: dict[str, Any]) -> None:
    """Transport for :mod:`aird.next.live`: this worker's sockets, then the other workers'."""
    _on_loop(_deliver_local, username, payload)
    try:
        from aird.plugins.chat.hub_bus import publish

        publish({"op": "next_live", "username": username, "payload": payload})
    except Exception:
        logger.debug("live bus publish failed", exc_info=True)


# Bus ops another package handles: op -> module whose on_bus_frame(frame) takes
# them, on the bus thread. It hops to its own IO loop: this worker may have no
# live socket, so this module may not know the loop.
BUS_ROUTES: dict[str, str] = {
    "next_share_p2p": "aird.next.share.p2p",
    "next_gitlab_comments": "aird.plugins.gitlab.hub",
}


def _route(module: str, frame: dict[str, Any]) -> None:
    from aird.next.hooks import optional

    try:
        handle = optional(module, "on_bus_frame")
        if handle is not None:
            handle(frame)
    except Exception:
        logger.exception("bus frame for %s failed", module)


def on_bus_frame(frame: dict[str, Any]) -> None:
    """A frame from another worker (called on the bus thread)."""
    op = frame.get("op")
    if isinstance(op, str) and op in BUS_ROUTES:
        _route(BUS_ROUTES[op], frame)
        return
    payload = frame.get("payload")
    if not isinstance(payload, dict):
        return
    if op == "next_live" and isinstance(frame.get("username"), str):
        _on_loop(_deliver_local, frame["username"], payload)
    elif op == "next_presence" and isinstance(frame.get("topic"), str) and isinstance(frame.get("from"), str):
        _on_loop(_presence_local, frame["topic"], frame["from"], payload)


def install() -> None:
    """Make :mod:`aird.next.live` publish through these sockets (once per worker)."""
    live.set_transport(deliver)
