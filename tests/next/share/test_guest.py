"""The guest pages: /shared/<id>, /shared/<id>/verify and a guest's /p2p, as the share handlers serve them."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
from unittest import mock

import tornado.testing
import tornado.web

import aird.constants as constants
from aird.db.shares import insert_share
from aird.handlers.base_handler import BaseHandler
from aird.next import shell
from aird.next.share import guest, p2p
from aird.services.share_service import ShareService
from tests.next.share.support import block, check_wire, files_json, make_build, prepare_database

SECRET = "share-tests-cookie-secret"


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user"} if name else None


class ListPage(_TestAuth, BaseHandler):
    """As SharedListHandler.get."""

    def get(self, sid):
        guest.serve_list(self, sid)


class VerifyPage(_TestAuth, BaseHandler):
    """As TokenVerificationHandler.get: its own access-code page when the build has no guest entry."""

    def get(self, sid):
        if guest.serve_verify(self, sid):
            return
        self.write("access-code page")


class P2PPage(_TestAuth, BaseHandler):
    """As P2PTransferHandler: get() answers page loads too, with the web app's page for people signed in."""

    def shell_eligible(self):
        return False

    def get(self):
        if self.current_user:
            shell.serve_page(self)
            return
        guest.serve_p2p(self, self.get_argument("room", None))


class GuestPagesTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-share-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.root = os.path.join(self.tmp, "root")
        os.makedirs(os.path.join(self.root, "docs", "deep"))
        for rel, body in {"docs/a.txt": "hello", "docs/deep/b.txt": "hi there", "top.txt": "x"}.items():
            with open(os.path.join(self.root, rel), "w") as out:
                out.write(body)
        path = os.path.join(self.tmp, "aird.sqlite3")
        prepare_database(path)
        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch.object(constants, "ROOT_DIR", self.root),
            mock.patch.object(constants, "MULTI_USER", False),
            mock.patch.object(shell, "current_build", lambda: self.build),
            # The web app's page itself is tests/next/test_next_shell.py's.
            mock.patch.object(shell, "render_page", lambda handler, section=None: handler.finish("web app page")),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.build = make_build()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        return tornado.web.Application(
            [(r"/shared/([^/]+)", ListPage), (r"/shared/([^/]+)/verify", VerifyPage), (r"/p2p", P2PPage)],
            cookie_secret=SECRET,
            db_conn=self.db,
            services={"share_service": ShareService()},
        )

    def share(self, sid, paths, **fields):
        insert_share(self.db, sid, "2026-12-01 10:00:00", paths, created_by=fields.pop("created_by", "ana"), **fields)

    def get(self, path, *, user=None, cookies=None):
        headers = {"Sec-Fetch-Dest": "document"}
        if user:
            headers["X-Test-User"] = user
            cookies = {**(cookies or {}), "user": tornado.web.create_signed_value(SECRET, "user", user).decode()}
        if cookies:
            headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
        return self.fetch(path, headers=headers, follow_redirects=False, raise_error=False)

    # --------------------------------------------------------------------- lists

    def test_a_guest_opens_a_link(self):
        self.share("s1", ["docs", "top.txt"], share_type="dynamic")
        response = self.get("/shared/s1")
        page = response.body.decode()
        assert response.code == 200 and response.headers["Content-Type"].startswith("text/html")
        assert response.headers["Cache-Control"] == "no-store" and response.headers["Referrer-Policy"] == "no-referrer"
        assert 'data-section="share" data-view="list" data-share="s1"' in page
        assert "public-share.js" in page and "app.css" in page
        # aird-cli reads the first files-json block: every file, folders expanded.
        assert sorted(files_json(page)) == ["docs/a.txt", "docs/deep/b.txt", "top.txt"]
        data = check_wire("ShareGuestData", block(page, "share-json"))
        assert data["kind"] == "dynamic" and not data["signedIn"] and data["owner"] == "" and not data["canEdit"]
        sizes = {f["path"]: f["size"] for f in data["files"]}
        assert sizes == {"docs/a.txt": 5, "docs/deep/b.txt": 8, "top.txt": 1}
        assert all(isinstance(f["modified"], int) for f in data["files"])
        # No-JavaScript browsers still get download links.
        assert '/shared/s1/file/docs/deep/b.txt?download=1' in page

    def test_missing_files_and_escaping(self):
        self.share("s2", ["gone.txt", "</script><b>.txt"])
        page = self.get("/shared/s2").body.decode()
        assert files_json(page) == ["gone.txt", "</script><b>.txt"]
        data = block(page, "share-json")
        assert [f["size"] for f in data["files"]] == [None, None]
        assert "<b>.txt?download" not in page

    def test_missing_expired_and_refused_links(self):
        response = self.get("/shared/nope")
        assert response.code == 404 and 'data-view="missing"' in response.body.decode()
        self.share("old", ["top.txt"], expiry_date="2020-01-01T00:00:00")
        response = self.get("/shared/old")
        assert response.code == 410 and 'data-view="expired"' in response.body.decode()

        self.share("named", ["top.txt"], allowed_users=["bo"])
        response = self.get("/shared/named")
        assert response.code == 403 and 'data-view="people"' in response.body.decode()
        assert "files-json" not in response.body.decode()
        response = self.get("/shared/named", user="cleo")
        assert response.code == 403 and 'data-view="refused"' in response.body.decode()
        response = self.get("/shared/named", user="bo")
        assert response.code == 200 and files_json(response.body.decode()) == ["top.txt"]
        data = block(response.body.decode(), "share-json")
        assert data["signedIn"] and data["owner"] == "ana"

    def test_editors_are_told_they_can_edit(self):
        self.share("ed", ["top.txt"], allowed_users=["bo"], modify_users=["bo"])
        data = block(self.get("/shared/ed", user="bo").body.decode(), "share-json")
        assert data["canEdit"] is True

    def test_a_token_sign_in_counts(self):
        # aird-cli --token signs in with a Bearer header and sends no login cookie.
        self.share("ed", ["top.txt"], allowed_users=["bo"], modify_users=["bo"])
        response = self.fetch("/shared/ed", headers={"X-Test-User": "bo"}, follow_redirects=False, raise_error=False)
        assert response.code == 200 and files_json(response.body.decode()) == ["top.txt"]
        data = block(response.body.decode(), "share-json")
        assert data["signedIn"] and data["canEdit"] is True

    def test_codes(self):
        self.share("coded", ["top.txt"], secret_token="sesame")
        response = self.get("/shared/coded")
        assert response.code == 302 and response.headers["Location"] == "/shared/coded/verify"
        response = self.get("/shared/coded/verify")
        assert response.code == 200 and 'data-view="verify"' in response.body.decode()
        response = self.get("/shared/coded", cookies={"share_token_coded": "sesame"})
        assert response.code == 200 and files_json(response.body.decode()) == ["top.txt"]
        response = self.get("/shared/coded/verify", cookies={"share_token_coded": "sesame"})
        assert response.code == 302 and response.headers["Location"] == "/shared/coded"
        # A share without a code sends the code page on to the list.
        self.share("open", ["top.txt"])
        assert self.get("/shared/open/verify").headers["Location"] == "/shared/open"
        assert self.get("/shared/nope/verify").code == 404

    def test_tag_shares(self):
        self.share("tagged", [], share_type="tag", tag_name="invoices")
        data = block(self.get("/shared/tagged").body.decode(), "share-json")
        assert data["kind"] == "tag" and data["tag"] == "invoices"

    # ------------------------------------------------------------- no guest entry

    def test_everyone_gets_the_guest_pages(self):
        self.share("s1", ["top.txt"])
        for user in (None, "ana", "cleo"):
            assert b"files-json" in self.get("/shared/s1", user=user).body, user
        assert b"files-json" in self.get("/shared/s1?ui=old").body  # ?ui=old means nothing any more

    def test_without_the_guest_entry(self):
        self.share("s1", ["top.txt"])
        for build in (make_build(with_entry=False), None):
            self.build = build
            response = self.get("/shared/s1")
            assert response.code == 503 and b"files-json" not in response.body
            assert self.get("/p2p").code == 503
            # The access-code page has a fallback of its own.
            assert self.get("/shared/s1/verify").body == b"access-code page"

    def test_theme_cookie(self):
        self.share("s1", ["top.txt"])
        assert '<html lang="en" data-theme="dracula">' in self.get("/shared/s1", cookies={"aird_theme": "dracula"}).body.decode()
        assert "data-theme" not in self.get("/shared/s1", cookies={"aird_theme": "\"><script>"}).body.decode()

    # ----------------------------------------------------------------------- p2p

    def test_p2p_guest_page(self):
        open_room = p2p.create_room(p2p.Peer("p1", "ana", False, p2p.worker_id()), True, None)
        closed = p2p.create_room(p2p.Peer("p2", "ana", False, p2p.worker_id()), False, None)
        page = self.get(f"/p2p?room={open_room.room_id}").body.decode()
        assert 'data-view="p2p"' in page and f'data-room="{open_room.room_id}"' in page and "data-error" not in page
        assert 'data-error="requires_login"' in self.get(f"/p2p?room={closed.room_id}").body.decode()
        assert 'data-error="not_found"' in self.get("/p2p?room=gone").body.decode()
        assert 'data-view="p2p"' in self.get("/p2p").body.decode()
        assert self.get("/p2p", user="ana").body == b"web app page"
