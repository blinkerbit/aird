"""Record the JMAP fixtures in web/tests/fixtures/jmap/ from a running staging kit.

    kit.sh record-jmap-fixtures [<checkout>] [--out DIR]

It records as ana (seeded) through the checkout's mail gateway: /api/mail/jmap
behind the fake Authentik edge, with the mail_gateway flag on (start the kit
with AIRD_STAGING_FLAGS=mail_gateway=1). A checkout without the gateway is
recorded straight from the staging Stalwart instead; the session and paths are
then Stalwart's, and index.json says "recordedVia": "stalwart".

What is kept stable, so a re-recording only changes what really changed:

* Ids become readable placeholders taken from the seed, not Stalwart's numbers:
  accounts A-ana / A-team, mailboxes M-<role>, emails E-<seed key> (from the
  Message-ID), threads T-<first email's key>, blobs B-<email key>[-<file>],
  identities I-<name>. They keep JMAP's id alphabet ([A-Za-z0-9_-]).
* State strings become st-1, st-2 ... in the order they first appear.
* The checkout's mail domain (s<n>.staging.test) becomes staging.test.

Scrubbed: no cookie, XSRF token, Authorization header or password is written.
Only these response headers are kept: content-type, content-disposition,
content-length (downloads), retry-after, cache-control, x-content-type-options.
The writer checks the output for ana's password and the session's tokens
before it saves anything. Dates follow the seed's anchor (its first run).
"""

from __future__ import annotations

import base64
import hashlib
import http.cookiejar
import json
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import stalwart_admin as sa

FIXTURE_DOMAIN = "staging.test"
USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"]
KEEP_HEADERS = ("content-type", "content-disposition", "content-length", "retry-after", "cache-control",
                "x-content-type-options")
NEVER_ISSUED_STATE = "szzzzzzz"  # a state from the future: as if the cache came from before a server reset
MALFORMED_STATE = "0"
UNKNOWN_ACCOUNT = "zzzzzz"
UPLOAD_NAME = "notes.txt"
UPLOAD_BODY = b"Fake staging upload: notes for the Q3 plan.\n"
LIST_PROPERTIES = ["id", "threadId", "mailboxIds", "keywords", "from", "to", "subject", "receivedAt", "size",
                   "preview", "hasAttachment"]
DETAIL_PROPERTIES = ["id", "blobId", "threadId", "mailboxIds", "keywords", "messageId", "inReplyTo", "references",
                     "from", "to", "cc", "replyTo", "subject", "sentAt", "receivedAt", "size", "preview",
                     "hasAttachment", "textBody", "htmlBody", "attachments", "bodyValues",
                     "header:List-Id:asText", "header:List-Unsubscribe:asURLs",
                     "header:List-Unsubscribe-Post:asText", "header:Authentication-Results:asText"]


class RecordError(Exception):
    pass


# ---- HTTP -----------------------------------------------------------------------------------

class Reply:
    def __init__(self, status: int, headers: dict[str, str], body: bytes):
        self.status = status
        self.headers = {k.lower(): v for k, v in headers.items()}
        self.body = body

    def json(self):
        return json.loads(self.body)


def _open(opener, request: urllib.request.Request, timeout: float = 30) -> Reply:
    try:
        with opener.open(request, timeout=timeout) as response:
            return Reply(response.status, dict(response.headers.items()), response.read())
    except urllib.error.HTTPError as exc:
        return Reply(exc.code, dict(exc.headers.items()), exc.read())


