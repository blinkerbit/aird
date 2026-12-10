"""P2P rooms in the database, messages between workers, and the /p2p/signal socket end to end."""

from __future__ import annotations

import json
import os
import secrets
import sqlite3
import time
from unittest import mock

import pytest
import tornado.httpclient
import tornado.testing
import tornado.web
import tornado.websocket

import aird.constants as constants
from aird.next.share import p2p
from tests.next.share.support import prepare_database


@pytest.fixture
def p2p_db(tmp_path, monkeypatch):
    path = str(tmp_path / "aird.sqlite3")
    conn = sqlite3.connect(path)
    p2p.ensure_schema(conn)
    conn.close()
    monkeypatch.setattr(constants, "DB_PATH", path)
    return path


def person(name: str = "ana", *, worker: str | None = None, guest: bool = False) -> p2p.Peer:
    return p2p.Peer(peer_id=secrets.token_urlsafe(8), username=name, is_anonymous=guest, worker=worker or p2p.worker_id())


def peers_in(path: str, room_id: str) -> list[str]:
    conn = sqlite3.connect(path)
    try:
        return [row[0] for row in conn.execute("SELECT username FROM share_p2p_peers WHERE room_id = ? ORDER BY joined_at", (room_id,))]
    finally:
        conn.close()


# ------------------------------------------------------------------------- rooms


def test_create_join_leave(p2p_db):
    ana, bo = person("ana"), person("bo")
    room = p2p.create_room(ana, False, {"name": "a.txt", "size": 12})
    assert len(room.room_id) >= 40 and room.peer_count == 1
    found = p2p.find_room(room.room_id)
    assert found is not None and found.file_info == {"name": "a.txt", "size": 12} and not found.allow_anonymous
    assert p2p.room_file_size(room.room_id) == 12

    joined, others = p2p.join_room(bo, room.room_id)
    assert joined.peer_count == 2 and [o.username for o in others] == ["ana"]
    assert peers_in(p2p_db, room.room_id) == ["ana", "bo"]

    left = p2p.leave_room(bo.peer_id)
    assert left is not None and left[0] == room.room_id and [o.username for o in left[1]] == ["ana"]
    assert p2p.leave_room(bo.peer_id) is None


def test_guests_join_only_open_rooms(p2p_db):
    closed = p2p.create_room(person("ana"), False, None)
    open_room = p2p.create_room(person("ana"), True, None)
    with pytest.raises(p2p.JoinError) as refused:
        p2p.join_room(person("Guest_1", guest=True), closed.room_id)
    assert refused.value.code == "requires_login"
    assert p2p.room_join_error(closed.room_id) == "requires_login"
    assert p2p.room_join_error(open_room.room_id) is None
    assert p2p.room_join_error("no-such-room") == "not_found"
    room, _ = p2p.join_room(person("Guest_2", guest=True), open_room.room_id)
    assert room.allow_anonymous


def test_room_holds_two(p2p_db):
    room = p2p.create_room(person("ana"), True, None)
    p2p.join_room(person("bo"), room.room_id)
    with pytest.raises(p2p.JoinError, match="full"):
        p2p.join_room(person("cleo"), room.room_id)


def test_empty_room_waits_for_people_then_goes(p2p_db):
    ana = person("ana")
    room = p2p.create_room(ana, False, None)
    p2p.leave_room(ana.peer_id)
    assert p2p.find_room(room.room_id) is not None  # someone whose connection dropped can come back
    p2p.join_room(person("ana"), room.room_id)
    p2p.leave_room(peers_in_ids(p2p_db, room.room_id)[0])
    later = time.time() + p2p.EMPTY_GRACE_S + 5
    with mock.patch.object(p2p.time, "time", return_value=later):
        assert p2p.find_room(room.room_id) is None
        p2p.create_room(person("bo"), False, None)  # creating prunes
    conn = sqlite3.connect(p2p_db)
    assert conn.execute("SELECT COUNT(*) FROM share_p2p_rooms WHERE room_id = ?", (room.room_id,)).fetchone()[0] == 0
    conn.close()


def peers_in_ids(path: str, room_id: str) -> list[str]:
    conn = sqlite3.connect(path)
    try:
        return [row[0] for row in conn.execute("SELECT peer_id FROM share_p2p_peers WHERE room_id = ?", (room_id,))]
    finally:
        conn.close()


