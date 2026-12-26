"""Voice/video calls plugin (LiveKit token)."""

import pytest

from aird.plugins.calls.config import livekit_configured, room_name
from aird.plugins.calls.token import create_participant_token


def test_livekit_client_url_follows_the_site(monkeypatch):
    from aird.plugins.calls.config import livekit_client_url

    monkeypatch.setenv("LIVEKIT_URL", "wss://example.com/livekit")
    assert livekit_client_url("example.com") == "wss://example.com/livekit"
    # www. and the bare name are one site: the page's own name is used.
    assert livekit_client_url("www.example.com") == "wss://www.example.com/livekit"
    assert livekit_client_url("www.example.com:8443") == "wss://www.example.com/livekit"
    # Any other name (a hosting provider's own, say) keeps LIVEKIT_URL.
    assert livekit_client_url("host-1.provider.test") == "wss://example.com/livekit"
    monkeypatch.setenv("LIVEKIT_URL", "wss://livekit.example.com:7880")
    assert livekit_client_url("example.com") == "wss://livekit.example.com:7880"
    monkeypatch.setenv("LIVEKIT_URL", "wss://www.example.com:7880/rtc")
    assert livekit_client_url("example.com") == "wss://example.com:7880/rtc"


def test_livekit_token_shape():
    token = create_participant_token(
        api_key="testkey",
        api_secret="secret",
        room="aird-conv1",
        identity="alice",
        name="Alice",
        ttl_seconds=120,
    )
    assert len(token.split(".")) == 3


def test_livekit_token_grants_media_and_survives_reconnect():
    import base64
    import json

    token = create_participant_token(
        api_key="testkey",
        api_secret="secret",
        room="aird-conv1",
        identity="alice",
        name="Alice",
    )
    payload = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "=="))
    assert payload["exp"] - payload["nbf"] >= 6 * 60 * 60
    video = payload["video"]
    assert video["canPublishData"] is True
    assert video["canPublishSources"] == [
        "camera",
        "microphone",
        "screen_share",
        "screen_share_audio",
    ]


def test_room_name_sanitized():
    assert room_name("abc-123").startswith("aird-")


def test_livekit_configured_false_without_env(monkeypatch):
    monkeypatch.delenv("LIVEKIT_URL", raising=False)
    monkeypatch.delenv("LIVEKIT_API_KEY", raising=False)
    monkeypatch.delenv("LIVEKIT_API_SECRET", raising=False)
    assert livekit_configured() is False


import aird.plugins.calls.notify as call_notify


class _Hub:
    def __init__(self):
        self.sent = []

    def broadcast_user_ids(self, ids, payload, exclude_user_id=None):
        self.sent.append((list(ids), dict(payload), exclude_user_id))


def _call_env(monkeypatch, tmp_path):
    monkeypatch.setattr("aird.constants.DB_PATH", str(tmp_path / "calls.sqlite3"))
    hub = _Hub()
    monkeypatch.setattr(call_notify, "get_chat_hub", lambda: hub)
    monkeypatch.setattr(call_notify, "_member_ids", lambda username, conv: [1, 2])
    monkeypatch.setattr(call_notify, "clear_call_rings", lambda *a, **k: None)
    monkeypatch.setattr(call_notify, "_stop_remote_rings", lambda *a, **k: None)
    monkeypatch.setattr(call_notify, "drop_pending_calls", lambda *a, **k: None)
    monkeypatch.setattr(call_notify, "push_now", lambda *a, **k: None)
    monkeypatch.setattr(call_notify.chat_db, "members_of", lambda username, conv: [])
    monkeypatch.setattr(call_notify.chat_db, "get_conversation", lambda username, conv: {"kind": "dm"})
    return hub


@pytest.mark.parametrize("invite_more", [False, True])
@pytest.mark.parametrize("name, expected", [(" Alice: Example ", "Alice: Example"), ("", "alice"), (None, "alice")])
def test_call_invites_keep_identity_and_carry_public_display_name(monkeypatch, tmp_path, invite_more, name, expected):
    _call_env(monkeypatch, tmp_path)
    conn = call_notify._ring_conn()
    conn.execute("CREATE TABLE users (username TEXT, display_name TEXT)")
    conn.execute("INSERT INTO users VALUES (?, ?)", ("alice", name))
    conn.commit()
    conn.close()
    members = [{"username": "alice", "user_id": 1}, {"username": "bob", "user_id": 2}]
    delivered = []
    monkeypatch.setattr(call_notify.chat_db, "members_of", lambda *args: members)
    monkeypatch.setattr(call_notify.chat_db, "is_muted", lambda *args: False)
    monkeypatch.setattr(call_notify, "_arm_ring_timeout", lambda *args: None)
    monkeypatch.setattr(call_notify, "deliver", lambda **kwargs: delivered.append(kwargs))
    dispatch = call_notify.dispatch_call_invite_more if invite_more else call_notify.dispatch_call_invite
    dispatch(conversation_id="c1", caller_username="alice", caller_id=1, mode="video", room="room", call_id="k1", targets=["bob"])
    assert len(delivered) == 1 and delivered[0]["username"] == "bob"
    socket = delivered[0]["socket_payload"]
    push = delivered[0]["push_payload"]
    stored = call_notify.peek_call_ring("bob")
    assert stored is not None
    assert socket["from"] == stored["from"] == push["sender"] == "alice"
    assert socket["from_display_name"] == stored["from_display_name"] == push["from_display_name"] == expected
    assert push["body"].startswith(expected + " ")


