"""What each reference is, for one viewer: its title, whether they may open it, and its live state.

:func:`resolve` answers per token, in order::

    {kind, name, state: 'ok'|'gone'|'hidden', canOpen, title, owner,
     entity: {kind, id, accountId?, url} | None, live: {...} | None,
     shareId?, via?, off?}

* ``ok``: the viewer may open it (``canOpen`` is then always true).
* ``hidden``: no such item, or the viewer may not open it. The two look the
  same: no entity and no live state, and the title and owner are given only
  when the viewer may open a place where the item is referenced (they were
  shown it there, so "Only Ravi can open this" tells them nothing new).
  Otherwise the title is ``""`` and the owner None, whether or not it exists.
* ``gone``: deleted (or, for a file, moved outside Aird), told only to its
  owner and to people who may open a place where it is referenced. A removed
  account is ``gone`` for everyone (people are no secret).

Access is checked on every call, never remembered between people: lists,
polls and meetings by their own rules (``_user_may_view``, with the section
turned on for the viewer), lines by their list, tags by being the owner or on
the tag (``aird.next.tags.groups.tag_ids_for``), groups by being in them;
someone's email, event, file or contact by being its owner, reaching its
shared mailbox (``accountId``), or through a share whose place the viewer may
open (``shareId``).

Old chat signs fall back on the server: ``#name`` is a tag, else the list with
that slug; ``$$name`` a list, else the poll; and ``@name`` a person, else a
contact's minted name. A fallback answer has the kind it resolved to and
``via``: the kind asked for.

A list, line, poll or meeting the viewer can't open because that section is
off for them (flag off, or the plugin isn't theirs) is ``hidden`` with
``off``: ``lists``, ``polls`` or ``meet``, and nothing else (it says nothing
about the item).

``live``: list ``{done, total}``, line ``{done}``, poll ``{closed}``, meeting
``{live, state}`` (``live``: someone is in the call), event ``{start}`` (when a
shared copy knows it), tag ``{items}``, group ``{members}`` (members only).

End-to-end (flag ``e2ee``): a sealed title is passed on as it is stored, with
``space`` and ``field`` saying where the device opens it; anything the viewer
couldn't open has ``title: ""`` (see :mod:`aird.next.refs.sealed`). A tag whose
name is sealed answers to its random registry name.
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any
from urllib.parse import quote

from aird.next.refs import kinds, people, places, registry, sealed, tokens, uses
from aird.next.refs.schema import Rows, ready

logger = logging.getLogger(__name__)

MAX_TOKENS = 200
FALLBACKS = {kinds.TAG: kinds.LIST, kinds.LIST: kinds.POLL, kinds.PERSON: kinds.CONTACT}
#: Kinds whose section may be off for someone (their chips then say so: ``off``).
SECTION_OF = {kinds.LIST: "lists", kinds.LINE: "lists", kinds.POLL: "polls", kinds.MEET: "meet"}


class _Viewer:
    """One resolve call: the viewer and what is worked out once for them."""

    def __init__(self, conn: Rows, viewer: str) -> None:
        self.conn = conn
        self.name = viewer
        self._groups: set[str] | None = None
        self._tags: list[sqlite3.Row] | None = None
        self._sections: dict[str, bool] = {}

    def section_off(self, kind: str) -> str | None:
        """The section (``lists``, ``polls``, ``meet``) of *kind* when it is off for the viewer."""
        section = SECTION_OF.get(kind)
        if section is None:
            return None
        if section not in self._sections:
            self._sections[section] = places.section_on(self.conn, section, self.name)
        return None if self._sections[section] else section

    def groups(self) -> set[str]:
        if self._groups is None:
            self._groups = people.groups_of(self.conn.conn, self.name)
        return self._groups

    def tags(self) -> list[sqlite3.Row]:
        """The viewer's own tags, then the ones they are on."""
        if self._tags is None:
            try:
                own = self.conn.execute(
                    "SELECT * FROM user_tags WHERE owner_username = ? ORDER BY id", (self.name,)
                ).fetchall()
                ids = sorted(people.tag_ids_for(self.conn.conn, self.name))
                shared: list[sqlite3.Row] = []
                for start in range(0, len(ids), 500):
                    chunk = ids[start : start + 500]
                    marks = ",".join("?" * len(chunk))
                    shared += self.conn.execute(
                        f"SELECT * FROM user_tags WHERE id IN ({marks}) AND owner_username != ? ORDER BY id",
                        (*chunk, self.name),
                    ).fetchall()
                self._tags = list(own) + shared
            except sqlite3.Error:
                self._tags = []
        return self._tags


