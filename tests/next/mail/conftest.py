"""Shared fixtures for the mail server tests: an Aird database, a fake Stalwart, the gateway."""

from __future__ import annotations

import json
import re
import sqlite3
from typing import Any
from urllib.parse import urlsplit

import pytest
import tornado.web
from tornado.httpclient import AsyncHTTPClient
from tornado.httpserver import HTTPServer
from tornado.simple_httpclient import SimpleAsyncHTTPClient
from tornado.testing import bind_unused_port

from aird.next import contracts, flags
from aird.next.mail import creds, gateway, policy, upstream
from aird.next.mail import db as mail_db
from tests.next.mail.fake_stalwart import FakeStalwart

#: Every 2xx JSON reply of these endpoints is checked against the wire definition.
SUCCESS_SCHEMAS = [
    (re.compile(r"^/api/mail/files/attach$"), "MailFileAttached"),
    (re.compile(r"^/api/mail/files/save$"), "MailFileSaved"),
    (re.compile(r"^/api/mail/img/sign$"), "MailImagesSigned"),
    (re.compile(r"^/api/mail/unsubscribe$"), "MailUnsubscribe"),
    (re.compile(r"^/api/mail/links/check$"), "MailLinkCheck"),
    (re.compile(r"^/api/mail/health$"), "MailHealth"),
    (re.compile(r"^/api/mail/health/repair$"), "MailHealthRepaired"),
]
#: Definitions the tests check besides the reply bodies above.
CHECKED = ("ApiError", "GatewayError", "GatewayLimits", "LiveState", "Notify", "PushPayloadV2", "Timer",
           "MailNotifySettings", "QuietHours")

try:
    import fastjsonschema

    VALIDATORS = {
        name: fastjsonschema.compile(contracts.definition(name))
        for name in (*CHECKED, *(name for _, name in SUCCESS_SCHEMAS))
    }
except ImportError:  # schema checks run where fastjsonschema is installed (scripts/pytest-next.sh)
    VALIDATORS = {}

MAIL_SECRET = "test-mail-secret-0123456789abcdef"
XSRF = "0123456789abcdef0123456789abcdef"


def check(name: str, data: Any) -> Any:
    """Validate *data* against wire-schema definition *name* (when fastjsonschema is present)."""
    validator = VALIDATORS.get(name)
    if validator is not None:
        validator(data)
    return data


@pytest.fixture
def conn(monkeypatch):
    from aird.db import init_db

    monkeypatch.setenv("AIRD_MAIL_SECRET", MAIL_SECRET)
    monkeypatch.delenv("AIRD_STAGING", raising=False)
    monkeypatch.delenv("AIRD_STALWART_TOKEN", raising=False)
    monkeypatch.delenv("AIRD_STALWART_URL", raising=False)
    connection = sqlite3.connect(":memory:")
    init_db(connection)
    mail_db.set_conn(connection)
    upstream.sessions._items.clear()
    creds._create_failed_at.clear()
    creds._local_locks.clear()
    gateway._uploads_active.clear()
    monkeypatch.setattr(gateway, "limiter", policy.RateLimiter(policy.OUR_LIMITS["requestsPerMinute"]))
    yield connection
    mail_db.set_conn(None)
    upstream.sessions._items.clear()
    connection.close()


@pytest.fixture
def pushes(conn, monkeypatch):
    """Web pushes queued through ``live.notify(push=True)``, each body checked as a PushPayloadV2.

    Button tokens go into the test database (as ``aird.constants.DB_CONN``), where
    ``PushActionHandler`` redeems them.
    """
    import aird.constants as constants
    from aird.next.core import push
    from aird.notifications import engine

    push.ensure_schema(conn)
    monkeypatch.setattr(constants, "DB_CONN", conn, raising=False)
    queued: list[dict[str, Any]] = []

    def enqueue_push(*, username, kind, notify_id, payload, expire_s=86400, push_ttl=86400):
        check("PushPayloadV2", payload)
        assert payload["notifyId"] == notify_id and payload["kind"] == kind
        queued.append({"username": username, "kind": kind, "notifyId": notify_id, "payload": payload,
                       "pushTtl": push_ttl})
        return True

    monkeypatch.setattr(engine, "enqueue_push", enqueue_push)
    return queued


