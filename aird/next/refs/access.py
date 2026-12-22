""""Ask for access": a request to an item's owner, who allows or denies it in one tap.

:func:`ask` never says whether anything happened (the answer is always
``{requested: true}``), so it can't be used to find out what exists. It does
something only when the item exists, the person can't open it yet, it has an
owner who may share it, and the person hasn't asked for it in the last day
(and at most :data:`MAX_PER_DAY` requests a day in all). The owner gets an
``access.request`` notification (Notifications → Shares), pushed with Allow
and Deny buttons when "Allow" can finish on the server.

:func:`decide` (the owner): for a list, poll or meeting the person is added
the way sharing adds people; for a line, to the line's people; for the
owner's email, event, file or contact a share is made for that one person
(place ``{kind: 'person', id: requester}``), copying the snapshot of an
earlier share of the item or the one sent with "Allow". The person is told.

End-to-end (flag ``e2ee``): a sealed title never goes into a notification
(it says "a list" instead); :func:`public` passes it to the owner with
``space`` and ``field``. A sealed copy is never copied for the person.
"""

from __future__ import annotations

import logging
import secrets
import sqlite3
from typing import Any
from urllib.parse import quote

from aird.next.refs import kinds, people, places, registry, sealed
from aird.next.refs.schema import now_ms, ready

logger = logging.getLogger(__name__)

KIND = "access.request"
DAY_MS = 86400 * 1000
MAX_PER_DAY = 20
ENDPOINT = "/api/refs/access/act"
ACTIONS = {"refs.allow": ("allow", "Allow"), "refs.deny": ("deny", "Deny")}
#: Kinds one can ask for. People, groups and tags are not asked for.
ASKABLE = frozenset({kinds.LIST, kinds.LINE, kinds.POLL, kinds.MEET}) | kinds.PERSONAL


def _register_kind() -> None:
    """Teach the Notifications feed this kind (its settings group is Shares)."""
    from aird.next.notifications import store

    store.GROUP_OF.setdefault(KIND, "shares")


_register_kind()


