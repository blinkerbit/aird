"""The timer queue: scheduling, running, retries, and /api/timers."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from unittest import mock

import pytest
import tornado.testing
import tornado.web

from aird.db import init_db
from aird.next import contracts, flags
from aird.next.core import timers

try:
    import fastjsonschema

    _timer = fastjsonschema.compile(contracts.definition("Timer"))
except ImportError:  # schema checks run where fastjsonschema is installed
    _timer = None

NOW = datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    timers.ensure_schema(db)
    yield db
    db.close()


def add(conn, kind="mail.snooze", owner="ana", minutes=-1, key=None, payload=None):
    return timers.schedule(
        conn, kind=kind, owner=owner, due_at=NOW + timedelta(minutes=minutes), payload=payload or {"n": 1}, key=key
    )


def run(conn, table, at=NOW):
    with mock.patch.object(timers, "handlers", lambda: table):
        return asyncio.run(timers.run_due(conn, now=at.timestamp()))


def state(conn, timer_id):
    return timers.get_timer(conn, timer_id)


def test_schedule_and_list(conn):
    timer = add(conn, minutes=5)
    if _timer:
        _timer(timer)
    assert timer["state"] == "pending" and timer["dueAt"] == "2026-12-09T12:05:00Z" and timer["payload"] == {"n": 1}
    assert [t["id"] for t in timers.timers_for(conn, "ana")] == [timer["id"]]
    assert timers.timers_for(conn, "bo") == []
    with pytest.raises(ValueError):
        add(conn, kind="mail.unknown")


def test_a_key_replaces_the_unfinished_timer(conn):
    first = add(conn, key="email-1", minutes=5)
    second = add(conn, key="email-1", minutes=9)
    assert state(conn, first["id"])["state"] == "cancelled"
    assert [t["id"] for t in timers.timers_for(conn, "ana")] == [second["id"]]


def test_due_timers_run_once_and_finish(conn):
    seen = []

    async def handler(timer):
        seen.append(timer)

    due = add(conn)
    later = add(conn, minutes=30)
    assert run(conn, {"mail.snooze": handler}) == {"done": 1}
    assert [t["id"] for t in seen] == [due["id"]] and seen[0]["state"] == "running"
    assert state(conn, due["id"])["state"] == "done"
    assert state(conn, later["id"])["state"] == "pending"
    assert run(conn, {"mail.snooze": handler}) == {}


def test_defer_failed_and_retry(conn):
    class TimerDefer(Exception):  # the mail package's own class: matched by shape
        due_at_iso = "2026-12-09T13:00:00Z"

    class TimerFailed(Exception):
        pass

    deferred, failed, flaky = add(conn), add(conn, kind="mail.follow_up"), add(conn, kind="mail.send_later")

    def raiser(exc):
        def handler(timer):
            raise exc

        return handler

    tally = run(conn, {
        "mail.snooze": raiser(TimerDefer()),
        "mail.follow_up": raiser(TimerFailed("draft is gone")),
        "mail.send_later": raiser(ConnectionError("mail server down")),
    })
    assert tally == {"pending": 2, "failed": 1}
    assert state(conn, deferred["id"])["dueAt"] == "2026-12-09T13:00:00Z"
    assert state(conn, deferred["id"])["attempts"] == 0
    assert state(conn, failed["id"])["state"] == "failed" and state(conn, failed["id"])["lastError"] == "draft is gone"
    retry = state(conn, flaky["id"])
    assert retry["state"] == "pending" and retry["attempts"] == 1 and retry["lastError"] == "mail server down"
    assert retry["dueAt"] > NOW.strftime("%Y-%m-%dT%H:%M:%SZ")


def test_gives_up_after_max_attempts(conn):
    flaky = add(conn)
    conn.execute("UPDATE next_timers SET attempts = ? WHERE id = ?", (timers.MAX_ATTEMPTS - 1, flaky["id"]))
    conn.commit()

    def handler(timer):
        raise RuntimeError("still down")

    assert run(conn, {"mail.snooze": handler}) == {"failed": 1}
    assert state(conn, flaky["id"])["attempts"] == timers.MAX_ATTEMPTS


def test_kinds_without_a_handler_wait(conn):
    waiting = add(conn)
    assert run(conn, {}) == {"pending": 1}
    assert state(conn, waiting["id"])["lastError"] == "no handler for this kind yet"
    old = add(conn, minutes=-60 * 24 * 8)
    run(conn, {}, at=NOW + timedelta(hours=1))
    assert state(conn, old["id"])["state"] == "failed"


def test_stuck_running_rows_are_picked_up_again(conn):
    stuck = add(conn)
    conn.execute("UPDATE next_timers SET state = 'running', claimed_at = ? WHERE id = ?", (NOW.timestamp() - 3600, stuck["id"]))
    conn.commit()
    assert run(conn, {"mail.snooze": lambda timer: None}) == {"done": 1}


def test_cancel_only_pending_and_own(conn):
    timer = add(conn, minutes=5)
    assert timers.cancel(conn, timer["id"], owner="bo") is False
    assert timers.cancel(conn, timer["id"], owner="ana") is True
    assert timers.cancel(conn, timer["id"], owner="ana") is False


XSRF = "0123456789abcdef0123456789abcdef"


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class TimersApiTest(tornado.testing.AsyncHTTPTestCase):
    def get_app(self):
        self.conn = sqlite3.connect(":memory:")
        init_db(self.conn)
        timers.ensure_schema(self.conn)
        auth = lambda cls: type(cls.__name__, (_TestAuth, cls), {})  # noqa: E731
        return tornado.web.Application(
            [(r"/api/timers", auth(timers.TimersHandler)), (r"/api/timers/([A-Za-z0-9]{1,64})", auth(timers.TimerHandler))],
            cookie_secret="test-secret",
            xsrf_cookies=True,
            db_conn=self.conn,
        )

    def setUp(self):
        super().setUp()
        self.flags_on = {flags.NEXT_TIMERS, flags.NEXT_SHELL, flags.MAIL_CLIENT, "mail"}

        def check(payload):
            if not isinstance(payload, dict) or "emailIds" not in payload:
                raise ValueError("emailIds is required")
            return payload

        for patcher in (
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.utils.util.is_feature_enabled", lambda name, default=False: name in self.flags_on),
            mock.patch.object(timers, "validators", lambda: {"mail.snooze": check}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self):
        super().tearDown()
        self.conn.close()

    def call(self, path, method="GET", body=None, user="ana"):
        headers = {"Accept": "application/json", "X-Test-User": user, "Cookie": f"_xsrf={XSRF}", "X-XSRFToken": XSRF}
        response = self.fetch(path, method=method, body=None if body is None else json.dumps(body), headers=headers, raise_error=False)
        return response.code, (json.loads(response.body) if response.body else None)

    def test_schedule_list_and_cancel(self):
        body = {"kind": "mail.snooze", "dueAt": "2030-01-01T09:00:00Z", "payload": {"emailIds": ["e1"]}, "key": "e1"}
        code, timer = self.call("/api/timers", "POST", body)
        assert code == 201 and timer["owner"] == "ana" and timer["state"] == "pending"
        code, listed = self.call("/api/timers?kind=mail.snooze")
        assert code == 200 and [t["id"] for t in listed["items"]] == [timer["id"]]
        assert self.call("/api/timers", user="bo")[1] == {"items": []}
        assert self.call(f"/api/timers/{timer['id']}", "DELETE", user="bo")[0] == 404
        assert self.call(f"/api/timers/{timer['id']}", "DELETE")[0] == 204
        assert self.call(f"/api/timers/{timer['id']}", "DELETE")[0] == 409

    def test_refuses_what_it_cannot_check(self):
        assert self.call("/api/timers", "POST", {"kind": "mail.snooze", "dueAt": "2030-01-01T09:00:00Z", "payload": {}})[0] == 400
        assert self.call("/api/timers", "POST", {"kind": "mail.follow_up", "dueAt": "2030-01-01T09:00:00Z", "payload": {}}) == (
            400, {"error": "bad_request", "detail": "kind_not_schedulable"},
        )
        assert self.call("/api/timers", "POST", {"kind": "mail.snooze", "dueAt": "tomorrow", "payload": {"emailIds": []}})[0] == 400
        self.flags_on.discard(flags.MAIL_CLIENT)
        assert self.call("/api/timers", "POST", {"kind": "mail.snooze", "dueAt": "2030-01-01T09:00:00Z", "payload": {"emailIds": []}})[0] == 403
        self.flags_on.discard(flags.NEXT_TIMERS)
        assert self.call("/api/timers")[0] == 404