def _answer(kind: str, name: str, state: str, *, title: str = "", owner: str | None = None,
            entity: dict[str, str] | None = None, live: dict[str, Any] | None = None,
            share_id: str | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "kind": kind,
        "name": name,
        "state": state,
        "canOpen": state == "ok",
        "title": title,
        "owner": owner,
        "entity": entity if state == "ok" else None,
        "live": live if state == "ok" else None,
    }
    if share_id and state == "ok":
        out["shareId"] = share_id
    return out


def _entity(kind: str, target: str, url: str, account: str = "") -> dict[str, str]:
    out = {"kind": kinds.ENTITY_KINDS[kind], "id": target, "url": url}
    if account:
        out["accountId"] = account
    return out


def ref_url(kind: str, name: str) -> str:
    return f"/r/{kinds.WORDS[kind]}/{quote(name, safe='/')}"


class _Missing:
    """Not found, or not for this viewer: what to say if they were shown it somewhere."""

    def __init__(self, *, exists: bool, title: str = "", owner: str | None = None, deleted: bool = False) -> None:
        self.exists = exists
        self.title = title
        self.owner = owner
        self.deleted = deleted


def _not_open(v: _Viewer, kind: str, name: str, missing: _Missing, asked: tuple[str, str]) -> dict[str, Any]:
    seen = uses.seen_by(v.conn, v.name, kind, name) or (asked != (kind, name) and uses.seen_by(v.conn, v.name, *asked))
    if not seen:
        return _answer(asked[0], asked[1], "hidden")
    if missing.deleted or not missing.exists:
        return _answer(kind, name, "gone", title=missing.title, owner=missing.owner)
    return _answer(kind, name, "hidden", title=missing.title, owner=missing.owner)


# --------------------------------------------------------------------------- kinds


def _person(v: _Viewer, name: str) -> dict[str, Any] | _Missing:
    found = people.user(v.conn, name)
    if found is None:
        return _Missing(exists=False, title=name)
    if not found["active"]:
        return _answer(kinds.PERSON, name, "gone", title=found["name"])
    return _answer(
        kinds.PERSON, name, "ok", title=found["name"],
        entity=_entity(kinds.PERSON, found["username"], ref_url(kinds.PERSON, found["username"])),
    )


def _group(v: _Viewer, name: str) -> dict[str, Any] | _Missing:
    entry = registry.lookup(v.conn, kinds.GROUP, name)
    if entry is None:
        return _Missing(exists=False)
    gid = str(entry["target_id"])
    title = str(entry["title"] or "")
    if gid in v.groups():
        count = len(people.members(v.conn.conn, gid))
        return _answer(kinds.GROUP, name, "ok", title=title, entity={"kind": "group", "id": gid, "url": ref_url(kinds.GROUP, name)},
                       live={"members": count})
    return _Missing(exists=True, title=title, deleted=not people.members(v.conn.conn, gid))


def _tag_answer(v: _Viewer, name: str, row: sqlite3.Row) -> dict[str, Any]:
    tag_id = int(row["id"])
    try:
        count = int(v.conn.execute("SELECT COUNT(*) FROM user_tag_links WHERE tag_id = ?", (tag_id,)).fetchone()[0])
    except sqlite3.Error:
        count = 0
    owner = str(row["owner_username"])
    answer = _answer(kinds.TAG, name, "ok", title=str(row["name"]), owner=owner,
                     entity=_entity(kinds.TAG, str(tag_id), f"/tags?tag={tag_id}"), live={"items": count})
    return sealed.with_where(answer, sealed.title_where(v.conn, kinds.TAG, str(tag_id), row=row, owner=owner))


def _tag(v: _Viewer, name: str) -> dict[str, Any] | _Missing:
    for row in v.tags():
        # A sealed name can't be matched (nor written as a token): its registry name below answers.
        if not sealed.is_sealed(str(row["name"])) and kinds.tag_name(str(row["name"])) == name:
            return _tag_answer(v, name, row)
    if kinds.SHORT_RE.fullmatch(name):
        entry = registry.lookup(v.conn, kinds.TAG, name)
        if entry is not None:
            for row in v.tags():
                if str(row["id"]) == str(entry["target_id"]):
                    return _tag_answer(v, name, row)
    # Someone else's tag may well be called this: never "deleted", at most "can't open".
    return _Missing(exists=True, title=name)