class AccessError(Exception):
    def __init__(self, status: int, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.status = status
        self.code = code
        self.detail = detail


def group_key(request_id: str) -> str:
    return f"access:{request_id}"


def _target(conn: Any, kind: str, name: str) -> dict[str, Any] | None:
    """What the request is about: {owner, title, row?} for an item that exists, else None."""
    if kind == kinds.LIST:
        row = conn.execute("SELECT * FROM collab_lists WHERE lower(slug) = ?", (name,)).fetchone()
        return {"owner": str(row["organizer"]), "title": str(row["title"] or ""), "row": row} if row else None
    if kind == kinds.POLL:
        row = conn.execute("SELECT * FROM polls WHERE lower(slug) = ?", (name,)).fetchone()
        return {"owner": str(row["organizer"]), "title": str(row["question"] or ""), "row": row} if row else None
    if kind == kinds.MEET:
        row = conn.execute("SELECT * FROM meets WHERE lower(slug) = ?", (name,)).fetchone()
        return {"owner": str(row["organizer"]), "title": str(row["title"] or ""), "row": row} if row else None
    if kind == kinds.LINE:
        slug, _sep, short = name.partition("/")
        entry = registry.lookup(conn, kinds.LINE, short)
        listed = conn.execute("SELECT * FROM collab_lists WHERE lower(slug) = ?", (slug,)).fetchone()
        item = places.line_row(conn, str(entry["target_id"])) if entry is not None else None
        if listed is None or item is None or str(item["list_id"]) != str(listed["id"]):
            return None
        text = str(item["text"] or "").strip()
        title = text if sealed.is_sealed(text) else (text.splitlines()[0] if text else "")[:200]
        return {"owner": str(listed["organizer"]), "title": title, "row": listed, "item": item}
    if kind in kinds.PERSONAL:
        entry = registry.lookup(conn, kind, name)
        return {"owner": str(entry["owner"]), "title": str(entry["title"] or "")} if entry else None
    return None


def _server_can_finish(conn: Any, kind: str, name: str) -> bool:
    """Whether "Allow" needs nothing from the owner's browser (it does for a first copy of an email)."""
    if kind not in kinds.PERSONAL or kind == kinds.FILE:
        return True
    from aird.next.refs import shares

    return shares.latest_snapshot(conn, kind, name, plain=True) is not None


def buttons(request_id: str) -> list[Any]:
    from aird.next.core.push import Button

    return [Button(id=bid, title=title, endpoint=ENDPOINT, action=action, data={"id": request_id})
            for action, (bid, title) in ACTIONS.items()]


def _notify_owner(conn: Any, row: sqlite3.Row, title: str) -> None:
    from aird.next import live as next_live
    from aird.next.notifications import store
    from aird.next.refs.resolve import ref_url

    owner, requester = str(row["owner"]), str(row["requester"])
    who = people.name_of(conn, requester)
    title = sealed.shown_title(str(row["kind"]), title)
    heading = f"{who} asks to open {title}" if title else f"{who} asks for access"
    url = ref_url(str(row["kind"]), str(row["name"])) + f"?request={quote(str(row['id']), safe='')}"
    item = store.put(conn, owner, kind=KIND, group=group_key(str(row["id"])), title=heading,
                     body=kinds.LABELS.get(str(row["kind"]), ""), url=url, actors=[requester])
    if item is None:
        return  # the owner turned Shares notifications off
    try:
        how = store.mode(conn, owner, KIND)
        device = how == "push" and not store.quiet_now(conn, owner)
        finish = _server_can_finish(conn, str(row["kind"]), str(row["name"]))
        next_live.notify(owner, kind=KIND, title=heading, body=item["body"] or None, url=url,
                         tag=f"aird-n-{group_key(str(row['id']))}", notify_id=item["id"], push=device,
                         buttons=buttons(str(row["id"])) if device and finish else ())
    except Exception:  # noqa: BLE001 - the feed item is there; the toast or push is a bonus
        logger.warning("refs: access request alert for %s failed", owner, exc_info=True)


def ask(conn: Any, requester: str, kind: str, name: str) -> str | None:
    """Ask the owner of (kind, name) for access. Returns the request id when one was made (callers don't tell)."""
    from aird.next.refs.resolve import resolve_one

    rows = ready(conn)
    if kind not in ASKABLE or not kinds.valid_name(kind, name) or not requester:
        return None
    target = _target(rows, kind, name)
    if target is None or not target["owner"] or target["owner"] == requester:
        return None
    if resolve_one(rows, requester, kind, name)["state"] == "ok":
        return None
    now = now_ms()
    recent = rows.execute(
        "SELECT 1 FROM ref_access_requests WHERE requester = ? AND kind = ? AND name = ? AND created_at > ? LIMIT 1",
        (requester, kind, name, now - DAY_MS),
    ).fetchone()
    if recent is not None:
        return None
    today = rows.execute(
        "SELECT COUNT(*) FROM ref_access_requests WHERE requester = ? AND created_at > ?", (requester, now - DAY_MS)
    ).fetchone()
    if int(today[0] or 0) >= MAX_PER_DAY:
        return None
    request_id = "ar_" + secrets.token_hex(8)
    rows.execute(
        "INSERT INTO ref_access_requests (id, kind, name, owner, requester, state, created_at) VALUES (?,?,?,?,?,?,?)",
        (request_id, kind, name, target["owner"], requester, "pending", now),
    )
    rows.commit()
    row = rows.execute("SELECT * FROM ref_access_requests WHERE id = ?", (request_id,)).fetchone()
    _notify_owner(rows, row, target["title"])
    return request_id


def get(conn: Any, request_id: str) -> sqlite3.Row | None:
    return ready(conn).execute("SELECT * FROM ref_access_requests WHERE id = ?", (str(request_id),)).fetchone()


def _title_where(conn: Any, kind: str, target: dict[str, Any]) -> tuple[str, str] | None:
    row = target.get("row")
    if kind == kinds.LINE and target.get("item") is not None and row is not None:
        return sealed.title_where(conn, kind, str(target["item"]["id"]), list_id=str(row["id"]))
    if kind in kinds.PERSONAL:
        return sealed.title_where(conn, kind, "-", owner=str(target.get("owner") or ""))
    return sealed.title_where(conn, kind, str(row["id"]), row=row) if row is not None else None


def public(conn: Any, row: sqlite3.Row) -> dict[str, Any]:
    rows = ready(conn)
    kind = str(row["kind"])
    target = _target(rows, kind, str(row["name"]))
    requester = str(row["requester"])
    out: dict[str, Any] = {
        "id": str(row["id"]),
        "kind": kind,
        "name": str(row["name"]),
        "title": target["title"] if target else "",
        "requester": requester,
        "requesterName": people.name_of(conn, requester),
        "state": str(row["state"]),
        "createdAt": int(row["created_at"]),
    }
    if target is not None and sealed.is_sealed(out["title"]):
        out = sealed.with_where({**out, "state": "ok"}, _title_where(rows, kind, target))
        out["state"] = str(row["state"])
    return out


def _add_person(conn: Any, kind: str, target: dict[str, Any], owner: str, requester: str) -> None:
    from aird.plugins.collab import lists_db, meet_db, polls_db

    row = target["row"]
    item_id = str(row["id"])
    if kind == kinds.LIST:
        if str(row["visibility"] or "") != "private" and not lists_db._is_share_excluded(conn, item_id, requester):
            return  # anyone signed in may open it already
        people_now = {str(r[0]) for r in conn.execute(
            "SELECT username FROM list_participants WHERE list_id = ?", (item_id,)).fetchall()} - {owner}
        if lists_db.update_list(conn, item_id, owner, participants=sorted(people_now | {requester})) is None:
            raise AccessError(409, "conflict", "not_shared")
    elif kind == kinds.LINE:
        line = target["item"]
        members = [str(r[0]) for r in conn.execute(
            "SELECT username FROM list_item_members WHERE item_id = ?", (str(line["id"]),)).fetchall()]
        if lists_db.set_item_members(conn, item_id, str(line["id"]), owner, sorted(set(members) | {requester})) is None:
            raise AccessError(409, "conflict", "not_shared")
    elif kind == kinds.POLL:
        if str(row["visibility"] or "") != "private":
            return
        people_now = {str(r[0]) for r in conn.execute(
            "SELECT username FROM poll_participants WHERE poll_id = ?", (item_id,)).fetchall()} - {owner}
        if polls_db.update_poll(conn, item_id, owner, participants=sorted(people_now | {requester})) is None:
            raise AccessError(409, "conflict", "not_shared")
    elif kind == kinds.MEET:
        if str(row["visibility"] or "") != "private":
            return
        people_now = {str(r[0]) for r in conn.execute(
            "SELECT username FROM meet_participants WHERE meet_id = ?", (item_id,)).fetchall()} - {owner}
        if meet_db.update_meet(conn, item_id, owner, participants=sorted(people_now | {requester})) is None:
            raise AccessError(409, "conflict", "not_shared")


def decide(conn: Any, owner: str, request_id: str, allow: bool, *, snapshot: Any = None) -> dict[str, Any]:
    """The owner's answer. Raises :class:`AccessError` (404 for someone else's request or none)."""
    from aird.next.notifications import store
    from aird.next.refs import live, shares
    from aird.next.refs.resolve import ref_url

    rows = ready(conn)
    row = get(rows, request_id)
    if row is None or str(row["owner"]) != owner:
        raise AccessError(404, "not_found")
    if str(row["state"]) != "pending":
        return {"ok": True, "state": str(row["state"])}
    kind, name, requester = str(row["kind"]), str(row["name"]), str(row["requester"])
    target = _target(rows, kind, name)
    if allow:
        if target is None or target["owner"] != owner:
            raise AccessError(404, "not_found")
        if kind in kinds.PERSONAL:
            try:
                shares.create(rows, owner=owner, kind=kind, name=name, place_kind=places.PERSON, place_id=requester,
                              snapshot=snapshot, check_place=False)
            except shares.ShareError as problem:
                raise AccessError(problem.status, problem.code, problem.detail) from None
        else:
            _add_person(rows, kind, target, owner, requester)
    state = "allowed" if allow else "denied"
    rows.execute("UPDATE ref_access_requests SET state = ? WHERE id = ?", (state, request_id))
    rows.commit()
    store.mark_read(rows, owner, group=group_key(request_id))
    if allow:
        title = sealed.shown_title(kind, target["title"] if target else "")
        store.put(rows, requester, kind="share", group=f"share:ref:{kind}:{name}",
                  title=f"{people.name_of(rows, owner)} let you open {title or 'it'}", url=ref_url(kind, name),
                  actors=[owner], push=True)
        live.changed({requester})
    return {"ok": True, "state": state}


def prune(conn: Any) -> None:
    rows = ready(conn)
    rows.execute("DELETE FROM ref_access_requests WHERE created_at < ?", (now_ms() - 90 * DAY_MS,))
    rows.execute("UPDATE ref_access_requests SET state = 'expired' WHERE state = 'pending' AND created_at < ?",
                 (now_ms() - 30 * DAY_MS,))
    rows.commit()
