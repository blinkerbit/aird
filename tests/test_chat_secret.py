"""Enhanced Secure Chat keeps ciphertext off the mailbox."""

from __future__ import annotations

import base64

import pytest

from aird.plugins.chat.secret import EnhancedSecureHub


_SIG = "A" * 24


def _jwk(seed: int) -> dict:
    raw = bytes([seed]) * 32
    coord = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    return {"kty": "EC", "crv": "P-256", "x": coord, "y": coord}


def _blob() -> dict:
    iv = base64.b64encode(b"123456789012").decode()
    ct = base64.b64encode(b"ciphertext-bytes").decode()
    return {"v": 1, "iv": iv, "ct": ct}


def test_enhanced_secure_room_relays_without_storing_plaintext():
    hub = EnhancedSecureHub()
    room = hub.invite("alice", "bob")
    room = hub.join("alice", room["room_id"], _jwk(1), _SIG)
    assert room["ready"] is False
    with pytest.raises(ValueError):
        hub.relay("alice", room["room_id"], _blob())
    room = hub.join("bob", room["room_id"], _jwk(2), _SIG)
    assert room["ready"] is True
    peer, blob = hub.relay("alice", room["room_id"], _blob())
    assert peer == "bob"
    assert blob["ct"]
    assert hub.peer_for("bob", room["room_id"]) == "alice"
    # Tab-scoped: nothing is replayed to other devices or tabs on connect.
    assert hub.pending_for("bob") == []


def test_enhanced_secure_close_and_drop_remove_the_room():
    hub = EnhancedSecureHub()
    room = hub.invite("alice", "bob")
    hub.join("alice", room["room_id"], _jwk(3), _SIG)
    closed = hub.close("alice", room["room_id"])
    assert closed["peer"] == "bob"
    with pytest.raises(ValueError):
        hub.join("bob", room["room_id"], _jwk(4), _SIG)

    again = hub.invite("alice", "bob")
    hub.join("alice", again["room_id"], _jwk(5), _SIG)
    ended = hub.drop_user("alice")
    assert ended == [(again["room_id"], "bob")]
    assert hub.pending_for("bob") == []


def test_enhanced_secure_rejects_private_key_material():
    hub = EnhancedSecureHub()
    room = hub.invite("alice", "bob")
    epk = _jwk(6)
    epk["d"] = "secret"
    with pytest.raises(ValueError):
        hub.join("alice", room["room_id"], epk, _SIG)


def test_enhanced_secure_invite_reaches_another_process(tmp_path):
    left = EnhancedSecureHub()
    right = EnhancedSecureHub()
    path = str(tmp_path / "enhanced-secure.sqlite3")
    left.use_shared(path)
    right.use_shared(path)
    room = left.invite("alice", "bob")
    left.join("alice", room["room_id"], _jwk(7), _SIG)
    left.enqueue("bob", {
        "type": "enhanced_request",
        "room_id": room["room_id"],
        "from": "alice",
        "epk": _jwk(7),
    })
    assert right.pending_for("bob") == []
    notes = right.take_outbox({"bob"})
    assert notes[0][0] == "bob"
    assert notes[0][1]["type"] == "enhanced_request"
    joined = right.join("bob", room["room_id"], _jwk(8), _SIG)
    assert joined["ready"] is True
    peer, blob = left.relay("alice", room["room_id"], _blob())
    assert peer == "bob"
    assert blob["ct"]
    assert left.pending_for("bob") == []


def test_enhanced_outbox_is_claimed_once(tmp_path):
    import threading

    left = EnhancedSecureHub()
    right = EnhancedSecureHub()
    path = str(tmp_path / "enhanced-secure.sqlite3")
    left.use_shared(path)
    right.use_shared(path)
    left.enqueue("bob", {"type": "enhanced_request", "room_id": "once"})
    barrier = threading.Barrier(2)
    got = []
    lock = threading.Lock()

    def take(hub):
        barrier.wait()
        notes = hub.take_outbox({"bob"})
        with lock:
            got.extend(notes)

    threads = [threading.Thread(target=take, args=(hub,)) for hub in (left, right)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(got) == 1
    assert got[0][1]["room_id"] == "once"
    assert left.take_outbox({"bob"}) == []
    assert right.take_outbox({"bob"}) == []


def test_enhanced_secure_invite_reuses_the_same_pair():
    hub = EnhancedSecureHub()
    first = hub.invite("alice", "bob")
    second = hub.invite("bob", "alice")
    assert first["room_id"] == second["room_id"]
    with pytest.raises(ValueError):
        hub.invite("alice", "alice")


# --- invites a tab missed, stale rooms, the offline limit ------------------


def _hubs(tmp_path):
    shared = EnhancedSecureHub()
    shared.use_shared(str(tmp_path / "enhanced-secure.sqlite3"))
    return [EnhancedSecureHub(), shared]


def test_waiting_invites_are_listed_for_the_invited_person(tmp_path):
    for hub in _hubs(tmp_path):
        room = hub.invite("alice", "bob")
        # No key from alice yet: nothing to accept.
        assert hub.invites_for("bob") == []
        hub.join("alice", room["room_id"], _jwk(1), _SIG)
        invites = hub.invites_for("bob")
        assert [i["room_id"] for i in invites] == [room["room_id"]]
        assert invites[0]["from"] == "alice"
        assert invites[0]["epk"]["x"] == _jwk(1)["x"]
        assert invites[0]["sig"] == _SIG
        # Only for the person invited, and gone once they join.
        assert hub.invites_for("alice") == []
        hub.join("bob", room["room_id"], _jwk(2), _SIG)
        assert hub.invites_for("bob") == []


def test_a_new_invite_replaces_a_room_the_inviters_tab_lost(tmp_path, monkeypatch):
    from aird.plugins.chat import secret as secret_mod

    for hub in _hubs(tmp_path):
        room = hub.invite("alice", "bob")
        hub.join("alice", room["room_id"], _jwk(1), _SIG)
        hub.join("bob", room["room_id"], _jwk(2), _SIG)
        # A room only seconds old is kept (a double tap, a key still landing).
        assert hub.replace_stale("alice", "bob") == []
        monkeypatch.setattr(secret_mod, "_STALE_AFTER_SEC", -1.0)
        assert hub.replace_stale("alice", "bob") == [(room["room_id"], "bob")]
        fresh = hub.invite("alice", "bob")
        assert fresh["room_id"] != room["room_id"]
        assert fresh["ready"] is False
        monkeypatch.setattr(secret_mod, "_STALE_AFTER_SEC", 10.0)


def test_crossed_invites_keep_the_waiting_room(tmp_path, monkeypatch):
    from aird.plugins.chat import secret as secret_mod

    monkeypatch.setattr(secret_mod, "_STALE_AFTER_SEC", -1.0)
    for hub in _hubs(tmp_path):
        room = hub.invite("alice", "bob")
        hub.join("alice", room["room_id"], _jwk(1), _SIG)
        # Bob's tab never saw the invite and invites alice: same room, so it opens.
        assert hub.replace_stale("bob", "alice") == []
        assert hub.invite("bob", "alice")["room_id"] == room["room_id"]


def test_a_chat_survives_half_an_hour_away():
    from aird.plugins.chat.secret import grace_seconds

    assert grace_seconds() == 30 * 60
