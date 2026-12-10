"""Fakes for the calendar server's tests: one person's Stalwart account over JMAP, and the safe fetcher."""

from __future__ import annotations

import copy
import itertools
import json
import sqlite3
from pathlib import Path
from typing import Any

import requests
from tornado import httputil

from aird.mail.stalwart import StalwartError
from aird.net.safe_fetch import BlockedAddress, FetchError, FetchResult, TooLarge, address_block_reason, parse_target
from aird.next.calendar.jmap import CALENDARS, CORE, PRINCIPALS, PersonJmap

ADDRESS = "ana@aird.example"
SECRET = "app-secret"
API = "http://127.0.0.1:28080/jmap/"
BASE = "http://127.0.0.1:28080"
RIGHTS = {
    "mayReadFreeBusy": True, "mayReadItems": True, "mayWriteAll": True, "mayWriteOwn": True, "mayUpdatePrivate": True,
    "mayRSVP": True, "mayShare": True, "mayDelete": True, "maySetMetadata": True,
}  # fmt: skip


def http_error(status: int) -> requests.HTTPError:
    response = requests.Response()
    response.status_code = status
    return requests.HTTPError(response=response)


class FakeStalwart:
    """One person's account as Stalwart 1.2 answers it: calendars, events, changes, uploads and parse.

    ``feeds`` maps uploaded bytes to what ``CalendarEvent/parse`` returns for them.
    Event UIDs are unique in the account, as on Stalwart.
    """

    def __init__(self, address: str = ADDRESS, secret: str = SECRET, account: str = "c") -> None:
        self.address, self.secret, self.account = address, secret, account
        self.calendars: dict[str, dict[str, Any]] = {
            "b": {"id": "b", "name": "Personal", "color": None, "isDefault": True, "includeInAvailability": "all",
                  "timeZone": None, "myRights": dict(RIGHTS)},
        }  # fmt: skip
        self.events: dict[str, dict[str, Any]] = {}
        self.state = 1
        self.log: list[tuple[int, str, str]] = []
        self.blobs: dict[str, bytes] = {}
        self.feeds: dict[bytes, list[dict[str, Any]]] = {}
        self.calls: list[tuple[str, Any]] = []
        self.fail_next: list[Exception] = []
        self.identities = [{"id": "a", "name": "Ana", "calendarAddress": f"mailto:{address}", "isDefault": True}]
        self.sessions = 0
        self.forget_changes = False
        self._ids = itertools.count(1)

    # -- the blocking client's interface (aird.mail.stalwart.Stalwart) ---------------

    def jmap_session(self, address: str, secret: str) -> tuple[str, dict[str, Any]]:
        self.sessions += 1
        if (address, secret) != (self.address, self.secret):
            raise http_error(401)
        return API, {
            "primaryAccounts": {CALENDARS: self.account},
            "accounts": {self.account: {"accountCapabilities": {PRINCIPALS: {"currentUserPrincipalId": "p7"}}}},
            "capabilities": {CORE: {"maxObjectsInGet": 500, "maxObjectsInSet": 500, "maxCallsInRequest": 16}},
            "uploadUrl": "https://mail.aird.example/jmap/upload/{accountId}/",
        }

    def jmap_upload(self, address: str, secret: str, url: str, data: bytes, content_type: str) -> dict[str, Any]:
        assert (address, secret) == (self.address, self.secret)
        if self.fail_next:
            raise self.fail_next.pop(0)
        self.calls.append(("upload", {"url": url, "type": content_type, "size": len(data)}))
        blob_id = f"G{next(self._ids)}"
        self.blobs[blob_id] = bytes(data)
        return {"accountId": self.account, "blobId": blob_id, "type": content_type, "size": len(data)}

    def jmap_user(self, address: str, secret: str, using: list[str], calls: list, *, api: str | None = None) -> list:
        assert api == API and (address, secret) == (self.address, self.secret)
        if self.fail_next:
            raise self.fail_next.pop(0)
        out = []
        for name, args, cid in calls:
            self.calls.append((name, copy.deepcopy(args)))
            method = getattr(self, "m_" + name.replace("/", "_"), None)
            if method is None:
                raise StalwartError(f"unknownMethod {name}")
            out.append((name, method(args), cid))
        return out

    # -- test helpers -----------------------------------------------------------------

    def _bump(self, kind: str, event_id: str) -> None:
        self.state += 1
        self.log.append((self.state, kind, event_id))

    def add_event(self, event_id: str | None = None, **fields: Any) -> str:
        event_id = event_id or f"e{next(self._ids)}"
        self.events[event_id] = {"@type": "Event", "calendarIds": {"b": True}, **copy.deepcopy(fields), "id": event_id}
        self._bump("created", event_id)
        return event_id

    def change_event(self, event_id: str, **fields: Any) -> None:
        self.events[event_id].update(copy.deepcopy(fields))
        self._bump("updated", event_id)

    def remove_event(self, event_id: str) -> None:
        del self.events[event_id]
        self._bump("destroyed", event_id)

    def names(self) -> list[str]:
        return [name for name, _ in self.calls]

    def in_calendar(self, calendar_id: str) -> dict[str, dict[str, Any]]:
        return {e["uid"]: e for e in self.events.values() if calendar_id in (e.get("calendarIds") or {})}

    # -- JMAP methods -------------------------------------------------------------------

    def m_Calendar_get(self, args: dict) -> dict:
        ids = args.get("ids")
        chosen = list(self.calendars) if ids is None else ids
        return {
            "accountId": self.account,
            "state": "c1",
            "list": [copy.deepcopy(self.calendars[i]) for i in chosen if i in self.calendars],
            "notFound": [i for i in (ids or []) if i not in self.calendars],
        }

    def m_Calendar_set(self, args: dict) -> dict:
        out: dict[str, Any] = {"created": {}, "updated": {}, "destroyed": [], "notCreated": {}, "notUpdated": {}, "notDestroyed": {}}
        for cid, body in (args.get("create") or {}).items():
            new_id = f"cal{next(self._ids)}"
            self.calendars[new_id] = {
                "id": new_id, "name": body.get("name"), "color": body.get("color"), "isDefault": False,
                "includeInAvailability": body.get("includeInAvailability", "all"), "timeZone": None, "myRights": dict(RIGHTS),
            }  # fmt: skip
            out["created"][cid] = {"id": new_id}
        for calendar_id, patch in (args.get("update") or {}).items():
            if calendar_id not in self.calendars:
                out["notUpdated"][calendar_id] = {"type": "notFound"}
                continue
            self.calendars[calendar_id].update(patch)
            out["updated"][calendar_id] = None
        for calendar_id in args.get("destroy") or []:
            if calendar_id not in self.calendars:
                out["notDestroyed"][calendar_id] = {"type": "notFound"}
                continue
            inside = [i for i, e in self.events.items() if calendar_id in (e.get("calendarIds") or {})]
            if inside and not args.get("onDestroyRemoveEvents"):
                out["notDestroyed"][calendar_id] = {"type": "calendarHasEvent"}
                continue
            for event_id in inside:
                self.remove_event(event_id)
            del self.calendars[calendar_id]
            out["destroyed"].append(calendar_id)
        return out

    def m_CalendarEvent_get(self, args: dict) -> dict:
        ids = args.get("ids")
        properties = args.get("properties")
        found = []
        for event_id in list(self.events) if ids is None else ids:
            if event_id in self.events:
                event = copy.deepcopy(self.events[event_id])
                if properties is not None:
                    event = {k: v for k, v in event.items() if k in properties or k == "id"}
                found.append(event)
        return {
            "accountId": self.account,
            "state": str(self.state),
            "list": found,
            "notFound": [i for i in (ids or []) if i not in self.events],
        }

    def m_CalendarEvent_query(self, args: dict) -> dict:
        found = args.get("filter") or {}
        if set(found) - {"uid"}:
            raise StalwartError("unsupportedFilter")
        ids = sorted(i for i, e in self.events.items() if "uid" not in found or e.get("uid") == found["uid"])
        position, limit = int(args.get("position") or 0), int(args.get("limit") or 1000)
        out = {"accountId": self.account, "ids": ids[position : position + limit], "position": position, "queryState": str(self.state)}
        if args.get("calculateTotal"):
            out["total"] = len(ids)
        return out

    def m_CalendarEvent_changes(self, args: dict) -> dict:
        if self.forget_changes:
            raise StalwartError("cannotCalculateChanges")
        since = int(args["sinceState"])
        created: set[str] = set()
        updated: set[str] = set()
        destroyed: set[str] = set()
        for state, kind, event_id in self.log:
            if state <= since:
                continue
            if kind == "created":
                created.add(event_id)
            elif kind == "updated":
                if event_id not in created:
                    updated.add(event_id)
            elif event_id in created:
                created.discard(event_id)
            else:
                updated.discard(event_id)
                destroyed.add(event_id)
        return {
            "accountId": self.account,
            "oldState": str(since),
            "newState": str(self.state),
            "hasMoreChanges": False,
            "created": sorted(created),
            "updated": sorted(updated),
            "destroyed": sorted(destroyed),
        }

    def m_CalendarEvent_set(self, args: dict) -> dict:
        out: dict[str, Any] = {"created": {}, "updated": {}, "destroyed": [], "notCreated": {}, "notUpdated": {}, "notDestroyed": {}}
        for cid, body in (args.get("create") or {}).items():
            uid = body.get("uid")
            calendars = [c for c, on in (body.get("calendarIds") or {}).items() if on]
            if any(e.get("uid") == uid for e in self.events.values()):
                out["notCreated"][cid] = {
                    "type": "invalidProperties", "description": f"An event with UID {uid} already exists.", "properties": ["uid"],
                }  # fmt: skip
            elif not calendars or any(c not in self.calendars for c in calendars):
                out["notCreated"][cid] = {"type": "invalidProperties", "description": "no such calendar", "properties": ["calendarIds"]}
            elif body.get("title") == "REFUSE":
                out["notCreated"][cid] = {"type": "invalidProperties", "description": "refused", "properties": ["title"]}
            else:
                out["created"][cid] = {"id": self.add_event(None, **body)}
        for event_id, patch in (args.get("update") or {}).items():
            if event_id not in self.events:
                out["notUpdated"][event_id] = {"type": "notFound"}
                continue
            self.change_event(event_id, **patch)
            out["updated"][event_id] = None
        for event_id in args.get("destroy") or []:
            if event_id not in self.events:
                out["notDestroyed"][event_id] = {"type": "notFound"}
                continue
            self.remove_event(event_id)
            out["destroyed"].append(event_id)
        return out

    def m_CalendarEvent_parse(self, args: dict) -> dict:
        parsed: dict[str, Any] = {}
        not_parsable = []
        for blob_id in args.get("blobIds") or []:
            data = self.blobs.get(blob_id)
            if data in self.feeds:
                parsed[blob_id] = copy.deepcopy(self.feeds[data])
            else:
                not_parsable.append(blob_id)
        return {"accountId": self.account, "parsed": parsed, "notParsable": not_parsable}

    def m_ParticipantIdentity_get(self, args: dict) -> dict:
        return {"accountId": self.account, "state": "p1", "list": copy.deepcopy(self.identities), "notFound": []}


