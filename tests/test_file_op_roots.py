"""Home folders and mount folders are never deleted or moved away; bulk delete obeys read-only mounts.

"" (and "/", ".", "docs/..") resolves to a person's whole home folder, and a
mount's name to its host folder. /delete, /api/bulk delete, /rename and /move
must refuse those however they are spelled. /api/bulk delete must also refuse
paths inside a read-only mount, and needs file.delete, as /delete does.
"""

from __future__ import annotations

import json
from unittest.mock import MagicMock, patch

import pytest

from aird.core.browse_paths import resolve_rel
from aird.handlers.file_op_handlers import (
    BulkHandler,
    DeleteHandler,
    MoveHandler,
    RenameHandler,
    _validate_bulk_path,
)
from tests.handler_helpers import _default_services, authenticate, prepare_handler

TOP_FOLDERS = ["", "/", ".", "docs/..", "Team", "Shared", "/Shared/"]


@pytest.fixture
def home(tmp_path):
    root = tmp_path / "home"
    (root / "docs").mkdir(parents=True)
    (root / "docs" / "a.txt").write_text("a")
    team = tmp_path / "team"
    (team / "plans").mkdir(parents=True)
    (team / "plans" / "q1.txt").write_text("q1")
    shared = tmp_path / "shared"
    shared.mkdir()
    (shared / "b.txt").write_text("b")
    mounts = [
        {"mount_name": "Team", "host_path": str(team), "writable": False},
        {"mount_name": "Shared", "host_path": str(shared), "writable": True},
    ]
    return root, mounts, tmp_path


def _everything_still_there(tmp_path):
    return all(
        (tmp_path / rel).exists()
        for rel in ("home/docs/a.txt", "team/plans/q1.txt", "shared/b.txt")
    )


@pytest.mark.parametrize("path", TOP_FOLDERS)
def test_bulk_delete_refuses_a_top_folder(home, path):
    root, mounts, _ = home
    abspath, error = _validate_bulk_path(path, str(root), mounts, as_target=True)
    assert abspath is None and error


def test_bulk_delete_obeys_read_only_mounts(home):
    root, mounts, _ = home
    assert _validate_bulk_path("Team/plans/q1.txt", str(root), mounts, as_target=True)[1]
    assert _validate_bulk_path("Team/plans", str(root), mounts, as_target=True)[1]
    assert _validate_bulk_path("Shared/b.txt", str(root), mounts, as_target=True)[1] is None
    assert _validate_bulk_path("docs/a.txt", str(root), mounts, as_target=True)[1] is None


def test_other_bulk_actions_resolve_as_before(home):
    # Adding a whole folder to a share is not a change to it.
    root, mounts, _ = home
    assert _validate_bulk_path("", str(root), mounts) == (str(root), None)
    assert _validate_bulk_path("Team/plans", str(root), mounts)[1] is None


def _run(handler_cls, home, args=None, body=None, check_access=None):
    root, mounts, _ = home
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret", "services": _default_services()}
    request = MagicMock()
    request.body = json.dumps(body).encode() if body is not None else b""
    handler = prepare_handler(handler_cls(app, request))
    authenticate(handler, role="user", username="ana")
    args = args or {}
    handler.get_argument = MagicMock(side_effect=lambda name, default=None: args.get(name, default))
    abac_on = check_access is not None
    if abac_on:
        handler.check_access = MagicMock(side_effect=check_access)
    with patch(
        "aird.handlers.base_handler.is_feature_enabled",
        side_effect=lambda name, default=True: abac_on if name == "abac_engine" else True,
    ), patch("aird.handlers.file_op_handlers.is_feature_enabled", return_value=True), patch(
        "aird.handlers.file_op_handlers.resolve_handler_rel",
        side_effect=lambda _h, rel: resolve_rel(str(root), rel, mounts),
    ), patch("aird.handlers.file_op_handlers._mounts_for_rel", return_value=mounts), patch(
        "aird.handlers.base_handler.tag_grant_file_access", return_value=None
    ), patch("aird.handlers.file_op_handlers.get_user_root", return_value=str(root)), patch(
        "aird.handlers.file_op_handlers.mounts_for_username", return_value=mounts
    ), patch.object(handler, "set_status") as status, patch.object(handler, "write") as write, patch.object(
        handler, "respond_mutation", create=True
    ) as done:
        handler.post()
    return status, write, done


@pytest.mark.parametrize("path", ["", "/", ".", "docs/..", "Team", "Shared"])
def test_delete_refuses_a_top_folder(home, path):
    status, _, done = _run(DeleteHandler, home, {"path": path, "recursive": "1"})
    status.assert_called_with(403)
    done.assert_not_called()
    assert _everything_still_there(home[2])


def test_delete_still_deletes_a_file(home):
    _, _, done = _run(DeleteHandler, home, {"path": "docs/a.txt"})
    done.assert_called_once()
    assert not (home[2] / "home/docs/a.txt").exists()


@pytest.mark.parametrize("path", ["/", "docs/.."])
def test_rename_refuses_the_home_folder(home, path):
    status, _, done = _run(RenameHandler, home, {"path": path, "new_name": "elsewhere"})
    status.assert_called_with(403)
    done.assert_not_called()
    assert _everything_still_there(home[2])


@pytest.mark.parametrize("path", ["/", "docs/..", "Shared"])
def test_move_refuses_a_top_folder(home, path):
    status, _, done = _run(MoveHandler, home, {"path": path, "dest": "docs/moved"})
    status.assert_called_with(403)
    done.assert_not_called()
    assert _everything_still_there(home[2]) and not (home[2] / "home/docs/moved").exists()


def test_bulk_delete_refuses_top_folders_and_read_only_mounts_item_by_item(home):
    paths = ["", "Team/plans/q1.txt", "Shared", "docs/a.txt"]
    _, write, _ = _run(BulkHandler, home, body={"action": "delete", "paths": paths})
    results = {item["path"]: item["ok"] for item in write.call_args[0][0]["results"]}
    assert results == {"": False, "Team/plans/q1.txt": False, "Shared": False, "docs/a.txt": True}
    assert (home[2] / "team/plans/q1.txt").exists() and (home[2] / "shared/b.txt").exists()
    assert (home[2] / "home/docs").exists() and not (home[2] / "home/docs/a.txt").exists()


def test_bulk_delete_needs_file_delete_like_delete(home):
    def decide(action, resource_path=None):
        return MagicMock(is_deny=action == "file.delete", reason="not allowed")

    status, _, _ = _run(BulkHandler, home, body={"action": "delete", "paths": ["docs/a.txt"]}, check_access=decide)
    status.assert_called_with(403)
    assert (home[2] / "home/docs/a.txt").exists()