class Gateway:
    """Aird's /api/mail/* gateway, signed in as ana through the fake Authentik edge."""

    via = "gateway"

    def __init__(self, base_url: str):
        self.base = base_url
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        _open(self.opener, urllib.request.Request(f"{base_url}/__staging/login?user=ana&rd=/files/"))
        self.xsrf = next((c.value for c in self.jar if c.name == "_xsrf"), "")
        self.secrets = [c.value for c in self.jar if c.value]
        self.raw_session: dict = {}

    def request(self, method: str, path: str, *, body: bytes | None = None, content_type: str | None = None,
                xsrf: bool = True) -> Reply:
        headers = {"Accept": "application/json"}
        if content_type:
            headers["Content-Type"] = content_type
        if xsrf and method != "GET":
            headers["X-XSRFToken"] = self.xsrf
        return _open(self.opener, urllib.request.Request(self.base + path, data=body, method=method,
                                                         headers=headers))

    def session(self) -> Reply:
        reply = self.request("GET", "/api/mail/jmap")
        if reply.status == 200 and reply.headers.get("content-type", "").startswith("application/json"):
            self.raw_session = reply.json()
        return reply

    def api_path(self) -> str:
        return self.raw_session["apiUrl"]

    def upload_path(self, account: str) -> str:
        return self.raw_session["uploadUrl"].replace("{accountId}", account)

    def download_path(self, account: str, blob: str, name: str, type_: str) -> str:
        return (self.raw_session["downloadUrl"].replace("{accountId}", account).replace("{blobId}", blob)
                .replace("{name}", urllib.parse.quote(name, safe="")).replace("{type}", urllib.parse.quote(type_, safe="")))


class Stalwart(Gateway):
    """The staging Stalwart itself, as ana, for checkouts without the gateway."""

    via = "stalwart"

    def __init__(self, address: str, password: str):  # noqa: super().__init__ signs in to Aird; not here
        self.base = sa.STALWART_URL
        self.auth = "Basic " + base64.b64encode(f"{address}:{password}".encode()).decode()
        self.opener = urllib.request.build_opener()
        self.secrets = [password, self.auth]
        self.raw_session = {}

    def request(self, method: str, path: str, *, body: bytes | None = None, content_type: str | None = None,
                xsrf: bool = True) -> Reply:
        headers = {"Accept": "application/json", "Authorization": self.auth}
        if content_type:
            headers["Content-Type"] = content_type
        return _open(self.opener, urllib.request.Request(self.base + path, data=body, method=method,
                                                         headers=headers))

    def session(self) -> Reply:
        reply = self.request("GET", "/jmap/session")
        if reply.status == 200:
            session = reply.json()
            for key in ("apiUrl", "uploadUrl", "downloadUrl", "eventSourceUrl"):
                if isinstance(session.get(key), str):  # https://mail.<domain>/jmap/... -> /jmap/...
                    session[key] = re.sub(r"^https?://[^/]+", "", session[key])
            reply.body = json.dumps(session).encode()
            self.raw_session = session
        return reply


# ---- stable ids -----------------------------------------------------------------------------

PREFIX = {"Account": "A", "Mailbox": "M", "Email": "E", "Thread": "T", "Blob": "B", "Identity": "I",
          "EmailSubmission": "S", "SearchSnippet": "X"}
OBJECT_REFS = {"threadId": "Thread", "blobId": "Blob", "identityId": "Identity", "emailId": "Email",
               "accountId": "Account", "fromAccountId": "Account"}
LIST_REFS = {"emailIds": "Email", "threadIds": "Thread", "inMailboxOtherThan": "Mailbox"}
MAP_REFS = {"mailboxIds": "Mailbox"}
STATE_KEYS = {"state", "oldState", "newState", "sinceState", "queryState", "newQueryState", "sinceQueryState",
              "ifInState"}
PART_KEYS = {"textBody", "htmlBody", "attachments", "bodyStructure", "subParts"}


def slug(text: str, limit: int = 48) -> str:
    out = re.sub(r"[^A-Za-z0-9_-]+", "-", text.strip()).strip("-").lower()
    return out[:limit] or "x"