def test_rooms_end_after_a_day(p2p_db):
    room = p2p.create_room(person("ana"), False, None)
    with mock.patch.object(p2p.time, "time", return_value=time.time() + p2p.MAX_AGE_S + 1):
        assert p2p.find_room(room.room_id) is None


def test_people_on_a_dead_worker_are_forgotten(p2p_db):
    gone = person("ana", worker="999999999.deadbeef")
    room = p2p.create_room(gone, False, None)
    assert p2p.find_room(room.room_id).peer_count == 1
    p2p.create_room(person("bo"), False, None)  # prunes peers whose worker is gone
    assert p2p.find_room(room.room_id).peer_count == 0


def test_a_restarted_worker_forgets_its_old_rows(p2p_db):
    pid = os.getpid()
    old = person("ana", worker=f"{pid}.00000000")
    room = p2p.create_room(old, False, None)
    p2p.forget_worker(p2p.worker_id())
    assert p2p.find_room(room.room_id).peer_count == 0


def test_big_file_info_is_not_stored(p2p_db):
    room = p2p.create_room(person("ana"), False, {"names": ["x" * 100] * 200})
    assert p2p.find_room(room.room_id).file_info is None


# ----------------------------------------------------------------------- delivery


class _Socket:
    def __init__(self) -> None:
        self.heard_payloads: list[tuple[dict, p2p.Peer | None, str]] = []

    def heard(self, payload, peer, gone):
        self.heard_payloads.append((payload, peer, gone))


def test_messages_for_this_worker_stay_here():
    here = person("bo")
    socket = _Socket()
    with mock.patch.dict(p2p._local, {here.peer_id: socket}), mock.patch.object(p2p, "publish_bus") as bus:
        p2p.deliver(here, {"type": "offer", "sdp": "x"}, peer=person("ana"))
    bus.assert_not_called()
    payload, peer, gone = socket.heard_payloads[0]
    assert payload == {"type": "offer", "sdp": "x"} and peer.username == "ana" and gone == ""


def test_messages_for_another_worker_go_over_the_bus_and_arrive():
    there = person("bo", worker="4242.cafecafe")
    sent: list[dict] = []
    with mock.patch.object(p2p, "publish_bus", side_effect=lambda frame: sent.append(frame) or True):
        p2p.deliver(there, {"type": "answer", "sdp": "y"}, gone="old-peer")
    frame = json.loads(json.dumps(sent[0]))  # it crosses the bus as JSON
    assert frame["op"] == p2p.BUS_OP and frame["to"] == there.peer_id and frame["worker"] == "4242.cafecafe"

    # On that worker: the frame reaches its socket, on the IO loop.
    socket = _Socket()
    calls: list = []

    class Loop:
        def add_callback(self, fn, *args):
            calls.append((fn, args))
            fn(*args)

    with mock.patch.object(p2p, "worker_id", return_value="4242.cafecafe"), mock.patch.object(p2p, "_loop", Loop()), mock.patch.dict(
        p2p._local, {there.peer_id: socket}
    ):
        p2p.on_bus_frame(frame)
        p2p.on_bus_frame({**frame, "worker": "other.worker"})  # not for this worker
        p2p.on_bus_frame({"op": "next_live", "payload": {}})
    assert len(calls) == 1
    assert socket.heard_payloads == [({"type": "answer", "sdp": "y"}, None, "old-peer")]


# ------------------------------------------------------------------------- socket


class _TestSignal(p2p.P2PSignalHandler):
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name} if name else None

    def check_origin(self, origin):
        return True


class SignalSocketTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        import tempfile

        self.tmp = tempfile.mkdtemp(prefix="aird-p2p-")
        path = os.path.join(self.tmp, "aird.sqlite3")
        prepare_database(path)
        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch("aird.utils.util.is_feature_enabled", lambda name, default=False: self.p2p_on if name == p2p.FLAG else default),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.p2p_on = True
        super().setUp()

    def tearDown(self):
        super().tearDown()
        import shutil

        shutil.rmtree(self.tmp, True)

    def get_app(self):
        return tornado.web.Application([(r"/p2p/signal", _TestSignal)])

    async def connect(self, user: str | None = None, room: str | None = None):
        url = f"ws://127.0.0.1:{self.get_http_port()}/p2p/signal" + (f"?room={room}" if room else "")
        headers = {"X-Test-User": user} if user else {}
        ws = await tornado.websocket.websocket_connect(tornado.httpclient.HTTPRequest(url, headers=headers))
        return ws

    async def read(self, ws, kind: str | None = None):
        while True:
            raw = await ws.read_message()
            if raw is None:
                return None
            data = json.loads(raw)
            if kind is None or data.get("type") == kind:
                return data

    @tornado.testing.gen_test(timeout=15)
    async def test_send_and_receive_signals(self):
        ana = await self.connect("ana")
        hello = await self.read(ana)
        assert hello["type"] == "connected" and hello["username"] == "ana" and not hello["is_anonymous"]
        ana.write_message(json.dumps({"type": "create_room", "allow_anonymous": True, "file_info": {"name": "a.txt", "size": 3}}))
        created = await self.read(ana, "room_created")
        room_id = created["room_id"]
        assert created["allow_anonymous"] is True

        guest = await self.connect(room=room_id)
        hello = await self.read(guest)
        assert hello["is_anonymous"] and hello["pending_room"] == room_id and hello["username"].startswith("Guest_")
        guest.write_message(json.dumps({"type": "join_room", "room_id": room_id}))
        joined = await self.read(guest, "room_joined")
        assert joined["peer_count"] == 2 and joined["file_info"] == {"name": "a.txt", "size": 3}
        arrived = await self.read(ana, "peer_joined")
        assert arrived["peer_id"] == hello["peer_id"] and arrived["is_anonymous"]

        ana.write_message(json.dumps({"type": "offer", "sdp": {"type": "offer", "sdp": "v=0"}}))
        offer = await self.read(guest, "offer")
        assert offer["sdp"]["sdp"] == "v=0" and offer["from_peer"]
        guest.write_message(json.dumps({"type": "answer", "sdp": {"type": "answer", "sdp": "v=0"}}))
        assert (await self.read(ana, "answer"))["from_peer"] == hello["peer_id"]
        guest.write_message(json.dumps({"type": "ice_candidate", "candidate": {"candidate": "c"}}))
        assert (await self.read(ana, "ice_candidate"))["candidate"] == {"candidate": "c"}
        ana.write_message(json.dumps({"type": "file_info", "file_info": {"name": "b.txt", "size": 4}}))
        assert (await self.read(guest, "file_info_updated"))["file_info"] == {"name": "b.txt", "size": 4}

        guest.close()
        left = await self.read(ana, "peer_left")
        assert left["peer_id"] == hello["peer_id"]
        ana.close()

    @tornado.testing.gen_test(timeout=15)
    async def test_guests_are_turned_away_from_closed_and_unknown_rooms(self):
        ana = await self.connect("ana")
        await self.read(ana)
        ana.write_message(json.dumps({"type": "create_room", "allow_anonymous": False}))
        room_id = (await self.read(ana, "room_created"))["room_id"]

        guest = await self.connect(room=room_id)
        refused = await self.read(guest)
        assert refused["type"] == "error" and refused["code"] == "requires_login"
        assert await guest.read_message() is None and guest.close_code == 1008

        lost = await self.connect(room="nope")
        refused = await self.read(lost)
        assert refused["code"] == "room_not_found"

        # Signed in, joining by id works.
        bo = await self.connect("bo")
        await self.read(bo)
        bo.write_message(json.dumps({"type": "join_room", "room_id": room_id}))
        assert (await self.read(bo, "room_joined"))["peer_count"] == 2
        ana.close()
        bo.close()

    @tornado.testing.gen_test(timeout=15)
    async def test_off_switch_and_oversize_messages(self):
        ana = await self.connect("ana")
        await self.read(ana)
        ana.write_message("x" * (constants.WS_JSON_MESSAGE_MAX_BYTES + 1))
        assert (await self.read(ana))["message"] == "Message too large"
        ana.write_message("not json")
        assert (await self.read(ana))["message"] == "Invalid JSON"
        ana.close()

        self.p2p_on = False
        off = await self.connect("ana")
        refused = await self.read(off)
        assert refused["type"] == "error" and "disabled" in refused["message"]