def jmap_for(fake: FakeStalwart, *, person: str = "ana", base: str = BASE) -> PersonJmap:
    """A PersonJmap that reaches *fake* as *person* (anyone else has no mailbox)."""
    return PersonJmap(
        credentials=lambda who: (fake.address, fake.secret) if who == person else None,
        base_url=lambda: base,
        client_factory=lambda url: fake,
    )


class FakeFetcher:
    """The safe fetcher's interface, answering from ``pages`` (url → (status, body, headers) or an exception)."""

    def __init__(self) -> None:
        self.pages: dict[str, Any] = {}
        self.requests: list[tuple[str, dict[str, str]]] = []

    def serve(self, url: str, body: bytes, *, status: int = 200, headers: dict[str, str] | None = None) -> None:
        self.pages[url] = (status, body, dict(headers or {}))

    def check_url(self, url: str) -> Any:
        target = parse_target(url)
        if target.literal is not None and address_block_reason(target.literal):
            raise BlockedAddress("not public", url=url)
        return target

    async def fetch(self, url: str, *, headers: dict[str, str] | None = None, max_bytes: int | None = None, **_: Any) -> FetchResult:
        sent = dict(headers or {})
        self.requests.append((url, sent))
        page = self.pages.get(url)
        if page is None:
            raise FetchError("no such page", code="network", url=url)
        if isinstance(page, Exception):
            raise page
        status, data, page_headers = page
        if max_bytes is not None and len(data) > max_bytes:
            raise TooLarge("too large", url=url)
        if status == 200 and page_headers.get("ETag") and sent.get("If-None-Match") == page_headers["ETag"]:
            status, data = 304, b""
        return FetchResult(url=url, status=status, headers=httputil.HTTPHeaders(page_headers), body=data)