@pytest.fixture
async def stalwart(conn, monkeypatch):
    fake = FakeStalwart()
    fake.start()
    monkeypatch.setenv("AIRD_STALWART_URL", fake.url)
    # The process-wide client belongs to one event loop; each test has its own.
    client = SimpleAsyncHTTPClient(force_instance=True, max_clients=64, max_body_size=1 << 40)
    upstream.set_http_client(client)
    yield fake
    upstream.set_http_client(None)
    client.close()
    fake.stop()


def add_person(conn, fake: FakeStalwart | None, username: str, *, account: str, secret: str = "s3cret-app-pass",
               shared: dict[str, str] | None = None, store_secret: bool = True) -> str:
    """A person with an Aird user row, a mailbox row and (optionally) a Stalwart login."""
    from aird.mail import store

    conn.execute(
        "INSERT OR IGNORE INTO users (username, password_hash, role, active, created_at) VALUES (?, '', 'user', 1, '')",
        (username,),
    )
    conn.commit()
    login = f"{username}@mailserver.test"
    store.save_mailbox(conn, username, login, account, secret if store_secret else "")
    if fake is not None:
        fake.add_user(login, secret, account, shared)
    return login


class _TestAuth:
    """Signed in as the X-Test-User header."""

    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        if not name:
            return None
        role = self.request.headers.get("X-Test-Role") or "user"
        return {"username": name, "role": role, "must_change_password": False}


def with_test_auth(routes: list) -> list:
    out = []
    for item in routes:
        pattern, handler, *rest = item
        out.append((pattern, type(handler.__name__, (_TestAuth, handler), {}), *rest))
    return out


class Server:
    """A running Tornado app plus a client that speaks to it as a signed-in person."""

    def __init__(self, routes: list, conn: sqlite3.Connection, **settings: Any) -> None:
        self.app = tornado.web.Application(
            with_test_auth(routes), cookie_secret="test-secret", xsrf_cookies=True, db_conn=conn, **settings
        )
        sock, self.port = bind_unused_port()
        self.server = HTTPServer(self.app, max_buffer_size=200 * 1024 * 1024)
        self.server.add_sockets([sock])
        self.client = AsyncHTTPClient(force_instance=True, max_body_size=1 << 40)

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    async def call(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana",
                   headers: dict[str, str] | None = None, xsrf: bool = True, **kwargs: Any):
        send = {"Accept": "application/json", **(headers or {})}
        if user:
            send["X-Test-User"] = user
        if xsrf and method not in ("GET", "HEAD"):
            send["Cookie"] = f"_xsrf={XSRF}"
            send["X-XSRFToken"] = XSRF
        if isinstance(body, (dict, list)):
            body = json.dumps(body)
            send.setdefault("Content-Type", "application/json")
        response = await self.client.fetch(
            self.url(path), method=method, body=body, headers=send, raise_error=False, follow_redirects=False,
            allow_nonstandard_methods=True, request_timeout=60, **kwargs,
        )
        return response, self.check_body(response, path)

    @staticmethod
    def check_body(response, path: str = "") -> Any:
        ctype = response.headers.get("Content-Type", "")
        if not response.body or not ("json" in ctype):
            return None
        data = json.loads(response.body)
        if 200 <= response.code < 300:
            route = urlsplit(path).path
            for pattern, name in SUCCESS_SCHEMAS:
                if pattern.match(route):
                    check(name, data)
        if response.code >= 400 and isinstance(data, dict):
            if str(data.get("type", "")).startswith("urn:aird:gateway:"):
                assert ctype.startswith("application/problem+json")
                check("GatewayError", data)
                assert data["status"] == response.code
            elif "error" in data and not (response.code == 410 and data["error"] == "gone"):
                # PushActionHandler's 410 {"error": "gone"} is not an ApiErrorCode yet (told the foundation).
                check("ApiError", data)
        return data

    def close(self) -> None:
        self.client.close()
        self.server.stop()


@pytest.fixture
def flags_on(monkeypatch):
    on = {flags.MAIL_GATEWAY, flags.MAIL_LIVE, flags.NEXT_TIMERS, flags.IMAGE_PROXY}
    monkeypatch.setattr(flags, "enabled", lambda name: name in on)
    return on


@pytest.fixture
async def gw(conn, stalwart, flags_on):
    server = Server(gateway.routes(), conn)
    server.fake = stalwart
    server.conn = conn
    yield server
    server.close()
