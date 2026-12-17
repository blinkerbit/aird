"""Enhanced Secure Chat holds ciphertext in memory until the other tab confirms it."""

from __future__ import annotations

import base64
import json
from unittest.mock import MagicMock

import pytest

from aird.plugins.chat import secret as secret_mod
from aird.plugins.chat import service as service_mod
# Imported before any test patches the chat hub, so no module keeps a fake.
from aird.plugins.chat import ws as ws_mod
from aird.plugins.chat.secret import EnhancedSecureHub, HeldFrames, RoomGone

_SIG = "A" * 24


def _jwk(seed: int) -> dict:
    raw = bytes([seed]) * 32
    coord = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    return {"kty": "EC", "crv": "P-256", "x": coord, "y": coord}


def _ct(text: str = "ciphertext-bytes") -> str:
    return base64.b64encode(text.encode()).decode()


_IV = base64.b64encode(b"123456789012").decode()


def _frame(message_id: str, ct: str | None = None) -> dict:
    return {
        "type": "enhanced_msg",
        "room_id": "room-1",
        "message_id": message_id,
        "from": "alice",
        "iv": _IV,
        "ct": ct or _ct(message_id),
    }


class _FakeChatHub:
    def __init__(self) -> None:
        self.sent: list[tuple[int, dict]] = []

    def send_to_user(self, user_id: int, payload: dict) -> None:
        self.sent.append((user_id, payload))


@pytest.fixture
def held(monkeypatch):
    """A fresh held store, a fake chat hub, and a captured bus."""
    store = HeldFrames()
    chat = _FakeChatHub()
    bus: list[dict] = []
    monkeypatch.setattr(secret_mod, "_held", store)
    # get_chat_hub() returns this instance; patching the instance, not the
    # function, leaves nothing behind in modules that imported the function.
    monkeypatch.setattr(service_mod, "_chat_hub", chat)
    monkeypatch.setattr("aird.plugins.chat.hub_bus.publish", lambda frame: bus.append(frame) or True)
    return store, chat, bus


# --- HeldFrames -------------------------------------------------------------


def test_held_frames_keep_order_and_ignore_a_resend():
    store = HeldFrames()
    assert store.hold("room-1", "m1", "bob", _frame("m1"))
    assert store.hold("room-1", "m2", "bob", _frame("m2"))
    assert store.hold("room-1", "m1", "bob", _frame("m1", _ct("changed")))
    waiting = store.waiting_for("room-1", "bob")
    assert [f["message_id"] for f in waiting] == ["m1", "m2"]
    assert waiting[0]["ct"] == _ct("m1")
    assert store.waiting_for("room-1", "alice") == []


def test_only_the_recipient_can_confirm_a_held_frame():
    store = HeldFrames()
    store.hold("room-1", "m1", "bob", _frame("m1"))
    assert store.forget("room-1", "m1", "alice") is False
    assert store.count() == 1
    assert store.forget("room-1", "m1", "bob") is True
    assert store.count() == 0


def test_held_frames_expire_and_go_with_the_room():
    store = HeldFrames()
    store.hold("room-1", "m1", "bob", _frame("m1"), now=100.0)
    store.hold("room-2", "m9", "bob", _frame("m9"), now=100.0)
    assert store.waiting_for("room-1", "bob", now=100.0 + secret_mod._HOLD_TTL_SEC - 1)
    assert store.waiting_for("room-1", "bob", now=100.0 + secret_mod._HOLD_TTL_SEC + 1) == []
    store.hold("room-2", "m10", "bob", _frame("m10"))
    store.forget_room("room-2")
    assert store.count() == 0


def test_held_frames_have_a_limit_per_room(monkeypatch):
    monkeypatch.setattr(secret_mod, "_HOLD_MAX_FRAMES", 2)
    store = HeldFrames()
    assert store.hold("room-1", "m1", "bob", _frame("m1"))
    assert store.hold("room-1", "m2", "bob", _frame("m2"))
    assert store.hold("room-1", "m3", "bob", _frame("m3")) is False
    # Another room has its own allowance.
    assert store.hold("room-2", "m3", "bob", _frame("m3"))


def test_held_frames_limit_bytes(monkeypatch):
    monkeypatch.setattr(secret_mod, "_HOLD_MAX_BYTES", 100)
    store = HeldFrames()
    assert store.hold("room-1", "big", "bob", _frame("big", "x" * 200)) is False
    assert store.count() == 0
    assert store.hold("room-1", "small", "bob", _frame("small", "x" * 40))


# --- resume and forget across workers ---------------------------------------


