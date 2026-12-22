"""WebSocket hub for mailbox chat."""

from __future__ import annotations

import json
import logging
import re
import time

import tornado.ioloop
import tornado.websocket

from aird.core.security import is_valid_websocket_origin
from aird.handlers.base_handler import ManagedWebSocketMixin, authenticate_handler
from aird.plugins.chat import db as chat_db
from aird.plugins.chat import is_chat_enabled
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat.e2e import metadata_from_e2e_request
from aird.plugins.chat.notify import (
    announce_enhanced_invite,
    dispatch_message,
    dispatch_presence,
    dispatch_receipt,
    dispatch_typing,
    dispatch_e2e_need_key,
)
from aird.plugins.chat.sanitize import sanitize_chat_html
from aird.plugins.chat.secret import (
    RoomGone,
    forget_held,
    forget_held_room,
    get_enhanced_secure_hub,
    grace_seconds,
    held_frames,
    resume_held,
)
from aird.plugins.chat.service import get_chat_hub
from aird.utils.util import WebSocketConnectionManager

logger = logging.getLogger(__name__)
_ENHANCED_MESSAGE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{12,80}$")
# Presence only has to stay fresher than the 60 s window the grace check reads.
# The same tick repeats this worker's online list to the other workers.
_PRESENCE_TICK_SEC = 15.0
# Someone's last socket closed: wait this long before telling others they went
# offline. A page reload opens the new socket on another worker, and that
# worker's news takes a moment to arrive here.
_OFFLINE_SETTLE_SEC = 2.0
# A page in the background or a locked phone counts as away only after this
# long, so switching tabs for a moment doesn't flicker online and offline.
_AWAY_AFTER_SEC = 60.0


def _query_available(handler) -> bool:
    raw = str(handler.get_argument("available", "1") or "1").strip().lower()
    return raw not in {"0", "false", "off", "no"}


def msg_is_heartbeat(message) -> bool:
    if isinstance(message, bytes) or len(message) > 64:
        return False
    return message.strip().startswith('{"type":"ping"') or message.strip().startswith('{"type": "ping"')


def _log_ended(room_id: str, reason: str, by: str) -> None:
    """One line per ended Secure Chat: why and who. Never any content."""
    logger.info("Secure Chat %s ended: %s (%s)", (room_id or "")[:6], reason, by)


def flush_enhanced(conn) -> None:
    """Mark this worker's users present and drop held messages past their time.

    This used to poll a shared SQLite outbox every 50 ms. Nothing writes to that
    outbox, and the polling cost two write transactions per tick in every worker.
    """
    held_frames().sweep()
    hub = get_enhanced_secure_hub()
    if conn is None or not hub.shares_state():
        return
    names = get_chat_hub().local_usernames()
    if names:
        hub.touch_presence(names)


def _settle_offline(username: str, user_id: int) -> None:
    """Tell people someone went offline, once the other workers have caught up."""

    def _check() -> None:
        if not get_chat_hub().is_visible(user_id):
            logger.info("Chat presence: %s offline", username)
            dispatch_presence(username, user_id, False)

    try:
        tornado.ioloop.IOLoop.current().call_later(_OFFLINE_SETTLE_SEC, _check)
    except Exception:
        _check()


def _ensure_enhanced_pump(app) -> None:
    if app.settings.get("_enhanced_pump"):
        return
    app.settings["_enhanced_pump"] = True
    io = tornado.ioloop.IOLoop.current()

    def tick() -> None:
        try:
            flush_enhanced(app.settings.get("db_conn"))
        except Exception:
            logger.debug("enhanced secure presence failed", exc_info=True)
        try:
            for handler in get_chat_hub().dead_sockets():
                logger.info("Chat socket cleared after it died: %s", handler._username or "?")
                handler.on_connection_close()
        except Exception:
            logger.debug("chat dead socket sweep failed", exc_info=True)
        try:
            get_chat_hub().publish_presence()
        except Exception:
            logger.debug("chat presence beat failed", exc_info=True)
        io.call_later(_PRESENCE_TICK_SEC, tick)

    io.call_later(_PRESENCE_TICK_SEC, tick)


