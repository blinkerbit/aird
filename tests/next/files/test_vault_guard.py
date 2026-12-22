"""Encrypted storage (``.aird-vault``) on the server: only ciphertext, only where the browser puts it.

docs/e2ee-plan.md §6 and docs/build-notes/e2ee-built-F.md. With the ``e2ee`` flag on,
``.aird-vault/<folderId>/<objectId>.e2e`` maps into the person's home beside
``data/``. Listing, mkdir, rename, delete, ranged upload and Range download
work on the ciphertext; everything that needs the content refuses with a
clear code (``vault_refused``, ``vault_path``, ``vault_client``). With the
flag off nothing changes: ``.aird-vault`` is an ordinary folder name.
"""

from __future__ import annotations

import json
import os
from unittest.mock import MagicMock, patch

import pytest

from aird.core import user_storage as us
from aird.core.browse_paths import resolve_rel
from aird.next import flags
from aird.next.core.http import ApiError
from tests.handler_helpers import _default_services, authenticate, prepare_handler

FOLDER = "F" * 22
OBJ = "O" * 22 + ".e2e"
OBJ2 = "P" * 22 + ".e2e"
VAULT_OBJ = f".aird-vault/{FOLDER}/{OBJ}"
CLI = "aird-cli/0.1"
OLD_APP = "AirdAndroid/3.0.4"
NEW_APP = "AirdAndroid/3.1.0 e2ee/1"


@pytest.fixture
def flag_on():
    with patch.object(flags, "enabled", lambda name: name == "e2ee"):
        yield


@pytest.fixture
def flag_off():
    with patch.object(flags, "enabled", lambda name: False):
        yield


@pytest.fixture
def home(tmp_path):
    """A home with data/ and Encrypted storage beside it (one folder, one object)."""
    data = tmp_path / "data"
    (data / "docs").mkdir(parents=True)
    (data / "docs" / "a.txt").write_text("plain")
    folder = tmp_path / ".aird-vault" / FOLDER
    folder.mkdir(parents=True)
    (folder / OBJ).write_bytes(b"AIRDE2E\x01" + b"\0" * 200)
    (tmp_path / ".aird-vault" / "root").mkdir()
    return tmp_path


# --------------------------------------------------------------------------- path rules


@pytest.mark.parametrize(
    ("rel", "shape"),
    [
        (".aird-vault", "top"),
        (".aird-vault/", "top"),
        (".aird-vault/root", "folder"),
        (f".aird-vault/{FOLDER}", "folder"),
        (VAULT_OBJ, "object"),
        (f".aird-vault/root/{OBJ}", "object"),
        (".aird-vault/root/photo.jpg", None),
        (f".aird-vault/{FOLDER}/sub/{OBJ}", None),
        (".aird-vault/short", None),
        (f".aird-vault/{FOLDER}/../x", None),
        (".AIRD-VAULT/root", None),
        ("docs/.aird-vault", None),
    ],
)
def test_the_vault_keeps_only_flat_folders_of_objects(rel, shape):
    assert us.vault_shape(rel) == shape


def test_vault_paths_are_vault_paths_only_with_the_flag_on(flag_off):
    assert not us.is_vault_rel(VAULT_OBJ)
    assert not us.is_meta_rel(".aird-vault/root")
    with patch.object(flags, "enabled", lambda name: name == "e2ee"):
        assert us.is_vault_rel(VAULT_OBJ) and us.is_vault_rel(".AIRD-Vault/x")
        assert us.is_meta_rel(".aird-vault/root")
        assert not us.is_vault_rel("docs/.aird-vault/x") and not us.is_vault_rel(".aird-vaults")


def test_the_flag_is_not_read_for_other_paths():
    with patch.object(flags, "enabled", side_effect=AssertionError("read")):
        assert not us.is_vault_rel("docs/a.txt")


def test_the_vault_maps_into_the_home_beside_data(home, flag_on):
    abspath, confine = resolve_rel(str(home / "data"), VAULT_OBJ, [])
    assert abspath == str(home / ".aird-vault" / FOLDER / OBJ) and confine == str(home)


def test_with_the_flag_off_it_is_an_ordinary_folder_in_data(home, flag_off):
    abspath, confine = resolve_rel(str(home / "data"), VAULT_OBJ, [])
    assert abspath == str(home / "data" / ".aird-vault" / FOLDER / OBJ) and confine == str(home / "data")


