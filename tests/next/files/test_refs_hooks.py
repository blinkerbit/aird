"""Files and references: hooks on every file route, automatic tags on listings, and the file kind's endpoints.

A fresh database and homes per test (tests/next/refs/support.py World), the
real Files routes behind a test sign-in, and nothing sent anywhere.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
import time
from typing import Any
from unittest import mock

import pytest
import tornado.testing
import tornado.web

from tests.next.refs.support import XSRF, World, write_file


def _home(owner: str) -> str:
    from aird.core.bulk.paths import user_root_for_username

    return user_root_for_username(owner)


def _auto(conn: sqlite3.Connection, owner: str, path: str) -> list[str]:
    from aird.next.tags import auto

    return auto.state_tags_for(conn, owner, "file", [path]).get(path, [])


def _mint(conn: sqlite3.Connection, owner: str, path: str) -> str:
    from aird.next.refs import registry

    return registry.mint(conn, kind="file", target_id=path, owner=owner, title=os.path.basename(path))


def _target(conn: sqlite3.Connection, name: str) -> str:
    from aird.next.refs import registry

    row = registry.lookup(conn, "file", name)
    assert row is not None
    return str(row["target_id"])


def _resolve(conn: sqlite3.Connection, viewer: str, name: str) -> dict[str, Any]:
    from aird.next.refs import resolve

    return resolve.resolve_one(conn, viewer, "file", name)


@pytest.fixture
def world():
    w = World()
    w.start()
    yield w
    w.stop()


@pytest.fixture
def conn(world):
    c = world.connect()
    yield c
    c.close()


# --------------------------------------------------------------------------- the hooks themselves


class TestOwnerPath:
    def test_own_paths_are_the_persons(self):
        from aird.next.files.hooks import owner_path

        assert owner_path("ben", "/Work//a.pdf/") == ("ben", "Work/a.pdf")
        assert owner_path("ben", "Work\\a.pdf") == ("ben", "Work/a.pdf")

    def test_at_owner_paths_are_the_tag_owners(self):
        from aird.next.files.hooks import owner_path

        assert owner_path("ben", "@ana/Shared/c.txt") == ("ana", "Shared/c.txt")

    def test_literal_paths_never_read_an_owner(self):
        from aird.next.files.hooks import owner_path

        assert owner_path("ben", "@ana/x.txt", literal=True) == ("ben", "@ana/x.txt")

    def test_upload_rel_is_the_folder_and_the_name(self):
        from aird.next.files.hooks import upload_rel

        assert upload_rel("/Work/", "../evil/a.pdf") == "Work/a.pdf"
        assert upload_rel("", "a.pdf") == "a.pdf"


class TestHooks:
    def test_written_tags_what_the_file_is(self, world, conn):
        from aird.next.files import hooks

        full = write_file(world, "ana", "Docs/plan.pdf", b"%PDF-1.4")
        assert hooks.written("ana", "Docs/plan.pdf", full)
        assert "document" in _auto(conn, "ana", "Docs/plan.pdf")

    def test_written_for_a_tag_owners_file_tags_the_owners(self, world, conn):
        from aird.next.files import hooks

        full = write_file(world, "ana", "Shared/notes.txt", b"hi")
        assert hooks.written("ben", "@ana/Shared/notes.txt", full)
        assert "document" in _auto(conn, "ana", "Shared/notes.txt")
        assert _auto(conn, "ben", "@ana/Shared/notes.txt") == []

    def test_written_needs_the_file(self, world):
        from aird.next.files import hooks

        assert not hooks.written("ana", "gone.pdf", os.path.join(world.tmp, "nowhere.pdf"))

    def test_moved_carries_tags_names_and_titles(self, world, conn):
        from aird.next.files import hooks
        from aird.next.tags import auto

        write_file(world, "ana", "a.pdf", b"%PDF")
        auto.apply(conn, "ana", "chat-attachment", "file", "a.pdf", {"kind": "chat.conversation", "id": "c1", "title": "Family"})
        name = _mint(conn, "ana", "a.pdf")
        os.rename(os.path.join(_home("ana"), "a.pdf"), os.path.join(_home("ana"), "b.pdf"))
        assert hooks.moved("ana", "a.pdf", "b.pdf")
        assert _target(conn, name) == "b.pdf"
        assert "chat-attachment" in _auto(conn, "ana", "b.pdf")
        assert _auto(conn, "ana", "a.pdf") == []
        answer = _resolve(conn, "ana", name)
        assert answer["state"] == "ok" and answer["title"] == "b.pdf"
        assert any(topic == "refs" for _user, topic, _changed in world.published)

    def test_moved_folder_takes_its_contents(self, world, conn):
        from aird.next.files import hooks
        from aird.next.tags import auto

        write_file(world, "ana", "Work/Q1/a.pdf", b"%PDF")
        auto.apply(conn, "ana", "email-attachment", "file", "Work/Q1/a.pdf")
        name = _mint(conn, "ana", "Work/Q1/a.pdf")
        assert hooks.moved("ana", "Work", "Archive/Work")
        assert _target(conn, name) == "Archive/Work/Q1/a.pdf"
        assert "email-attachment" in _auto(conn, "ana", "Archive/Work/Q1/a.pdf")

    def test_moved_into_someone_elses_files_leaves_yours(self, world, conn):
        from aird.next.files import hooks
        from aird.next.tags import auto

        write_file(world, "ben", "x.pdf", b"%PDF")
        auto.apply(conn, "ben", "chat-attachment", "file", "x.pdf")
        name = _mint(conn, "ben", "x.pdf")
        assert hooks.moved("ben", "x.pdf", "@ana/In/x.pdf")
        assert _auto(conn, "ben", "x.pdf") == []
        assert _target(conn, name) == "x.pdf"  # not ben's any more: the reference reads "Moved or deleted"

    def test_deleted_drops_tags_and_keeps_references_as_gone(self, world, conn):
        from aird.next.files import hooks
        from aird.next.tags import auto

        full = write_file(world, "ana", "Old/a.pdf", b"%PDF")
        auto.apply(conn, "ana", "chat-attachment", "file", "Old/a.pdf")
        name = _mint(conn, "ana", "Old/a.pdf")
        shutil.rmtree(os.path.dirname(full))
        assert hooks.deleted("ana", "Old")
        assert _auto(conn, "ana", "Old/a.pdf") == []
        assert _resolve(conn, "ana", name)["state"] == "gone"

    def test_copied_gets_type_tags_not_history(self, world, conn):
        from aird.next.files import hooks
        from aird.next.tags import auto

        src = write_file(world, "ana", "a.pdf", b"%PDF")
        hooks.written("ana", "a.pdf", src)
        auto.apply(conn, "ana", "chat-attachment", "file", "a.pdf")
        dst = os.path.join(_home("ana"), "copy.pdf")
        shutil.copy2(src, dst)
        assert hooks.copied("ana", "a.pdf", "copy.pdf", dst)
        tags = _auto(conn, "ana", "copy.pdf")
        assert "document" in tags and "chat-attachment" not in tags

    def test_a_file_never_tagged_still_gets_its_type_when_copied(self, world, conn):
        from aird.next.files import hooks

        src = write_file(world, "ana", "raw.txt", b"x")
        dst = os.path.join(_home("ana"), "raw2.txt")
        shutil.copy2(src, dst)
        assert hooks.copied("ana", "raw.txt", "raw2.txt", dst)
        assert "document" in _auto(conn, "ana", "raw2.txt")

    def test_hooks_never_raise(self, world):
        from aird.next.files import hooks

        with mock.patch("aird.next.files.hooks._connect", side_effect=RuntimeError("db down")):
            assert hooks.moved("ana", "a", "b") is False
            assert hooks.deleted("ana", "a") is False
        with mock.patch("aird.next.tags.auto.file_changed", side_effect=RuntimeError("boom")):
            full = write_file(world, "ana", "z.txt")
            assert hooks.written("ana", "z.txt", full) is False

    def test_no_database_means_nothing_to_do(self, world):
        import aird.constants as constants
        from aird.next.files import hooks

        with mock.patch.object(constants, "DB_PATH", None):
            assert hooks.deleted("ana", "a.pdf") is False

    def test_uploaded_tags_the_upload(self, world, conn):
        from aird.handlers.file_op_handlers import finalize_upload_to_disk

        staged = os.path.join(world.tmp, "staged.part")
        with open(staged, "wb") as handle:
            handle.write(b"%PDF-1.4 upload")
        os.makedirs(os.path.join(_home("ana"), "In"), exist_ok=True)
        ok, status, _msg = finalize_upload_to_disk(
            upload_dir="In", filename="report.pdf", temp_path=staged, user_root=_home("ana"), username="ana",
            db_conn=conn, quota_service=None, audit_service=None, remote_ip=None, upload_bytes=len(b"%PDF-1.4 upload"),
        )
        assert ok and status == 200
        assert "document" in _auto(conn, "ana", "In/report.pdf")

    def test_a_failing_hook_never_fails_an_upload(self, world, conn):
        from aird.handlers.file_op_handlers import finalize_upload_to_disk

        staged = os.path.join(world.tmp, "staged2.part")
        with open(staged, "wb") as handle:
            handle.write(b"data")
        with mock.patch("aird.next.files.hooks.uploaded", side_effect=RuntimeError("boom")):
            ok, status, _msg = finalize_upload_to_disk(
                upload_dir="", filename="a.txt", temp_path=staged, user_root=_home("ana"), username="ana",
                db_conn=conn, quota_service=None, audit_service=None, remote_ip=None, upload_bytes=4,
            )
        assert ok and status == 200
        assert os.path.isfile(os.path.join(_home("ana"), "a.txt"))


# --------------------------------------------------------------------------- through the real routes


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class FilesRoutesTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.world = World()
        self.world.start()
        self.addCleanup(self.world.stop)
        self.db = self.world.connect()
        self.addCleanup(self.db.close)
        allowed = mock.patch("aird.plugins.access.user_may_use_plugin", side_effect=lambda plugin, user, conn: user != "nofiles")
        allowed.start()
        self.addCleanup(allowed.stop)
        # The search's time budget is for a busy server; tests on a loaded machine get room.
        roomy = mock.patch("aird.next.files.refs.BUDGET_S", 30.0)
        roomy.start()
        self.addCleanup(roomy.stop)
        super().setUp()

    def get_app(self):
        from aird.handlers import file_op_handlers as ops
        from aird.handlers.api_handlers import FileListAPIHandler
        from aird.next.files import routes
        from tests.handler_helpers import _default_services

        table: list[tuple[str, type]] = [
            (r"/rename", ops.RenameHandler),
            (r"/move", ops.MoveHandler),
            (r"/copy", ops.CopyHandler),
            (r"/delete", ops.DeleteHandler),
            (r"/edit", ops.EditHandler),
            (r"/api/bulk", ops.BulkHandler),
            (r"/api/files/(.*)", FileListAPIHandler),
            *routes(),
        ]
        wrapped = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in table]
        return tornado.web.Application(wrapped, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db,
                                       services=_default_services(), login_url="/login")

    def send(self, path: str, method: str = "POST", body: Any = None, *, user: str = "ana", form: bool = False):
        headers = {"Accept": "application/json", "X-Test-User": user, "Cookie": f"_xsrf={XSRF}", "X-XSRFToken": XSRF}
        if method == "GET":
            return self.fetch(path, method="GET", headers=headers, raise_error=False, follow_redirects=False)
        if form:
            from urllib.parse import urlencode

            headers["Content-Type"] = "application/x-www-form-urlencoded"
            data = urlencode(body or {})
        else:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body or {})
        return self.fetch(path, method=method, body=data, headers=headers, raise_error=False, follow_redirects=False)

    def json(self, response) -> Any:
        return json.loads(response.body)

    # -- hooks on the routes

    def test_rename_route_moves_tags_and_references(self):
        from aird.next.tags import auto

        write_file(self.world, "ana", "a.pdf", b"%PDF")
        auto.apply(self.db, "ana", "chat-attachment", "file", "a.pdf")
        name = _mint(self.db, "ana", "a.pdf")
        response = self.send("/rename", body={"path": "a.pdf", "new_name": "b.pdf"}, form=True)
        assert response.code == 200, response.body
        assert _target(self.db, name) == "b.pdf"
        assert "chat-attachment" in _auto(self.db, "ana", "b.pdf")

    def test_move_route_moves_folders_with_their_contents(self):
        from aird.next.tags import auto

        write_file(self.world, "ana", "Work/a.pdf", b"%PDF")
        os.makedirs(os.path.join(_home("ana"), "Archive"), exist_ok=True)
        auto.apply(self.db, "ana", "chat-attachment", "file", "Work/a.pdf")
        name = _mint(self.db, "ana", "Work/a.pdf")
        response = self.send("/move", body={"path": "Work", "dest": "Archive/Work"}, form=True)
        assert response.code == 200, response.body
        assert _target(self.db, name) == "Archive/Work/a.pdf"
        assert "chat-attachment" in _auto(self.db, "ana", "Archive/Work/a.pdf")

    def test_copy_route_tags_the_copy_by_type_only(self):
        from aird.next.tags import auto

        write_file(self.world, "ana", "a.pdf", b"%PDF")
        auto.apply(self.db, "ana", "chat-attachment", "file", "a.pdf")
        response = self.send("/copy", body={"path": "a.pdf", "dest": "b.pdf"}, form=True)
        assert response.code == 200, response.body
        tags = _auto(self.db, "ana", "b.pdf")
        assert "document" in tags and "chat-attachment" not in tags

    def test_delete_route_drops_tags(self):
        from aird.next.tags import auto

        write_file(self.world, "ana", "a.pdf", b"%PDF")
        auto.apply(self.db, "ana", "chat-attachment", "file", "a.pdf")
        response = self.send("/delete", body={"path": "a.pdf"}, form=True)
        assert response.code == 200, response.body
        assert _auto(self.db, "ana", "a.pdf") == []

    def test_bulk_delete_drops_tags(self):
        from aird.next.tags import auto

        write_file(self.world, "ana", "x/a.pdf", b"%PDF")
        auto.apply(self.db, "ana", "chat-attachment", "file", "x/a.pdf")
        response = self.send("/api/bulk", body={"action": "delete", "paths": ["x"]})
        assert response.code == 200, response.body
        assert self.json(response)["ok"] is True
        assert _auto(self.db, "ana", "x/a.pdf") == []

    def test_edit_route_tags_what_it_saved(self):
        write_file(self.world, "ana", "notes.txt", b"old")
        response = self.send("/edit", body={"path": "notes.txt", "content": "new"})
        assert response.code == 200, response.body
        assert "document" in _auto(self.db, "ana", "notes.txt")

    def test_a_failing_hook_never_fails_a_rename(self):
        write_file(self.world, "ana", "a.txt", b"x")
        with mock.patch("aird.next.files.hooks.moved", side_effect=RuntimeError("boom")):
            response = self.send("/rename", body={"path": "a.txt", "new_name": "b.txt"}, form=True)
        assert response.code == 200, response.body
        assert os.path.isfile(os.path.join(_home("ana"), "b.txt"))

    # -- automatic tags on the listing

    def test_listing_shows_automatic_tags_with_origins(self):
        from aird.next.tags import auto

        write_file(self.world, "ana", "a.pdf", b"%PDF")
        write_file(self.world, "ana", "plain.bin", b"\0")
        auto.apply(self.db, "ana", "chat-attachment", "file", "a.pdf", {"kind": "chat.conversation", "id": "c1", "title": "Family"})
        auto.apply(self.db, "ana", "document", "file", "a.pdf")
        listing = self.json(self.send("/api/files/", "GET"))
        rows = {row["name"]: row for row in listing["files"]}
        shown = {tag["key"]: tag for tag in rows["a.pdf"]["auto_tags"]}
        assert set(shown) == {"chat-attachment", "document"}
        assert shown["chat-attachment"]["origin"]["title"] == "Family"
        assert shown["chat-attachment"]["at"]
        assert shown["document"]["origin"] is None
        assert rows["plain.bin"]["auto_tags"] == []
        assert listing["auto_hidden"] is False
        assert set(listing["auto_tag_ids"]) == {"chat-attachment", "document"}

    def test_listing_leaves_out_tags_taken_off_by_hand_and_switched_off(self):
        from aird.next.tags import auto

        write_file(self.world, "ana", "a.pdf", b"%PDF")
        auto.apply(self.db, "ana", "chat-attachment", "file", "a.pdf")
        auto.apply(self.db, "ana", "document", "file", "a.pdf")
        auto.remove_by_hand(self.db, "ana", "chat-attachment", "file", "a.pdf")
        auto.set_off(self.db, "ana", "document", True)
        listing = self.json(self.send("/api/files/", "GET"))
        rows = {row["name"]: row for row in listing["files"]}
        assert rows["a.pdf"]["auto_tags"] == []

    def test_listing_hides_them_when_the_person_asked(self):
        from aird.next.core import settings
        from aird.next.tags import auto

        write_file(self.world, "ana", "a.pdf", b"%PDF")
        auto.apply(self.db, "ana", "document", "file", "a.pdf")
        settings.put_setting(self.db, "ana", auto.HIDE_SETTING, True, 0)
        listing = self.json(self.send("/api/files/", "GET"))
        assert listing["auto_hidden"] is True
        assert all("auto_tags" not in row for row in listing["files"])

    def test_listing_never_fails_over_automatic_tags(self):
        write_file(self.world, "ana", "a.pdf", b"%PDF")
        with mock.patch("aird.next.tags.auto.state_tags_for", side_effect=RuntimeError("boom")):
            response = self.send("/api/files/", "GET")
        assert response.code == 200
        assert [row["name"] for row in self.json(response)["files"]] == ["a.pdf"]

    def test_listing_of_someone_elses_tagged_files_says_shared_with_me(self):
        from aird.db.user_tags import ensure_tag_tables

        ensure_tag_tables(self.db)
        write_file(self.world, "ana", "Shared/c.txt", b"x")
        cur = self.db.execute(
            "INSERT INTO user_tags (owner_username, name, color, access, created_at) VALUES (?,?,?,?,?)",
            ("ana", "project", "#6366f1", "read", "2026-01-01T00:00:00+00:00"),
        )
        tag_id = int(cur.lastrowid)
        self.db.execute("INSERT INTO user_tag_members (tag_id, username) VALUES (?, ?)", (tag_id, "ben"))
        for key in ("Shared", "Shared/c.txt"):
            self.db.execute("INSERT INTO user_tag_links (tag_id, kind, resource_key) VALUES (?, 'file', ?)", (tag_id, key))
        self.db.commit()
        response = self.send("/api/files/@ana/Shared", "GET", user="ben")
        assert response.code == 200, response.body
        rows = {row["name"]: row for row in self.json(response)["files"]}
        assert [tag["key"] for tag in rows["c.txt"]["auto_tags"]] == ["shared-with-me"]

    # -- the file kind's endpoints

    def test_find_by_name_best_first(self):
        write_file(self.world, "ana", "q3-report.pdf", b"a")
        write_file(self.world, "ana", "Old/report-q3-draft.pdf", b"b")
        write_file(self.world, "ana", "Old/unrelated.txt", b"c")
        write_file(self.world, "ana", ".hidden/q3-report-secret.pdf", b"d")
        found = self.json(self.send("/api/next/files/find?q=Q3%20report", "GET"))
        paths = [item["path"] for item in found["files"]]
        assert paths[0] == "q3-report.pdf"
        assert "Old/report-q3-draft.pdf" in paths
        assert all(".hidden" not in path for path in paths)
        assert "Old/unrelated.txt" not in paths
        assert found["partial"] is False
        first = found["files"][0]
        assert first["name"] == "q3-report.pdf" and first["size"] == 1 and first["folder"] == ""

    def test_find_with_nothing_typed_is_recent_files(self):
        old = write_file(self.world, "ana", "old.txt", b"a")
        new = write_file(self.world, "ana", "Deep/er/new.txt", b"b")
        os.utime(old, (time.time() - 86400, time.time() - 86400))
        os.utime(new, (time.time(), time.time()))
        found = self.json(self.send("/api/next/files/find?q=&limit=1", "GET"))
        assert [item["path"] for item in found["files"]] == ["Deep/er/new.txt"]

    def test_the_file_kind_needs_files(self):
        assert self.send("/api/next/files/find?q=a", "GET", user="nofiles").code == 403
        assert self.send("/api/next/files/stat?path=a", "GET", user="nofiles").code == 403

    def test_find_offers_only_your_own_files(self):
        write_file(self.world, "ben", "bens-secret.txt", b"a")
        found = self.json(self.send("/api/next/files/find?q=secret", "GET"))
        assert found["files"] == []

    def test_find_walks_mounted_folders_too(self):
        mounted = tempfile.mkdtemp(prefix="aird-mount-")
        self.addCleanup(shutil.rmtree, mounted, True)
        with open(os.path.join(mounted, "cloud-photo.jpg"), "wb") as handle:
            handle.write(b"x")
        with mock.patch("aird.core.browse_paths.mounts_for_username", return_value=[{"mount_name": "OneDrive", "host_path": mounted}]):
            found = self.json(self.send("/api/next/files/find?q=cloud", "GET"))
        assert [item["path"] for item in found["files"]] == ["OneDrive/cloud-photo.jpg"]

    def test_find_stops_within_its_budget(self):
        from aird.next.files.refs import find_files

        for index in range(30):
            write_file(self.world, "ana", f"many/f{index}.txt", b"x")
        found = find_files(_home("ana"), [], "f", 50, max_visited=10)
        assert found["partial"] is True
        assert len(found["files"]) < 30

    def test_stat_of_your_own_file(self):
        write_file(self.world, "ana", "Work/a.pdf", b"12345")
        info = self.json(self.send("/api/next/files/stat?path=Work/a.pdf", "GET"))
        assert info == {"path": "Work/a.pdf", "name": "a.pdf", "size": 5, "modified": info["modified"], "folder": "Work"}
        assert info["modified"] > 0

    def test_stat_of_what_isnt_there_or_isnt_yours(self):
        assert self.send("/api/next/files/stat?path=nope.pdf", "GET").code == 404
        write_file(self.world, "ana", "x.pdf", b"1")
        assert self.send("/api/next/files/stat?path=@ana/x.pdf", "GET", user="ben").code == 404
        assert self.send("/api/next/files/stat?path=../x.pdf", "GET").code == 404

    def test_relink_points_a_moved_reference_at_the_file(self):
        write_file(self.world, "ana", "a.pdf", b"%PDF")
        name = _mint(self.db, "ana", "a.pdf")
        os.rename(os.path.join(_home("ana"), "a.pdf"), os.path.join(_home("ana"), "found-again.pdf"))
        assert _resolve(self.db, "ana", name)["state"] == "gone"
        response = self.send("/api/next/files/relink", body={"name": name, "path": "found-again.pdf"})
        assert response.code == 200, response.body
        assert self.json(response) == {"name": name, "path": "found-again.pdf", "title": "found-again.pdf"}
        answer = _resolve(self.db, "ana", name)
        assert answer["state"] == "ok" and answer["title"] == "found-again.pdf"

    def test_relink_is_for_the_references_owner_and_their_own_files(self):
        write_file(self.world, "ana", "a.pdf", b"%PDF")
        write_file(self.world, "ben", "b.pdf", b"%PDF")
        name = _mint(self.db, "ana", "a.pdf")
        assert self.send("/api/next/files/relink", body={"name": name, "path": "b.pdf"}, user="ben").code == 404
        assert self.send("/api/next/files/relink", body={"name": name, "path": "missing.pdf"}).code == 404
        assert self.send("/api/next/files/relink", body={"name": name, "path": ""}).code == 400
        assert _target(self.db, name) == "a.pdf"


# --------------------------------------------------------------------------- booking


def test_a_new_booking_tags_the_hosts_event(world, conn):
    from aird.next.booking import service
    from aird.next.tags import auto

    service._tag_booking("ana", "bk1", "ev1", "Intro call with Ravi")
    found = auto.matches(conn, "ana", "booking")
    assert found["event"][0]["key"] == "ev1"
    origin = found["event"][0]["origin"]
    assert origin == {"kind": "booking.booking", "id": "bk1", "title": "Intro call with Ravi", "url": "/booking?booking=bk1"}


def test_the_booking_tag_never_fails_a_booking(world):
    from aird.next.booking import service

    with mock.patch("aird.next.tags.auto.apply", side_effect=RuntimeError("boom")):
        service._tag_booking("ana", "bk1", "ev1", "x")  # no exception