def _progress(conn: Rows, list_id: str) -> dict[str, int]:
    from aird.plugins.collab import lists_db

    rows = conn.execute("SELECT kind, done FROM list_items WHERE list_id = ?", (list_id,)).fetchall()
    return lists_db._progress_from_items(rows)


def _list(v: _Viewer, name: str) -> dict[str, Any] | _Missing:
    row = v.conn.execute("SELECT * FROM collab_lists WHERE lower(slug) = ?", (name,)).fetchone()
    if row is None:
        return _Missing(exists=False)
    title, owner = str(row["title"] or ""), str(row["organizer"] or "")
    if not places.may_view_list(v.conn, row, v.name):
        return _Missing(exists=True, title=title, owner=owner)
    list_id = str(row["id"])
    answer = _answer(kinds.LIST, name, "ok", title=title, owner=owner,
                     entity=_entity(kinds.LIST, list_id, f"/lists?id={quote(list_id, safe='')}"), live=_progress(v.conn, list_id))
    return sealed.with_where(answer, sealed.title_where(v.conn, kinds.LIST, list_id, row=row))


def _line(v: _Viewer, name: str) -> dict[str, Any] | _Missing:
    slug, _sep, short = name.partition("/")
    entry = registry.lookup(v.conn, kinds.LINE, short)
    listed = v.conn.execute("SELECT * FROM collab_lists WHERE lower(slug) = ?", (slug,)).fetchone()
    if entry is None:
        return _Missing(exists=False)
    title = str(entry["title"] or "")
    item = places.line_row(v.conn, str(entry["target_id"]))
    if listed is None or item is None or str(item["list_id"]) != str(listed["id"]):
        return _Missing(exists=False, title=title, deleted=True)
    text = str(item["text"] or "").strip()
    if sealed.is_sealed(text):
        title = text  # the device opens it and shows its first line
    else:
        title = (text.splitlines()[0] if text else title)[:200]
    owner = str(listed["organizer"] or "")
    if not places.may_view_list(v.conn, listed, v.name):
        return _Missing(exists=True, title=title, owner=owner)
    list_id, item_id = str(listed["id"]), str(item["id"])
    answer = _answer(kinds.LINE, name, "ok", title=title, owner=owner,
                     entity=_entity(kinds.LINE, item_id, f"/lists?id={quote(list_id, safe='')}&note={quote(item_id, safe='')}"),
                     live={"done": bool(item["done"])})
    return sealed.with_where(answer, sealed.title_where(v.conn, kinds.LINE, item_id, list_id=list_id))


def _poll(v: _Viewer, name: str) -> dict[str, Any] | _Missing:
    row = v.conn.execute("SELECT * FROM polls WHERE lower(slug) = ?", (name,)).fetchone()
    if row is None:
        return _Missing(exists=False)
    title, owner = str(row["question"] or ""), str(row["organizer"] or "")
    if not places.may_view_poll(v.conn, row, v.name):
        return _Missing(exists=True, title=title, owner=owner)
    from aird.plugins.collab.status import poll_open

    poll_id = str(row["id"])
    answer = _answer(kinds.POLL, name, "ok", title=title, owner=owner,
                     entity=_entity(kinds.POLL, poll_id, f"/polls?id={quote(poll_id, safe='')}"),
                     live={"closed": not poll_open(row["closes_at"])})
    return sealed.with_where(answer, sealed.title_where(v.conn, kinds.POLL, poll_id, row=row))


def _meet(v: _Viewer, name: str) -> dict[str, Any] | _Missing:
    row = v.conn.execute("SELECT * FROM meets WHERE lower(slug) = ?", (name,)).fetchone()
    if row is None:
        return _Missing(exists=False)
    title, owner = str(row["title"] or ""), str(row["organizer"] or "")
    if not places.may_view_meet(v.conn, row, v.name):
        return _Missing(exists=True, title=title, owner=owner)
    from aird.plugins.collab import meet_db

    shown = meet_db._meet_row(row, v.name)
    answer = _answer(kinds.MEET, name, "ok", title=title, owner=owner,
                     entity=_entity(kinds.MEET, str(row["id"]), f"/meet/{quote(str(row['slug']), safe='')}"),
                     live={"live": bool(shown.get("in_call")), "state": str(shown.get("state") or "")})
    return sealed.with_where(answer, sealed.title_where(v.conn, kinds.MEET, str(row["id"]), row=row))