@pytest.mark.parametrize(
    ("agent", "refused"),
    [(CLI, True), ("aird-cli", True), (OLD_APP, True), (NEW_APP, False), ("Mozilla/5.0", False), (None, False)],
)
def test_aird_cli_and_the_old_app_are_refused(agent, refused):
    assert us.vault_client_refused(agent) is refused


def test_refusals_say_what_happened():
    body = us.vault_refused_body(us.VAULT_CLIENT, "list")
    assert body["error"] == "vault_client" and body["feature"] == "list" and body["e2e"] == "required-app-update"
    assert "aird-cli" in body["detail"] and "WebDAV" in body["detail"]
    assert us.vault_refused_body()["error"] == "vault_refused"


# --------------------------------------------------------------------------- resolve_handler_rel


def _handler(cls_attrs=None, agent="Mozilla/5.0"):
    handler = MagicMock()
    for key, value in (cls_attrs or {}).items():
        setattr(handler, key, value)
    if "vault_paths" not in (cls_attrs or {}):
        handler.vault_paths = False
    handler.request.headers = {"User-Agent": agent}
    return handler


def _resolve(handler, rel, home):
    from aird.handlers import base_handler

    with patch.object(base_handler, "get_user_root", return_value=str(home / "data")), patch.object(
        base_handler, "get_username_string_for_db", return_value="ana"
    ), patch.object(base_handler, "_handler_db_conn", return_value=MagicMock()), patch(
        "aird.core.browse_paths.mounts_for_username", return_value=[]
    ), patch("aird.services.user_tag_access.file_tag_access", return_value="write"):
        return base_handler.resolve_handler_rel(handler, rel)


def test_handlers_that_work_on_ciphertext_resolve_vault_paths(home, flag_on):
    abspath, _ = _resolve(_handler({"vault_paths": True}), VAULT_OBJ, home)
    assert abspath == str(home / ".aird-vault" / FOLDER / OBJ)


def test_every_other_handler_gets_nothing(home, flag_on):
    assert _resolve(_handler(), VAULT_OBJ, home) == (None, None)
    assert _resolve(_handler(), ".aird-vault", home) == (None, None)


def test_paths_the_vault_does_not_keep_resolve_for_nobody(home, flag_on):
    assert _resolve(_handler({"vault_paths": True}), ".aird-vault/root/plain.txt", home) == (None, None)


@pytest.mark.parametrize("agent", [CLI, OLD_APP])
def test_old_clients_never_resolve_vault_paths(home, flag_on, agent):
    assert _resolve(_handler({"vault_paths": True}, agent=agent), VAULT_OBJ, home) == (None, None)


def test_never_through_someone_elses_tags(home, flag_on):
    assert _resolve(_handler({"vault_paths": True}), f"@bob/{VAULT_OBJ}", home) == (None, None)


def test_ordinary_paths_resolve_as_before(home, flag_on):
    abspath, _ = _resolve(_handler(), "docs/a.txt", home)
    assert abspath == str(home / "data" / "docs" / "a.txt")


def test_with_the_flag_off_vault_paths_resolve_like_any_folder(home, flag_off):
    abspath, _ = _resolve(_handler(), VAULT_OBJ, home)
    assert abspath == str(home / "data" / ".aird-vault" / FOLDER / OBJ)


def test_the_handlers_that_say_they_work_on_ciphertext():
    from aird.handlers.api_handlers import FileListAPIHandler, FileStreamHandler
    from aird.handlers.file_op_handlers import (
        CopyHandler,
        CreateFolderHandler,
        DeleteHandler,
        DownloadZipHandler,
        EditHandler,
        MoveHandler,
        RenameHandler,
    )
    from aird.handlers.view_handlers import MainHandler
    from aird.next.files.thumbs import FileThumbHandler
    from aird.next.mail.files import AttachHandler

    allowed = [FileListAPIHandler, MainHandler, CreateFolderHandler, DeleteHandler, RenameHandler, MoveHandler]
    assert all(getattr(cls, "vault_paths", False) is True for cls in allowed)
    refused = [CopyHandler, DownloadZipHandler, EditHandler, FileStreamHandler, FileThumbHandler, AttachHandler]
    assert not any(getattr(cls, "vault_paths", False) for cls in refused)


# --------------------------------------------------------------------------- uploads


