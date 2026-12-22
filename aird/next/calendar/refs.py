"""References to events (``!!`` tokens) that keep up with the event (flag ``calendar``, plugin ``calendar``).

``POST /api/next/calendar/refs/changed`` ``{id, accountId?, snapshots?, titles?}``
    The person saved or moved an event of theirs (JMAP id *id*). Without
    ``snapshots`` and ``titles`` the reply only says which of the names they
    minted for it exist: ``{targets: ["<id>", "<id>/<recurrenceId>", …]}``
    (the whole event, and single occurrences). The web app asks that first and
    stops when it is empty, so a save with no references costs one small call.

    With ``snapshots`` (``{target: EventSnapshot}``) every read-only copy shared
    from those names (``ref_shares``) gets the event as it is now; when the
    start changed, the copy keeps the first start it had as ``movedFrom``
    (dropped again when the event moves back), so chips can say "Moved to Fri".
    With ``titles`` (``{target: title}``) chips show the new title. People who
    can see the copies or the places the names are used in are told to resolve
    again (live topic ``refs``). Reply: ``{targets, updated, retitled}``.

``POST /api/next/calendar/refs/people`` ``{addresses: [..]}`` → ``{people: {address: username}}``
    Which guest addresses are Aird people (active, with a mailbox), for the
    questions after a reference is written into an event's description. The
    principals search (``/api/calendar/principals?q=``) already answers the same
    by part of an address; this takes up to 100 whole addresses at once.

Only names the caller minted are touched; anything else is ignored. Errors
are ``ApiError`` bodies: 400 ``bad_request`` (detail: the field), 503
``unavailable`` when the database can't be opened.
"""

from __future__ import annotations

import logging
import re
import sqlite3
from datetime import datetime
from typing import Any

from aird.next import flags
from aird.next.calendar import feeds, principals
from aird.next.calendar import db as calendar_db
from aird.next.core.http import ApiError, NextJsonHandler

logger = logging.getLogger(__name__)

KIND = "event"
REFS_FLAG = "references"
#: Snapshots or titles in one call, people asked about at once, places told about a change.
MAX_TARGETS = 50
MAX_ADDRESSES = 100
MAX_PLACES = 100
_ID = re.compile(r"[A-Za-z0-9_-]{1,255}")  # JMAP Id (RFC 8620, 1.2): never holds '/'
_RECURRENCE_ID = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}")  # a JSCalendar LocalDateTime
_ADDRESS = re.compile(r"[^\s@<>\"]{1,200}@[^\s@<>\"]{1,200}")


def _event_id(value: Any) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ApiError(400, "bad_request", "id")
    return value


def _account(value: Any) -> str:
    if value is None or value == "":
        return ""
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ApiError(400, "bad_request", "accountId")
    return value


def _valid_target(event_id: str, target: Any) -> bool:
    if not isinstance(target, str):
        return False
    if target == event_id:
        return True
    head, _, rid = target.partition("/")
    return head == event_id and bool(_RECURRENCE_ID.fullmatch(rid))


def _by_target(event_id: str, raw: Any, field: str) -> dict[str, Any]:
    if raw is None:
        return {}
    if not isinstance(raw, dict) or len(raw) > MAX_TARGETS:
        raise ApiError(400, "bad_request", field)
    if any(not _valid_target(event_id, target) for target in raw):
        raise ApiError(400, "bad_request", field)
    return raw


def _instant(text: Any) -> datetime | None:
    if not isinstance(text, str) or not text:
        return None
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None


def _same_time(a: Any, b: Any) -> bool:
    first, second = _instant(a), _instant(b)
    if first is not None and second is not None:
        try:
            return first == second
        except TypeError:  # one with a zone, one without
            return str(a) == str(b)
    return str(a or "") == str(b or "")


def moved_from(old: dict[str, Any], new: dict[str, Any]) -> str | None:
    """The start a copy had first, while the event starts somewhere else now (else None)."""
    first = old.get("movedFrom") or old.get("start")
    if not isinstance(first, str) or not first or not new.get("start"):
        return None
    return None if _same_time(first, new.get("start")) else first[:64]


def _conn() -> sqlite3.Connection:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


def _names(rows: Any, owner: str, event_id: str, account: str) -> list[tuple[str, str]]:
    """(name, target) of every name *owner* minted for the event or one of its occurrences."""
    found = rows.execute(
        "SELECT name, target_id, account_id FROM ref_names WHERE kind = ? AND owner = ? "
        "AND (target_id = ? OR substr(target_id, 1, ?) = ?)",
        (KIND, owner, event_id, len(event_id) + 1, event_id + "/"),
    ).fetchall()
    out = []
    for row in found:
        if account and str(row["account_id"] or "") not in ("", account):
            continue
        if _valid_target(event_id, str(row["target_id"])):
            out.append((str(row["name"]), str(row["target_id"])))
    return out


