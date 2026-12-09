"""Web push for the new app (aird/next/core/push.py) and live.notify(push=True)."""

from __future__ import annotations

import json
import sqlite3
from unittest import mock

import pytest
import tornado.testing
import tornado.web

from aird.db import init_db
from aird.db.users import create_user
from aird.next import contracts, live
from aird.next.core import push
from aird.notifications import engine

try:
    import fastjsonschema

    def checker(name):
        return fastjsonschema.compile(contracts.definition(name))
except ImportError:  # schema checks run where fastjsonschema is installed (CI, scripts/pytest-next.sh)

    def checker(name):
        return lambda data: data


ARCHIVE = push.Button(id="archive", title="Archive", endpoint="/api/zz/push-action", action="zz.archive", data={"id": "m1"})
READ = push.Button(id="read", title="Mark read", endpoint="/api/zz/push-action", action="zz.read", data={"id": "m1"})


@pytest.fixture
def db():
    conn = sqlite3.connect(":memory:")
    push.ensure_schema(conn)
    yield conn
    conn.close()


def test_a_button_works_once_and_spends_its_siblings(db):
    archive, read = push.issue(db, "ana", "n1", [ARCHIVE, READ], now=1000)
    assert archive["endpoint"] == "/api/zz/push-action" and len(archive["token"]) >= 16
    assert db.execute("SELECT COUNT(*) FROM next_push_tokens WHERE token_hash = ?", (archive["token"],)).fetchone()[0] == 0
    assert push.redeem(db, archive["token"], "bo", now=1001) is None  # someone else's
    claim = push.redeem(db, archive["token"], "ana", now=1001)
    assert claim == push.Claim(action="zz.archive", data={"id": "m1"})
    assert push.redeem(db, archive["token"], "ana", now=1002) is None
    assert push.redeem(db, read["token"], "ana", now=1002) is None


def test_tokens_expire_and_old_ones_are_cleared(db):
    (old,) = push.issue(db, "ana", "n1", [ARCHIVE], ttl_s=60, now=1000)
    assert push.redeem(db, old["token"], "ana", now=1061) is None
    push.issue(db, "ana", "n2", [READ], now=1000 + 60 + 86401)
    assert db.execute("SELECT grp FROM next_push_tokens").fetchall() == [("n2",)]


@pytest.mark.parametrize(
    "button",
    [
        push.Button(id="Archive", title="x", endpoint="/api/zz", action="zz.archive"),
        push.Button(id="archive", title="x", endpoint="https://evil.test/api/zz", action="zz.archive"),
        push.Button(id="archive", title="x", endpoint="/api/zz", action="archive"),
        push.Button(id="archive", title="x", endpoint="/api/zz", action="zz.archive", data={"x": "y" * 5000}),
    ],
)
def test_bad_buttons_are_refused(db, button):
    with pytest.raises(ValueError):
        push.issue(db, "ana", "n1", [button])


def test_at_most_two_buttons(db):
    with pytest.raises(ValueError):
        push.issue(db, "ana", "n1", [ARCHIVE, READ, ARCHIVE])


@pytest.fixture
def outbox(tmp_path, monkeypatch):
    import aird.constants as constants

    path = tmp_path / "aird.db"
    conn = sqlite3.connect(path)
    push.ensure_schema(conn)
    monkeypatch.setattr(constants, "DB_PATH", str(path), raising=False)
    monkeypatch.setattr(constants, "DB_CONN", conn, raising=False)
    monkeypatch.setattr(engine, "_kick", lambda delay: None)
    frames = []
    monkeypatch.setattr(live, "_transport", lambda username, payload: frames.append((username, payload)) or True)
    yield conn, frames
    conn.close()


def _queued(conn):
    engine._connect().close()  # creates notify_outbox
    return [(row[0], row[1], row[2], json.loads(row[3])) for row in conn.execute("SELECT id, username, kind, payload FROM notify_outbox")]


def test_notify_with_push_sends_one_id_to_tabs_and_devices(outbox):
    conn, frames = outbox
    nid = live.notify("ana", kind="zz.new", title="New thing", body="It came", url="/zz/1", push=True, buttons=[ARCHIVE], badge=3)
    ((username, frame),) = frames
    assert username == "ana" and frame["type"] == "notify" and frame["notifyId"] == nid
    ((row_id, row_user, row_kind, payload),) = _queued(conn)
    assert (row_id, row_user, row_kind) == (nid, "ana", "zz.new")
    checker("PushPayloadV2")(payload)
    assert payload["v"] == 2 and payload["notifyId"] == nid and payload["url"] == "/zz/1" and payload["badge"] == 3
    (action,) = payload["actions"]
    assert action["id"] == "archive" and push.redeem(conn, action["token"], "ana").action == "zz.archive"


def test_notify_without_push_queues_nothing_and_ids_are_not_pushed_twice(outbox):
    conn, _frames = outbox
    live.notify("ana", kind="zz.new", title="Only here")
    assert _queued(conn) == []
    assert push.queue_push("ana", notify_id="same", kind="zz.new", title="One", url=None) is True
    assert push.queue_push("ana", notify_id="same", kind="zz.new", title="Two", url=None) is False
    ((_id, _user, _kind, payload),) = _queued(conn)
    assert payload["title"] == "One" and payload["url"] == "/"


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class ZzAction(_TestAuth, push.PushActionHandler):
    done: list = []

    async def act(self, action, data):
        self.done.append((action, data))


class PushActionTest(tornado.testing.AsyncHTTPTestCase):
    def get_app(self):
        self.conn = sqlite3.connect(":memory:")
        init_db(self.conn)
        push.ensure_schema(self.conn)
        create_user(self.conn, "ana", "pw-123456789")
        ZzAction.done = []
        return tornado.web.Application(
            [(r"/api/zz/push-action", ZzAction)],
            cookie_secret="test-secret",
            xsrf_cookies=True,
            db_conn=self.conn,
        )

    def setUp(self):
        super().setUp()
        patcher = mock.patch("aird.core.authentik_sso.password_change_url", return_value="")
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        super().tearDown()
        self.conn.close()

    def post(self, token, user="ana"):
        headers = {"Content-Type": "application/json"}
        if user:
            headers["X-Test-User"] = user
        return self.fetch("/api/zz/push-action", method="POST", body=json.dumps({"token": token}), headers=headers, raise_error=False)

    def test_the_worker_redeems_a_token_without_an_xsrf_token(self):
        (archive,) = push.issue(self.conn, "ana", "n1", [ARCHIVE])
        assert self.post(archive["token"], user="bo").code == 410
        assert self.post(archive["token"]).code == 204
        assert ZzAction.done == [("zz.archive", {"id": "m1"})]
        again = self.post(archive["token"])
        assert again.code == 410 and json.loads(again.body)["error"] == "gone"
        checker("ApiError")(json.loads(again.body))
        assert self.post("short").code == 400
        assert self.post(archive["token"], user=None).code == 401