def test_uploads_take_e2e_objects_into_a_vault_folder(home, flag_on):
    from aird.handlers import file_op_handlers as fo

    with patch.dict(fo.constants_module.UPLOAD_CONFIG, {"allow_all_file_types": 0}):
        final, err = fo._validate_upload_destination(f".aird-vault/{FOLDER}", OBJ2, str(home / "data"), [])
    assert err is None and final == str(home / ".aird-vault" / FOLDER / OBJ2)


@pytest.mark.parametrize(
    ("upload_dir", "name", "code"),
    [
        (f".aird-vault/{FOLDER}", "photo.jpg", (400, "vault_path")),
        (".aird-vault", OBJ2, (400, "vault_path")),
        (f".aird-vault/{FOLDER}/deeper", OBJ2, (400, "vault_path")),
        (f".aird-vault/{'G' * 22}", OBJ2, (404, "vault_path")),
    ],
)
def test_uploads_anywhere_else_in_the_vault_are_refused(home, flag_on, upload_dir, name, code):
    from aird.handlers import file_op_handlers as fo

    assert fo._validate_upload_destination(upload_dir, name, str(home / "data"), []) == (None, code)


def test_ordinary_uploads_still_check_extensions(home, flag_on):
    from aird.handlers import file_op_handlers as fo

    with patch.dict(fo.constants_module.UPLOAD_CONFIG, {"allow_all_file_types": 0}), patch.object(
        fo.constants_module, "UPLOAD_ALLOWED_EXTENSIONS", {".txt"}, create=True
    ):
        assert fo._validate_upload_destination("docs", "b.txt", str(home / "data"), [])[1] is None
        assert fo._validate_upload_destination("docs", OBJ2, str(home / "data"), [])[1][0] == 415


CHAT_DIR = ".aird-chats/c/9e11d84c-5465-421f-9c53-04a2fe01c00a/mj3k2a"


def test_uploads_take_e2e_objects_into_an_own_chat_folder(home, flag_on):
    """Big files of end-to-end chats, and old ones sealed later, go up in parts as <id>.e2e (staging round 2: 415 before)."""
    from aird.handlers import file_op_handlers as fo

    with patch.dict(fo.constants_module.UPLOAD_CONFIG, {"allow_all_file_types": 0}), patch.object(
        fo.constants_module, "UPLOAD_ALLOWED_EXTENSIONS", {".txt"}, create=True
    ):
        final, err = fo._validate_upload_destination(CHAT_DIR, OBJ2, str(home / "data"), [])
        assert err is None and final == str(home / CHAT_DIR / OBJ2)
        # Only objects, only in a chat's batch folder: everything else still checks the extension.
        assert fo._validate_upload_destination(CHAT_DIR, "notes.exe", str(home / "data"), [])[1][0] == 415
        assert fo._validate_upload_destination(".aird-chats/c/9e11d84c", OBJ2, str(home / "data"), [])[1][0] == 415
        assert fo._validate_upload_destination(f"docs/{CHAT_DIR}", OBJ2, str(home / "data"), [])[1][0] == 415


def test_chat_objects_check_extensions_with_the_flag_off(home, flag_off):
    from aird.handlers import file_op_handlers as fo

    with patch.dict(fo.constants_module.UPLOAD_CONFIG, {"allow_all_file_types": 0}), patch.object(
        fo.constants_module, "UPLOAD_ALLOWED_EXTENSIONS", {".txt"}, create=True
    ):
        assert fo._validate_upload_destination(CHAT_DIR, OBJ2, str(home / "data"), [])[1][0] == 415


def test_flag_off_uploads_behave_as_before(home, flag_off):
    from aird.handlers import file_op_handlers as fo

    final, err = fo._validate_upload_destination(".aird-vault/root", "photo.jpg", str(home / "data"), [])
    assert err is None and final == str(home / "data" / ".aird-vault" / "root" / "photo.jpg")


# --------------------------------------------------------------------------- file routes


