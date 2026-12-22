"""A changed photo or initials reaches the people who chat with that person (chat_avatar)."""

from __future__ import annotations

import sqlite3
from unittest.mock import MagicMock, patch

import pytest

from aird.core import avatar
from aird.db.schema import init_db
from aird.db.users import create_user
from aird.handlers import invite_signup_handlers as h
from tests.handler_helpers import _default_services, authenticate, patch_db_conn, prepare_handler


@pytest.fixture
def world(tmp_path, monkeypatch):
    """Ada, who shares chats with people 7 and 8. Yields the frames sent as (user ids, frame)."""
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    create_user(db, "ada", "Complex!1Password", role="user")
    monkeypatch.setattr("aird.constants.ROOT_DIR", str(tmp_path))
    monkeypatch.setattr(h, "_publish_portrait", lambda *_a, **_k: None)
    monkeypatch.setattr(h, "_current_portrait", lambda *_a, **_k: ("/api/avatar/ada?v=1", "image/svg+xml"))
    sent: list[tuple[list[int], dict]] = []
    hub = MagicMock()
    hub.broadcast_user_ids.side_effect = lambda ids, frame, **_k: sent.append((list(ids), frame))
    with (
        patch("aird.plugins.chat.notify.get_chat_hub", return_value=hub),
        patch("aird.plugins.chat.is_chat_enabled", return_value=True),
        patch("aird.plugins.chat.db.peer_user_ids_for_presence", return_value=[8, 7]),
        patch_db_conn(db),
    ):
        yield {"root": tmp_path, "db": db, "sent": sent, "me": db.execute("SELECT id FROM users").fetchone()[0]}
    db.close()


def post(cls, args=None, files=None):
    app = MagicMock()
    app.settings = {"cookie_secret": "x", "login_url": "/login", "services": _default_services()}
    request = MagicMock()
    request.headers = {}
    request.files = files or {}
    handler = prepare_handler(cls(app, request))
    values = dict(args or {})
    handler.get_argument = MagicMock(side_effect=lambda key, default=None: values.get(key, default))
    authenticate(handler, role="user", username="ada")
    handler.post()
    return handler.write.call_args.args[0]


def tag(path) -> str:
    return avatar.file_etag(path).strip('"')


def upload(world, monkeypatch, problem=None):
    def save(root, username, _body, crop=None):
        if problem is None:
            avatar.avatar_path(root, username).write_bytes(b"\xff\xd8jpeg")
        return problem

    monkeypatch.setattr(h, "process_and_save", save)
    return post(h.ProfileAvatarHandler, files={"avatar": [MagicMock(body=b"picture")]})


def test_a_new_photo_is_announced_to_chats_and_own_devices(world, monkeypatch):
    assert upload(world, monkeypatch)["ok"] is True
    photo = tag(avatar.avatar_path(world["root"], "ada"))
    assert world["sent"] == [(sorted({7, 8, world["me"]}), {"type": "chat_avatar", "username": "ada", "v": photo})]


def test_a_refused_photo_is_not(world, monkeypatch):
    assert upload(world, monkeypatch, problem="Not a picture") == {"error": "Not a picture"}
    assert world["sent"] == []


def test_initials_are_announced_only_while_they_are_what_people_see(world):
    post(h.ProfileAvatarStyleHandler, {"action": "color", "color": "4"})
    initials = avatar.generated_avatar_path(world["root"], "ada")
    assert [frame["v"] for _ids, frame in world["sent"]] == [tag(initials)]
    # With a photo, a new colour changes nothing anybody sees.
    avatar.avatar_path(world["root"], "ada").write_bytes(b"\xff\xd8jpeg")
    post(h.ProfileAvatarStyleHandler, {"action": "color", "color": "5"})
    assert len(world["sent"]) == 1
    post(h.ProfileAvatarStyleHandler, {"action": "remove_photo"})
    assert world["sent"][-1][1] == {"type": "chat_avatar", "username": "ada", "v": tag(initials)}


def test_a_failing_announcement_keeps_the_photo(world, monkeypatch):
    with patch("aird.plugins.chat.db.peer_user_ids_for_presence", side_effect=sqlite3.OperationalError("locked")):
        assert upload(world, monkeypatch)["ok"] is True
    assert avatar.avatar_path(world["root"], "ada").is_file()


def test_nothing_is_sent_without_chat(world, monkeypatch):
    with patch("aird.plugins.chat.is_chat_enabled", return_value=False):
        assert upload(world, monkeypatch)["ok"] is True
    assert world["sent"] == []
