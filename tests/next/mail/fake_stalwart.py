"""A small stand-in for Stalwart's JMAP endpoints, for gateway and bridge tests.

Accounts, credentials and behaviour are plain attributes, so a test can make it
answer 401, fail, or push events. Everything it receives is kept in ``seen``.
"""

from __future__ import annotations

import asyncio
import base64
import json
from typing import Any

import tornado.web
from tornado.httpserver import HTTPServer
from tornado.testing import bind_unused_port

CORE = "urn:ietf:params:jmap:core"


def session_for(login: str, account_id: str, shared: dict[str, str] | None = None) -> dict[str, Any]:
    caps_all = {
        CORE: {"maxSizeUpload": 50000000, "maxConcurrentUpload": 4, "maxSizeRequest": 10000000,
               "maxConcurrentRequests": 4, "maxCallsInRequest": 16, "maxObjectsInGet": 500,
               "maxObjectsInSet": 500, "collationAlgorithms": ["i;ascii-casemap"]},
        "urn:ietf:params:jmap:mail": {},
        "urn:ietf:params:jmap:mail:share": {},
        "urn:ietf:params:jmap:submission": {},
        "urn:ietf:params:jmap:blob": {},
        "urn:ietf:params:jmap:calendars": {},
        "urn:ietf:params:jmap:contacts": {},
        "urn:ietf:params:jmap:contacts:parse": {},
        "urn:ietf:params:jmap:filenode": {},
        "urn:ietf:params:jmap:mdn": {},
        "urn:ietf:params:jmap:metadata": {},
        "urn:ietf:params:jmap:emailpush": {},
        "urn:ietf:params:jmap:webpush-vapid": {"applicationServerKey": "x"},
        "urn:ietf:params:jmap:websocket": {"url": "wss://mail.example/jmap/ws", "supportsPush": True},
        "urn:ietf:params:jmap:sieve": {"implementation": "Stalwart"},
        "urn:ietf:params:jmap:quota": {},
        "urn:ietf:params:jmap:principals": {},
    }
    account_caps = {k: {} for k in caps_all if k != CORE}
    account_caps["urn:stalwart:jmap"] = {}
    account_caps["urn:ietf:params:jmap:principals:owner"] = {"accountIdForPrincipal": account_id}
    accounts = {account_id: {"name": login, "isPersonal": True, "isReadOnly": False,
                             "accountCapabilities": dict(account_caps)}}
    for sid, name in (shared or {}).items():
        accounts[sid] = {"name": name, "isPersonal": False, "isReadOnly": False,
                         "accountCapabilities": dict(account_caps)}
    return {
        "capabilities": caps_all,
        "accounts": accounts,
        "primaryAccounts": {k: account_id for k in account_caps},
        "username": login,
        "apiUrl": "https://mail.example/jmap/",
        "downloadUrl": "https://mail.example/jmap/download/{accountId}/{blobId}/{name}?accept={type}",
        "uploadUrl": "https://mail.example/jmap/upload/{accountId}/",
        "eventSourceUrl": "https://mail.example/jmap/eventsource/?types={types}&closeafter={closeafter}&ping={ping}",
        "state": "s1",
    }