def _run(handler_cls, home, args=None, body=None, agent="Mozilla/5.0"):
    from aird.handlers import base_handler

    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret", "services": _default_services()}
    request = MagicMock()
    request.body = json.dumps(body).encode() if body is not None else b""
    request.headers = {"User-Agent": agent}
    handler = prepare_handler(handler_cls(app, request))
    authenticate(handler, role="user", username="ana")
    args = args or {}
    handler.get_argument = MagicMock(side_effect=lambda name, default=None: args.get(name, default))
    data = str(home / "data")
    with patch(
        "aird.handlers.base_handler.is_feature_enabled", side_effect=lambda name, default=True: name != "abac_engine"
    ), patch("aird.handlers.file_op_handlers.is_feature_enabled", return_value=True), patch(
        "aird.handlers.file_op_handlers._mounts_for_rel", return_value=[]
    ), patch("aird.handlers.base_handler.tag_grant_file_access", return_value=None), patch.object(
        base_handler, "get_user_root", return_value=data
    ), patch("aird.handlers.file_op_handlers.get_user_root", return_value=data), patch(
        "aird.handlers.file_op_handlers.mounts_for_username", return_value=[]
    ), patch("aird.core.browse_paths.mounts_for_username", return_value=[]), patch.object(
        handler, "set_status"
    ) as status, patch.object(handler, "write") as write, patch.object(
        handler, "respond_mutation", create=True
    ) as done:
        result = handler.post()
        if hasattr(result, "__await__"):
            import asyncio

            asyncio.run(result)
    return status, write, done


def _refused_with(write, code):
    sent = [call.args[0] for call in write.call_args_list if call.args and isinstance(call.args[0], dict)]
    return any(item.get("error") == code for item in sent)


def test_deleting_an_object_works(home, flag_on):
    from aird.handlers.file_op_handlers import DeleteHandler

    _, _, done = _run(DeleteHandler, home, {"path": VAULT_OBJ})
    done.assert_called_once()
    assert not (home / ".aird-vault" / FOLDER / OBJ).exists()


@pytest.mark.parametrize("path", [".aird-vault", f".aird-vault/{FOLDER}"])
def test_folders_are_deleted_through_the_vault_api_only(home, flag_on, path):
    from aird.handlers.file_op_handlers import DeleteHandler

    status, write, done = _run(DeleteHandler, home, {"path": path, "recursive": "1"})
    status.assert_called_with(400)
    assert _refused_with(write, "vault_path")
    done.assert_not_called()
    assert (home / ".aird-vault" / FOLDER / OBJ).exists()


def test_old_clients_cannot_delete_in_the_vault(home, flag_on):
    from aird.handlers.file_op_handlers import DeleteHandler

    status, write, done = _run(DeleteHandler, home, {"path": VAULT_OBJ}, agent=CLI)
    status.assert_called_with(403)
    assert _refused_with(write, "vault_client")
    assert (home / ".aird-vault" / FOLDER / OBJ).exists()


def test_renaming_an_object_to_another_object_name_works(home, flag_on):
    from aird.handlers.file_op_handlers import RenameHandler

    _, _, done = _run(RenameHandler, home, {"path": VAULT_OBJ, "new_name": OBJ2})
    done.assert_called_once()
    assert (home / ".aird-vault" / FOLDER / OBJ2).exists()


@pytest.mark.parametrize("new_name", ["photo.jpg", "x.e2e"])
def test_renaming_to_a_plain_name_is_refused(home, flag_on, new_name):
    from aird.handlers.file_op_handlers import RenameHandler

    status, write, _ = _run(RenameHandler, home, {"path": VAULT_OBJ, "new_name": new_name})
    status.assert_called_with(400)
    assert _refused_with(write, "vault_path")
    assert (home / ".aird-vault" / FOLDER / OBJ).exists()


def test_making_a_vault_folder_directory_works(home, flag_on):
    from aird.handlers.file_op_handlers import CreateFolderHandler

    new = "N" * 22
    _, _, done = _run(CreateFolderHandler, home, {"parent": ".aird-vault", "name": new})
    done.assert_called_once()
    assert (home / ".aird-vault" / new).is_dir()


@pytest.mark.parametrize(("parent", "name"), [(".aird-vault", "Holiday"), (f".aird-vault/{FOLDER}", "N" * 22)])
def test_other_folders_in_the_vault_are_refused(home, flag_on, parent, name):
    from aird.handlers.file_op_handlers import CreateFolderHandler

    status, write, done = _run(CreateFolderHandler, home, {"parent": parent, "name": name})
    status.assert_called_with(400)
    assert _refused_with(write, "vault_path")
    done.assert_not_called()


