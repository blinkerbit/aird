"""GET /api/meet/by-slug/<slug>: a /meet/<slug> link's room, answered like /api/meet/<id>."""

from __future__ import annotations

import sqlite3
from unittest.mock import MagicMock, patch

import pytest
import tornado.web

from aird.plugins.collab import meet_db
from aird.plugins.collab.schema import ensure_collab_schema
from aird.plugins.meet import handlers as meet_handlers
from aird.plugins.meet import register_meet
from tests.handler_helpers import authenticate, patch_db_conn, prepare_handler


@pytest.fixture
def rooms(tmp_path):
    path = tmp_path / "collab.db"

    def connect():
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        return conn

    conn = connect()
    ensure_collab_schema(conn)
    private = meet_db.create_meet(conn, organizer="ana", title="Stand-up", visibility="private")
    conn.commit()
    conn.close()
    with (
        patch.object(meet_handlers, "collab_conn", connect),
        patch.object(meet_handlers, "is_meet_enabled", return_value=True),
        patch.object(meet_handlers, "user_may_use_plugin", return_value=True),
        patch.object(meet_handlers, "attach_meet_chat", return_value="conv-1"),
        patch("aird.db.user_tag_collab.augment_detail_tag_ids", side_effect=lambda _db, detail, **_kw: detail),
        patch_db_conn(MagicMock(), modules=["aird.plugins.meet.handlers"]),
    ):
        yield private


def ask(handler_cls, username: str, arg: str):
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret"}
    handler = prepare_handler(handler_cls(app, MagicMock()))
    authenticate(handler, role="user", username=username)
    handler.get(arg)
    return handler


def test_a_slug_answers_what_the_id_does(rooms):
    by_id = ask(meet_handlers.MeetDetailHandler, "ana", rooms["id"])
    by_slug = ask(meet_handlers.MeetSlugDetailHandler, "ana", rooms["slug"])
    detail = by_slug.write.call_args.args[0]
    assert detail == by_id.write.call_args.args[0]
    assert detail["id"] == rooms["id"]
    assert detail["conversation_id"] == "conv-1"
    by_slug.set_status.assert_not_called()


def test_unknown_slugs_and_rooms_one_may_not_see_look_the_same(rooms):
    unknown = ask(meet_handlers.MeetSlugDetailHandler, "ana", "no-such-room")
    not_theirs = ask(meet_handlers.MeetSlugDetailHandler, "eve", rooms["slug"])
    for handler in (unknown, not_theirs):
        handler.set_status.assert_called_with(403)
        handler.write.assert_called_with({"error": "Forbidden"})


def test_the_slug_route_comes_before_the_id_routes():
    routes: list = []
    register_meet(routes)
    app = tornado.web.Application(routes)
    for slug, expected in (("stand-up", meet_handlers.MeetSlugDetailHandler), ("token", meet_handlers.MeetSlugDetailHandler)):
        request = MagicMock(path=f"/api/meet/by-slug/{slug}", method="GET", host="aird.test", headers={})
        delegate = app.find_handler(request)
        assert delegate.handler_class is expected, slug
    assert meet_handlers.MeetSlugDetailHandler.SUPPORTED_METHODS == ("GET",)