def test_unanswered_call_becomes_missed_once(monkeypatch, tmp_path):
    hub = _call_env(monkeypatch, tmp_path)
    call_notify._record_call("k1", "c1", "alice")
    call_notify._expire_ring("alice", "c1", "k1")
    call_notify._expire_ring("alice", "c1", "k1")
    assert [p["type"] for _, p, _ in hub.sent] == ["call_missed"]
    assert hub.sent[0][1]["call_id"] == "k1"


def test_answered_call_is_not_missed(monkeypatch, tmp_path):
    hub = _call_env(monkeypatch, tmp_path)
    call_notify._record_call("k2", "c1", "alice")
    call_notify.dispatch_call_signal(
        username="bob",
        conversation_id="c1",
        actor_id=2,
        signal_type="call_accept",
        extra={"call_id": "k2"},
    )
    hub.sent.clear()
    call_notify._expire_ring("alice", "c1", "k2")
    assert hub.sent == []


def test_accept_tells_callers_other_devices_to_stop(monkeypatch, tmp_path):
    hub = _call_env(monkeypatch, tmp_path)
    call_notify.dispatch_call_signal(
        username="bob",
        conversation_id="c1",
        actor_id=2,
        signal_type="call_accept",
        extra={"call_id": "k3"},
    )
    (ids_a, accept, excluded), (ids_b, answered, _) = hub.sent
    assert accept["type"] == "call_accept" and excluded == 2
    assert answered["type"] == "call_answered" and ids_b == [2]
    assert answered["call_id"] == "k3"


def test_accept_pushes_the_answerers_own_browsers_to_stop(monkeypatch, tmp_path):
    """A tab that rang from a push (signed out, socket down) never hears the socket's call_answered."""
    _call_env(monkeypatch, tmp_path)
    pushed = []
    monkeypatch.setattr(call_notify, "push_now", lambda user, payload, ttl=None: pushed.append((user, payload)))
    call_notify._record_call("k7", "c1", "LSVK")
    call_notify.dispatch_call_signal(
        username="test", conversation_id="c1", actor_id=2, signal_type="call_accept", extra={"call_id": "k7"}
    )
    assert [user for user, _ in pushed] == ["test"]
    payload = pushed[0][1]
    assert payload["kind"] == "call_answered" and payload["call_id"] == "k7" and payload["conversation_id"] == "c1"
    # Not call_end (the answering page would hang up), and no "aird-call" tag (an older worker would ring).
    assert payload["type"] != "call_end"
    assert not payload["tag"].startswith("aird-call")


def test_decline_stops_the_decliners_other_devices_too(monkeypatch, tmp_path):
    _call_env(monkeypatch, tmp_path)
    stopped = []
    monkeypatch.setattr(call_notify, "_stop_remote_rings", lambda *a, **k: stopped.append((a, k)))
    call_notify.dispatch_call_signal(
        username="bob", conversation_id="c1", actor_id=2, signal_type="call_decline", extra={"call_id": "k9"}
    )
    assert stopped == [(("bob", "c1", "k9"), {"include_self": True})]


def test_stop_remote_rings_skips_the_actor_unless_asked(monkeypatch):
    pushed = []
    monkeypatch.setattr(call_notify, "drop_pending_calls", lambda *a, **k: None)
    monkeypatch.setattr(
        call_notify.chat_db, "members_of", lambda username, conv: [{"username": "alice"}, {"username": "bob"}]
    )
    monkeypatch.setattr(call_notify, "push_now", lambda user, payload, ttl=None: pushed.append(user))
    call_notify._stop_remote_rings("bob", "c1", "k9")
    assert pushed == ["alice"]
    pushed.clear()
    call_notify._stop_remote_rings("bob", "c1", "k9", include_self=True)
    assert pushed == ["alice", "bob"]


def test_ended_call_is_not_missed(monkeypatch, tmp_path):
    hub = _call_env(monkeypatch, tmp_path)
    call_notify._record_call("k4", "c1", "alice")
    call_notify.dispatch_call_signal(
        username="alice", conversation_id="c1", actor_id=1, signal_type="call_end", extra={"call_id": "k4"}
    )
    hub.sent.clear()
    call_notify._expire_ring("alice", "c1", "k4")
    assert hub.sent == []