class Ids:
    def __init__(self, domain: str):
        self.domain = domain
        self.maps: dict[str, dict[str, str]] = {kind: {} for kind in PREFIX}
        self.taken: set[str] = set()
        self.states: dict[str, str] = {NEVER_ISSUED_STATE: "st-never-issued", MALFORMED_STATE: "st-malformed"}

    def name(self, kind: str, real: str, hint: str) -> str:
        if real in self.maps[kind]:
            return self.maps[kind][real]
        base = f"{PREFIX[kind]}-{slug(hint)}"
        placeholder, n = base, 2
        while placeholder in self.taken:
            placeholder, n = f"{base}-{n}", n + 1
        self.taken.add(placeholder)
        self.maps[kind][real] = placeholder
        return placeholder

    def id(self, kind: str, real):
        if not isinstance(real, str) or kind not in self.maps:
            return self.text(real)
        if real in self.maps[kind]:
            return self.maps[kind][real]
        return self.name(kind, real, f"x{len(self.maps[kind]) + 1}")

    def state(self, real):
        if not isinstance(real, str):
            return real
        return self.states.setdefault(real, f"st-{len(self.states)}")

    def text(self, value):
        if isinstance(value, str):
            return value.replace(self.domain, FIXTURE_DOMAIN) if self.domain != FIXTURE_DOMAIN else value
        if isinstance(value, list):
            return [self.text(v) for v in value]
        if isinstance(value, dict):
            return {self.text(k): self.text(v) for k, v in value.items()}
        return value

    # -- JMAP shapes --
    def obj(self, kind: str, value):
        """One object of `kind` (a get list item, a create, an update patch)."""
        if not isinstance(value, dict):
            return self.text(value)
        out = {}
        for key, val in value.items():
            if key == "id" and kind in self.maps:
                out[key] = self.id(kind, val)
            elif key == "parentId" and kind == "Mailbox":
                out[key] = self.id("Mailbox", val)
            elif key in OBJECT_REFS:
                out[key] = self.id(OBJECT_REFS[key], val)
            elif key in LIST_REFS and isinstance(val, list):
                out[key] = [self.id(LIST_REFS[key], v) for v in val]
            elif key in MAP_REFS and isinstance(val, dict):
                out[key] = {self.id(MAP_REFS[key], k): self.text(v) for k, v in val.items()}
            elif key.startswith("mailboxIds/"):  # a patch path
                out["mailboxIds/" + self.id("Mailbox", key.split("/", 1)[1])] = val
            elif key in PART_KEYS:
                out[key] = [self.obj("Part", p) for p in val] if isinstance(val, list) else self.obj("Part", val)
            elif key in ("inMailbox",):
                out[key] = self.id("Mailbox", val)
            elif key in ("conditions",) and isinstance(val, list):
                out[key] = [self.obj(kind, v) for v in val]
            else:
                out[key] = self.text(val)
        return out

    def args(self, kind: str, args: dict) -> dict:
        """Arguments of a method call, or its response, for type `kind`."""
        out = {}
        for key, val in args.items():
            if key in STATE_KEYS:
                out[key] = self.state(val)
            elif key in ("accountId", "fromAccountId"):
                out[key] = self.id("Account", val)
            elif key in ("ids", "notFound", "destroyed", "destroy") and isinstance(val, list):
                out[key] = [self.id(kind, v) for v in val]
            elif key in ("created", "updated") and isinstance(val, list):  # */changes
                out[key] = [self.id(kind, v) for v in val]
            elif key in ("create", "created") and isinstance(val, dict):  # */set: creation id -> object
                out[key] = {cid: self.obj(kind, obj) for cid, obj in val.items()}
            elif key in ("update", "updated") and isinstance(val, dict):  # */set: id -> patch or null
                out[key] = {self.id(kind, i): self.obj(kind, p) for i, p in val.items()}
            elif key in ("notUpdated", "notDestroyed") and isinstance(val, dict):
                out[key] = {self.id(kind, i): self.text(e) for i, e in val.items()}
            elif key == "list" and isinstance(val, list):
                out[key] = [self.obj(kind, item) for item in val]
            elif key == "filter":
                out[key] = self.obj(kind, val)
            elif key == "anchor":
                out[key] = self.id(kind, val)
            else:
                out[key] = self.text(val)
        return out

    def calls(self, calls: list) -> list:
        out = []
        for name, args, call_id in calls:
            if name == "error" or not isinstance(args, dict):
                out.append([name, self.text(args), call_id])
            else:  # unknown types (x:Account, Core) still get accountId and states mapped
                out.append([name, self.args(name.split("/")[0], args), call_id])
        return out

    def jmap(self, body):
        """A JMAP request or response body; anything else (an error body) only gets the domain swap."""
        if not isinstance(body, dict):
            return self.text(body)
        out = {}
        for key, val in body.items():
            if key in ("methodCalls", "methodResponses") and isinstance(val, list):
                out[key] = self.calls(val)
            elif key == "sessionState":
                out[key] = self.state(val)
            else:
                out[key] = self.text(val)
        return out

    def session(self, session: dict) -> dict:
        out = self.text(session)
        out["accounts"] = {self.id("Account", k): self.text(v) for k, v in (session.get("accounts") or {}).items()}
        out["primaryAccounts"] = {k: self.id("Account", v) for k, v in (session.get("primaryAccounts") or {}).items()}
        if "state" in session:
            out["state"] = self.state(session["state"])
        return out

    def upload(self, body: dict) -> dict:
        out = self.text(body)
        for key in ("accountId", "blobId"):
            if key in body:
                out[key] = self.id("Account" if key == "accountId" else "Blob", body[key])
        return out