def test_moving_an_object_between_vault_folders_works(home, flag_on):
    from aird.handlers.file_op_handlers import MoveHandler

    _, _, done = _run(MoveHandler, home, {"path": VAULT_OBJ, "dest": f".aird-vault/root/{OBJ}"})
    done.assert_called_once()
    assert (home / ".aird-vault" / "root" / OBJ).exists()


@pytest.mark.parametrize(
    ("path", "dest"),
    [("docs/a.txt", f".aird-vault/root/{OBJ2}"), (VAULT_OBJ, "docs/secret.e2e")],
)
def test_moving_across_the_boundary_is_refused(home, flag_on, path, dest):
    from aird.handlers.file_op_handlers import MoveHandler

    status, write, done = _run(MoveHandler, home, {"path": path, "dest": dest})
    status.assert_called_with(400)
    assert _refused_with(write, "vault_path")
    done.assert_not_called()
    assert (home / "data" / "docs" / "a.txt").exists() and (home / ".aird-vault" / FOLDER / OBJ).exists()


@pytest.mark.parametrize(("path", "dest"), [(VAULT_OBJ, f".aird-vault/root/{OBJ2}"), ("docs/a.txt", ".aird-vault/root")])
def test_copying_in_or_out_is_refused(home, flag_on, path, dest):
    from aird.handlers.file_op_handlers import CopyHandler

    status, write, done = _run(CopyHandler, home, {"path": path, "dest": dest})
    status.assert_called_with(403)
    assert _refused_with(write, "vault_refused")
    done.assert_not_called()


def test_bulk_deletes_objects_and_nothing_else(home, flag_on):
    from aird.handlers.file_op_handlers import BulkHandler

    paths = [VAULT_OBJ, f".aird-vault/{FOLDER}", "docs/a.txt"]
    _, write, _ = _run(BulkHandler, home, body={"action": "delete", "paths": paths})
    results = {item["path"]: (item["ok"], item.get("error")) for item in write.call_args[0][0]["results"]}
    assert results[VAULT_OBJ] == (True, None)
    assert results[f".aird-vault/{FOLDER}"] == (False, "vault_path")
    assert results["docs/a.txt"] == (True, None)


def test_bulk_share_of_a_vault_object_is_refused(home, flag_on):
    from aird.handlers.file_op_handlers import BulkHandler

    _, write, _ = _run(BulkHandler, home, body={"action": "add_to_share", "share_id": "s", "paths": [VAULT_OBJ]})
    item = write.call_args[0][0]["results"][0]
    assert item["ok"] is False and item["error"] == "vault_refused"


def test_server_zip_of_the_vault_is_refused(home, flag_on):
    from aird.handlers.file_op_handlers import DownloadZipHandler

    status, write, _ = _run(DownloadZipHandler, home, body={"paths": [f".aird-vault/{FOLDER}"]})
    status.assert_called_with(403)
    assert _refused_with(write, "vault_refused")


def test_the_editor_is_refused(home, flag_on):
    from aird.handlers.file_op_handlers import EditHandler

    with patch.object(EditHandler, "_parse_edit_body", return_value=(VAULT_OBJ, "text")):
        status, write, _ = _run(EditHandler, home, body={"path": VAULT_OBJ, "content": "text"})
    status.assert_called_with(403)
    assert _refused_with(write, "vault_refused")


def test_flag_off_the_routes_treat_it_as_a_folder(home, flag_off):
    from aird.handlers.file_op_handlers import CreateFolderHandler

    _, _, done = _run(CreateFolderHandler, home, {"parent": "", "name": ".aird-vault"})
    done.assert_called_once()
    assert (home / "data" / ".aird-vault").is_dir()


# --------------------------------------------------------------------------- downloads and views


def test_ciphertext_is_never_compressed(home, flag_on):
    from aird.handlers.view_handlers import _download_wants_compression

    handler = MagicMock()
    handler.request.headers = {"Accept-Encoding": "gzip, br"}
    path = str(home / ".aird-vault" / FOLDER / OBJ)
    assert _download_wants_compression(handler, path, "application/octet-stream", 10_000_000, None) is None


