"""Live updates on /ws/chat sockets: subscribe, deliver, presence, and the ws.py hooks."""

from __future__ import annotations

import json
from unittest import mock
from unittest.mock import MagicMock

import pytest

from aird.next import flags, live
from aird.next.core import socket as next_socket


class FakeSocket:
    def __init__(self, username):
        self._username = username
        self.sent = []
        self.application = MagicMock()
        self.application.settings = {"db_conn": None}

    def write_message(self, raw):
        self.sent.append(json.loads(raw))


class NowLoop:
    def add_callback(self, fn, *args):
        fn(*args)


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    monkeypatch.setattr(next_socket, "_sockets", {})
    monkeypatch.setattr(next_socket, "_loop", NowLoop())
    monkeypatch.setattr(live, "_areas", {})
    monkeypatch.setattr(live, "_transport", None)
    live.register_area(live.TopicArea("mail", authorize=lambda user, scope: scope != "secret"))
    published = []
    monkeypatch.setattr("aird.plugins.chat.hub_bus.publish", published.append)
    return published


def subscribe(sock, topics):
    assert next_socket.on_message(sock, json.dumps({"type": "live_subscribe", "topics": topics})) is True
    return sock.sent[-1]


def test_subscribe_keeps_only_allowed_topics():
    ana = FakeSocket("ana")
    reply = subscribe(ana, ["mail:a1", "mail:secret", "nope:x", "BAD"])
    assert reply == {"type": "live_subscribed", "topics": ["mail:a1"]}
    assert next_socket.subscribed("ana") == {ana: frozenset({"mail:a1"})}
    subscribe(ana, [])
    assert next_socket.subscribed("ana") == {ana: frozenset()}


def test_other_frames_are_left_to_chat():
    ana = FakeSocket("ana")
    assert next_socket.on_message(ana, json.dumps({"type": "chat_send", "body": "say live_ things"})) is False
    assert next_socket.on_message(ana, "not json") is False
    assert next_socket.on_message(ana, b'{"type":"live_subscribe"}') is False


def test_delivery_follows_topics_and_reaches_other_workers(clean):
    ana, ana_old_tab = FakeSocket("ana"), FakeSocket("ana")
    subscribe(ana, ["mail:a1"])
    subscribe(ana_old_tab, ["mail:a2"])
    next_socket.install()
    assert live.publish_state("ana", "mail:a1", {"Email": "s2"}) is True
    assert [m["type"] for m in ana.sent] == ["live_subscribed", "live_state"]
    assert [m["type"] for m in ana_old_tab.sent] == ["live_subscribed"]
    live.notify("ana", kind="mail.new", title="New mail")
    assert ana.sent[-1]["type"] == "notify" and ana_old_tab.sent[-1]["type"] == "notify"
    assert [frame["op"] for frame in clean] == ["next_live", "next_live"]


def test_frames_from_other_workers_are_delivered():
    ana = FakeSocket("ana")
    subscribe(ana, ["mail:a1"])
    next_socket.on_bus_frame({"op": "next_live", "username": "ana", "payload": {"type": "live_state", "topic": "mail:a1"}})
    next_socket.on_bus_frame({"op": "next_live", "username": "ana", "payload": {"type": "live_state", "topic": "mail:zz"}})
    assert [m.get("topic") for m in ana.sent] == [None, "mail:a1"]


def test_presence_goes_to_everyone_else_following(clean):
    ana, bo, cy = FakeSocket("ana"), FakeSocket("bo"), FakeSocket("cy")
    subscribe(ana, ["mail:team"])
    subscribe(bo, ["mail:team"])
    subscribe(cy, ["mail:other"])
    frame = {"type": "live_presence", "topic": "mail:team", "state": "replying", "ref": {"kind": "email", "id": "e1"}}
    next_socket.on_message(ana, json.dumps(frame))
    next_socket.on_message(ana, json.dumps(frame))  # within a second: dropped
    assert [m["type"] for m in bo.sent] == ["live_subscribed", "live_presence"]
    got = bo.sent[-1]
    assert got["user"] == {"username": "ana"} and got["state"] == "replying" and got["ref"] == {"kind": "email", "id": "e1"}
    assert len(ana.sent) == 1 and len(cy.sent) == 1
    assert [f["op"] for f in clean] == ["next_presence"]
    next_socket.on_message(ana, json.dumps({**frame, "topic": "mail:other"}))  # not following it
    assert len(cy.sent) == 1


def test_closing_forgets_the_socket():
    ana = FakeSocket("ana")
    subscribe(ana, ["mail:a1"])
    next_socket.on_close(ana)
    assert next_socket.subscribed("ana") == {}


# ----------------------------------------------------------------- ws.py hooks


def make_ws(username="ana"):
    from aird.plugins.chat.ws import ChatWebSocketHandler

    ws = ChatWebSocketHandler(MagicMock(), MagicMock())
    ws.application = MagicMock()
    ws.application.settings = {"db_conn": None}
    ws.write_message = MagicMock()
    ws.close = MagicMock()
    ws.register_connection = MagicMock(return_value=True)
    return ws


@pytest.mark.parametrize("shell_on", [False, True])
def test_chat_off_socket_stays_only_for_live_updates_when_the_shell_is_on(shell_on):
    ws = make_ws()
    with (
        mock.patch("aird.plugins.chat.ws.is_chat_enabled", return_value=False),
        mock.patch("aird.plugins.chat.ws.authenticate_handler", return_value={"username": "ana"}),
        mock.patch.object(flags, "enabled", lambda name: shell_on and name == flags.NEXT_SHELL),
    ):
        ws.open()
        if not shell_on:
            ws.close.assert_called_once_with(code=1008, reason="Chat disabled")
            return
        ws.close.assert_not_called()
        assert ws._username == "ana" and ws._user_id is None
        ws.on_message(json.dumps({"type": "live_subscribe", "topics": ["mail:a1"]}))
        sent = json.loads(ws.write_message.call_args[0][0])
        assert sent == {"type": "live_subscribed", "topics": ["mail:a1"]}
        ws.on_message(json.dumps({"type": "chat_send", "body": "hi"}))  # ignored, no chat
        assert ws.write_message.call_count == 1
        ws.on_close()
        assert next_socket.subscribed("ana") == {}
