"""A small stand-in for Stalwart's JMAP endpoints, for gateway and bridge tests.

Accounts, credentials and behaviour are plain attributes, so a test can make it
answer 401, fail, or push events. Everything it receives is kept in ``seen``.
"""

from __future__ import annotations

import asyncio
import base64
import json
from datetime import datetime, timedelta, timezone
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
    account_caps["urn:ietf:params:jmap:submission"] = {
        "maxDelayedSend": 2592000,
        "submissionExtensions": {"FUTURERELEASE": [], "SIZE": [], "DSN": [], "DELIVERYBY": [], "REQUIRETLS": []},
    }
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
        #: path prefix -> status answered instead (e.g. {"/jmap/eventsource/": 503})
        self.fail_for: dict[str, int] = {}
        self.jmap_handler = None  # callable(user, body) -> (status, dict) to override
        self.world: JmapWorld | None = None
        self.events: dict[str, asyncio.Queue] = {}
        self._all_queues: list[asyncio.Queue] = []
        self.event_connections = 0
        self.open_event_streams = 0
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
                failing = fake.fail_status or next(
                    (code for prefix, code in fake.fail_for.items() if self.request.path.startswith(prefix)), None)
                if failing:
                    self.set_status(failing)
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
                if fake.jmap_handler is not None or fake.world is not None:
                    if fake.jmap_handler is not None:
                        status, data = fake.jmap_handler(self.user, body)
                    else:
                        status, data = fake.world.handle(body)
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
                fake.open_event_streams += 1
                self.closed = False
                try:
                    self.set_header("Content-Type", "text/event-stream")
                    queue: asyncio.Queue = asyncio.Queue()
                    self.queue = queue
                    fake.events[self.user["login"]] = queue  # a reconnect replaces the old stream's queue
                    fake._all_queues.append(queue)
                    self.write(": hello\n\n")
                    await self.flush()
                    while not self.closed:
                        item = await queue.get()
                        if item is None or self.closed:
                            break
                        self.write(item)
                        try:
                            await self.flush()
                        except Exception:
                            return
                    if not self.closed:
                        self.finish()
                finally:
                    fake.open_event_streams -= 1

            def on_connection_close(self):
                self.closed = True
                queue = getattr(self, "queue", None)
                if queue is not None:
                    queue.put_nowait(None)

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
        """Send an event on *login*'s current event stream (open one first)."""
        self.events[login].put_nowait(f"event: {event}\ndata: {json.dumps(data)}\n\n")

    def push_state(self, login: str, account_id: str, *types: str) -> None:
        state = self.world.state(account_id) if self.world else "s1"
        self.push(login, "state", {"@type": "StateChange", "changed": {account_id: {t: state for t in types}}})

    def stop(self) -> None:
        for queue in self._all_queues:
            queue.put_nowait(None)
        if self._server is not None:
            self._server.stop()