def _own_url(kind: str, target: str, account: str) -> str:
    acct = f"account={quote(account, safe='')}&" if account else ""
    if kind == kinds.MAIL:
        return f"/mail?{acct}email={quote(target, safe='')}"
    if kind == kinds.EVENT:
        return f"/calendar?{acct}event={quote(target, safe='')}"
    if kind == kinds.CONTACT:
        return f"/contacts?{acct}card={quote(target, safe='')}"
    return "/files/" + quote(target, safe="/")


def _reaches(conn: Rows, viewer: str, account: str) -> bool:
    if not account:
        return False
    try:
        from aird.next.mail import accounts

        return bool(accounts.can_reach(conn.conn, viewer, account))
    except Exception:  # noqa: BLE001 - no Mail package, or no table yet
        return False


def _event_live(snap: dict[str, Any] | None) -> dict[str, Any] | None:
    start = (snap or {}).get("start")
    if not isinstance(start, str) or not start:
        return None
    moved_from = (snap or {}).get("movedFrom")
    if isinstance(moved_from, str) and moved_from and moved_from != start:
        return {"start": start, "moved": True, "movedFrom": moved_from}
    return {"start": start}


def _personal(v: _Viewer, kind: str, name: str) -> dict[str, Any] | _Missing:
    from aird.next.refs import shares

    entry = registry.lookup(v.conn, kind, name)
    if entry is None:
        return _Missing(exists=False)
    owner, title = str(entry["owner"]), str(entry["title"] or "")
    target, account = str(entry["target_id"]), str(entry["account_id"] or "")
    if v.name == owner or (kind != kinds.FILE and _reaches(v.conn, v.name, account)):
        if kind == kinds.FILE and shares.owner_file(owner, target, v.conn) is None:
            return _answer(kind, name, "gone", title=title, owner=owner)
        live = _event_live(shares.latest_snapshot(v.conn, kind, name)) if kind == kinds.EVENT else None
        answer = _answer(kind, name, "ok", title=title, owner=owner, entity=_entity(kind, target, _own_url(kind, target, account), account),
                         live=live)
        return sealed.with_where(answer, sealed.title_where(v.conn, kind, target, owner=owner))
    share = shares.for_viewer(v.conn, v.name, kind, name)
    if share is None:
        return _Missing(exists=True, title=title, owner=owner)
    snap = shares.snapshot_of(share)
    if kind == kinds.FILE and shares.owner_file(owner, str(snap.get("path") or ""), v.conn) is None:
        return _answer(kind, name, "gone", title=title, owner=owner)
    answer = _answer(kind, name, "ok", title=title, owner=owner, entity=_entity(kind, target, ref_url(kind, name), account),
                     live=_event_live(snap) if kind == kinds.EVENT else None, share_id=str(share["id"]))
    return sealed.with_where(answer, sealed.title_where(v.conn, kind, target, owner=owner))


def _one(v: _Viewer, kind: str, name: str) -> dict[str, Any] | _Missing:
    if kind == kinds.PERSON:
        return _person(v, name)
    if kind == kinds.GROUP:
        return _group(v, name)
    if kind == kinds.TAG:
        return _tag(v, name)
    if kind == kinds.LIST:
        return _list(v, name)
    if kind == kinds.LINE:
        return _line(v, name)
    if kind == kinds.POLL:
        return _poll(v, name)
    if kind == kinds.MEET:
        return _meet(v, name)
    return _personal(v, kind, name)


def _blank(answer: dict[str, Any]) -> bool:
    return answer["state"] == "hidden" and not answer["title"]


