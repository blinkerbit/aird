"""Avatars: initials drawn here in neutral colours, the same picture everywhere."""

import sqlite3
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from aird.core import avatar
from aird.db.schema import init_db
from aird.db.users import create_user


@pytest.fixture()
def conn(tmp_path):
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    yield db
    db.close()


def test_initials():
    assert avatar.initials_for("Ada Lovelace") == "AL"
    assert avatar.initials_for("sankeerth") == "S"
    assert avatar.initials_for("prp_test") == "PT"
    assert avatar.initials_for("mary-jane watson") == "MJ"
    assert avatar.initials_for("సాకేత్") == "స"
    assert avatar.initials_for("") == "?"
    assert avatar.initials_for("___") == "?"


def test_svg_is_safe_and_marked():
    svg = avatar.initials_svg('<script>alert(1)</script>', "#0f766e").decode()
    assert "<script" not in svg
    assert 'data-aird="initials"' in svg
    assert 'fill="#0f766e"' in svg
    # Anything that is not a plain colour falls back to the first one.
    assert f'fill="{avatar.AVATAR_COLORS[0]}"' in avatar.initials_svg("A", "red;x").decode()


def test_no_network_and_no_gender(tmp_path, monkeypatch):
    import urllib.request

    monkeypatch.setattr(urllib.request, "urlopen", MagicMock(side_effect=AssertionError("network")))
    path, created = avatar.ensure_generated_avatar(tmp_path, "ada", gender="female")
    assert created and avatar.is_initials_avatar(path)
    again, created = avatar.ensure_generated_avatar(tmp_path, "ada", gender="male")
    assert again == path and created is False
    assert path.read_bytes() == avatar.ensure_generated_avatar(tmp_path / "x", "ada")[0].read_bytes()


def test_old_outside_portrait_is_replaced(tmp_path):
    old = avatar.generated_avatar_path(tmp_path, "ada")
    old.write_text('<svg xmlns="http://www.w3.org/2000/svg"><metadata><dc:title>Lorelei</dc:title></metadata></svg>')
    path, created = avatar.ensure_generated_avatar(tmp_path, "ada")
    assert created and avatar.is_initials_avatar(path)


def test_colour_choice_is_remembered(conn):
    default = avatar.color_index(conn, "ada")
    assert default == avatar.default_color_index("ada")
    choice = (default + 3) % len(avatar.AVATAR_COLORS)
    assert avatar.set_color_index(conn, "ada", choice)
    assert avatar.color_index(conn, "Ada") == choice
    assert avatar.set_color_index(conn, "ada", len(avatar.AVATAR_COLORS)) is False
    assert avatar.color_index(conn, "bob") == avatar.default_color_index("bob")


def test_remove_photo(tmp_path):
    photo = avatar.avatar_path(tmp_path, "ada")
    photo.write_bytes(b"\xff\xd8jpeg")
    assert avatar.remove_photo(tmp_path, "ada") is True
    assert not photo.exists()
    assert avatar.remove_photo(tmp_path, "ada") is False


# --- handlers ------------------------------------------------------------------


def _handler(cls, args=None, username="ada"):
    from tests.handler_helpers import _default_services, authenticate, prepare_handler

    app = MagicMock()
    app.settings = {"cookie_secret": "x", "login_url": "/login", "services": _default_services()}
    request = MagicMock()
    request.headers = {}
    handler = prepare_handler(cls(app, request))
    values = dict(args or {})
    handler.get_argument = MagicMock(side_effect=lambda k, d=None: values.get(k, d))
    authenticate(handler, role="user", username=username)
    return handler


@pytest.fixture()
def root(tmp_path, monkeypatch):
    monkeypatch.setattr("aird.constants.ROOT_DIR", str(tmp_path))
    return tmp_path


def test_avatar_url_replaces_old_portrait_and_tells_authentik(conn, root, monkeypatch):
    from aird.handlers import invite_signup_handlers as h
    from tests.handler_helpers import patch_db_conn

    create_user(conn, "ada", "Complex!1Password", role="user")
    avatar.generated_avatar_path(root, "ada").write_text("<svg><title>Lorelei</title></svg>")
    published = []
    monkeypatch.setattr(h, "_publish_portrait", lambda hd, user, **kw: published.append((user["username"], kw)))
    with patch_db_conn(conn):
        handler = _handler(h.AvatarHandler)
        handler.get("ada")
        assert published == [("ada", {"only_if_empty": False})]
        sent = b"".join(call.args[0] for call in handler.write.call_args_list)
        assert b'data-aird="initials"' in sent
        # Second request: already initials, nothing to publish.
        _handler(h.AvatarHandler).get("ada")
        assert len(published) == 1
        missing = _handler(h.AvatarHandler)
        missing.get("nobody")
        missing.set_status.assert_called_with(404)


def test_style_handler_colour_and_remove_photo(conn, root, monkeypatch):
    from aird.handlers import invite_signup_handlers as h
    from tests.handler_helpers import patch_db_conn

    create_user(conn, "ada", "Complex!1Password", role="user")
    published = []
    monkeypatch.setattr(h, "_publish_portrait", lambda hd, user, **kw: published.append(kw))
    monkeypatch.setattr(h, "_current_portrait", lambda username, root=None: ("/api/avatar/ada?v=1", "image/svg+xml"))
    with patch_db_conn(conn):
        pick = _handler(h.ProfileAvatarStyleHandler, {"action": "color", "color": "4"})
        pick.post()
        assert pick.write.call_args.args[0] == {"ok": True, "url": "/api/avatar/ada?v=1", "photo": False}
        assert avatar.color_index(conn, "ada") == 4
        svg = avatar.generated_avatar_path(root, "ada").read_text()
        assert f'fill="{avatar.AVATAR_COLORS[4]}"' in svg
        assert published == [{"only_if_empty": False}]

        avatar.avatar_path(root, "ada").write_bytes(b"\xff\xd8jpeg")
        drop = _handler(h.ProfileAvatarStyleHandler, {"action": "remove_photo"})
        drop.post()
        assert not avatar.avatar_path(root, "ada").exists()
        assert drop.write.call_args.args[0]["photo"] is False
        assert len(published) == 2

        bad = _handler(h.ProfileAvatarStyleHandler, {"action": "color", "color": "99"})
        bad.post()
        bad.set_status.assert_called_with(400)