def test_resume_sends_waiting_frames_to_the_rejoining_tab(held):
    store, chat, bus = held
    store.hold("room-1", "m1", "bob", _frame("m1"))
    store.hold("room-1", "m2", "bob", _frame("m2"))
    sent = secret_mod.resume_held("room-1", "bob", 7, "s_tab")
    assert sent == 2
    assert [uid for uid, _ in chat.sent] == [7, 7]
    assert all(payload["to_session"] == "s_tab" for _, payload in chat.sent)
    # Still held until bob's tab confirms each one.
    assert store.count() == 2
    assert bus == [{
        "op": "enhanced_resume",
        "room_id": "room-1",
        "user": "bob",
        "user_id": 7,
        "session_id": "s_tab",
    }]
    assert all("ct" not in frame for frame in bus)


def test_bus_events_from_other_workers(held):
    store, chat, _bus = held
    store.hold("room-1", "m1", "bob", _frame("m1"))
    store.hold("room-1", "m2", "bob", _frame("m2"))
    secret_mod.on_bus_frame({
        "op": "enhanced_resume", "room_id": "room-1", "user": "bob",
        "user_id": 7, "session_id": "s_tab",
    })
    assert [p["message_id"] for _, p in chat.sent] == ["m1", "m2"]
    secret_mod.on_bus_frame({
        "op": "enhanced_forget", "room_id": "room-1", "message_id": "m1", "user": "alice",
    })
    assert store.count() == 2
    secret_mod.on_bus_frame({
        "op": "enhanced_forget", "room_id": "room-1", "message_id": "m1", "user": "bob",
    })
    assert store.count() == 1
    secret_mod.on_bus_frame({"op": "enhanced_forget_room", "room_id": "room-1"})
    assert store.count() == 0
    secret_mod.on_bus_frame({"op": "enhanced_resume", "room_id": "room-1", "user": "bob", "user_id": "x"})


def test_chat_hub_hands_enhanced_bus_frames_to_the_held_store(held):
    from aird.plugins.chat.service import ChatHub

    store, _chat, _bus = held
    store.hold("room-1", "m1", "bob", _frame("m1"))
    ChatHub().handle_bus_frame({"op": "enhanced_forget_room", "room_id": "room-1"})
    assert store.count() == 0


def test_bus_queues_hold_events_while_the_link_is_down(monkeypatch):
    from aird.plugins.chat import hub_bus

    monkeypatch.setattr(hub_bus, "_pub_sock", None)
    monkeypatch.setattr(hub_bus, "_pending", [])
    hub_bus.publish({"op": "enhanced_forget_room", "room_id": "room-1"})
    hub_bus.publish({"op": "presence", "worker": 1})
    assert len(hub_bus._pending) == 1


# --- rooms that ended --------------------------------------------------------


@pytest.mark.parametrize("shared", [False, True])
def test_an_ended_room_raises_room_gone(tmp_path, shared):
    hub = EnhancedSecureHub()
    if shared:
        hub.use_shared(str(tmp_path / "enhanced-secure.sqlite3"))
    room = hub.invite("alice", "bob")
    hub.join("alice", room["room_id"], _jwk(1), _SIG)
    with pytest.raises(ValueError) as waiting:
        hub.relay("alice", room["room_id"], {"v": 1, "iv": _IV, "ct": _ct()})
    assert not isinstance(waiting.value, RoomGone)
    hub.close("alice", room["room_id"])
    with pytest.raises(RoomGone):
        hub.join("bob", room["room_id"], _jwk(2), _SIG)
    with pytest.raises(RoomGone):
        hub.relay("alice", room["room_id"], {"v": 1, "iv": _IV, "ct": _ct()})
    with pytest.raises(RoomGone):
        hub.peer_for("carol", room["room_id"])


# --- the socket handler ------------------------------------------------------


def _ready_room(hub: EnhancedSecureHub) -> str:
    room = hub.invite("alice", "bob")
    hub.join("alice", room["room_id"], _jwk(1), _SIG)
    hub.join("bob", room["room_id"], _jwk(2), _SIG)
    return room["room_id"]


@pytest.fixture
def ws(monkeypatch, held):
    """A chat socket handler for alice, with an in-memory room hub."""
    hub = EnhancedSecureHub()
    monkeypatch.setattr(ws_mod, "get_enhanced_secure_hub", lambda: hub)
    handler = ws_mod.ChatWebSocketHandler(MagicMock(), MagicMock())
    handler._username = "alice"
    handler._user_id = 1
    out: list[dict] = []
    pushed: list[tuple[str, dict]] = []
    handler.write_message = lambda raw: out.append(json.loads(raw))
    handler._push_named = lambda conn, username, payload: pushed.append((username, payload)) or True
    handler._user_online = lambda conn, username: False
    return handler, hub, out, pushed, held[0]


def _msg(room_id: str, message_id: str = "msg-000000000001", **extra) -> dict:
    return {
        "type": "enhanced_msg",
        "room_id": room_id,
        "message_id": message_id,
        "v": 1,
        "iv": _IV,
        "ct": _ct(),
        "session_id": "s_alice",
        **extra,
    }


