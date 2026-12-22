"""Tags over HTTP: your tags with people and counts, edits, what a tag is on (for its owner and its people), untagging, ABAC names."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
import unittest
from typing import Any
from unittest import mock

import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next.tags import colors

XSRF = "0123456789abcdef0123456789abcdef"
PEOPLE = ("ana", "ben", "cleo")


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class TagsHttpTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-tags-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        path = os.path.join(self.tmp, "aird.sqlite3")
        self.files = os.path.join(self.tmp, "files")
        os.makedirs(os.path.join(self.files, "Photos", "2026"))
        for name in ("Photos/2026/beach.jpg", "notes.txt"):
            with open(os.path.join(self.files, name), "w", encoding="utf-8") as handle:
                handle.write("x")
        from aird.db import init_db
        from aird.next import lists, polls
        from aird.plugins.collab.schema import ensure_collab_schema

        conn = sqlite3.connect(path)
        init_db(conn)
        ensure_collab_schema(conn)
        lists.ensure_schema(conn)
        polls.ensure_schema(conn)
        for name in PEOPLE:
            conn.execute(
                "INSERT INTO users (username, password_hash, role, created_at, active) VALUES (?,?,?,?,1)",
                (name, "-", "user", "2026-01-01T00:00:00+00:00"),
            )
        conn.commit()
        conn.close()
        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch.object(constants, "ROOT_DIR", self.files),
            mock.patch.object(constants, "MULTI_USER", False),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        from aird.next.tags import routes

        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def call(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana", expect: int | None = None) -> Any:
        headers = {"Accept": "application/json"}
        if user:
            headers["X-Test-User"] = user
        if method != "GET":
            headers["Cookie"] = f"_xsrf={XSRF}"
            headers["X-XSRFToken"] = XSRF
            body = json.dumps(body if body is not None else {})
        response = self.fetch(path, method=method, body=body, headers=headers, follow_redirects=False, raise_error=False, allow_nonstandard_methods=True)
        data = json.loads(response.body) if response.body else None
        if expect is not None:
            assert response.code == expect, (response.code, data)
        return data

    def make(self, name: str, *, user: str = "ana", **props: Any) -> dict[str, Any]:
        return self.call("/api/next/tags", "POST", {"name": name, **props}, user=user, expect=201)

    def link(self, tag_id: int, kind: str, key: str) -> None:
        with self.db:
            self.db.execute("INSERT INTO user_tag_links (tag_id, kind, resource_key) VALUES (?,?,?)", (tag_id, kind, key))


class ColorsTest(unittest.TestCase):
    def test_tokens(self):
        assert colors.token_of("#6366f1") == "indigo" and colors.token_of("#10b981") == "teal"
        assert colors.token_of("#0ea5e9") == "cyan" and colors.token_of("#abc") == "blue"
        assert colors.token_of("#777777") == "neutral" and colors.token_of("junk") == "neutral"
        assert colors.hex_of("rose") == "#f43f5e" and colors.hex_of("#ff0000") is None


class TagsTest(TagsHttpTest):
    def test_signed_out(self):
        assert self.call("/api/next/tags", user=None) == {"error": "auth_required"}

    def test_create_edit_share_delete(self):
        first = self.call("/api/next/tags", expect=200)
        assert {name: first[name] for name in ("tags", "shared", "abac")} == {"tags": [], "shared": [], "abac": []}
        # Every automatic tag is listed (aird.next.tags.auto), with nothing on it yet.
        assert [rule["key"] for rule in first["auto"]][:3] == ["chat-attachment", "email-attachment", "voice-note"]
        assert all(rule["count"] == 0 and rule["on"] for rule in first["auto"])
        family = self.make("Family", color="rose")
        assert family["name"] == "Family" and family["color"] == "rose" and family["people"] == []
        assert family["counts"] == {"files": 0, "polls": 0, "lists": 0, "meetings": 0}
        auto = self.make("  Work   stuff ")
        assert auto["name"] == "Work stuff" and auto["color"] in colors.TOKENS

        assert self.call("/api/next/tags", "POST", {"name": "family"}, expect=409)["detail"] == "name"
        assert self.call("/api/next/tags", "POST", {"name": "x" * 65}, expect=400)["detail"] == "name"
        assert self.call("/api/next/tags", "POST", {"name": "Ok", "color": "#ff0000"}, expect=400)["detail"] == "color"

        shared = self.call(f"/api/next/tags/{family['id']}", "PATCH", {"people": ["ben", "ana", "ben"], "name": "Home"}, expect=200)
        assert shared["people"] == ["ben"] and shared["name"] == "Home"
        assert self.call(f"/api/next/tags/{family['id']}", "PATCH", {"people": ["nobody"]}, expect=400)["detail"] == "people"
        assert self.call(f"/api/next/tags/{family['id']}", "PATCH", {"name": "work STUFF"}, expect=409)["error"] == "conflict"
        # Ben sees it as shared with him; Cleo sees nothing, and can't change it.
        assert self.call("/api/next/tags", user="ben")["shared"] == [
            {"id": family["id"], "name": "Home", "owner": "ana", "color": "rose", "counts": shared["counts"]}
        ]
        assert self.call(f"/api/next/tags/{family['id']}", "PATCH", {"name": "Mine"}, user="ben", expect=404)["error"] == "not_found"

        self.link(family["id"], "file", "notes.txt")
        assert self.call(f"/api/next/tags/{family['id']}", "DELETE", expect=200) == {"deleted": True}
        assert [tag["name"] for tag in self.call("/api/next/tags")["tags"]] == ["Work stuff"]
        assert self.call("/api/next/tags", user="ben")["shared"] == []
        assert self.db.execute("SELECT COUNT(*) FROM user_tag_links WHERE tag_id = ?", (family["id"],)).fetchone()[0] == 0
        assert self.db.execute("SELECT COUNT(*) FROM user_tag_members WHERE tag_id = ?", (family["id"],)).fetchone()[0] == 0


class ItemsTest(TagsHttpTest):
    def test_what_a_tag_is_on(self):
        tag = self.make("Trip", people=["ben"])
        self.link(tag["id"], "file", "Photos")
        self.link(tag["id"], "file", "notes.txt")
        self.link(tag["id"], "file", "gone.pdf")
        with self.db:
            self.db.execute(
                "INSERT INTO polls (id, organizer, question, visibility, allow_multi, created_at, updated_at) VALUES ('p1','ana','Where?','private',0,'2026-12-10T00:00:00+00:00','2026-12-10T00:00:00+00:00')"
            )
            self.db.execute(
                "INSERT INTO polls (id, organizer, question, visibility, allow_multi, created_at, updated_at) VALUES ('p2','cleo','Cleo only','private',0,'2026-12-10T00:00:00+00:00','2026-12-10T00:00:00+00:00')"
            )
        self.link(tag["id"], "poll", "p1")
        self.link(tag["id"], "poll", "p2")
        self.link(tag["id"], "list", "deleted-list")

        mine = self.call(f"/api/next/tags/{tag['id']}/items", expect=200)
        assert mine["tag"] == {"id": tag["id"], "name": "Trip", "owner": "ana", "mine": True, "color": tag["color"], "people": ["ben"]}
        assert [(f["path"], f["folder"], f["exists"]) for f in mine["files"]] == [("Photos", True, True), ("gone.pdf", False, False), ("notes.txt", False, True)]
        assert mine["files"][0]["url"] == "/files/Photos/"
        # Cleo's private poll isn't Ana's to see; the deleted list shows (to Ana) so she can untag it.
        assert [(p["key"], p["title"], p["url"]) for p in mine["polls"]] == [("p1", "Where?", "/polls?id=p1")]
        assert mine["lists"] == [{"key": "deleted-list", "title": "", "url": "", "exists": False}]
        assert self.call("/api/next/tags")["tags"][0]["counts"] == {"files": 3, "polls": 2, "lists": 1, "meetings": 0}

        # Ben is on the tag: Ana's things, through her files; nothing gone, no people list.
        his = self.call(f"/api/next/tags/{tag['id']}/items", user="ben", expect=200)
        assert "people" not in his["tag"] and his["tag"]["mine"] is False
        assert [f["url"] for f in his["files"]] == ["/files/@ana/Photos/", "/files/@ana/notes.txt"]
        assert [p["key"] for p in his["polls"]] == ["p1"] and his["lists"] == []
        assert self.call(f"/api/next/tags/{tag['id']}/items", user="cleo", expect=404)["error"] == "not_found"

        # Untagging is Ana's.
        untag = f"/api/next/tags/{tag['id']}/items?kind=file&key=gone.pdf"
        assert self.call(untag, "DELETE", user="ben", expect=404)
        assert self.call(untag, "DELETE", expect=200) == {"removed": True}
        assert self.call(untag, "DELETE", expect=404)
        assert self.call(f"/api/next/tags/{tag['id']}/items?kind=folder&key=x", "DELETE", expect=400)["detail"] == "item"

    def test_abac_tags(self):
        from aird.db.resource_tags import insert_resource_tag

        insert_resource_tag(self.db, tag="photos", glob_pattern="/Photos/**", priority=0, created_by="adam")
        overview = self.call("/api/next/tags")
        assert overview["abac"] == [{"name": "photos", "color": "neutral"}]
        found = self.call("/api/next/tags/abac?name=photos", expect=200)
        assert found["tag"] == {"name": "photos", "color": "neutral", "abac": True}
        assert [(f["path"], f["folder"]) for f in found["files"]] == [("Photos", True), ("Photos/2026", True), ("Photos/2026/beach.jpg", False)]
        assert found["files"][2]["url"] == "/files/Photos/2026/beach.jpg" and found["truncated"] is False
        assert self.call("/api/next/tags/abac?name=nope", expect=404)["error"] == "not_found"
