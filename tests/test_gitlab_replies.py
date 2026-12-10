"""GitLab replies the new web app can act on.

- No 401 for GitLab trouble: the app reads 401 as "signed out of Aird". A missing
  or refused GitLab token is a 409 with a code.
- GitLab errors during refresh or the board answer with a status, not a 500.
- A request body that is too large answers 413, not an empty 200.
- The comments socket stays open while it is used (pushes, client pings).
"""

from __future__ import annotations

import json
from unittest.mock import MagicMock, patch

import pytest
import tornado.web

from aird.plugins.gitlab import handlers as gl
from aird.plugins.gitlab.client import GitlabError
from aird.plugins.gitlab.hub import CommentHub
from aird.plugins.gitlab.ws import GitlabCommentsWebSocketHandler
from tests.handler_helpers import authenticate, prepare_handler


def _replying():
    handler = MagicMock()
    handler.set_status = MagicMock()
    handler.write = MagicMock()
    return handler


def _reply(handler):
    status = handler.set_status.call_args[0][0] if handler.set_status.called else 200
    body = handler.write.call_args[0][0] if handler.write.called else None
    return status, body


@pytest.mark.parametrize(
    ("upstream", "status", "code"),
    [(401, 409, "gitlab_token_refused"), (403, 403, "gitlab_error"), (404, 404, "gitlab_error"), (503, 502, "gitlab_unavailable")],
)
def test_gitlab_errors_never_answer_401(upstream, status, code):
    handler = _replying()
    gl._gitlab_failed(handler, GitlabError(upstream, "nope"))
    assert _reply(handler)[0] == status and _reply(handler)[1]["code"] == code


def test_a_body_too_large_answers_413():
    handler = _replying()
    handler.parse_json_body = MagicMock(side_effect=tornado.web.HTTPError(413, reason="JSON request body too large"))
    assert gl._json_body(handler) is None
    status, body = _reply(handler)
    assert status == 413 and body["code"] == "too_large"


def test_a_json_body_that_is_not_an_object_reads_as_empty():
    handler = _replying()
    handler.parse_json_body = MagicMock(return_value=["not", "an", "object"])
    assert gl._json_body(handler) == {}


def _handler(cls, body=None):
    app = MagicMock()
    app.settings = {"cookie_secret": "test", "db_conn": MagicMock()}
    request = MagicMock()
    request.body = json.dumps(body or {}).encode()
    request.headers = {}
    handler = prepare_handler(cls(app, request))
    authenticate(handler, role="user", username="alice")
    handler.check_xsrf_cookie = MagicMock()
    handler.get_argument = MagicMock(side_effect=lambda name, default=None: default)
    return handler


def _status(handler):
    return handler.set_status.call_args[0][0] if handler.set_status.called else 200


@pytest.fixture
def signed_in():
    access = MagicMock(owner_username="alice", rel_path="src", can_write=True)
    binding = {"gitlab_host": "https://gitlab.example", "issues_project": "team/app", "code_project": "team/app"}
    with patch.object(gl, "_require_gitlab", return_value=True), patch.object(gl, "_need_access", return_value=access):
        yield binding


def test_no_token_is_409_with_a_code(signed_in):
    handler = _handler(gl.GitlabRefreshHandler)
    with patch.object(gl, "_binding_and_token", return_value=(signed_in, None)):
        handler.post()
    assert _status(handler) == 409
    assert handler.write.call_args[0][0]["code"] == "gitlab_token_missing"


def test_no_binding_is_404_with_a_code(signed_in):
    handler = _handler(gl.GitlabBoardHandler)
    with patch.object(gl, "_binding_and_token", return_value=(None, None)):
        handler.get()
    assert _status(handler) == 404
    assert handler.write.call_args[0][0]["code"] == "gitlab_no_binding"


def test_a_refused_token_during_refresh_is_409_not_500(signed_in):
    handler = _handler(gl.GitlabRefreshHandler)
    with patch.object(gl, "_binding_and_token", return_value=(signed_in, "tok")), patch.object(
        gl.gitlab_cache, "refresh_project_cache", side_effect=GitlabError(401, "bad token")
    ):
        handler.post()
    assert _status(handler) == 409
    assert handler.write.call_args[0][0]["code"] == "gitlab_token_refused"