# ---- the recording --------------------------------------------------------------------------

class Recorder:
    def __init__(self, transport: Gateway, ids: Ids, out: Path, secrets: list[str]):
        self.t = transport
        self.ids = ids
        self.out = out
        self.secrets = [s for s in secrets if s and len(s) >= 8]
        self.written: list[dict] = []
        self.not_recorded: dict[str, str] = {}
        self.account = ""

    # -- raw calls (not recorded) --
    def call(self, calls: list) -> list:
        reply = self.t.request("POST", self.t.api_path(), body=json.dumps({"using": USING, "methodCalls": calls}).encode(),
                               content_type="application/json")
        if reply.status != 200:
            raise RecordError(f"JMAP request failed: HTTP {reply.status}: {reply.body[:300]!r}")
        responses = reply.json()["methodResponses"]
        for name, result, _cid in responses:
            if name == "error":
                raise RecordError(f"JMAP method error: {result}")
        return responses

    # -- recorded exchanges --
    def save(self, name: str, description: str, request: dict, reply: Reply, *, body=None, binary: bool = False) -> Reply:
        response: dict = {"status": reply.status,
                          "headers": {k: reply.headers[k] for k in KEEP_HEADERS if k in reply.headers}}
        if binary:
            # Inline, not a file beside the JSON: the repo's .gitignore drops *.pdf and *.bin.
            response["bodyBase64"] = base64.b64encode(reply.body).decode("ascii")
            response["sha256"] = hashlib.sha256(reply.body).hexdigest()
        elif body is not None:
            response["body"] = body
        else:
            try:
                response["body"] = self.ids.text(reply.json())
            except ValueError:
                response["bodyText"] = reply.body.decode(errors="replace")[:2000]
        fixture = {"name": name, "description": description, "request": request, "response": response}
        text = json.dumps(fixture, indent=2, ensure_ascii=False) + "\n"
        for secret in self.secrets:
            if secret in text:
                raise RecordError(f"refusing to write {name}.json: it would contain a credential")
        (self.out / f"{name}.json").write_text(text, encoding="utf-8")
        self.written.append({"file": f"{name}.json", "description": description})
        return reply

    def request_headers(self, content_type: str, *, xsrf: bool = True) -> dict:
        headers = {"content-type": content_type}
        if xsrf and self.t.via == "gateway":
            headers["x-xsrftoken"] = "<the _xsrf cookie>"
        return headers

    def api(self, name: str, description: str, calls: list, *, xsrf: bool = True) -> Reply:
        body = {"using": USING, "methodCalls": calls}
        reply = self.t.request("POST", self.t.api_path(), body=json.dumps(body).encode(),
                               content_type="application/json", xsrf=xsrf)
        request = {"method": "POST", "path": self.t.api_path(),
                   "headers": self.request_headers("application/json", xsrf=xsrf), "body": self.ids.jmap(body)}
        try:
            normalized = self.ids.jmap(reply.json())
        except ValueError:
            normalized = None
        return self.save(name, description, request, reply, body=normalized)

    # -- inventory: placeholders from the seed --
    def inventory(self) -> None:
        session = self.t.raw_session
        for account_id, account in session.get("accounts", {}).items():
            self.ids.name("Account", account_id, account.get("name", "").split("@")[0] or account_id)
        self.account = session["primaryAccounts"]["urn:ietf:params:jmap:mail"]
        acct = self.account
        found = self.call([
            ["Mailbox/get", {"accountId": acct, "properties": ["id", "name", "role"]}, "m"],
            ["Identity/get", {"accountId": acct}, "i"],
            ["Email/query", {"accountId": acct, "sort": [{"property": "receivedAt", "isAscending": True}],
                             "limit": 500}, "q"],
            ["Email/get", {"accountId": acct, "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                           "properties": ["id", "threadId", "blobId", "messageId", "subject", "attachments",
                                          "textBody", "htmlBody"],
                           "bodyProperties": ["partId", "blobId", "name", "type"]}, "e"],
        ])
        for box in found[0][1]["list"]:
            self.ids.name("Mailbox", box["id"], box.get("role") or box["name"])
        for identity in found[1][1]["list"]:
            self.ids.name("Identity", identity["id"], identity["email"].split("@")[0])
        for email in found[3][1]["list"]:
            message_id = (email.get("messageId") or [""])[0]
            key = message_id.split("@")[0]
            for suffix in ("." + self.ids.domain, "." + FIXTURE_DOMAIN):
                key = key[: -len(suffix)] if key.endswith(suffix) else key
            key = key if message_id else (email.get("subject") or email["id"])
            name = self.ids.name("Email", email["id"], key)[2:]
            self.ids.name("Thread", email["threadId"], name)
            self.ids.name("Blob", email["blobId"], name)
            parts = [*(email.get("attachments") or []), *(email.get("textBody") or []), *(email.get("htmlBody") or [])]
            for part in parts:
                if part.get("blobId"):
                    label = part.get("name") or f"part{part.get('partId')}"
                    self.ids.name("Blob", part["blobId"], f"{name}-{label}")

    def find_email(self, key: str) -> str:
        for real, placeholder in self.ids.maps["Email"].items():
            if placeholder == f"E-{key}":
                return real
        raise RecordError(f"seeded email {key} is missing; reseed the kit")

    def run(self) -> None:
        session_reply = self.t.session()
        if session_reply.status != 200:
            raise RecordError(f"no JMAP session: HTTP {session_reply.status}")
        self.secrets += [str(v) for v in self.t.secrets]
        self.inventory()
        acct = self.account
        inbox = next(real for real, p in self.ids.maps["Mailbox"].items() if p == "M-inbox")

        self.save("session", "The JMAP session ana gets (accounts: her own and the shared team mailbox).",
                  {"method": "GET", "path": "/api/mail/jmap" if self.t.via == "gateway" else "/jmap/session"},
                  session_reply, body=self.ids.session(session_reply.json()))
        boxes = self.api("mailbox-get", "Every mailbox in ana's account.",
                         [["Mailbox/get", {"accountId": acct, "ids": None}, "0"]])
        listing = self.api(
            "email-query-get-thread",
            "The inbox list: newest first, one row per thread, then those emails and their threads, by back-reference.",
            [["Email/query", {"accountId": acct, "filter": {"inMailbox": inbox},
                              "sort": [{"property": "receivedAt", "isAscending": False}],
                              "collapseThreads": True, "position": 0, "limit": 20, "calculateTotal": True}, "q"],
             ["Email/get", {"accountId": acct, "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                            "properties": LIST_PROPERTIES}, "e"],
             ["Thread/get", {"accountId": acct, "#ids": {"resultOf": "e", "name": "Email/get",
                                                         "path": "/list/*/threadId"}}, "t"]])
        self.api(
            "email-get-detail",
            "Four emails in full: two thread messages, one with a PDF and one with a Word attachment, a "
            "newsletter with List-Id / List-Unsubscribe / List-Unsubscribe-Post, and a calendar invite.",
            [["Email/get", {"accountId": acct,
                            "ids": [self.find_email("q3-plan-1"), self.find_email("q3-plan-3"),
                                    self.find_email("harbour-weekly-2-ana"), self.find_email("design-review-invite")],
                            "properties": DETAIL_PROPERTIES, "fetchAllBodyValues": True,
                            "maxBodyValueBytes": 4096}, "0"]])

        # */changes: remember the states, change one thing, ask what changed, put it back.
        states = {r[0].split("/")[0]: r[1]["state"] for r in self.call([
            ["Mailbox/get", {"accountId": acct, "ids": []}, "m"],
            ["Email/get", {"accountId": acct, "ids": []}, "e"],
            ["Thread/get", {"accountId": acct, "ids": []}, "t"]])}
        unread = self.call([["Email/query", {"accountId": acct, "filter": {"inMailbox": inbox, "notKeyword": "$seen"},
                                             "sort": [{"property": "receivedAt", "isAscending": False}], "limit": 1}, "q"]])
        target = unread[0][1]["ids"][0]
        self.api("email-set", "Mark one unread inbox email as read.",
                 [["Email/set", {"accountId": acct, "ifInState": states["Email"],
                                 "update": {target: {"keywords/$seen": True}}}, "0"]])
        self.api("changes", "What changed since the states before email-set: the email, and the inbox's counts.",
                 [["Mailbox/changes", {"accountId": acct, "sinceState": states["Mailbox"]}, "m"],
                  ["Email/changes", {"accountId": acct, "sinceState": states["Email"]}, "e"],
                  ["Thread/changes", {"accountId": acct, "sinceState": states["Thread"]}, "t"]])
        self.call([["Email/set", {"accountId": acct, "update": {target: {"keywords/$seen": None}}}, "0"]])
        self.api("changes-cannot-calculate",
                 "A state this server never issued (as when a cache outlives a server reset): start again with */get.",
                 [["Email/changes", {"accountId": acct, "sinceState": NEVER_ISSUED_STATE}, "e"],
                  ["Mailbox/changes", {"accountId": acct, "sinceState": NEVER_ISSUED_STATE}, "m"]])
        self.ids.name("Account", UNKNOWN_ACCOUNT, "unknown")
        self.api("method-error",
                 "Method errors inside a 200 response; each call fails on its own: unsupportedSort, "
                 "unsupportedFilter, invalidArguments (a malformed state) and accountNotFound.",
                 [["Email/query", {"accountId": acct, "sort": [{"property": "notASortProperty"}]}, "s"],
                  ["Email/query", {"accountId": acct, "filter": {"notAFilter": True}}, "f"],
                  ["Email/changes", {"accountId": acct, "sinceState": MALFORMED_STATE}, "c"],
                  ["Mailbox/get", {"accountId": UNKNOWN_ACCOUNT}, "a"]])

        upload = self.t.request("POST", self.t.upload_path(acct), body=UPLOAD_BODY, content_type="text/plain")
        uploaded = upload.json() if upload.status in (200, 201) else {}
        if uploaded.get("blobId"):
            self.ids.name("Blob", uploaded["blobId"], "upload-notes")
        self.save("upload", f"Upload a small text file ({len(UPLOAD_BODY)} bytes) to ana's account.",
                  {"method": "POST", "path": self.ids.text(self.t.upload_path(self.ids.id("Account", acct))),
                   "headers": self.request_headers("text/plain"), "bodyText": UPLOAD_BODY.decode()},
                  upload, body=self.ids.upload(uploaded) if uploaded else None)

        detail = self.call([["Email/get", {"accountId": acct, "ids": [self.find_email("q3-plan-1")],
                                           "properties": ["attachments"]}, "0"]])
        pdf = next(p for p in detail[0][1]["list"][0]["attachments"] if p.get("type") == "application/pdf")
        reply = self.t.request("GET", self.t.download_path(acct, pdf["blobId"], pdf["name"], pdf["type"]))
        self.save("download", f"Download the attachment \"{pdf['name']}\" of E-q3-plan-1 (fake PDF).",
                  {"method": "GET", "path": self.t.download_path(self.ids.id("Account", acct),
                                                                 self.ids.id("Blob", pdf["blobId"]), pdf["name"],
                                                                 pdf["type"])},
                  reply, binary=reply.status == 200)

        if self.t.via == "gateway":
            self.api("gateway-forbidden-method", "A method the gateway never forwards (urn:aird:gateway:forbiddenMethod).",
                     [["x:Account/get", {"accountId": acct}, "0"]])
            self.api("gateway-xsrf-stale", "A write without the X-XSRFToken header: 403 xsrf_stale.",
                     [["Core/echo", {"hello": "staging"}, "0"]], xsrf=False)
        self.concurrency_limit(acct)
        self.rate_limited()

    def _flood(self, body: dict, *, workers: int, count: int, want) -> Reply | None:
        payload = json.dumps(body).encode()

        def once(_n: int) -> Reply:
            return self.t.request("POST", self.t.api_path(), body=payload, content_type="application/json")

        with ThreadPoolExecutor(max_workers=workers) as pool:
            return next((r for r in pool.map(once, range(count)) if want(r)), None)

    def concurrency_limit(self, acct: str) -> None:
        """Stalwart allows 4 requests at once per person and answers more with a request-level error."""
        body = {"using": USING, "methodCalls": [
            ["Email/query", {"accountId": acct, "limit": 500}, "q"],
            ["Email/get", {"accountId": acct, "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                           "fetchAllBodyValues": True}, "g"]]}

        def is_limit(reply: Reply) -> bool:
            return reply.status == 400 and b"jmap:error:limit" in reply.body

        limited = None
        for _round in range(3):
            limited = self._flood(body, workers=16, count=32, want=is_limit)
            if limited:
                break
        if limited is None:
            self.not_recorded["concurrency-limit"] = "Stalwart did not refuse 16 requests at once"
            return
        request = {"method": "POST", "path": self.t.api_path(),
                   "headers": self.request_headers("application/json"), "body": self.ids.jmap(body)}
        self.save("concurrency-limit",
                  "Stalwart's own limit, passed through: more than maxConcurrentRequests (4) at once gets HTTP 400 "
                  "urn:ietf:params:jmap:error:limit (no Retry-After). Retry when an earlier request finishes.",
                  request, limited)
        time.sleep(2)

    def rate_limited(self) -> None:
        """The gateway's own rate limit: a burst of 60, then 300 a minute, per person."""
        if self.t.via != "gateway":
            self.not_recorded["rate-limited"] = "only the gateway answers 429; Stalwart has no per-person rate here"
            return
        body = {"using": USING, "methodCalls": [["Core/echo", {"hello": "staging"}, "0"]]}
        for _round in range(6):
            limited = self._flood(body, workers=1, count=40, want=lambda r: r.status == 429)
            if limited:
                request = {"method": "POST", "path": self.t.api_path(),
                           "headers": self.request_headers("application/json"), "body": self.ids.jmap(body)}
                self.save("rate-limited", "Too many requests: 429 with Retry-After; back off and try again.",
                          request, limited)
                time.sleep(float(limited.headers.get("retry-after", "1") or 1))
                return
        raise RecordError("the gateway never answered 429")


def _git_head(checkout: Path) -> str:
    out = subprocess.run(["git", "-C", str(checkout), "rev-parse", "--short", "HEAD"], capture_output=True, text=True)
    return out.stdout.strip() or "unknown"


def record(kit, out: Path) -> dict:
    users = json.loads((kit.state / "users.json").read_text())
    ana = users["ana"]
    gateway = Gateway(kit.base_url)
    probe = gateway.session()
    transport = gateway if probe.status == 200 and gateway.raw_session.get("apiUrl") == "/api/mail/jmap" \
        else Stalwart(ana["address"], ana["password"])
    out.mkdir(parents=True, exist_ok=True)
    for old in list(out.glob("*.json")) + list(out.glob("download-*")):
        old.unlink()
    ids = Ids(kit.domain)
    recorder = Recorder(transport, ids, out, [ana["password"], *gateway.secrets])
    recorder.run()
    index = {
        "recordedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "recordedVia": transport.via,
        "checkoutCommit": _git_head(kit.checkout),
        "stalwart": "1.2.2",
        "person": f"ana@{FIXTURE_DOMAIN}",
        "recorder": "scripts/staging/record_jmap_fixtures.py",
        "placeholders": {kind: sorted(m.values()) for kind, m in ids.maps.items() if m},
        "fixtures": recorder.written,
        "notRecorded": recorder.not_recorded,
    }
    (out / "index.json").write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")
    return index
