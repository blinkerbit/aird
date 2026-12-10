"""The Received JSON: what others sent you, your tags on it, hiding chat files, and the P2P access check."""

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
from aird.db.user_tags import add_link, create_tag
from aird.next import flags
from aird.next.share import handlers, received, routes
from tests.next.share.support import check_wire, prepare_database

XSRF = "0123456789abcdef0123456789abcdef"


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


def _signed_in(handler: type) -> type:
    return type(handler.__name__, (_TestAuth, handler), {})


class ReceivedApiTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-received-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        path = os.path.join(self.tmp, "aird.sqlite3")
        prepare_database(path)
        self.old_flags = {"file_share": True, "p2p_transfer": True}
        for patcher in (
            mock.patch.object(constants, "DB_PATH", path),
            mock.patch.object(flags, "enabled", lambda name: name == flags.NEXT_SHELL),
            mock.patch("aird.utils.util.is_feature_enabled", lambda name, default=False: self.old_flags.get(name, default)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        table = [(pattern, _signed_in(handler)) for pattern, handler in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def call(self, path, method="GET", body=None, *, user="bo", expect=None):
        headers = {"Accept": "application/json"}
        if user:
            headers["X-Test-User"] = user
        if method != "GET":
            headers["Cookie"] = f"_xsrf={XSRF}"
            headers["X-XSRFToken"] = XSRF
        payload = json.dumps(body) if body is not None else ("{}" if method in ("POST", "PUT") else None)
        response = self.fetch(path, method=method, body=payload, headers=headers, raise_error=False)
        data = json.loads(response.body) if response.body else None
        if response.code >= 400:
            check_wire("ApiError", data)
        elif expect:
            check_wire(expect, data)
        return response, data

    def share(self, sid, paths, **fields):
        insert_share(self.db, sid, fields.pop("created", "2026-12-01 10:00:00"), paths, created_by=fields.pop("created_by", "ana"), **fields)

    # ------------------------------------------------------------------- the list

    def test_only_shares_that_name_you(self):
        self.share("named", ["docs/report.pdf", "photos"], allowed_users=["bo"], created="2026-12-02 09:00:00")
        self.share("live", ["photos"], share_type="dynamic", modify_users=["bo"], allowed_users=["bo"])
        self.share("public", ["secret-plan.txt"])  # a public link names nobody: not in bo's list
        self.share("mine", ["x.txt"], allowed_users=["ana"], created_by="bo")  # bo's own share
        self.share("gone", ["y.txt"], allowed_users=["bo"], expiry_date="2020-01-01T00:00:00")
        self.share("tagged", [], share_type="tag", tag_name="invoices", allowed_users=["bo"])
        response, data = self.call("/api/share/received", expect="ShareReceivedList")
        assert response.code == 200 and data["mail"] == "off" and data["truncated"] is False
        names = [(item["name"], item["shareId"]) for item in data["items"]]
        assert ("report.pdf", "named") in names and ("photos", "live") in names and ("invoices", "tagged") in names
        assert not any(sid in ("public", "mine", "gone") for _name, sid in names)
        report = next(item for item in data["items"] if item["name"] == "report.pdf")
        assert report["href"] == "/shared/named" and report["detail"] == "docs/report.pdf"
        assert report["kind"] == "file" and report["sender"] == "ana" and "canEdit" not in report
        live = next(item for item in data["items"] if item["shareId"] == "live")
        assert live["kind"] == "folder" and live["href"] == "/shared/live" and live["canEdit"] is True
        assert data["items"][0]["shareId"] == "named"  # newest first

    def test_tag_grants_and_chat(self):
        tag = create_tag(self.db, owner_username="ana", name="Team", access="write")
        self.db.execute("INSERT INTO user_tag_members (tag_id, username) VALUES (?, 'bo')", (int(tag["id"]),))
        self.db.commit()
        add_link(self.db, int(tag["id"]), owner_username="ana", kind="file", resource_key="plans/q1.xlsx")
        chat = [received._item(key="chat:m1:0", source="chat", name="photo.jpg", sender="cleo", size=10, when="2026-12-03T10:00:00", href="/chat/file/1", messageId="m1", conversationId="c1")]
        with mock.patch.object(received, "chat_items", return_value=chat), mock.patch.object(handlers._ShareHandler, "chat_on", return_value=True):
            _, data = self.call("/api/share/received", expect="ShareReceivedList")
        sources = {item["source"]: item for item in data["items"]}
        assert sources["chat"]["name"] == "photo.jpg"
        grant = sources["tag"]
        assert grant["name"] == "q1.xlsx" and grant["sender"] == "ana" and grant["href"] == "/files/%40ana/plans/q1.xlsx"
        with mock.patch.object(handlers._ShareHandler, "chat_on", return_value=False):
            _, data = self.call("/api/share/received")
        assert not any(item["source"] == "chat" for item in data["items"])

    def test_mail_attachments_come_separately(self):
        mailed = [received._item(key="mail:abc", source="mail", name="invoice.pdf", sender="x@example.com", size=99, when="2026-12-05T08:00:00Z", detail="Invoice", href="/mail?email=e1")]
        with mock.patch.object(received, "mail_items", return_value=mailed):
            response, data = self.call("/api/share/received?from=mail", expect="ShareReceivedMail")
        assert response.code == 200 and data["items"][0]["key"] == "mail:abc"
        with mock.patch.object(received, "mail_items", side_effect=OSError("stalwart down")):
            response, data = self.call("/api/share/received?from=mail")
        assert response.code == 503 and data == {"error": "unavailable", "detail": "mail"}

    def test_gates(self):
        response, data = self.call("/api/share/received", user=None)
        assert response.code == 401 and data["error"] == "auth_required"
        self.old_flags["file_share"] = False
        response, data = self.call("/api/share/received")
        assert response.code == 404 and data["error"] == "disabled"

    # ----------------------------------------------------------------------- tags

    def test_tags_on_received_items(self):
        mine = create_tag(self.db, owner_username="bo", name="Keep")
        other = create_tag(self.db, owner_username="bo", name="Later")
        theirs = create_tag(self.db, owner_username="ana", name="Ana's")
        self.share("named", ["docs/report.pdf"], allowed_users=["bo"])
        _, data = self.call("/api/share/received")
        key = data["items"][0]["key"]

        response, data = self.call("/api/share/received/tags", "PUT", {"key": key, "tagIds": [mine["id"], other["id"]]}, expect="ShareReceivedTags")
        assert response.code == 200 and data["tagIds"] == sorted([mine["id"], other["id"]])
        _, data = self.call("/api/share/received")
        assert data["items"][0]["tagIds"] == sorted([mine["id"], other["id"]])
        # Stored by name where the old page keeps them.
        rows = {row[0] for row in self.db.execute("SELECT tag FROM library_tags WHERE username = 'bo' AND item_key = ?", (key,))}
        assert rows == {"Keep", "Later"}

        response, _ = self.call("/api/share/received/tags", "PUT", {"key": key, "tagIds": [other["id"]]})
        _, data = self.call("/api/share/received")
        assert data["items"][0]["tagIds"] == [other["id"]]

        response, data = self.call("/api/share/received/tags", "PUT", {"key": key, "tagIds": [theirs["id"]]})
        assert response.code == 400 and data["detail"] == "unknown_tag"
        response, data = self.call("/api/share/received/tags", "PUT", {"key": "files:x", "tagIds": []})
        assert response.code == 400 and data["detail"] == "bad_key"
        response, data = self.call("/api/share/received/tags", "PUT", {"key": key, "tagIds": [True]})
        assert response.code == 400
        response, data = self.call("/api/share/received/tags", "PUT", {"key": key, "tagIds": [mine["id"]]}, user=None)
        assert response.code == 401

    def test_a_tag_given_on_the_old_page_shows_up(self):
        self.share("named", ["a.txt"], allowed_users=["bo"])
        _, data = self.call("/api/share/received")
        key = data["items"][0]["key"]
        self.db.execute("INSERT INTO library_tags (username, item_key, tag) VALUES ('bo', ?, 'Receipts')", (key,))
        self.db.commit()
        _, data = self.call("/api/share/received")
        assert len(data["items"][0]["tagIds"]) == 1

    # ----------------------------------------------------------------------- hide

    def test_hide_a_chat_file(self):
        with mock.patch.object(handlers._ShareHandler, "chat_on", return_value=True), mock.patch.object(received, "hide_chat_item", return_value=True) as hide:
            response, data = self.call("/api/share/received/hide", "POST", {"key": "chat:m1:0"}, expect="ShareReceivedHidden")
        assert response.code == 200 and hide.call_args.args == ("bo", "m1")
        with mock.patch.object(handlers._ShareHandler, "chat_on", return_value=True), mock.patch.object(received, "hide_chat_item", return_value=False):
            response, _ = self.call("/api/share/received/hide", "POST", {"key": "chat:m9:0"})
        assert response.code == 404
        response, data = self.call("/api/share/received/hide", "POST", {"key": "share:x:y"})
        assert response.code == 400 and data["detail"] == "chat_key"

    # ------------------------------------------------------------------------ p2p

    def test_p2p_access(self):
        response, data = self.call("/api/share/p2p/access?room=abc", expect="ShareP2PAccess")
        assert response.code == 200 and data == {"ok": True}
        self.old_flags["p2p_transfer"] = False
        response, data = self.call("/api/share/p2p/access")
        assert response.code == 404 and data["error"] == "disabled"