class FakeStalwart:
    def __init__(self) -> None:
        self.users: dict[str, dict[str, Any]] = {}
        self.seen: list[dict[str, Any]] = []
        self.blobs: dict[str, bytes] = {}
        self.fail_status: int | None = None
        self.jmap_handler = None  # callable(user, body) -> (status, dict) to override
        self.events: dict[str, asyncio.Queue] = {}
        self.event_connections = 0
        self.port = 0
        self._server: HTTPServer | None = None

    def add_user(self, login: str, secret: str, account_id: str, shared: dict[str, str] | None = None) -> None:
        self.users[login] = {"secret": secret, "account": account_id, "shared": shared or {}}

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def auth(self, handler: tornado.web.RequestHandler) -> dict[str, Any] | None:
        header = handler.request.headers.get("Authorization", "")
        if not header.startswith("Basic "):
            return None
        login, _, secret = base64.b64decode(header[6:]).decode().partition(":")
        user = self.users.get(login)
        if not user or user["secret"] != secret:
            return None
        return {"login": login, **user}

    def start(self) -> None:
        fake = self

        class Base(tornado.web.RequestHandler):
            def prepare(self):
                fake.seen.append({"method": self.request.method, "path": self.request.uri,
                                  "headers": dict(self.request.headers)})
                if fake.fail_status:
                    self.set_status(fake.fail_status)
                    self.finish("{}")
                    return
                self.user = fake.auth(self)
                if self.user is None:
                    self.set_status(401)
                    self.set_header("Content-Type", "application/problem+json")
                    self.finish(json.dumps({"type": "about:blank", "status": 401, "detail": "nope"}))

        class Session(Base):
            def get(self):
                self.set_header("Content-Type", "application/json")
                self.finish(json.dumps(session_for(self.user["login"], self.user["account"], self.user["shared"])))

        class Api(Base):
            def post(self):
                body = json.loads(self.request.body)
                fake.seen[-1]["body"] = body
                if fake.jmap_handler is not None:
                    status, data = fake.jmap_handler(self.user, body)
                    self.set_status(status)
                    self.set_header("Content-Type", "application/json")
                    self.finish(json.dumps(data))
                    return
                out = []
                for name, args, call_id in body["methodCalls"]:
                    if name == "Blob/upload":
                        created = {}
                        for cid, spec in (args.get("create") or {}).items():
                            blob = f"Bup{len(fake.blobs) + 1}"
                            fake.blobs[blob] = json.dumps(spec).encode()
                            created[cid] = {"id": blob, "type": "text/plain", "size": 3}
                        out.append([name, {"accountId": args.get("accountId"), "created": created}, call_id])
                    elif name == "Core/echo":
                        out.append([name, args, call_id])
                    else:
                        out.append([name, {"accountId": args.get("accountId"), "list": [], "state": "s1",
                                           "args": args}, call_id])
                self.set_header("Content-Type", "application/json")
                self.finish(json.dumps({"methodResponses": out, "sessionState": "s1"}))

        @tornado.web.stream_request_body
        class Upload(Base):
            def initialize(self):
                self.data = bytearray()

            def data_received(self, chunk):
                self.data.extend(chunk)

            def post(self, account_id):
                blob = f"B{len(fake.blobs) + 1}"
                fake.blobs[blob] = bytes(self.data)
                fake.seen[-1]["upload_size"] = len(self.data)
                self.set_status(201)
                self.set_header("Content-Type", "application/json")
                self.finish(json.dumps({"accountId": account_id, "blobId": blob,
                                        "type": self.request.headers.get("Content-Type"), "size": len(self.data)}))

        class Download(Base):
            async def get(self, account_id, blob_id, name):
                data = fake.blobs.get(blob_id)
                if data is None:
                    self.set_status(404)
                    self.finish("not found")
                    return
                # Like Stalwart: the type comes from the accept parameter.
                self.set_header("Content-Type", self.get_argument("accept", "application/octet-stream"))
                self.set_header("Content-Length", str(len(data)))
                for start in range(0, len(data), 65536):
                    self.write(data[start:start + 65536])
                    await self.flush()
                self.finish()

        class Events(Base):
            async def get(self):
                fake.event_connections += 1
                self.set_header("Content-Type", "text/event-stream")
                queue = fake.events.setdefault(self.user["login"], asyncio.Queue())
                self.write(": hello\n\n")
                await self.flush()
                while True:
                    item = await queue.get()
                    if item is None:
                        break
                    self.write(item)
                    try:
                        await self.flush()
                    except Exception:
                        return
                self.finish()

        app = tornado.web.Application([
            (r"/jmap/session", Session),
            (r"/jmap/", Api),
            (r"/jmap/upload/([^/]+)/", Upload),
            (r"/jmap/download/([^/]+)/([^/]+)/([^/]+)", Download),
            (r"/jmap/eventsource/", Events),
        ])
        sock, self.port = bind_unused_port()
        self._server = HTTPServer(app)
        self._server.add_sockets([sock])

    def push(self, login: str, event: str, data: dict[str, Any]) -> None:
        self.events.setdefault(login, asyncio.Queue()).put_nowait(f"event: {event}\ndata: {json.dumps(data)}\n\n")

    def stop(self) -> None:
        for queue in self.events.values():
            queue.put_nowait(None)
        if self._server is not None:
            self._server.stop()