def _resolve_one(v: _Viewer, kind: str, name: str) -> dict[str, Any]:
    if not kinds.valid_name(kind, name):
        return _answer(kind, name, "hidden")
    asked = (kind, name)
    first = _one(v, kind, name)
    if isinstance(first, dict) and first["state"] == "ok":
        return first
    other = FALLBACKS.get(kind)
    second: dict[str, Any] | _Missing | None = None
    if other is not None and kinds.valid_name(other, name):
        second = _one(v, other, name)
        if isinstance(second, dict) and second["state"] == "ok":
            return {**second, "via": kind}
    if isinstance(first, dict):
        return first
    said = _not_open(v, kind, name, first, asked)
    if second is None or other is None:
        return said
    fallback = second if isinstance(second, dict) else _not_open(v, other, name, second, asked)
    if fallback["kind"] != kind:
        fallback = {**fallback, "via": kind}
    # Something real answers to the fallback (a contact's name, say): what the viewer was shown is that.
    if (isinstance(second, dict) or second.exists) and not _blank(fallback):
        return fallback
    if not _blank(said):
        return said
    return said if _blank(fallback) else fallback


def resolve(conn: Any, viewer: str, tokens_: list[tuple[str, str]]) -> list[dict[str, Any]]:
    """One answer per token, in order (at most :data:`MAX_TOKENS`). See the module docstring."""
    rows = ready(conn)
    v = _Viewer(rows, str(viewer or ""))
    done: dict[tuple[str, str], dict[str, Any]] = {}
    out = []
    for kind, name in list(tokens_)[:MAX_TOKENS]:
        key = (str(kind), str(name))
        if key not in done:
            try:
                answer = _resolve_one(v, *key)
                off = v.section_off(answer["kind"]) if answer["state"] == "hidden" else None
                if off:
                    # Says only that the viewer's own section is off, nothing about the item.
                    answer = {**_answer(answer["kind"], answer["name"], "hidden"), "off": off}
                done[key] = sealed.settle(dict(answer), v.name)
            except Exception:  # noqa: BLE001 - one bad token never fails the batch
                logger.warning("refs: resolving %s failed", key[0], exc_info=True)
                done[key] = _answer(key[0], key[1], "hidden")
        out.append(dict(done[key]))
    return out


def resolve_one(conn: Any, viewer: str, kind: str, name: str) -> dict[str, Any]:
    return resolve(conn, viewer, [(kind, name)])[0]


def exists(conn: Any, kind: str, name: str) -> bool:
    """Whether anything answers to (kind, name), for anyone (the signed-out ``/r/`` page counts misses with it)."""
    rows = ready(conn)
    try:
        if kind == kinds.PERSON:
            return people.user(rows, name) is not None or registry.lookup(rows, kinds.CONTACT, name) is not None
        if kind == kinds.TAG:
            if rows.execute("SELECT 1 FROM collab_lists WHERE lower(slug) = ?", (name,)).fetchone():
                return True
            if registry.lookup(rows, kinds.TAG, name) is not None:
                return True
            return any(kinds.tag_name(str(r[0])) == name for r in rows.execute("SELECT name FROM user_tags").fetchall()
                       if not sealed.is_sealed(str(r[0])))
        if kind == kinds.LIST:
            return bool(rows.execute("SELECT 1 FROM collab_lists WHERE lower(slug) = ?", (name,)).fetchone()
                        or rows.execute("SELECT 1 FROM polls WHERE lower(slug) = ?", (name,)).fetchone())
        if kind == kinds.POLL:
            return bool(rows.execute("SELECT 1 FROM polls WHERE lower(slug) = ?", (name,)).fetchone())
        if kind == kinds.MEET:
            return bool(rows.execute("SELECT 1 FROM meets WHERE lower(slug) = ?", (name,)).fetchone())
        if kind == kinds.LINE:
            return registry.lookup(rows, kinds.LINE, name.partition("/")[2]) is not None
        return registry.lookup(rows, kind, name) is not None
    except sqlite3.Error:
        return False


def plain_text(conn: Any, viewer: str, text: str) -> str:
    """*text* with every reference as its title for *viewer* (notifications show titles, not signs).

    Never ciphertext: sealed text as a whole gives :data:`aird.next.refs.sealed.SEALED_TEXT`,
    and a reference whose title is sealed its kind's fallback words ("a list").
    """
    if sealed.has_sealed(text):
        return sealed.SEALED_TEXT
    found = tokens.scan(text or "")
    if not found:
        return text or ""
    answers = resolve(conn, viewer, [(t.kind, t.name) for t in found])
    parts: list[str] = []
    last = 0
    for token, answer in zip(found, answers):
        parts.append(text[last : token.start])
        title = str(answer["title"] or "")
        parts.append(sealed.fallback(str(answer["kind"])) if sealed.is_sealed(title) else (title or token.name))
        last = token.end
    parts.append(text[last:])
    return "".join(parts)
