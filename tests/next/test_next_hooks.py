"""Hooks that let a section's package answer for an old handler (aird/next/hooks.py).

Until the section's branch is merged its package isn't there, and the old
behaviour must stay in place: share guest pages, the P2P page and signaling,
and bus frames routed to the package.
"""

import sys
import types
from unittest.mock import MagicMock, patch

import pytest

from aird.next import hooks
from tests.handler_helpers import _default_services, patch_db_conn, prepare_handler

FAKE = "aird.next.zz_hook_test"
MISSING = "aird.next.zz_not_merged.guest"


@pytest.fixture
def fake_module():
    module = types.ModuleType(FAKE)
    sys.modules[FAKE] = module
    yield module
    sys.modules.pop(FAKE, None)


class _Handler:
    def __init__(self):
        self._headers_written = False
        self._write_buffer = []


def test_optional_is_none_until_the_section_package_is_there(fake_module):
    assert hooks.optional(MISSING, "serve_list") is None
    assert hooks.optional(FAKE, "serve_list") is None
    fake_module.serve_list = lambda handler, sid: True
    assert hooks.optional(FAKE, "serve_list") is fake_module.serve_list


def test_optional_tells_a_missing_section_from_a_broken_one():
    section_missing = ModuleNotFoundError("no share", name="aird.next.share")
    with patch("aird.next.hooks.importlib.import_module", side_effect=section_missing):
        assert hooks.optional("aird.next.share.guest", "serve_list") is None
    # The package is there but something it imports isn't: a real error.
    dependency_missing = ModuleNotFoundError("no qrcode", name="qrcode")
    with patch("aird.next.hooks.importlib.import_module", side_effect=dependency_missing):
        with pytest.raises(ModuleNotFoundError):
            hooks.optional("aird.next.share.guest", "serve_list")


def test_served_by_asks_the_hook(fake_module):
    handler = _Handler()
    assert hooks.served_by(MISSING, "serve_list", handler, "sid1") is False
    fake_module.serve_list = MagicMock(return_value=True)
    assert hooks.served_by(FAKE, "serve_list", handler, "sid1") is True
    fake_module.serve_list.assert_called_once_with(handler, "sid1")
    fake_module.serve_list.return_value = False
    assert hooks.served_by(FAKE, "serve_list", handler, "sid1") is False


def test_a_failing_hook_leaves_the_old_page_unless_it_already_wrote(fake_module):
    fake_module.serve_list = MagicMock(side_effect=RuntimeError("bug"))
    handler = _Handler()
    assert hooks.served_by(FAKE, "serve_list", handler, "sid1") is False
    handler._write_buffer = [b"<html>"]
    with pytest.raises(RuntimeError):
        hooks.served_by(FAKE, "serve_list", handler, "sid1")


def test_bus_frames_for_a_package_reach_it(fake_module, monkeypatch):
    from aird.next.core import socket

    monkeypatch.setitem(socket.BUS_ROUTES, "next_zz_test", FAKE)
    monkeypatch.setitem(socket.BUS_ROUTES, "next_zz_missing", MISSING)
    fake_module.on_bus_frame = MagicMock()
    frame = {"op": "next_zz_test", "room": "r1"}
    socket.on_bus_frame(frame)
    fake_module.on_bus_frame.assert_called_once_with(frame)
    # Not merged yet, or failing: logged, nothing raised on the bus thread.
    socket.on_bus_frame({"op": "next_zz_missing"})
    fake_module.on_bus_frame.side_effect = RuntimeError("bug")
    socket.on_bus_frame(frame)
    assert socket.BUS_ROUTES["next_share_p2p"] == "aird.next.share.p2p"


def _share_handler(cls):
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret", "db_conn": MagicMock(), "services": _default_services()}
    return prepare_handler(cls(app, MagicMock()))


@pytest.mark.parametrize(
    ("handler_name", "hook"),
    [("SharedListHandler", "serve_list"), ("TokenVerificationHandler", "serve_verify")],
)
def test_share_guest_pages_let_share_answer_first(handler_name, hook):
    import aird.handlers.share_handlers as share_handlers

    handler = _share_handler(getattr(share_handlers, handler_name))
    lookup = MagicMock(return_value=None)
    with patch_db_conn(MagicMock(), modules=["aird.handlers.share_handlers"]), patch(
        "aird.handlers.share_handlers.served_by", return_value=True
    ) as served, patch("aird.services.share_service.get_share_by_id", lookup):
        handler.get("sid1")
    served.assert_called_once_with("aird.next.share.guest", hook, handler, "sid1")
    lookup.assert_not_called()
    # When Share declines (or isn't merged), the old page looks the share up.
    with patch_db_conn(MagicMock(), modules=["aird.handlers.share_handlers"]), patch(
        "aird.handlers.share_handlers.served_by", return_value=False
    ), patch("aird.services.share_service.get_share_by_id", lookup), patch.object(handler, "write"):
        handler.get("sid1")
    lookup.assert_called_once()


def test_p2p_signaling_is_shares_once_merged():
    import aird.main as main
    from aird.handlers.p2p_handlers import P2PSignalingHandler

    with patch("aird.main._next_optional", return_value=None):  # Share not merged
        assert main.p2p_signal_handler() is P2PSignalingHandler
    newer = type("P2PSignalHandler", (), {})
    with patch("aird.main._next_optional", return_value=newer) as optional:
        assert main.p2p_signal_handler() is newer
    optional.assert_called_once_with("aird.next.share.p2p", "P2PSignalHandler")


def test_p2p_page_finds_rooms_in_shares_table_once_merged():
    from aird.handlers.p2p_handlers import P2PTransferHandler

    handler = P2PTransferHandler.__new__(P2PTransferHandler)
    manager = MagicMock()
    manager.get_room.return_value = "old-room"
    with patch.object(P2PTransferHandler, "room_manager", manager, create=True):
        with patch("aird.handlers.p2p_handlers.optional", return_value=None):  # Share not merged
            assert handler._find_room("r1") == "old-room"
        room = types.SimpleNamespace(allow_anonymous=True, file_info={"size": 5})
        with patch("aird.handlers.p2p_handlers.optional", return_value=lambda room_id: room):
            assert handler._find_room("r1") is room
            assert handler._get_p2p_resource_size("r1") == 5