class JmapWorld:
    """Just enough JMAP for the bridge, push actions and timers, kept in dicts.

    States are per account (``s<n>``) and move on every change, like Stalwart's.
    """

    def __init__(self) -> None:
        self.accounts: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.fail_methods: dict[str, dict[str, Any]] = {}
        #: Like Stalwart's SMTP FUTURERELEASE limit: refuse HOLDUNTIL further ahead.
        self.max_hold_s: int | None = None
        self.hold_refusal = "Server rejected MAIL-FROM: 501 5.5.4 Requested release time exceeds maximum of {until}."
        #: A SetError every EmailSubmission/set create gets, when set.
        self.submission_refusal: dict[str, Any] | None = None
        self.clock = lambda: datetime.now(timezone.utc)

    def account(self, account_id: str) -> dict[str, Any]:
        return self.accounts.setdefault(account_id, {
            "mailboxes": {}, "emails": {}, "events": {}, "identities": {}, "submissions": {},
            "n": 1, "log": [],
        })

    def state(self, account_id: str) -> str:
        return f"s{self.account(account_id)['n']}"

    def _bump(self, account_id: str, what: str, item_id: str) -> None:
        acc = self.account(account_id)
        acc["n"] += 1
        acc["log"].append((acc["n"], what, item_id))

    def add_mailbox(self, account_id: str, mailbox_id: str, role: str | None = None, name: str = "",
                    unread: int = 0) -> None:
        self.account(account_id)["mailboxes"][mailbox_id] = {"id": mailbox_id, "role": role,
                                                             "name": name or mailbox_id, "unreadEmails": unread}
        self._bump(account_id, "mailbox", mailbox_id)

    def add_email(self, account_id: str, email_id: str, **props: Any) -> dict[str, Any]:
        email = {"id": email_id, "threadId": props.pop("threadId", f"T{email_id}"), "mailboxIds": {},
                 "keywords": {}, "from": [{"name": "Sender", "email": "sender@example.com"}], "to": [],
                 "cc": [], "bcc": [], "subject": "Hello", "preview": "Hi there",
                 "receivedAt": props.pop("receivedAt", None) or _utc_now()}
        email.update(props)
        self.account(account_id)["emails"][email_id] = email
        self._bump(account_id, "created", email_id)
        return email

    # -- the JMAP endpoint

    def handle(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        out: list[list[Any]] = []
        results: dict[str, dict[str, Any]] = {}
        for name, args, call_id in body["methodCalls"]:
            args = self._resolve(args, results)
            self.calls.append((name, args))
            if name in self.fail_methods:
                answer = ["error", dict(self.fail_methods[name]), call_id]
            else:
                try:
                    answer = [name, self._call(name, args), call_id]
                except _MethodError as exc:
                    answer = ["error", exc.body, call_id]
            out.append(answer)
            if answer[0] != "error":
                results[call_id] = answer[1]
        return 200, {"methodResponses": out, "sessionState": "s1"}

    @staticmethod
    def _resolve(args: dict[str, Any], results: dict[str, dict[str, Any]]) -> dict[str, Any]:
        resolved = {}
        for key, value in args.items():
            if key.startswith("#") and isinstance(value, dict):
                source = results.get(value.get("resultOf"), {})
                resolved[key[1:]] = source.get(value.get("path", "").strip("/"), [])
            else:
                resolved[key] = value
        return resolved

    def _call(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        account_id = args.get("accountId", "")
        acc = self.account(account_id)
        kind, _, verb = name.partition("/")
        state = self.state(account_id)
        store = {"Mailbox": acc["mailboxes"], "Email": acc["emails"], "CalendarEvent": acc["events"],
                 "Identity": acc["identities"], "EmailSubmission": acc["submissions"]}.get(kind, {})
        if verb == "get":
            ids = args.get("ids")
            chosen = list(store.values()) if ids is None else [store[i] for i in ids if i in store]
            missing = [] if ids is None else [i for i in ids if i not in store]
            props = args.get("properties")
            if props:
                chosen = [{k: v for k, v in item.items() if k in props or k == "id"} for item in chosen]
            return {"accountId": account_id, "state": state, "list": chosen, "notFound": missing}
        if name == "Email/changes":
            since = str(args.get("sinceState") or "")
            if not since.startswith("s") or not since[1:].isdigit():
                raise _MethodError({"type": "cannotCalculateChanges"})
            n = int(since[1:])
            created = [i for at, what, i in acc["log"] if at > n and what == "created"]
            updated = [i for at, what, i in acc["log"] if at > n and what == "updated" and i not in created]
            return {"accountId": account_id, "oldState": since, "newState": state, "hasMoreChanges": False,
                    "created": created, "updated": updated, "destroyed": []}
        if name == "Mailbox/query":
            role = (args.get("filter") or {}).get("role")
            return {"accountId": account_id, "ids": [m["id"] for m in acc["mailboxes"].values() if m["role"] == role]}
        if name == "Email/query":
            flt = args.get("filter") or {}
            found = list(acc["emails"].values())
            if "inMailbox" in flt:
                found = [e for e in found if flt["inMailbox"] in e["mailboxIds"]]
            if "inThread" in flt:
                found = [e for e in found if e["threadId"] == flt["inThread"]]
            if "after" in flt:
                found = [e for e in found if e["receivedAt"] >= flt["after"]]
            found.sort(key=lambda e: e["receivedAt"], reverse=True)
            return {"accountId": account_id, "ids": [e["id"] for e in found][: args.get("limit") or 100]}
        if name == "EmailSubmission/query":
            wanted = set((args.get("filter") or {}).get("emailIds") or [])
            return {"accountId": account_id,
                    "ids": [s["id"] for s in acc["submissions"].values() if s["emailId"] in wanted]}
        if name == "Email/set":
            updated, not_updated = {}, {}
            for email_id, patch in (args.get("update") or {}).items():
                email = acc["emails"].get(email_id)
                if email is None:
                    not_updated[email_id] = {"type": "notFound"}
                    continue
                self._patch(email, patch)
                updated[email_id] = None
                self._bump(account_id, "updated", email_id)
            return {"accountId": account_id, "oldState": state, "newState": self.state(account_id),
                    "updated": updated, "notUpdated": not_updated}
        if name == "EmailSubmission/set":
            created, not_created = {}, {}
            for creation_id, spec in (args.get("create") or {}).items():
                if spec.get("emailId") not in acc["emails"]:
                    not_created[creation_id] = {"type": "invalidProperties", "properties": ["emailId"]}
                    continue
                if self.submission_refusal is not None:
                    not_created[creation_id] = dict(self.submission_refusal)
                    continue
                hold = (((spec.get("envelope") or {}).get("mailFrom") or {}).get("parameters") or {}).get("HOLDUNTIL")
                if hold and self.max_hold_s is not None:
                    latest = self.clock() + timedelta(seconds=self.max_hold_s)
                    if datetime.fromisoformat(hold.replace("Z", "+00:00")) > latest:
                        not_created[creation_id] = {"type": "forbiddenMailFrom", "description": self.hold_refusal.format(
                            until=latest.strftime("%Y-%m-%dT%H:%M:%SZ"), seconds=self.max_hold_s)}
                        continue
                sub_id = f"S{len(acc['submissions']) + 1}"
                acc["submissions"][sub_id] = {"id": sub_id, "undoStatus": "pending", **spec}
                created[creation_id] = {"id": sub_id, "undoStatus": "pending"}
                patch = (args.get("onSuccessUpdateEmail") or {}).get(f"#{creation_id}")
                if patch:
                    self._patch(acc["emails"][spec["emailId"]], patch)
            return {"accountId": account_id, "created": created, "notCreated": not_created,
                    "newState": self.state(account_id)}
        raise _MethodError({"type": "unknownMethod"})

    @staticmethod
    def _patch(email: dict[str, Any], patch: dict[str, Any]) -> None:
        for key, value in patch.items():
            field, _, item = key.partition("/")
            if item:
                if value is None:
                    email[field].pop(item, None)
                else:
                    email[field][item] = value
            else:
                email[field] = value


class _MethodError(Exception):
    def __init__(self, body: dict[str, Any]) -> None:
        super().__init__(body.get("type"))
        self.body = body


def _utc_now() -> str:
    import datetime

    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