@pytest.mark.parametrize(("agent", "status", "code"), [(CLI, 403, "vault_client"), (OLD_APP, 403, "vault_client")])
def test_old_clients_get_a_clear_refusal_on_files_urls(flag_on, agent, status, code):
    from aird.handlers.view_handlers import _vault_page_refused

    handler = MagicMock()
    handler.request.headers = {"User-Agent": agent}
    assert _vault_page_refused(handler, VAULT_OBJ)
    handler.set_status.assert_called_with(status)
    assert handler.write.call_args[0][0]["error"] == code


def test_paths_it_does_not_keep_are_refused_on_files_urls(flag_on):
    from aird.handlers.view_handlers import _vault_page_refused

    handler = MagicMock()
    handler.request.headers = {"User-Agent": "Mozilla/5.0"}
    assert _vault_page_refused(handler, ".aird-vault/root/x.txt")
    assert handler.write.call_args[0][0]["error"] == "vault_path"
    assert not _vault_page_refused(handler, VAULT_OBJ)
    assert not _vault_page_refused(handler, "docs/a.txt")


def test_reloading_a_vault_screen_gets_the_app(flag_on):
    from aird.handlers.view_handlers import MainHandler

    handler = MagicMock()
    handler.get_query_argument = MagicMock(side_effect=lambda name, default=None: default)
    handler.request.headers = {}
    handler.path_args = [f".aird-vault/{FOLDER}/{'Q' * 22}"]
    assert MainHandler.shell_eligible(handler) is True
    handler.get_query_argument = MagicMock(side_effect=lambda name, default=None: "1" if name == "download" else default)
    assert MainHandler.shell_eligible(handler) is False


def test_raw_preview_is_refused(home, flag_on):
    import asyncio

    from aird.handlers.view_handlers import MainHandler

    handler = MagicMock()
    handler.get_query_argument = MagicMock(side_effect=lambda name, default=None: "raw" if name == "mode" else default)
    handler.get_argument = MagicMock(side_effect=lambda name, default=None: "raw" if name == "mode" else default)
    path = str(home / ".aird-vault" / FOLDER / OBJ)
    with patch("aird.handlers.view_handlers.wants_file_content", return_value=True):
        assert asyncio.run(MainHandler.serve_file(handler, path, user_root=str(home / "data"))) is True
    handler.set_status.assert_called_with(403)
    assert handler.write.call_args[0][0] == {**us.vault_refused_body(us.VAULT_REFUSED, "raw")}
    handler.check_access.assert_not_called()


# --------------------------------------------------------------------------- other features


def test_thumbnails_are_refused(flag_on):
    from aird.next.files.thumbs import FileThumbHandler

    handler = MagicMock()
    handler.get_query_argument = MagicMock(side_effect=lambda name, default=None: VAULT_OBJ if name == "path" else default)
    import asyncio

    with pytest.raises(ApiError) as caught:
        asyncio.run(FileThumbHandler.get(handler))
    assert caught.value.status_code == 403


def test_references_to_vault_files_are_refused(flag_on):
    from aird.next.files.refs import _FilesHandler

    with pytest.raises(ApiError) as caught:
        _FilesHandler._own_file(MagicMock(), VAULT_OBJ)
    assert caught.value.status_code == 403


def test_share_links_cannot_hold_vault_paths(home, flag_on):
    from aird.handlers import share_handlers as sh

    paths, err = sh._resolve_share_paths([VAULT_OBJ], "static", "sid", root_dir=str(home / "data"), mounts=[])
    assert paths is None and err[0] == 403 and err[1]["error"] == "vault_refused"
    assert sh._validate_update_local_path_entry("sid", VAULT_OBJ, "static", str(home / "data"), [])[0] == 403
    paths, err = sh._resolve_share_paths(["docs/a.txt"], "static", "sid", root_dir=str(home / "data"), mounts=[])
    assert err is None and paths


def test_shared_files_never_serve_from_the_vault(flag_on):
    from aird.handlers import share_handlers as sh

    handler = MagicMock()
    assert sh._resolve_shared_file_abspath(handler, {"paths": [VAULT_OBJ]}, VAULT_OBJ) is None
    handler.set_status.assert_called_with(403)


def test_share_folder_listings_skip_the_vault(tmp_path, flag_on):
    from aird.handlers import share_handlers as sh

    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "a.txt").write_text("a")
    (tmp_path / ".aird-vault" / "root").mkdir(parents=True)
    (tmp_path / ".aird-vault" / "root" / OBJ).write_bytes(b"x")
    collected: list[str] = []
    sh._append_share_path_files(collected, str(tmp_path), "", include_missing_files=False)
    assert "docs/a.txt" in collected and not any(".aird-vault" in item for item in collected)