def test_one_issue_without_history_leaves_the_board_standing():
    issue = {"iid": 7, "title": "Fix it", "labels": ["doing"], "created_at": "2026-12-01T00:00:00Z"}
    with patch.object(gl, "list_issue_notes", side_effect=GitlabError(404, "gone")):
        row = gl._enrich_board_issue(host="h", token="t", project="p", issue=issue, aird_comments=[])
    assert row["iid"] == 7 and row["last_comment_at"] is None


@pytest.mark.parametrize(("upstream", "status"), [(401, 409), (429, 429), (503, 502)])
def test_gitlab_trouble_while_reading_the_board_fails_it_at_once(signed_in, upstream, status):
    handler = _handler(gl.GitlabBoardHandler)
    notes = MagicMock(side_effect=GitlabError(upstream, "trouble"))
    with patch.object(gl, "_binding_and_token", return_value=(signed_in, "tok")), patch.object(
        gl, "_resolve_board", return_value={"lists": []}
    ), patch.object(gl, "list_open_issues", return_value=[{"iid": 1}, {"iid": 2}, {"iid": 3}]), patch.object(
        gl.gitlab_db, "list_comments", return_value=[]
    ), patch.object(gl, "list_issue_notes", notes):
        handler.get()
    assert _status(handler) == status
    assert notes.call_count == 1  # no call per remaining issue


def test_an_oversized_comment_answers_413(signed_in):
    handler = _handler(gl.GitlabCommentsHandler)
    handler.parse_json_body = MagicMock(side_effect=tornado.web.HTTPError(413, reason="JSON request body too large"))
    with patch.object(gl, "get_comment_hub") as hub:
        handler.post()
    assert _status(handler) == 413
    hub.return_value.publish.assert_not_called()


def test_a_client_ping_counts_as_activity():
    handler = GitlabCommentsWebSocketHandler.__new__(GitlabCommentsWebSocketHandler)
    handler.reject_oversized_ws_message = MagicMock(return_value=False)
    with patch.object(GitlabCommentsWebSocketHandler.connection_manager, "update_activity") as seen:
        handler.on_message("ping")
    seen.assert_called_once_with(handler)


def test_a_pushed_comment_counts_as_activity():
    hub = CommentHub()
    socket = MagicMock()
    hub.add("alice", "src/app.py", socket)
    with patch("tornado.ioloop.IOLoop.current", return_value=None):  # write at once, not on a loop
        hub.publish("alice", "src/app.py", {"type": "comment_created"})
    socket.write_message.assert_called_once()
    socket.connection_manager.update_activity.assert_called_once_with(socket)


def test_a_comment_reaches_the_other_workers_through_the_bus():
    hub = CommentHub()
    with patch("aird.plugins.chat.hub_bus.publish") as bus, patch("tornado.ioloop.IOLoop.current", return_value=None):
        hub.publish("alice", "src/app.py", {"type": "comment_created", "comment": {"id": 3}})
    bus.assert_called_once_with(
        {"op": "next_gitlab_comments", "owner": "alice", "path": "src/app.py", "payload": {"type": "comment_created", "comment": {"id": 3}}}
    )


def test_a_frame_from_another_worker_is_delivered_on_this_workers_loop():
    from aird.next.core import socket as next_socket
    from aird.plugins.gitlab import hub as hub_module

    hub = CommentHub()
    hub._loop = MagicMock()
    frame = {"op": "next_gitlab_comments", "owner": "alice", "path": "src/app.py", "payload": {"type": "comment_deleted", "id": 3}}
    with patch.object(hub_module, "get_comment_hub", return_value=hub):
        next_socket.on_bus_frame(frame)  # the bus thread's entry point
    hub._loop.add_callback.assert_called_once_with(hub.deliver_local, "alice", "src/app.py", {"type": "comment_deleted", "id": 3})


def test_a_worker_without_comment_sockets_ignores_bus_frames():
    hub = CommentHub()  # no socket ever opened here, so no loop known
    hub.from_bus("alice", "src/app.py", {"type": "comment_created"})
    from aird.plugins.gitlab import hub as hub_module

    with patch.object(hub_module, "get_comment_hub", return_value=hub):
        hub_module.on_bus_frame({"owner": "alice", "path": 3, "payload": {}})  # malformed: dropped