def test_held_message_is_accepted_while_they_are_away(ws):
    handler, hub, out, pushed, store = ws
    room_id = _ready_room(hub)
    handler._handle_enhanced_msg(None, _msg(room_id, hold=1))
    assert out == [{
        "type": "enhanced_receipt",
        "room_id": room_id,
        "message_id": "msg-000000000001",
        "status": "delivered",
        "held": True,
    }]
    assert store.waiting_for(room_id, "bob")[0]["ct"] == _ct()
    assert pushed and pushed[0][0] == "bob"


def test_live_only_message_names_itself_when_they_are_offline(ws):
    handler, hub, out, _pushed, store = ws
    room_id = _ready_room(hub)
    handler._handle_enhanced_msg(None, _msg(room_id))
    assert out == [{
        "type": "enhanced_error",
        "message": "Both people need to be online",
        "room_id": room_id,
        "message_id": "msg-000000000001",
        "code": "offline",
    }]
    assert store.count() == 0


def test_message_to_an_ended_room_says_gone(ws):
    handler, _hub, out, _pushed, _store = ws
    handler._handle_enhanced_msg(None, _msg("no-such-room", hold=1))
    assert out[0]["type"] == "enhanced_error"
    assert out[0]["code"] == "gone"
    assert out[0]["room_id"] == "no-such-room"
    assert out[0]["message_id"] == "msg-000000000001"


def test_full_room_refuses_more_held_messages(ws, monkeypatch):
    handler, hub, out, _pushed, _store = ws
    monkeypatch.setattr(secret_mod, "_HOLD_MAX_FRAMES", 1)
    room_id = _ready_room(hub)
    handler._handle_enhanced_msg(None, _msg(room_id, "msg-000000000001", hold=1))
    handler._handle_enhanced_msg(None, _msg(room_id, "msg-000000000002", hold=1))
    assert out[0]["status"] == "delivered"
    assert out[1]["type"] == "enhanced_error"
    assert out[1]["code"] == "full"
    assert out[1]["message_id"] == "msg-000000000002"


def test_their_receipt_drops_the_held_copy(ws):
    handler, hub, _out, _pushed, store = ws
    room_id = _ready_room(hub)
    handler._handle_enhanced_msg(None, _msg(room_id, hold=1))
    # A receipt from alice (the sender) must not drop bob's message.
    handler._handle_enhanced_receipt(None, {
        "room_id": room_id, "message_id": "msg-000000000001", "status": "decrypted",
    })
    assert store.count() == 1
    handler._username = "bob"
    handler._handle_enhanced_receipt(None, {
        "room_id": room_id, "message_id": "msg-000000000001", "status": "delivered",
    })
    assert store.count() == 1
    handler._handle_enhanced_receipt(None, {
        "room_id": room_id, "message_id": "msg-000000000001", "status": "decrypted",
    })
    assert store.count() == 0


def test_rejoin_resends_what_waited(ws, held):
    handler, hub, _out, _pushed, store = ws
    _store, chat, _bus = held
    room_id = _ready_room(hub)
    handler._handle_enhanced_msg(None, _msg(room_id, hold=1))
    handler._username = "bob"
    handler._user_id = 2
    handler._handle_enhanced_join(None, {
        "room_id": room_id, "epk": _jwk(2), "sig": _SIG, "session_id": "s_bob",
    })
    resent = [payload for uid, payload in chat.sent if payload.get("type") == "enhanced_msg"]
    assert len(resent) == 1
    assert resent[0]["message_id"] == "msg-000000000001"
    assert resent[0]["to_session"] == "s_bob"
    assert store.count() == 1


def test_join_to_an_ended_room_says_gone(ws):
    handler, _hub, out, _pushed, _store = ws
    handler._handle_enhanced_join(None, {
        "room_id": "no-such-room", "epk": _jwk(2), "sig": _SIG, "session_id": "s",
    })
    assert out == [{
        "type": "enhanced_error",
        "message": "This Enhanced Secure Chat has ended",
        "room_id": "no-such-room",
        "code": "gone",
    }]


def test_closing_the_room_drops_held_messages(ws):
    handler, hub, _out, _pushed, store = ws
    room_id = _ready_room(hub)
    handler._handle_enhanced_msg(None, _msg(room_id, hold=1))
    handler._handle_enhanced_close(None, {"room_id": room_id})
    assert store.count() == 0


