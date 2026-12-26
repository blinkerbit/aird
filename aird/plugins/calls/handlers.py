"""HTTP: mint LiveKit tokens for chat members."""

from __future__ import annotations

import json
import logging
import uuid

import tornado.web

from aird.db.users import display_names_for_usernames
from aird.handlers.base_handler import BaseHandler, XSRFTokenMixin, get_username_string_for_db, require_db
from aird.plugins.access import PLUGIN_CALLS, user_may_use_plugin
from aird.plugins.calls import e2ee as calls_e2ee
from aird.plugins.calls import is_calls_enabled
from aird.plugins.calls.config import (
    call_room_name,
    livekit_api_key,
    livekit_api_secret,
    livekit_client_url,
)
from aird.plugins.calls.notify import (
    call_record,
    dispatch_call_invite,
    dispatch_call_invite_more,
    dispatch_call_signal,
    peek_missed,
    read_call_ring,
)
from aird.plugins.calls.limits import limits_payload
from aird.plugins.calls.token import create_participant_token
from aird.plugins.chat import db as chat_db
from aird.plugins.chat import is_chat_enabled

logger = logging.getLogger(__name__)


def _require_calls(handler: BaseHandler) -> bool:
    if not is_chat_enabled():
        handler.set_status(404)
        handler.write({"error": "Chat disabled"})
        return False
    if not is_calls_enabled():
        handler.set_status(503)
        handler.write({"error": "Voice and video calls are not configured"})
        return False
    username = get_username_string_for_db(handler)
    if not username or not user_may_use_plugin(PLUGIN_CALLS, username, handler.db_conn):
        handler.set_status(403)
        handler.write({"error": "Calls not available"})
        return False
    return True


class ChatCallHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_calls(self):
            return
        username = get_username_string_for_db(self)
        if not username:
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        if not chat_db.exchange_open(username, conversation_id):
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        try:
            body = json.loads(self.request.body or b"{}")
        except json.JSONDecodeError:
            body = {}
        mode = str(body.get("mode") or "audio").lower()
        if mode not in ("audio", "video"):
            mode = "audio"
        uid = chat_db.resolve_user_id(self.db_conn, username)
        if uid is None:
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        supplied_call_id = str(body.get("call_id") or "").strip()
        joining = body.get("invite") is False and bool(supplied_call_id)
        if supplied_call_id:
            record = call_record(supplied_call_id)
            if not record or record["conversation_id"] != conversation_id:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            if joining and record["state"] in ("ended", "missed"):
                self.set_status(409)
                self.write({"error": "Call ended"})
                return
        # End-to-end chat (flag on): only a client that encrypts the call goes on; before anyone rings.
        try:
            e2ee = calls_e2ee.handler_call_e2ee(self, None, calls_e2ee.chat_space(conversation_id), body)
        except calls_e2ee.CallRefused as refused:
            calls_e2ee.write_refusal(self, refused)
            return
        call_id = supplied_call_id or uuid.uuid4().hex
        room = call_room_name(call_id)
        targets_raw = body.get("targets")
        targets = None
        if isinstance(targets_raw, list) and targets_raw:
            targets = [str(t).strip() for t in targets_raw if str(t).strip()]
        token = create_participant_token(
            api_key=livekit_api_key(),
            api_secret=livekit_api_secret(),
            room=room,
            identity=f"{username}:{uuid.uuid4().hex[:8]}",
            name=display_names_for_usernames(self.db_conn, [username]).get(username, username),
        )
        if body.get("invite_more") and supplied_call_id:
            dispatch_call_invite_more(
                conversation_id=conversation_id,
                caller_username=username,
                caller_id=uid,
                mode=mode,
                room=room,
                call_id=call_id,
                targets=targets,
            )
        elif not joining:
            dispatch_call_invite(
                conversation_id=conversation_id,
                caller_username=username,
                caller_id=uid,
                mode=mode,
                room=room,
                call_id=call_id,
                targets=targets,
            )
        self.write(
            {
                "url": livekit_client_url(self.request.host),
                "token": token,
                "room": room,
                "mode": mode,
                "call_id": call_id,
                "limits": limits_payload(),
                **({"e2ee": e2ee} if e2ee else {}),
            }
        )


_SIGNALS = frozenset({"call_accept", "call_decline", "call_end", "call_mode", "call_invite_more"})


class CallSignalHandler(BaseHandler, XSRFTokenMixin):
    """HTTP twin of the WebSocket call signals, for clients whose socket is down."""

    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_calls(self):
            return
        self.check_xsrf_cookie()
        username = get_username_string_for_db(self)
        uid = chat_db.resolve_user_id(self.db_conn, username) if username else None
        if uid is None or not chat_db.exchange_open(username, conversation_id):
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        try:
            body = json.loads(self.request.body or b"{}")
        except json.JSONDecodeError:
            body = {}
        if not isinstance(body, dict):
            body = {}
        signal_type = str(body.get("type") or "")
        if signal_type not in _SIGNALS:
            self.set_status(400)
            self.write({"error": "Unknown call signal"})
            return
        extra = {}
        if body.get("mode"):
            extra["mode"] = str(body.get("mode"))
        if body.get("call_id"):
            extra["call_id"] = str(body.get("call_id"))
        if signal_type == "call_invite_more":
            if body.get("targets"):
                extra["targets"] = body.get("targets")
            if body.get("room"):
                extra["room"] = str(body.get("room"))
        dispatch_call_signal(
            username=username,
            conversation_id=conversation_id,
            actor_id=uid,
            signal_type=signal_type,
            extra=extra or None,
        )
        self.write({"ok": True})


class CallRingHandler(BaseHandler):
    def compute_etag(self):
        return None

    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_calls(self):
            return
        self.set_header("Cache-Control", "no-store")
        username = get_username_string_for_db(self)
        ring = read_call_ring(self.db_conn, username) if username else None
        missed = None if ring or not username else peek_missed(username)
        self.write({"ring": ring, "missed": missed})


class CallStillHereHandler(BaseHandler, XSRFTokenMixin):
    """POST /api/calls/still-here {room}: "Are you still there?" → Stay. The hour alone starts again."""

    @tornado.web.authenticated
    @require_db
    async def post(self):
        self.check_xsrf_cookie()
        username = get_username_string_for_db(self)
        try:
            body = json.loads(self.request.body or b"{}")
        except json.JSONDecodeError:
            body = {}
        room = str((body if isinstance(body, dict) else {}).get("room") or "").strip()
        if not username or not room:
            self.set_status(400)
            self.write({"error": "Room required"})
            return
        from aird.plugins.calls import livekit_admin
        from aird.plugins.calls.limits import still_here
        from aird.plugins.meet.calendar_link import _blocking

        try:
            ok = await _blocking(still_here, room, username)
        except livekit_admin.LiveKitError:
            self.set_status(503)
            self.write({"error": "Calls are unavailable"})
            return
        if not ok:
            self.set_status(404)
            self.write({"error": "Not in that call"})
            return
        self.write({"ok": True})