def _group_call_env(monkeypatch, tmp_path):
    hub = _call_env(monkeypatch, tmp_path)
    monkeypatch.setattr(call_notify.chat_db, "get_conversation", lambda username, conv: {"kind": "group"})
    monkeypatch.setattr(call_notify, "_member_ids", lambda username, conv: [1, 2, 3])
    return hub


@pytest.mark.parametrize("username, actor_id", [("alice", 1), ("bob", 2)])
def test_answered_group_call_leave_reaches_only_the_leaver(monkeypatch, tmp_path, username, actor_id):
    hub = _group_call_env(monkeypatch, tmp_path)
    pushed = []
    dropped = []
    stopped = []
    cleared = []
    monkeypatch.setattr(call_notify, "push_now", lambda user, payload, ttl=None: pushed.append((user, payload)))
    monkeypatch.setattr(call_notify, "drop_pending_calls", lambda *args: dropped.append(args))
    monkeypatch.setattr(call_notify, "_stop_remote_rings", lambda *args: stopped.append(args))
    monkeypatch.setattr(call_notify, "clear_call_rings", lambda *args: cleared.append(args))
    members = [
        {"username": "alice", "user_id": 1},
        {"username": "bob", "user_id": 2},
        {"username": "cleo", "user_id": 3},
    ]
    monkeypatch.setattr(call_notify.chat_db, "members_of", lambda username, conv: members)
    call_notify._record_call("group1", "c1", "alice")
    call_notify._settle_call("c1", "group1", "answered")
    # An invite-more can ring another device while a group call is live.
    call_notify.save_call_rings("cleo", "c1", "video", "group1")
    assert call_notify.peek_call_ring(username) is not None
    call_notify.dispatch_call_signal(
        username=username, conversation_id="c1", actor_id=actor_id,
        signal_type="call_end", extra={"call_id": "group1"},
    )
    assert hub.sent == [([actor_id], {
        "type": "call_end", "conversation_id": "c1", "from": username, "call_id": "group1",
    }, None)]
    assert call_notify.call_status("group1") == "answered"
    assert call_notify.peek_call_ring(username) is None
    assert call_notify.peek_call_ring("bob" if username == "alice" else "alice") is not None
    assert dropped == [("c1", "group1", username)]
    assert [(user, payload["type"], payload["call_id"]) for user, payload in pushed] == [(username, "call_end", "group1")]
    assert stopped == []
    assert cleared == []


@pytest.mark.parametrize("extra", [{"call_id": "group2"}, None])
def test_group_caller_can_cancel_unanswered_invite(monkeypatch, tmp_path, extra):
    hub = _group_call_env(monkeypatch, tmp_path)
    stopped = []
    monkeypatch.setattr(call_notify, "_stop_remote_rings", lambda *args: stopped.append(args))
    call_notify._record_call("group2", "c1", "alice")
    call_notify.dispatch_call_signal(
        username="alice", conversation_id="c1", actor_id=1, signal_type="call_end", extra=extra,
    )
    assert hub.sent == [([1, 2, 3], {
        "type": "call_end", "conversation_id": "c1", "from": "alice", "call_id": "group2",
    }, None)]
    assert call_notify.call_status("group2") == "ended"
    assert stopped == [("alice", "c1", "group2")]


def test_group_cancel_loses_to_concurrent_accept(monkeypatch, tmp_path):
    hub = _group_call_env(monkeypatch, tmp_path)
    call_notify._record_call("race", "c1", "alice")
    read_ringing = call_notify._ringing_row

    def read_then_accept(conn, call_id):
        ringing = read_ringing(conn, call_id)
        # The accept from a different worker wins between read and update.
        call_notify._settle_call("c1", "race", "answered")
        return ringing

    monkeypatch.setattr(call_notify, "_ringing_row", read_then_accept)
    call_notify.dispatch_call_signal(
        username="alice", conversation_id="c1", actor_id=1,
        signal_type="call_end", extra={"call_id": "race"},
    )
    assert hub.sent[0][0] == [1]
    assert call_notify.call_status("race") == "answered"


def test_legacy_group_end_does_not_cancel_ambiguous_invites(monkeypatch, tmp_path):
    hub = _group_call_env(monkeypatch, tmp_path)
    call_notify._record_call("one", "c1", "alice")
    call_notify._record_call("two", "c1", "alice")
    call_notify.dispatch_call_signal(
        username="alice", conversation_id="c1", actor_id=1, signal_type="call_end",
    )
    assert hub.sent[0][0] == [1]
    assert call_notify.call_status("one") == "ringing"
    assert call_notify.call_status("two") == "ringing"