def _update_copies(rows: Any, owner: str, names: list[str], snap: dict[str, Any], seen: set[tuple[str, str]]) -> int:
    from aird.next.refs import shares

    updated = 0
    marks = ",".join("?" * len(names))
    for share in rows.execute(
        f"SELECT id, place_kind, place_id, snapshot_json FROM ref_shares WHERE kind = ? AND owner = ? AND name IN ({marks})",  # noqa: S608
        (KIND, owner, *names),
    ).fetchall():
        old = shares.snapshot_of(share)
        new = dict(snap)
        first = moved_from(old, new)
        if first:
            new["movedFrom"] = first
        if new == old:
            continue
        rows.execute("UPDATE ref_shares SET snapshot_json = ? WHERE id = ?", (_dump(new), share["id"]))
        updated += 1
        seen.add((str(share["place_kind"]), str(share["place_id"])))
    return updated


def _dump(value: dict[str, Any]) -> str:
    import json

    return json.dumps(value, ensure_ascii=False)


def _tell(rows: Any, owner: str, names: list[str], places_seen: set[tuple[str, str]]) -> None:
    """Everyone who may show these chips resolves them again: the owner, the copies' places, the places they're used in."""
    from aird.next.refs import live, places

    marks = ",".join("?" * len(names))
    used = rows.execute(
        f"SELECT DISTINCT place_kind, place_id FROM ref_uses WHERE kind = ? AND name IN ({marks}) LIMIT {MAX_PLACES}",  # noqa: S608
        (KIND, *names),
    ).fetchall()
    every = set(places_seen) | {(str(row["place_kind"]), str(row["place_id"])) for row in used}
    people = {owner}
    for place_kind, place_id in sorted(every)[:MAX_PLACES]:
        people |= places.people_of(rows, place_kind, place_id, viewer=owner)
    live.changed(people)


def changed(owner: str, body: dict[str, Any]) -> dict[str, Any]:
    """``POST /api/next/calendar/refs/changed`` (blocking: SQLite). See the module docstring."""
    from aird.next.refs import registry, shares
    from aird.next.refs.schema import ready

    event_id = _event_id(body.get("id"))
    account = _account(body.get("accountId"))
    snapshots = _by_target(event_id, body.get("snapshots"), "snapshots")
    titles = _by_target(event_id, body.get("titles"), "titles")
    if any(not isinstance(title, str) for title in titles.values()):
        raise ApiError(400, "bad_request", "titles")
    cleaned: dict[str, dict[str, Any]] = {}
    for target, raw in snapshots.items():
        try:
            cleaned[target] = shares.clean_snapshot(KIND, raw)
        except shares.ShareError as exc:
            raise ApiError(exc.status, exc.code, "snapshots") from None
    reply: dict[str, Any] = {"targets": [], "updated": 0, "retitled": 0}
    if not owner or not flags.enabled(REFS_FLAG):
        return reply
    conn = _conn()
    try:
        rows = ready(conn)
        names = _names(rows, owner, event_id, account)
        by_target: dict[str, list[str]] = {}
        for name, target in names:
            by_target.setdefault(target, []).append(name)
        reply["targets"] = sorted(by_target)
        if not by_target or (not cleaned and not titles):
            return reply
        places_seen: set[tuple[str, str]] = set()
        for target, snap in cleaned.items():
            if target in by_target:
                reply["updated"] += _update_copies(rows, owner, by_target[target], snap, places_seen)
        rows.commit()
        for target, title in titles.items():
            if target in by_target:
                reply["retitled"] += registry.retitle(rows, KIND, target, title, owner=owner)
        if reply["updated"] or reply["retitled"]:
            touched = [name for target in set(cleaned) | set(titles) for name in by_target.get(target, [])]
            _tell(rows, owner, touched, places_seen)
        return reply
    finally:
        conn.close()


def people(body: dict[str, Any]) -> dict[str, Any]:
    """``POST /api/next/calendar/refs/people`` (blocking: SQLite): guest addresses that are Aird people."""
    raw = body.get("addresses")
    if not isinstance(raw, list) or len(raw) > MAX_ADDRESSES:
        raise ApiError(400, "bad_request", "addresses")
    wanted = []
    for item in raw:
        if not isinstance(item, str) or not _ADDRESS.fullmatch(item.strip()):
            raise ApiError(400, "bad_request", "addresses")
        wanted.append(item.strip().lower())
    wanted = list(dict.fromkeys(wanted))
    if not wanted:
        return {"people": {}}
    marks = ",".join("?" * len(wanted))
    try:
        with calendar_db.session() as conn:
            found = conn.execute(
                "SELECT lower(m.address), u.username FROM users u JOIN mailboxes m ON m.username = u.username "  # noqa: S608
                f"WHERE u.active = 1 AND lower(m.address) IN ({marks}) ORDER BY u.username",
                wanted,
            ).fetchall()
    except sqlite3.OperationalError:  # no mail tables on this server: nobody has a mailbox
        found = []
    out: dict[str, str] = {}
    for address, username in found:
        out.setdefault(str(address), str(username))
    return {"people": out}


class _Handler(NextJsonHandler):
    flag = flags.CALENDAR
    plugin = principals.PLUGIN
    max_body_bytes = 512 * 1024


class ChangedHandler(_Handler):
    async def post(self) -> None:
        body = self.json_body()
        self.send_json(await feeds.in_thread(changed, self.username, body))


class PeopleHandler(_Handler):
    async def post(self) -> None:
        body = self.json_body()
        self.send_json(await feeds.in_thread(people, body))


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/next/calendar/refs/changed", ChangedHandler),
        (r"/api/next/calendar/refs/people", PeopleHandler),
    ]