class ChatWebSocketHandler(ManagedWebSocketMixin, tornado.websocket.WebSocketHandler):
    connection_manager = WebSocketConnectionManager(
        "chat", default_max_connections=100, default_idle_timeout=600
    )

    @property
    def max_message_size(self):
        return 12 * 1024 * 1024

    def reject_oversized_ws_message(self, message) -> bool:
        """Enhanced Secure Chat photo chunks need headroom beyond the 64 KiB control default."""
        limit = self.max_message_size
        if isinstance(message, bytes):
            nbytes = len(message)
        else:
            nbytes = len(str(message).encode("utf-8", errors="replace"))
        if nbytes > limit:
            self.write_message(
                json.dumps({"type": "error", "message": "Message too large"})
            )
            return True
        return False

    def __init__(self, application, request, **kwargs):
        super().__init__(application, request, **kwargs)
        self._user_id: int | None = None
        self._username: str | None = None
        self._session_id: str | None = None
        self._device_id: str | None = None
        self._away_timer = None

    def check_origin(self, origin: str) -> bool:
        return is_valid_websocket_origin(self, origin)

    def _open_live_only(self, username: str | None) -> bool:
        """Keep the socket for the new web app's live updates only (aird/next/core/socket.py)."""
        if not username:
            return False
        if self.register_connection():
            self._username = username
            self._opened_at = time.monotonic()
        return True

    def open(self):
        try:
            self._open()
        except tornado.websocket.WebSocketClosedError:
            # They left while being let in. Tornado calls on_close only after
            # open() finishes, so without this the socket would count as
            # online until the next restart.
            logger.info("Chat socket gone while opening: %s", self._username or "?")
            self.on_connection_close()
        except Exception:
            self.on_connection_close()
            raise

    def _client_kind(self) -> str:
        agent = str(self.request.headers.get("User-Agent") or "")
        return "app" if "AirdAndroid" in agent else "web"

    def _open(self):
        if not is_chat_enabled():
            user = authenticate_handler(self)
            name = user.get("username") if isinstance(user, dict) else None
            if not self._open_live_only(name):
                self.close(code=1008, reason="Chat disabled")
            return
        user = authenticate_handler(self)
        if not user:
            self.close(code=1008, reason="Authentication required")
            return
        username = user.get("username") if isinstance(user, dict) else None
        if not username:
            self.close(code=1008, reason="Authentication required")
            return
        conn = self.application.settings.get("db_conn")
        if conn is None:
            self.close(code=1011, reason="Database unavailable")
            return
        from aird.plugins.access import PLUGIN_CHAT, user_may_use_plugin

        if not user_may_use_plugin(PLUGIN_CHAT, username, conn):
            if not self._open_live_only(username):
                self.close(code=1008, reason="Chat not assigned")
            return
        uid = chat_db.resolve_user_id(conn, username)
        if uid is None:
            self.close(code=1008, reason="Invalid user")
            return
        if not self.register_connection():
            return
        self._user_id = uid
        self._username = username
        self._opened_at = time.monotonic()
        self._available = _query_available(self)
        chat_db.maybe_migrate_user(conn, username)
        get_chat_hub().add(uid, self, username)
        logger.info(
            "Chat socket open: %s (%s, %s)",
            username, self._client_kind(), "on screen" if self._available else "away",
        )
        get_enhanced_secure_hub().clear_offline(username)
        get_enhanced_secure_hub().touch_presence({username})
        _ensure_enhanced_pump(self.application)
        self.write_message(json.dumps({"type": "chat_ready"}))
        for note in get_enhanced_secure_hub().pending_for(username):
            self.write_message(json.dumps(note))
        try:
            from aird.plugins.calls.notify import peek_call_ring, peek_missed
            ring = peek_call_ring(username)
            if ring:
                self.write_message(json.dumps(ring))
            else:
                missed = peek_missed(username)
                if missed:
                    self.write_message(json.dumps(missed))
        except Exception:
            pass
        if get_chat_hub().is_visible(uid):
            dispatch_presence(username, uid, True)

    def on_close(self):
        from aird.next.core import socket as next_socket

        next_socket.on_close(self)
        self._cancel_away()
        if self._user_id is not None and self._username:
            was_visible = get_chat_hub().is_visible(self._user_id)
            still = get_chat_hub().is_online(self._user_id)
            get_chat_hub().remove(self._user_id, self)
            logger.info("Chat socket closed: %s (%s)", self._username, self._client_kind())
            if was_visible:
                _settle_offline(self._username, self._user_id)
            if still and not get_chat_hub().is_online(self._user_id):
                self._arm_enhanced_secure_grace(self._username, self._user_id)
        super().on_close()

    def _arm_enhanced_secure_grace(self, username: str, user_id: int) -> None:
        token = get_enhanced_secure_hub().mark_offline(username)
        app = self.application

        def _fire() -> None:
            hub = get_enhanced_secure_hub()
            if hub.offline_token(username) != token:
                return
            if hub.shares_state() and hub.recently_online(username):
                return
            if get_chat_hub().is_online(user_id):
                return
            ended = hub.drop_user(username)
            conn = app.settings.get("db_conn")
            for room_id, peer in ended:
                forget_held_room(room_id)
                _log_ended(room_id, "offline", username)
                self._emit_enhanced(conn, peer, {
                    "type": "enhanced_ended",
                    "room_id": room_id,
                    "reason": "offline",
                    "by": username,
                    "minutes": grace_seconds() // 60,
                })

        tornado.ioloop.IOLoop.current().call_later(grace_seconds(), _fire)

    def on_pong(self, data):
        self.connection_manager.update_activity(self)

    def on_ping(self, data):
        self.connection_manager.update_activity(self)

    def on_message(self, message):
        self.connection_manager.update_activity(self)
        if msg_is_heartbeat(message):
            self.write_message('{"type":"pong"}')
            return
        if self.reject_oversized_ws_message(message):
            return
        from aird.next.core import socket as next_socket

        if next_socket.on_message(self, message):
            return
        if not is_chat_enabled() or self._user_id is None or not self._username:
            return
        try:
            data = json.loads(message)
        except (json.JSONDecodeError, TypeError):
            self.write_message(json.dumps({"type": "error", "message": "Invalid JSON"}))
            return
        msg_type = data.get("type")
        conn = self.application.settings.get("db_conn")
        if conn is None:
            return
        if msg_type == "chat_send":
            self._handle_send(conn, data)
        elif msg_type == "chat_read":
            self._handle_read(data)
        elif msg_type == "chat_available":
            self._handle_available(data)
        elif msg_type == "chat_typing":
            self._handle_typing(data)
        elif msg_type == "chat_e2e_need_key":
            self._handle_e2e_need_key(data)
        elif msg_type == "session_hello":
            self._session_id = str(data.get("session_id") or "")[:80] or None
            self._device_id = str(data.get("device_id") or "")[:80] or None
            self._session_bound_at = time.monotonic()
            if self._user_id is not None and self._session_id:
                get_chat_hub().claim_session(self._user_id, self._session_id, self)
        elif msg_type == "enhanced_invite":
            self._handle_enhanced_invite(conn, data)
        elif msg_type == "enhanced_join":
            self._handle_enhanced_join(conn, data)
        elif msg_type == "enhanced_msg":
            self._handle_enhanced_msg(conn, data)
        elif msg_type == "enhanced_receipt":
            self._handle_enhanced_receipt(conn, data)
        elif msg_type == "enhanced_part_ack":
            self._handle_enhanced_part_ack(conn, data)
        elif msg_type == "enhanced_typing":
            self._handle_enhanced_typing(conn, data)
        elif msg_type == "enhanced_close":
            self._handle_enhanced_close(conn, data)
        elif msg_type == "enhanced_pending":
            self._handle_enhanced_pending(data)
        elif msg_type in ("call_accept", "call_end", "call_decline", "call_mode", "call_invite_more"):
            self._handle_call_signal(data, msg_type)

    def _handle_call_signal(self, data: dict, msg_type: str) -> None:
        try:
            from aird.plugins.calls import is_calls_enabled
            from aird.plugins.calls.notify import dispatch_call_signal
        except ImportError:
            return
        if not is_calls_enabled() or self._user_id is None or not self._username:
            return
        conversation_id = str(data.get("conversation_id") or "")
        if not conversation_id or not chat_db.exchange_open(self._username, conversation_id):
            return
        call_id = str(data.get("call_id") or "")
        if call_id:
            from aird.plugins.calls.notify import call_record

            record = call_record(call_id)
            if not record or record["conversation_id"] != conversation_id:
                return
        extra = {}
        if data.get("mode"):
            extra["mode"] = data.get("mode")
        if data.get("call_id"):
            extra["call_id"] = str(data.get("call_id"))
        if data.get("targets"):
            extra["targets"] = data.get("targets")
        if data.get("room"):
            extra["room"] = str(data.get("room"))
        dispatch_call_signal(
            username=self._username,
            conversation_id=conversation_id,
            actor_id=self._user_id,
            signal_type=msg_type,
            extra=extra or None,
        )

    def _handle_send(self, conn, data: dict) -> None:
        conversation_id = str(data.get("conversation_id") or "")
        if not conversation_id or not chat_db.exchange_open(self._username, conversation_id):
            self.write_message(json.dumps({"type": "error", "message": "Forbidden"}))
            return
        reply_to = str(data.get("reply_to_id") or "") or None
        client_id = data.get("client_id")
        earlier = chat_db.existing_client_message(self._username, conversation_id, client_id)
        if earlier is not None:
            # A retried send: answer this socket with the message the first attempt created.
            self.write_message(json.dumps({"type": "chat_message", "message": earlier}))
            return
        try:
            if data.get("e2e"):
                meta = metadata_from_e2e_request(data)
                msg = chat_db.insert_message(
                    conn,
                    username=self._username,
                    conversation_id=conversation_id,
                    msg_type="text",
                    body="",
                    metadata=meta,
                    reply_to_id=reply_to,
                    client_id=client_id,
                )
            else:
                body = sanitize_chat_html(data.get("body") or "")
                if not body:
                    self.write_message(json.dumps({"type": "error", "message": "Empty message"}))
                    return
                msg = chat_db.insert_message(
                    conn,
                    username=self._username,
                    conversation_id=conversation_id,
                    msg_type="text",
                    body=body,
                    reply_to_id=reply_to,
                    client_id=client_id,
                )
        except chat_e2ee.PlainRejected as exc:
            # Something readable for an end-to-end chat (docs/build-notes/e2ee-built-D.md).
            self.write_message(json.dumps({"type": "error", "message": str(exc), "conversation_id": conversation_id, **exc.answer()}))
            return
        except ValueError as exc:
            self.write_message(json.dumps({"type": "error", "message": str(exc)}))
            return
        dispatch_message(
            msg,
            sender_id=self._user_id,
            sender_username=self._username,
            push=chat_e2ee.sealed_push(conversation_id, data.get("push")),
        )

    def _handle_read(self, data: dict) -> None:
        conversation_id = str(data.get("conversation_id") or "")
        message_id = str(data.get("message_id") or "")
        decrypted = data.get("decrypted") is True
        if not conversation_id or not message_id:
            return
        if not chat_db.user_in_conversation(self._username, conversation_id):
            return
        cursor = chat_db.mark_read(
            actor=self._username,
            conversation_id=conversation_id,
            message_id=message_id,
            decrypted=decrypted,
        )
        if not cursor:
            return
        read_id, read_at = cursor
        dispatch_receipt(
            self._username,
            conversation_id,
            read_id,
            self._user_id,
            decrypted=decrypted,
            read_at=read_at,
        )

    def _handle_available(self, data: dict) -> None:
        if self._user_id is None or not self._username:
            return
        raw = data.get("online")
        if isinstance(raw, str):
            available = raw.strip().lower() in {"1", "true", "on", "yes"}
        else:
            available = bool(raw)
        if available:
            self._cancel_away()
            self._apply_available(True)
        elif getattr(self, "_available", True) and getattr(self, "_away_timer", None) is None:
            logger.info(
                "Chat presence: %s left the screen on %s (away in %ds)",
                self._username, self._client_kind(), int(_AWAY_AFTER_SEC),
            )
            self._away_timer = tornado.ioloop.IOLoop.current().call_later(
                _AWAY_AFTER_SEC, self._go_away
            )

    def _cancel_away(self) -> None:
        timer = getattr(self, "_away_timer", None)
        self._away_timer = None
        if timer is not None:
            try:
                tornado.ioloop.IOLoop.current().remove_timeout(timer)
            except Exception:
                pass

    def _go_away(self) -> None:
        self._away_timer = None
        if self._user_id is None or self.ws_connection is None:
            return
        self._apply_available(False)

    def _apply_available(self, available: bool) -> None:
        was, now = get_chat_hub().set_available(self, available)
        logger.info(
            "Chat presence: %s %s on %s%s",
            self._username, "back" if available else "away", self._client_kind(),
            "" if was != now else " (no change)",
        )
        if was != now:
            dispatch_presence(self._username, self._user_id, now)

    def _handle_typing(self, data: dict) -> None:
        conversation_id = str(data.get("conversation_id") or "")
        if not conversation_id:
            return
        now = time.monotonic()
        recent = getattr(self, "_typing_at", None)
        if recent is None:
            recent = {}
            self._typing_at = recent
        if now - recent.get(conversation_id, 0.0) < 0.8:
            return
        if not chat_db.user_in_conversation(self._username, conversation_id):
            return
        recent[conversation_id] = now
        dispatch_typing(self._username, conversation_id, self._user_id)

    def _handle_e2e_need_key(self, data: dict) -> None:
        conversation_id = str(data.get("conversation_id") or "")
        if not conversation_id or not chat_db.user_in_conversation(self._username, conversation_id):
            return
        dispatch_e2e_need_key(self._username, conversation_id, self._user_id)

    def _enhanced_error(
        self,
        message: str,
        *,
        room_id: str = "",
        message_id: str = "",
        code: str = "",
    ) -> None:
        """Errors name the room and message they belong to.

        Clients fail only that message, or drop only that room (code "gone"),
        instead of every send that is in flight.
        """
        note = {"type": "enhanced_error", "message": message}
        if room_id:
            note["room_id"] = room_id
        if message_id:
            note["message_id"] = message_id
        if code:
            note["code"] = code
        self.write_message(json.dumps(note))

    def _push_named(self, conn, username: str, payload: dict) -> bool:
        if conn is None or not username:
            return False
        uid = chat_db.resolve_user_id(conn, username)
        if uid is None or not get_chat_hub().is_online(uid):
            return False
        get_chat_hub().send_to_user(uid, payload)
        return True

    def _user_online(self, conn, username: str) -> bool:
        uid = chat_db.resolve_user_id(conn, username) if conn is not None else None
        return uid is not None and get_chat_hub().is_online(uid)

    def _emit_enhanced(self, conn, username: str, payload: dict) -> None:
        """Live tab delivery only — never durable outbox (other devices must not see it)."""
        out = dict(payload)
        room_id = str(out.get("room_id") or "")
        if room_id and not out.get("to_session"):
            sid = get_enhanced_secure_hub().session_for(room_id, username)
            if sid:
                out["to_session"] = sid
        self._push_named(conn, username, out)

    def _publish_enhanced_secure(self, conn, view: dict) -> None:
        if not view.get("ready"):
            return
        hub = get_enhanced_secure_hub()
        if not hub.shares_state() and not (
            self._user_online(conn, view["host"]) and self._user_online(conn, view["peer"])
        ):
            return
        for name in (view["host"], view["peer"]):
            other = view["peer"] if name == view["host"] else view["host"]
            self._emit_enhanced(conn, name, {
                "type": "enhanced_open",
                "room_id": view["room_id"],
                "peer": other,
                "epk": view["pubs"].get(other),
                "sig": (view.get("sigs") or {}).get(other),
            })

    def _remember_session(self, data: dict) -> str | None:
        sid = str(data.get("session_id") or "")[:80] or None
        did = str(data.get("device_id") or "")[:80] or None
        if sid:
            self._session_id = sid
        if did:
            self._device_id = did
        return self._session_id

    def _handle_enhanced_invite(self, conn, data: dict) -> None:
        # code "invite": the engine shows these to the sender (they have no
        # room on screen yet, so a status line would go unseen).
        peer = str(data.get("peer") or "").strip()
        if not peer or peer == self._username:
            self._enhanced_error("Choose someone else", code="invite")
            return
        if chat_db.resolve_user_id(conn, peer) is None:
            self._enhanced_error("No such user", code="invite")
            return
        dm_id = chat_db.find_dm_conversation(self._username, peer)
        if not dm_id or not chat_db.exchange_open(self._username, dm_id):
            self._enhanced_error(
                f"Secure Chat needs a normal chat with {peer} first. "
                "Start one, and once they accept it, try again.",
                code="invite",
            )
            return
        session_id = self._remember_session(data)
        hub = get_enhanced_secure_hub()
        for old_room, other in hub.replace_stale(self._username, peer):
            forget_held_room(old_room)
            _log_ended(old_room, "replaced", self._username)
            self._emit_enhanced(conn, other, {
                "type": "enhanced_ended",
                "room_id": old_room,
                "reason": "replaced",
                "by": self._username,
            })
        try:
            view = hub.invite(self._username, peer)
            if data.get("epk"):
                view = hub.join(
                    self._username, view["room_id"], data.get("epk"), data.get("sig")
                )
            hub.bind_session(
                view["room_id"], self._username, session_id, replace=True
            )
        except ValueError as exc:
            self._enhanced_error(str(exc), code="invite")
            return
        self.write_message(json.dumps({
            "type": "enhanced_room",
            "room_id": view["room_id"],
            "peer": peer,
            "waiting": not view["ready"],
            "to_session": session_id,
        }))
        if view["ready"]:
            self._publish_enhanced_secure(conn, view)
            self._resume_held(view["room_id"], session_id)
            return
        uid = chat_db.resolve_user_id(conn, peer)
        if uid is None:
            return
        announce_enhanced_invite(
            self._username,
            peer,
            uid,
            view["room_id"],
            view["pubs"].get(self._username),
        )

    def _handle_enhanced_join(self, conn, data: dict) -> None:
        room_id = str(data.get("room_id") or "")
        hub = get_enhanced_secure_hub()
        session_id = self._remember_session(data)
        # Rejoin/WS wake must not re-push the invite every time.
        first_host_key = (
            self._username
            and not hub.has_epk(self._username, room_id)
        )
        try:
            view = hub.join(
                self._username, room_id, data.get("epk"), data.get("sig")
            )
            # Allow same-user refresh/reconnect to take over the tab session.
            hub.bind_session(room_id, self._username, session_id, replace=True)
        except RoomGone as exc:
            self._enhanced_error(str(exc), room_id=room_id, code="gone")
            return
        except ValueError as exc:
            self._enhanced_error(str(exc), room_id=room_id)
            return
        if view["ready"]:
            self._publish_enhanced_secure(conn, view)
            self._resume_held(room_id, session_id)
            return
        peer = view["peer"] if self._username == view["host"] else view["host"]
        self.write_message(json.dumps({
            "type": "enhanced_room",
            "room_id": view["room_id"],
            "peer": peer,
            "waiting": True,
        }))
        # Host's first key publish only — once. Later rejoins stay quiet.
        if (
            first_host_key
            and self._username == view["host"]
            and view["pubs"].get(self._username)
        ):
            uid = chat_db.resolve_user_id(conn, peer)
            if uid is not None:
                announce_enhanced_invite(
                    self._username,
                    peer,
                    uid,
                    view["room_id"],
                    view["pubs"].get(self._username),
                    push=True,
                )
            if data.get("sig"):
                self._emit_enhanced(conn, peer, {
                    "type": "enhanced_request",
                    "room_id": view["room_id"],
                    "from": self._username,
                    "epk": view["pubs"].get(self._username),
                    "sig": data.get("sig"),
                })

    def _resume_held(self, room_id: str, session_id: str | None) -> None:
        """This tab just (re)joined: send what arrived while it was away."""
        if self._user_id is None or not self._username:
            return
        try:
            resume_held(room_id, self._username, self._user_id, session_id)
        except Exception:
            logger.debug("enhanced held resend failed", exc_info=True)

    def _handle_enhanced_msg(self, conn, data: dict) -> None:
        room_id = str(data.get("room_id") or "")
        message_id = str(data.get("message_id") or "")
        if not _ENHANCED_MESSAGE_ID_RE.fullmatch(message_id):
            self._enhanced_error("Invalid Enhanced Secure Chat message", room_id=room_id)
            return
        try:
            peer, blob = get_enhanced_secure_hub().relay(
                self._username, room_id, data
            )
        except RoomGone as exc:
            self._enhanced_error(
                str(exc), room_id=room_id, message_id=message_id, code="gone"
            )
            return
        except ValueError as exc:
            self._enhanced_error(str(exc), room_id=room_id, message_id=message_id)
            return
        hub = get_enhanced_secure_hub()
        # Chat text asks to be held: it waits here until their tab confirms it.
        # File parts and call setup are live only; they have their own resume.
        hold = bool(data.get("hold"))
        if not hold:
            peer_online = self._user_online(conn, peer) or (
                hub.shares_state() and hub.recently_online(peer, window=600)
            )
            if not peer_online:
                self._enhanced_error(
                    "Both people need to be online",
                    room_id=room_id,
                    message_id=message_id,
                    code="offline",
                )
                return
        # Only the sender is known to be here. Marking the peer present would
        # keep a room alive after they left.
        hub.touch_presence({self._username})
        from_device = str(data.get("device_id") or "")[:80]
        from_session = str(data.get("session_id") or "")[:80]
        out = {
            "type": "enhanced_msg",
            "room_id": room_id,
            "message_id": message_id,
            "from": self._username,
            "iv": blob["iv"],
            "ct": blob["ct"],
        }
        if from_device:
            out["device_id"] = from_device
        if from_session:
            out["session_id"] = from_session
        if hold and not held_frames().hold(room_id, message_id, peer, out):
            self._enhanced_error(
                f"Too many messages are waiting for {peer}. Send more when they are back.",
                room_id=room_id,
                message_id=message_id,
                code="full",
            )
            return
        self._emit_enhanced(conn, peer, out)
        # The server has the message. Delivered and Seen come from their tab.
        self.write_message(
            json.dumps(
                {
                    "type": "enhanced_receipt",
                    "room_id": room_id,
                    "message_id": message_id,
                    "status": "delivered",
                    "held": hold,
                }
            )
        )

    def _handle_enhanced_receipt(self, conn, data: dict) -> None:
        room_id = str(data.get("room_id") or "")
        message_id = str(data.get("message_id") or "")
        status = str(data.get("status") or "")
        if status not in {"delivered", "decrypted", "seen"}:
            return
        if not _ENHANCED_MESSAGE_ID_RE.fullmatch(message_id):
            return
        try:
            peer = get_enhanced_secure_hub().peer_for(self._username, room_id)
        except ValueError:
            return
        if status in {"decrypted", "seen"}:
            # Their tab has it. No worker needs to keep a copy any longer.
            forget_held(room_id, message_id, self._username)
        note = {
            "type": "enhanced_receipt",
            "room_id": room_id,
            "message_id": message_id,
            "status": status,
        }
        device_id = str(data.get("device_id") or "")[:80]
        session_id = str(data.get("session_id") or "")[:80]
        if device_id:
            note["device_id"] = device_id
        if session_id:
            note["session_id"] = session_id
        self._emit_enhanced(conn, peer, note)

    def _handle_enhanced_part_ack(self, conn, data: dict) -> None:
        room_id = str(data.get("room_id") or "")
        bid = str(data.get("bid") or "")
        if not room_id or not bid:
            return
        try:
            peer = get_enhanced_secure_hub().peer_for(self._username, room_id)
        except ValueError:
            return
        try:
            part = int(data.get("part"))
        except (TypeError, ValueError):
            return
        note = {
            "type": "enhanced_part_ack",
            "room_id": room_id,
            "bid": bid,
            "part": part,
            "from": self._username,
        }
        device_id = str(data.get("device_id") or "")[:80]
        session_id = str(data.get("session_id") or "")[:80]
        if device_id:
            note["device_id"] = device_id
        if session_id:
            note["session_id"] = session_id
        self._emit_enhanced(conn, peer, note)

    def _handle_enhanced_typing(self, conn, data: dict) -> None:
        room_id = str(data.get("room_id") or "")
        if not room_id:
            return
        now = time.monotonic()
        recent = getattr(self, "_enhanced_typing_at", None)
        if recent is None:
            recent = {}
            self._enhanced_typing_at = recent
        if now - recent.get(room_id, 0.0) < 0.8:
            return
        try:
            peer = get_enhanced_secure_hub().peer_for(self._username, room_id)
        except ValueError:
            return
        recent[room_id] = now
        self._emit_enhanced(conn, peer, {
            "type": "enhanced_typing",
            "room_id": room_id,
            "from": self._username,
        })

    def _handle_enhanced_close(self, conn, data: dict) -> None:
        room_id = str(data.get("room_id") or "")
        view = get_enhanced_secure_hub().close(self._username, room_id)
        if view is None:
            return
        forget_held_room(room_id)
        reason = "declined" if data.get("reason") == "declined" else "closed"
        _log_ended(room_id, reason, self._username)
        other = view["peer"] if self._username == view["host"] else view["host"]
        note = {"type": "enhanced_ended", "room_id": room_id, "reason": reason, "by": self._username}
        self.write_message(json.dumps(note))
        self._emit_enhanced(conn, other, note)

    def _handle_enhanced_pending(self, data: dict) -> None:
        """Send this tab the invites waiting for it, then say the list is complete.

        An invite reaches live tabs that have Secure Chat loaded; a tab that
        loads it later (another page, the phone was away) asks here.
        """
        session_id = self._remember_session(data)
        if not self._username:
            return
        for invite in get_enhanced_secure_hub().invites_for(self._username):
            frame = {"type": "enhanced_request", **invite}
            if not frame.get("sig"):
                frame.pop("sig", None)
            if session_id:
                frame["to_session"] = session_id
            self.write_message(json.dumps(frame))
        done = {"type": "enhanced_pending_done"}
        if session_id:
            done["to_session"] = session_id
        self.write_message(json.dumps(done))