def prepare_database(path: str) -> None:
    """Aird's tables, the timer queue's and the calendar server's, in a new database file."""
    from aird.db import init_db
    from aird.next.calendar import db as calendar_db
    from aird.next.core import timers

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        timers.ensure_schema(conn)
        calendar_db.ensure_schema(conn)
        conn.commit()
    finally:
        conn.close()


def wire_definitions() -> tuple[str, dict[str, Any]]:
    """The shared wire definitions plus the calendar server's proposed ones (wire_calendar.json)."""
    from aird.next import contracts

    shared = contracts.wire_schema()
    proposed = json.loads(Path(__file__).with_name("wire_calendar.json").read_text(encoding="utf-8"))
    return shared["$schema"], {**proposed["definitions"], **shared["definitions"]}


try:
    import fastjsonschema
except ImportError:  # scripts/pytest-next.sh provides it
    fastjsonschema = None

_validators: dict[str, Any] = {}


def check_wire(name: str, data: Any) -> Any:
    """Validate *data* as wire definition *name* (shared, or proposed in wire_calendar.json)."""
    if fastjsonschema is None:
        return data
    if name not in _validators:
        schema_uri, definitions = wire_definitions()
        _validators[name] = fastjsonschema.compile({"$schema": schema_uri, "definitions": definitions, "$ref": f"#/definitions/{name}"})
    _validators[name](data)
    return data