def test_group_callee_ending_before_answer_does_not_cancel_invite(monkeypatch, tmp_path):
    hub = _group_call_env(monkeypatch, tmp_path)
    call_notify._record_call("group3", "c1", "alice")
    call_notify.dispatch_call_signal(
        username="bob", conversation_id="c1", actor_id=2,
        signal_type="call_end", extra={"call_id": "group3"},
    )
    assert hub.sent[0][0] == [2]
    assert call_notify.call_status("group3") == "ringing"


def test_group_leave_without_call_id_does_not_end_answered_call(monkeypatch, tmp_path):
    hub = _group_call_env(monkeypatch, tmp_path)
    call_notify._record_call("group4", "c1", "alice")
    call_notify._settle_call("c1", "group4", "answered")
    call_notify.dispatch_call_signal(
        username="alice", conversation_id="c1", actor_id=1, signal_type="call_end",
    )
    assert hub.sent[0][0] == [1]
    assert call_notify.call_status("group4") == "answered"


def test_legacy_group_leave_keeps_other_conversations_ring(monkeypatch, tmp_path):
    _group_call_env(monkeypatch, tmp_path)
    monkeypatch.setattr(call_notify.chat_db, "members_of", lambda username, conv: [
        {"username": "alice", "user_id": 1},
        {"username": "bob", "user_id": 2},
    ])
    call_notify._record_call("group5", "c1", "alice")
    call_notify._settle_call("c1", "group5", "answered")
    call_notify.save_call_rings("bob", "different", "audio", "other")
    call_notify.dispatch_call_signal(
        username="alice", conversation_id="c1", actor_id=1, signal_type="call_end",
    )
    assert call_notify.peek_call_ring("alice")["call_id"] == "other"


def test_direct_call_end_still_reaches_both_people(monkeypatch, tmp_path):
    hub = _call_env(monkeypatch, tmp_path)
    stopped = []
    monkeypatch.setattr(call_notify, "_stop_remote_rings", lambda *args: stopped.append(args))
    call_notify._record_call("direct1", "c1", "alice")
    call_notify._settle_call("c1", "direct1", "answered")
    call_notify.dispatch_call_signal(
        username="bob", conversation_id="c1", actor_id=2,
        signal_type="call_end", extra={"call_id": "direct1"},
    )
    assert hub.sent == [([1, 2], {
        "type": "call_end", "conversation_id": "c1", "from": "bob", "call_id": "direct1",
    }, None)]
    assert stopped == [("bob", "c1", "direct1")]


def test_peek_missed_for_callee_not_caller(monkeypatch, tmp_path):
    _call_env(monkeypatch, tmp_path)
    call_notify._record_call("k5", "c1", "alice")
    call_notify._settle_call("c1", "k5", "missed")
    monkeypatch.setattr(
        call_notify.chat_db,
        "members_of",
        lambda caller, conv: [{"username": "alice"}, {"username": "bob"}],
    )
    missed = call_notify.peek_missed("bob")
    assert missed["call_id"] == "k5"
    assert missed["type"] == "call_missed"
    assert call_notify.peek_missed("alice") is None


def test_missed_call_is_written_into_the_chat(monkeypatch, tmp_path):
    hub = _call_env(monkeypatch, tmp_path)
    notes = []
    monkeypatch.setattr(
        call_notify.chat_db,
        "members_of",
        lambda caller, conv: [
            {"username": "alice", "user_id": 1},
            {"username": "bob", "user_id": 2},
        ],
    )

    def remember(**kwargs):
        notes.append(kwargs)
        return {"id": "m1", "conversation_id": kwargs["conversation_id"], "msg_type": "missed", "body": kwargs["body"]}

    monkeypatch.setattr(call_notify.chat_db, "insert_private_message", remember)
    call_notify._record_call("k9", "c1", "alice", "video")
    call_notify._expire_ring("alice", "c1", "k9")
    assert [note["owner"] for note in notes] == ["bob"]
    assert notes[0]["mode"] == "video"
    assert notes[0]["body"] == "Missed video call"
    assert any(payload.get("type") == "chat_message" for _, payload, _ in hub.sent)


def test_answered_call_can_be_reminted(monkeypatch, tmp_path):
    _call_env(monkeypatch, tmp_path)
    call_notify._record_call("k7", "c1", "alice")
    call_notify._settle_call("c1", "k7", "answered")
    assert call_notify.call_status("k7") == "answered"
    assert call_notify.call_status("k7") not in ("ended", "missed")


def test_call_status_tracks_lifecycle(monkeypatch, tmp_path):
    _call_env(monkeypatch, tmp_path)
    call_notify._record_call("k6", "c1", "alice")
    assert call_notify.call_status("k6") == "ringing"
    call_notify._settle_call("c1", "k6", "ended")
    assert call_notify.call_status("k6") == "ended"
    assert call_notify.call_status("missing") == ""