def test_presence_tick_no_longer_polls_the_outbox(monkeypatch, tmp_path):
    hub = EnhancedSecureHub()
    hub.use_shared(str(tmp_path / "enhanced-secure.sqlite3"))
    hub.take_outbox = MagicMock(side_effect=AssertionError("outbox polled"))
    monkeypatch.setattr(ws_mod, "get_enhanced_secure_hub", lambda: hub)
    chat = MagicMock()
    chat.local_usernames.return_value = {"alice"}
    monkeypatch.setattr(ws_mod, "get_chat_hub", lambda: chat)
    ws_mod.flush_enhanced(object())
    assert hub.recently_online("alice")
    assert ws_mod._PRESENCE_TICK_SEC >= 5


# --- who ended it, invites a tab missed, invite errors ----------------------


def test_closing_says_who_ended_it_and_why(ws):
    handler, hub, out, pushed, _store = ws
    room_id = _ready_room(hub)
    handler._handle_enhanced_close(None, {"room_id": room_id, "reason": "declined"})
    note = {"type": "enhanced_ended", "room_id": room_id, "reason": "declined", "by": "alice"}
    assert out == [note]
    assert pushed == [("bob", note)]


def test_closing_without_a_reason_is_closed(ws):
    handler, hub, out, _pushed, _store = ws
    room_id = _ready_room(hub)
    handler._handle_enhanced_close(None, {"room_id": room_id, "reason": "<b>anything</b>"})
    assert out[0]["reason"] == "closed"


def test_pending_sends_waiting_invites_to_this_tab(ws):
    handler, hub, out, _pushed, _store = ws
    room = hub.invite("bob", "alice")
    hub.join("bob", room["room_id"], _jwk(2), _SIG)
    handler._handle_enhanced_pending({"session_id": "s_alice"})
    assert out[0]["type"] == "enhanced_request"
    assert out[0]["room_id"] == room["room_id"]
    assert out[0]["from"] == "bob"
    assert out[0]["sig"] == _SIG
    assert out[0]["to_session"] == "s_alice"
    assert out[-1] == {"type": "enhanced_pending_done", "to_session": "s_alice"}


def test_pending_with_nothing_waiting_still_says_done(ws):
    handler, _hub, out, _pushed, _store = ws
    handler._handle_enhanced_pending({"session_id": "s_alice"})
    assert out == [{"type": "enhanced_pending_done", "to_session": "s_alice"}]


def test_invite_errors_are_marked_for_the_sender(ws, monkeypatch):
    handler, _hub, out, _pushed, _store = ws
    monkeypatch.setattr(ws_mod.chat_db, "resolve_user_id", lambda conn, name: 2)
    monkeypatch.setattr(ws_mod.chat_db, "find_dm_conversation", lambda a, b: None)
    handler._handle_enhanced_invite(None, {"peer": "bob", "session_id": "s_alice"})
    assert out[0]["type"] == "enhanced_error"
    assert out[0]["code"] == "invite"
    assert "normal chat with bob first" in out[0]["message"]


def test_a_new_invite_ends_the_stale_room_and_tells_them(ws, monkeypatch):
    handler, hub, out, pushed, _store = ws
    room_id = _ready_room(hub)
    monkeypatch.setattr(secret_mod, "_STALE_AFTER_SEC", -1.0)
    monkeypatch.setattr(ws_mod.chat_db, "resolve_user_id", lambda conn, name: 2)
    monkeypatch.setattr(ws_mod.chat_db, "find_dm_conversation", lambda a, b: "dm-1")
    monkeypatch.setattr(ws_mod.chat_db, "exchange_open", lambda a, b: True)
    monkeypatch.setattr(ws_mod, "announce_enhanced_invite", lambda *a, **k: None)
    handler._handle_enhanced_invite(None, {"peer": "bob", "session_id": "s_alice"})
    ended = [p for name, p in pushed if name == "bob" and p["type"] == "enhanced_ended"]
    assert ended == [{"type": "enhanced_ended", "room_id": room_id, "reason": "replaced", "by": "alice"}]
    fresh = [m for m in out if m["type"] == "enhanced_room"]
    assert fresh and fresh[0]["room_id"] != room_id and fresh[0]["waiting"] is True


def test_an_invite_push_says_who_and_nothing_else(monkeypatch):
    from aird.plugins.chat import notify as notify_mod

    sent: list[dict] = []
    monkeypatch.setattr(notify_mod, "get_chat_hub", lambda: _FakeChatHub())
    monkeypatch.setattr(notify_mod, "deliver", lambda **kw: sent.append(kw))
    notify_mod.announce_enhanced_invite("alice", "bob", 2, "room-1", _jwk(1))
    assert sent == []
    notify_mod.announce_enhanced_invite("alice", "bob", 2, "room-1", _jwk(1), push=True)
    assert len(sent) == 1
    push = sent[0]["push_payload"]
    assert sent[0]["username"] == "bob"
    assert push["url"] == "/chat?secure=room-1"
    assert push["body"] == "alice wants to start an Enhanced Secure Chat."
    assert "epk" not in push
    assert sent[0]["expire_s"] == 15 * 60
