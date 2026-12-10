"""A file comment's edit, delete and promote need access to its owner's file.

Without a share, resolve_access() gives every signed-in person their own
folder at the path, so the comment's owner has to match; otherwise any GitLab
user who knows a comment id could re-mark, delete or promote someone else's
comment (and promoting copies its text into their own GitLab).
"""

from __future__ import annotations

import json
import sqlite3
from unittest.mock import MagicMock, patch

import pytest

from aird.db import init_db
from aird.db.users import create_user
from aird.plugins.gitlab import db as gitlab_db
from aird.plugins.gitlab.handlers import GitlabCommentItemHandler, GitlabPromoteHandler, _comment_access
from tests.handler_helpers import authenticate, prepare_handler


@pytest.fixture
def env(tmp_path):
    conn = sqlite3.connect(":memory:")
    init_db(conn)
    for name in ("alice", "bob"):
        create_user(conn, name, "secret", role="user")
    comment = gitlab_db.insert_comment(
        conn, owner_username="alice", file_rel_path="src/app.py", author_username="alice", body="looks off"
    )
    with (
        patch("aird.constants.ROOT_DIR", str(tmp_path)),
        patch("aird.constants.MULTI_USER", True),
        patch("aird.plugins.gitlab.handlers.is_gitlab_enabled", return_value=True),
        patch("aird.plugins.access.user_may_use_plugin", return_value=True),
    ):
        yield conn, comment
    conn.close()


def _handler(cls, conn, who: str, body: dict | None = None, share_id: str = ""):
    app = MagicMock()
    app.settings = {"cookie_secret": "test", "db_conn": conn}
    request = MagicMock()
    request.body = json.dumps(body or {}).encode()
    request.headers = {}
    handler = prepare_handler(cls(app, request))
    authenticate(handler, role="user", username=who)
    handler.check_xsrf_cookie = MagicMock()
    handler.get_argument = MagicMock(side_effect=lambda name, default=None: share_id if name == "share_id" else default)
    handler.get_cookie = MagicMock(return_value=None)
    return handler


def _status(handler) -> int:
    return handler.set_status.call_args[0][0] if handler.set_status.called else 200


def test_only_the_owner_reaches_a_comment_without_a_share(env):
    conn, comment = env
    assert _comment_access(_handler(GitlabCommentItemHandler, conn, "bob"), comment) is None
    mine = _comment_access(_handler(GitlabCommentItemHandler, conn, "alice"), comment)
    assert mine is not None and mine.is_self and mine.owner_username == "alice"


def test_someone_else_cannot_delete_a_comment(env):
    conn, comment = env
    handler = _handler(GitlabCommentItemHandler, conn, "bob")
    with patch("aird.plugins.gitlab.handlers.get_comment_hub") as hub:
        handler.delete(comment["id"])
    assert _status(handler) == 403
    assert gitlab_db.get_comment(conn, comment["id"]) is not None
    hub.return_value.publish.assert_not_called()
    owner = _handler(GitlabCommentItemHandler, conn, "alice")
    with patch("aird.plugins.gitlab.handlers.get_comment_hub"):
        owner.delete(comment["id"])
    assert _status(owner) == 200
    assert gitlab_db.get_comment(conn, comment["id"]) is None


def test_someone_else_cannot_mark_a_comment_promoted(env):
    conn, comment = env
    handler = _handler(GitlabCommentItemHandler, conn, "bob", {"gitlab_issue_iid": 7, "gitlab_note_id": 99})
    with patch("aird.plugins.gitlab.handlers.get_comment_hub"):
        handler.patch(comment["id"])
    assert _status(handler) == 403
    assert not gitlab_db.get_comment(conn, comment["id"]).get("gitlab_note_id")


def test_someone_else_cannot_promote_a_comment(env):
    conn, comment = env
    handler = _handler(GitlabPromoteHandler, conn, "bob", {"gitlab_issue_iid": 7})
    with patch("aird.plugins.gitlab.handlers.create_issue_note") as create_note:
        handler.post(comment["id"])
    assert _status(handler) == 403
    create_note.assert_not_called()


def test_a_share_of_the_owners_file_still_counts(env):
    conn, comment = env
    from aird.db.shares import insert_share

    insert_share(
        conn, "sid1", "2020-01-01T00:00:00Z", ["src"], ["bob"], None, "static",
        None, None, None, modify_users=["bob"], created_by="alice",
    )
    access = _comment_access(_handler(GitlabCommentItemHandler, conn, "bob", share_id="sid1"), comment)
    assert access is not None and access.owner_username == "alice" and not access.is_self