def test_super_search_never_walks_the_vault(tmp_path, flag_on):
    import asyncio
    import pathlib

    from aird.handlers.api_handlers import SuperSearchWebSocketHandler

    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "secret.txt").write_text("needle")
    (tmp_path / ".aird-vault" / "root").mkdir(parents=True)
    (tmp_path / ".aird-vault" / "root" / "needle.txt").write_text("needle")
    seen: list[str] = []
    handler = MagicMock()
    handler.stop_event = asyncio.Event()

    async def one(file_path, root_path, *args, **kwargs):
        seen.append(str(file_path))
        return 0, False

    handler._process_walk_file = one
    handler.get_current_user = MagicMock(return_value={"username": "ana"})
    handler._auth_still_valid = MagicMock(return_value=True)
    with patch("aird.handlers.api_handlers.SEARCH_MAX_MATCHES", 10**6, create=True):
        try:
            asyncio.run(SuperSearchWebSocketHandler._run_search_walk(handler, pathlib.Path(tmp_path), "**", "needle"))
        except Exception:  # noqa: BLE001 - the walk's own bookkeeping on a mock; only what it visited matters
            pass
    assert any(path.endswith("secret.txt") for path in seen)
    assert not any(".aird-vault" in path for path in seen)


def test_the_stream_socket_refuses_the_vault(flag_on):
    import asyncio

    from aird.handlers.api_handlers import FileStreamHandler

    handler = MagicMock()
    handler.get_current_user = MagicMock(return_value={"username": "ana"})
    handler.register_connection = MagicMock(return_value=True)
    asyncio.run(FileStreamHandler.open(handler, VAULT_OBJ))
    handler.close.assert_called_with(code=1008, reason="vault_refused")


def test_the_file_list_refuses_old_clients(flag_on):
    from aird.handlers.api_handlers import FileListAPIHandler

    handler = MagicMock()
    handler.request.headers = {"User-Agent": CLI}
    inner = FileListAPIHandler.get
    while hasattr(inner, "__wrapped__"):
        inner = inner.__wrapped__
    with patch("aird.handlers.api_handlers.get_user_root", return_value="/nowhere"):
        inner(handler, ".aird-vault/root")
    handler.set_status.assert_called_with(403)
    assert handler.write.call_args[0][0]["error"] == "vault_client"


def test_bulk_tickets_never_reach_the_vault(flag_on):
    from aird.handlers.bulk_handlers import BulkTicketHandler

    handler = MagicMock()
    handler.request.body = json.dumps({"op": "GET", "size": 1, "relpath": VAULT_OBJ}).encode()
    inner = BulkTicketHandler.post
    while hasattr(inner, "__wrapped__"):
        inner = inner.__wrapped__
    with patch("aird.handlers.bulk_handlers._parse_bulk_ticket_body", return_value=("GET", 1, "ana")):
        inner(handler)
    handler.set_status.assert_called_with(403)
    assert handler.write.call_args[0][0]["error"] == "vault_client"


def test_webdav_and_smb_never_share_a_folder_holding_the_vault(tmp_path, flag_on):
    from aird.network_share_manager import NetworkShareManager, holds_encrypted_storage

    homes = tmp_path / "homes"
    (homes / "ana" / ".aird-vault" / "root").mkdir(parents=True)
    (homes / "ana" / "data" / "docs").mkdir(parents=True)
    assert holds_encrypted_storage(str(homes))
    assert holds_encrypted_storage(str(homes / "ana"))
    assert holds_encrypted_storage(str(homes / "ana" / ".aird-vault" / "root"))
    assert not holds_encrypted_storage(str(homes / "ana" / "data"))
    share = {"id": "s1", "name": "x", "folder_path": str(homes / "ana"), "protocol": "webdav", "port": 1}
    with patch.object(NetworkShareManager, "_start_webdav", return_value=True) as start:
        assert NetworkShareManager().start_share(share) is False
    start.assert_not_called()


def test_webdav_shares_are_unchanged_with_the_flag_off(tmp_path, flag_off):
    from aird.network_share_manager import holds_encrypted_storage

    (tmp_path / "ana" / ".aird-vault").mkdir(parents=True)
    assert not holds_encrypted_storage(str(tmp_path))


