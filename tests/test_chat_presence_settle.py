"""Online status stays right across workers: late, lost and stale news."""

import os
from unittest.mock import MagicMock

import pytest

from aird.plugins.chat import service as service_mod
from aird.plugins.chat import ws as ws_mod
from aird.plugins.chat.service import ChatHub


class FakeLoop:
    def __init__(self):
        self.timers = []

    def call_later(self, delay, fn):
        timer = {"delay": delay, "fn": fn, "live": True}
        self.timers.append(timer)
        return timer

    def remove_timeout(self, timer):
        timer["live"] = False

    def run(self):
        due, self.timers = self.timers, []
        for timer in due:
            if timer["live"]:
                timer["fn"]()


def _report(worker, seq, online=(), visible=None):
    frame = {
        "op": "presence",
        "worker": worker,
        "seq": seq,
        "online": [{"id": uid, "username": f"u{uid}"} for uid in online],
    }
    frame["visible"] = list(online if visible is None else visible)
    return frame


# --- what other workers said -------------------------------------------------


def test_a_worker_that_goes_quiet_is_forgotten(monkeypatch):
    hub = ChatHub()
    now = [1000.0]
    monkeypatch.setattr(service_mod.time, "monotonic", lambda: now[0])
    hub.handle_bus_frame(_report(-1, 1, online=[3]))
    assert 3 in hub.online_user_ids()
    now[0] += service_mod.REMOTE_PRESENCE_TTL_S - 1
    assert hub.is_visible(3)
    now[0] += 2
    assert not hub.is_visible(3)
    assert not hub.is_online(3)
    assert 3 not in hub.online_user_ids()
    assert hub.username_for(3) is None


def test_a_late_older_report_does_not_undo_a_newer_one():
    hub = ChatHub()
    hub.handle_bus_frame(_report(-1, 5, online=[]))
    hub.handle_bus_frame(_report(-1, 4, online=[3]))
    assert not hub.is_online(3)
    hub.handle_bus_frame(_report(-1, 6, online=[3]))
    assert hub.is_online(3)


def test_reports_are_numbered_in_order(monkeypatch):
    hub = ChatHub()
    sent = []
    monkeypatch.setattr(hub, "_bus", sent.append)
    hub.publish_presence()
    hub.publish_presence()
    assert sent[0]["seq"] < sent[1]["seq"]


def test_a_worker_that_rejoins_asks_the_others(monkeypatch):
    hub = ChatHub()
    sent = []
    monkeypatch.setattr(hub, "_bus", sent.append)
    hub.on_bus_connect()
    assert [frame["op"] for frame in sent] == ["presence", "presence_sync"]

    other = ChatHub()
    answered = []
    monkeypatch.setattr(other, "_bus", answered.append)
    other.handle_bus_frame({"op": "presence_sync", "worker": -1})
    assert [frame["op"] for frame in answered] == ["presence"]
    other.handle_bus_frame({"op": "presence_sync", "worker": os.getpid()})
    assert len(answered) == 1


# --- telling people ------------------------------------------------------------


@pytest.fixture
def chat(monkeypatch):
    hub = ChatHub()
    loop = FakeLoop()
    said = []
    monkeypatch.setattr(ws_mod, "get_chat_hub", lambda: hub)
    monkeypatch.setattr(ws_mod.tornado.ioloop.IOLoop, "current", staticmethod(lambda *a, **k: loop))
    monkeypatch.setattr(
        ws_mod, "dispatch_presence", lambda username, uid, online: said.append((username, online))
    )
    return hub, loop, said


def _socket(hub, uid=1, name="alice"):
    handler = ws_mod.ChatWebSocketHandler(MagicMock(), MagicMock())
    handler._user_id = uid
    handler._username = name
    handler._available = True
    handler.ws_connection = MagicMock()
    handler._arm_enhanced_secure_grace = lambda *args: None
    hub.add(uid, handler, name)
    return handler


def test_offline_waits_for_the_other_workers(chat):
    hub, loop, said = chat
    sock = _socket(hub)
    sock.on_close()
    assert said == []
    assert loop.timers[0]["delay"] == ws_mod._OFFLINE_SETTLE_SEC
    loop.run()
    assert said == [("alice", False)]


def test_a_reload_that_lands_on_another_worker_is_not_offline(chat):
    hub, loop, said = chat
    sock = _socket(hub)
    sock.on_close()
    hub.handle_bus_frame(_report(-1, 1, online=[1]))
    loop.run()
    assert said == []


def test_two_sockets_closing_on_two_workers_still_say_offline(chat):
    hub, loop, said = chat
    hub.handle_bus_frame(_report(-1, 1, online=[1]))
    sock = _socket(hub)
    sock.on_close()
    hub.handle_bus_frame(_report(-1, 2, online=[]))
    loop.run()
    assert said == [("alice", False)]


def test_a_background_page_goes_away_after_a_minute(chat):
    hub, loop, said = chat
    sock = _socket(hub)
    sock._handle_available({"online": False})
    assert hub.is_visible(1)
    assert loop.timers[0]["delay"] == ws_mod._AWAY_AFTER_SEC
    loop.run()
    assert not hub.is_visible(1)
    assert hub.is_online(1)
    assert said == [("alice", False)]
    sock._handle_available({"online": True})
    assert hub.is_visible(1)
    assert said[-1] == ("alice", True)


def test_coming_back_within_the_minute_changes_nothing(chat):
    hub, loop, said = chat
    sock = _socket(hub)
    sock._handle_available({"online": False})
    sock._handle_available({"online": True})
    loop.run()
    assert said == []
    assert hub.is_visible(1)


def test_a_second_away_report_does_not_push_the_minute_back(chat):
    hub, loop, _said = chat
    sock = _socket(hub)
    sock._handle_available({"online": False})
    sock._handle_available({"online": False})
    assert len(loop.timers) == 1


def test_another_visible_page_keeps_them_online(chat):
    hub, loop, said = chat
    background = _socket(hub)
    _socket(hub)
    background._handle_available({"online": False})
    loop.run()
    assert hub.is_visible(1)
    assert said == []


def test_closing_while_going_away_says_offline_once(chat):
    hub, loop, said = chat
    sock = _socket(hub)
    sock._handle_available({"online": False})
    sock.on_close()
    loop.run()
    assert said == [("alice", False)]


# --- sockets that die without on_close -----------------------------------------


def test_a_socket_that_dies_while_opening_is_not_left_online(chat):
    hub, loop, said = chat
    handler = ws_mod.ChatWebSocketHandler(MagicMock(), MagicMock())
    handler._arm_enhanced_secure_grace = lambda *args: None

    def _open():
        handler._user_id = 1
        handler._username = "alice"
        handler._available = True
        hub.add(1, handler, "alice")
        raise ws_mod.tornado.websocket.WebSocketClosedError()

    handler._open = _open
    handler.open()
    assert not hub.is_online(1)
    loop.run()
    assert said == [("alice", False)]


def test_dead_sockets_are_found_after_a_grace(monkeypatch):
    hub = ChatHub()
    now = [500.0]
    monkeypatch.setattr(service_mod.time, "monotonic", lambda: now[0])
    alive = type("Sock", (), {})()
    alive.ws_connection = MagicMock()
    alive.ws_connection.is_closing.return_value = False
    dead = type("Sock", (), {})()
    dead.ws_connection = None
    fake = type("Sock", (), {})()
    hub.add(1, alive, "alice")
    hub.add(2, dead, "bob")
    hub.add(3, fake, "carol")
    assert hub.dead_sockets() == []
    now[0] += 11
    assert hub.dead_sockets() == [dead]