def test_ciphertext_gets_no_type_tags_only_large():
    from aird.next.tags import auto

    assert auto.file_kinds(f"{FOLDER}/{OBJ}", size=1) == set()
    assert auto.file_kinds(f"{FOLDER}/{OBJ}", size=auto.LARGE_BYTES + 1) == {"large"}


# --------------------------------------------------------------------------- wave 3: other sections


def test_references_never_hand_out_a_vault_file(home, flag_on):
    from aird.next.refs import shares

    with patch("aird.core.bulk.paths.user_root_for_username", return_value=str(home / "data")):
        assert shares.owner_file("ana", VAULT_OBJ) is None
        assert shares.owner_file("ana", "docs/a.txt") == str(home / "data" / "docs" / "a.txt")
    assert shares._vault_path(f"/{VAULT_OBJ}") and not shares._vault_path("docs/a.txt")


def test_references_are_unchanged_with_the_flag_off(home, flag_off):
    from aird.next.refs import shares

    plain = home / "data" / ".aird-vault" / FOLDER
    plain.mkdir(parents=True)
    (plain / OBJ).write_bytes(b"plain")
    with patch("aird.core.bulk.paths.user_root_for_username", return_value=str(home / "data")):
        assert shares.owner_file("ana", VAULT_OBJ) == str(plain / OBJ)
    assert not shares._vault_path(VAULT_OBJ)


def test_chat_never_attaches_from_the_vault(home, flag_on):
    from aird.plugins.chat import handlers as chat

    with patch.object(chat, "_try_create_chat_share") as share:
        att, err = chat._chat_attachment_from_source_path(MagicMock(), source_path=VAULT_OBJ, sender_root=str(home), peers=["bo"], name="ana")
    assert att is None and err == (403, "vault_refused")
    share.assert_not_called()


def test_chat_attaches_that_path_as_before_with_the_flag_off(home, flag_off):
    from aird.plugins.chat import handlers as chat

    with patch.object(chat, "_try_create_chat_share", return_value=(None, None)):
        att, err = chat._chat_attachment_from_source_path(MagicMock(), source_path=VAULT_OBJ, sender_root=str(home), peers=["bo"], name="ana")
    assert err is None and att is not None


def _plain_and_vault(tmp_path):
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "a.txt").write_text("a")
    (tmp_path / ".aird-vault" / "root").mkdir(parents=True)
    (tmp_path / ".aird-vault" / "root" / OBJ).write_bytes(b"x")


def test_server_zips_and_listings_skip_the_vault(tmp_path, flag_on):
    from aird.core import zip_download
    from aird.utils.util import get_files_in_directory

    _plain_and_vault(tmp_path)
    dirnames = ["docs", ".aird-vault"]
    zip_download._skip_sensitive(str(tmp_path), dirnames)
    assert dirnames == ["docs"]
    names = [item["name"] for item in get_files_in_directory(str(tmp_path))]
    assert "docs" in names and ".aird-vault" not in names


def test_zips_and_listings_are_unchanged_with_the_flag_off(tmp_path, flag_off):
    from aird.core import zip_download
    from aird.utils.util import get_files_in_directory

    _plain_and_vault(tmp_path)
    dirnames = ["docs", ".aird-vault"]
    zip_download._skip_sensitive(str(tmp_path), dirnames)
    assert dirnames == ["docs", ".aird-vault"]
    assert ".aird-vault" in [item["name"] for item in get_files_in_directory(str(tmp_path))]


def test_mail_never_attaches_a_vault_file(flag_on):
    import asyncio

    from aird.next.mail import files as mail_files

    handler = MagicMock()
    handler.json_body.return_value = {"accountId": "a1", "path": f"/{VAULT_OBJ}"}
    handler.ids.return_value = ["a1"]
    with patch.object(mail_files, "_feature", return_value=True), pytest.raises(ApiError) as caught:
        asyncio.run(mail_files.AttachHandler.post(handler))
    assert caught.value.status_code == 403 and caught.value.code == "vault_refused"
    assert caught.value.extra == {"feature": "attach"}
    handler.take_rate.assert_not_called()


def test_the_worker_scripts_stay_out_of_the_asset_index():
    from aird import assets

    assert {"js/sw.js", "js/sw-e2ee-push.js", "js/sw-e2ee-stream.js"} <= assets._SKIP
