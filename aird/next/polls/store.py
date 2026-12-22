"""Reading and writing polls for the new web app's engine (see :mod:`aird.next.polls.records`).

One type, ``Poll``, in account ``me``. ``set`` takes:

create
    ``{question, options: [label | {id?, label}], multi?, visibility?, people?,
    tagIds?, closesAt?, slug?}``. Options keep the order given; an option's id
    may be chosen by the page (6-64 of ``A-Za-z0-9_-``) so it can vote before
    the answer arrives.
update
    ``{myVotes: [optionId…]}`` votes (an empty list takes the vote back);
    single-choice polls take one option, and closed polls none. The organizer
    may also change ``question``, ``options`` (an option keeps its votes while
    its id stays; options left out lose theirs), ``multi`` (switching to one
    choice clears the votes of people who picked more), ``visibility``,
    ``people``, ``tagIds``, ``closesAt`` (null reopens; a past time closes it
    now) and ``slug``.
destroy
    The organizer deletes the poll with its votes, people, chat pins and tag
    links.

With the ``planner`` flag (docs/planner-api.md §9; :mod:`aird.next.polls.planner`)
create and the organizer's update also take ``kind`` (``single``, ``multi``,
``ranked``, ``time``), ``quorum`` (a number, or null) and ``showVoters``; those
three change only until the first vote (``invalidProperties`` with
``description: "voted"`` after). A time poll's options are
``{id?, label?, startsAt, endsAt}`` (the label may be empty). A vote on a
ranked poll is ``{ranking: [optionId…]}`` (``myVotes`` there is taken as a
ranking in its order; ``[]`` takes the vote back). When the voters reach the
quorum the poll closes and is decided.

Refusals are JMAP SetErrors: ``notFound`` (missing, or not shown to the
reader), ``forbidden`` (not the organizer; ``description: "closed"`` for a
vote on a closed poll) and ``invalidProperties`` with ``properties``.

End-to-end polls (``e2ee`` flag; :mod:`aird.next.polls.e2ee`): create with
``id`` (claimed from ``POST /api/next/polls/e2ee/claim``, epoch 1 made), a
sealed ``question`` and options ``{id, label: sealed}`` (the page makes the
ids: each label is sealed as field ``option:<id>``). Such a poll is private;
plain text is refused (``plain_rejected``), and ``mentions`` (usernames) and
``refs`` (reference tokens) come as lists from the device instead of being
read from the question. Its short name is random; search skips it.
"""

from __future__ import annotations

import re
import secrets
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from aird.next.lists import states
from aird.next.polls import e2ee, records
from aird.next.polls import refs as poll_refs
from aird.next.polls.records import ME, TYPE_POLL

ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
QUESTION_MAX = 500
LABEL_MAX = 200
MIN_OPTIONS = 2
MAX_OPTIONS = 50
MAX_SET = 100
EDIT_FIELDS = frozenset({"question", "options", "multi", "visibility", "people", "tagIds", "closesAt", "slug", "groups", "except"})
POLL_FIELDS = EDIT_FIELDS | {"myVotes"}
#: With the e2ee flag: the claimed id of a new end-to-end poll; mentions and references the device read from the question.
E2EE_CREATE = frozenset({"id"})
E2EE_FIELDS = frozenset({"mentions", "refs", "push"})
#: With the planner flag: the organizer's (until the first vote), and a ranked vote.
PLANNER_EDIT = frozenset({"kind", "quorum", "showVoters"})
PLANNER_VOTE = frozenset({"ranking"})


class StoreError(Exception):
    """An answer for the whole call: (HTTP status, ApiError code, detail)."""

    def __init__(self, status: int, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.status = status
        self.code = code
        self.detail = detail


@dataclass
class Ctx:
    #: The polls database (aird.plugins.collab.schema.collab_conn).
    conn: sqlite3.Connection
    #: Aird's main database (users, tags); None in some tests.
    main: sqlite3.Connection | None
    username: str
    #: Polls changed by this call (for live updates).
    touched: set[str] = field(default_factory=set)
    #: People who could see a changed poll before the change (told even if they no longer can).
    also_tell: set[str] = field(default_factory=set)
    #: Polls deleted by this call (already announced to old pages).
    deleted: set[str] = field(default_factory=set)
    #: Polls whose chips show something new (question, closed, deleted): their people's chips look again.
    refs_changed: set[str] = field(default_factory=set)
    #: Polls whose people may have changed (their key spaces look again after the call).
    members_touched: set[str] = field(default_factory=set)


# --------------------------------------------------------------------------- reading


def _check(type_: str, account: str) -> None:
    if type_ not in records.TYPES:
        raise StoreError(400, "bad_request", "unknown_type")
    if account != ME:
        raise StoreError(404, "not_found", "unknown_account")


def scope(ctx: Ctx) -> str:
    return f"polls:{ctx.username.casefold()}"


def _current(ctx: Ctx) -> tuple[list[dict[str, Any]], str]:
    found = records.polls(ctx.conn, ctx.main, ctx.username)
    return found, states.remember(ctx.conn, scope(ctx), states.snapshot_of(found))


def _pick(found: list[dict[str, Any]], properties: Any) -> list[dict[str, Any]]:
    if not isinstance(properties, list) or not properties:
        return found
    wanted = {str(name) for name in properties} | {"id"}
    return [{key: value for key, value in record.items() if key in wanted} for record in found]


def get(ctx: Ctx, type_: str, account: str, ids: Any, properties: Any = None) -> dict[str, Any]:
    _check(type_, account)
    found, state = _current(ctx)
    if ids is None:
        return {"list": _pick(found, properties), "notFound": [], "state": state}
    if not isinstance(ids, list):
        raise StoreError(400, "bad_request", "ids")
    by_id = {record["id"]: record for record in found}
    wanted = [str(poll_id) for poll_id in ids][:2000]
    return {
        "list": _pick([by_id[poll_id] for poll_id in wanted if poll_id in by_id], properties),
        "notFound": [poll_id for poll_id in wanted if poll_id not in by_id],
        "state": state,
    }


def query(ctx: Ctx, type_: str, account: str, *, position: int, limit: int, with_records: bool, properties: Any = None) -> dict[str, Any]:
    _check(type_, account)
    found, state = _current(ctx)
    position = max(0, int(position or 0))
    limit = max(1, min(2000, int(limit or 500)))
    page = found[position : position + limit]
    reply: dict[str, Any] = {
        "ids": [record["id"] for record in page],
        "position": position,
        "total": len(found),
        "queryState": state,
        "canCalculateChanges": True,
    }
    if with_records:
        reply["records"] = {"list": _pick(page, properties), "notFound": [], "state": state}
    return reply


def changes(ctx: Ctx, type_: str, account: str, since: str) -> dict[str, Any]:
    _check(type_, account)
    found, state = _current(ctx)
    if since == state:
        return {"oldState": since, "newState": state, "hasMoreChanges": False, "created": [], "updated": [], "destroyed": []}
    old = states.recall(ctx.conn, scope(ctx), str(since or ""))
    if old is None:
        return {"cannotCalculateChanges": True, "newState": state}
    diff = states.changes_between(old, states.snapshot_of(found))
    return {
        "oldState": since,
        "newState": state,
        "hasMoreChanges": False,
        "created": diff.created,
        "updated": diff.updated,
        "destroyed": diff.destroyed,
    }


def query_changes(ctx: Ctx, type_: str, account: str, since: str) -> dict[str, Any]:
    _check(type_, account)
    found, state = _current(ctx)
    if since == state:
        return {"oldQueryState": since, "newQueryState": state, "total": len(found), "removed": [], "added": []}
    old = states.recall(ctx.conn, scope(ctx), str(since or ""))
    if old is None:
        return {"cannotCalculateChanges": True, "newQueryState": state}
    diff = states.order_changes(old.order, [record["id"] for record in found])
    return {
        "oldQueryState": since,
        "newQueryState": state,
        "total": len(found),
        "removed": diff.removed,
        "added": [{"id": poll_id, "index": index} for poll_id, index in diff.added],
    }


def search(ctx: Ctx, text: str, limit: int = 20) -> list[dict[str, Any]]:
    """Polls whose question, short name or an option contains *text* (ignoring case)."""
    needle = " ".join(str(text or "").split()).casefold()
    if len(needle) < 2:
        return []
    hits: list[dict[str, Any]] = []
    for record in records.polls(ctx.conn, ctx.main, ctx.username):
        if record.get("e2e"):
            # Sealed: the device searches it.
            continue
        haystack = [record["question"], record["slug"], *(option["label"] for option in record["options"])]
        if any(needle in str(value).casefold() for value in haystack):
            hits.append(
                {
                    "id": record["id"],
                    "question": record["question"][:200],
                    "slug": record["slug"],
                    "organizer": record["organizer"],
                    "closesAt": record["closesAt"],
                    "updatedAt": record["updatedAt"],
                }
            )
            if len(hits) >= max(1, min(50, int(limit))):
                break
    return hits


# --------------------------------------------------------------------------- writing


@dataclass
class SetResult:
    created: dict[str, dict[str, Any]] = field(default_factory=dict)
    updated: dict[str, dict[str, Any] | None] = field(default_factory=dict)
    destroyed: list[str] = field(default_factory=list)
    not_created: dict[str, dict[str, Any]] = field(default_factory=dict)
    not_updated: dict[str, dict[str, Any]] = field(default_factory=dict)
    not_destroyed: dict[str, dict[str, Any]] = field(default_factory=dict)


class _Refused(Exception):
    def __init__(self, kind: str, description: str = "", properties: list[str] | None = None) -> None:
        super().__init__(description or kind)
        self.error: dict[str, Any] = {"type": kind}
        if description:
            self.error["description"] = description
        if properties:
            self.error["properties"] = properties


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _new_id() -> str:
    return secrets.token_urlsafe(12)


def _question(value: Any, sealed: bool = False) -> str | None:
    if sealed:
        return value if e2ee.sealed_ok(value) else None
    text = " ".join(str(value).split()) if isinstance(value, str) else ""
    return text if 0 < len(text) <= QUESTION_MAX else None


@dataclass(frozen=True)
class _Option:
    id: str
    label: str
    #: A time poll's slot (ISO 8601 UTC); None on other kinds.
    starts_at: str | None = None
    ends_at: str | None = None


def _options(value: Any, sealed: bool = False, *, time: bool = False) -> list[_Option] | None:
    """The options asked for, each with an id (a new one when none was given); None when they don't make a poll.

    *sealed*: an end-to-end poll's options, each ``{id, label: sealed}`` (the id is in the sealed field's name).
    *time*: a time poll's slots, each ``{id?, label?, startsAt, endsAt}`` (a label may be empty).
    """
    if time:
        return _slot_options(value, sealed)
    if sealed:
        return _sealed_options(value)
    if not isinstance(value, list) or not MIN_OPTIONS <= len(value) <= MAX_OPTIONS:
        return None
    out: list[_Option] = []
    labels: set[str] = set()
    ids: set[str] = set()
    for raw in value:
        if isinstance(raw, str):
            raw = {"label": raw}
        if not isinstance(raw, Mapping):
            return None
        label = " ".join(str(raw.get("label") or "").split())
        option_id = str(raw.get("id") or "") or _new_id()
        if not label or len(label) > LABEL_MAX or label.casefold() in labels:
            return None
        if not ID_RE.match(option_id) or option_id in ids:
            return None
        labels.add(label.casefold())
        ids.add(option_id)
        out.append(_Option(option_id, label))
    return out


def _sealed_options(value: Any) -> list[_Option] | None:
    if not isinstance(value, list) or not MIN_OPTIONS <= len(value) <= MAX_OPTIONS:
        return None
    out: list[_Option] = []
    ids: set[str] = set()
    for raw in value:
        if not isinstance(raw, Mapping):
            return None
        option_id, label = str(raw.get("id") or ""), raw.get("label")
        if not ID_RE.match(option_id) or option_id in ids or not e2ee.sealed_ok(label):
            return None
        ids.add(option_id)
        out.append(_Option(option_id, str(label)))
    return out


def _slot_options(value: Any, sealed: bool) -> list[_Option] | None:
    """A time poll's slots: plain times, labels optional (sealed or empty on an end-to-end poll)."""
    if not isinstance(value, list) or not MIN_OPTIONS <= len(value) <= MAX_OPTIONS:
        return None
    out: list[_Option] = []
    ids: set[str] = set()
    slots: set[tuple[str, str]] = set()
    labels: set[str] = set()
    for raw in value:
        if not isinstance(raw, Mapping):
            return None
        starts, ends = records.iso(raw.get("startsAt")), records.iso(raw.get("endsAt"))
        if not (isinstance(raw.get("startsAt"), str) and isinstance(raw.get("endsAt"), str)) or starts is None or ends is None or ends <= starts:
            return None
        option_id = str(raw.get("id") or "") or (_new_id() if not sealed else "")
        if not ID_RE.match(option_id) or option_id in ids or (starts, ends) in slots:
            return None
        raw_label = raw.get("label")
        if sealed:
            if raw_label not in (None, "") and not e2ee.sealed_ok(raw_label):
                return None
            label = str(raw_label or "")
        else:
            label = " ".join(str(raw_label or "").split()) if raw_label is None or isinstance(raw_label, str) else None
            if label is None or len(label) > LABEL_MAX or (label and label.casefold() in labels):
                return None
            if label:
                labels.add(label.casefold())
        ids.add(option_id)
        slots.add((starts, ends))
        out.append(_Option(option_id, label, starts, ends))
    return out


def _closes_at(value: Any) -> tuple[bool, str | None]:
    """(valid, stored text) for a deadline: null, or an ISO 8601 time."""
    if value is None:
        return True, None
    if not isinstance(value, str):
        return False, None
    stamp = records.iso(value)
    return (stamp is not None), stamp


def _usernames(ctx: Ctx, value: Any) -> list[str] | None:
    """Real, active accounts named in *value*, as stored (ignoring case); None when *value* is bad."""
    if not isinstance(value, list):
        return None
    names: list[str] = []
    seen: set[str] = set()
    for raw in value[:200]:
        name = str(raw or "").strip()
        if not name or name.casefold() in seen:
            continue
        row = None
        if ctx.main is not None:
            try:
                row = ctx.main.execute("SELECT username, active FROM users WHERE username = ? COLLATE NOCASE", (name,)).fetchone()
            except sqlite3.Error:
                row = None
            if row is None or not row[1]:
                return None
        stored = str(row[0]) if row is not None else name
        seen.add(stored.casefold())
        names.append(stored)
    return names


def _tag_ids(value: Any) -> list[int] | None:
    if not isinstance(value, list):
        return None
    out: list[int] = []
    for raw in value:
        if isinstance(raw, bool):
            return None
        try:
            number = int(raw)
        except (TypeError, ValueError):
            return None
        if number > 0 and number not in out:
            out.append(number)
    return out


@dataclass
class _Edit:
    """A checked set of changes to a poll (create or update)."""

    question: str | None = None
    options: list[_Option] | None = None
    multi: bool | None = None
    visibility: str | None = None
    people: list[str] | None = None
    tag_ids: list[int] | None = None
    closes: tuple[bool, str | None] = (False, None)
    slug: str | None = None
    votes: list[str] | None = None
    #: Group ids on the poll's people, and names excepted from them (None: unchanged).
    groups: list[str] | None = None
    excepted: list[str] | None = None
    #: End-to-end only: the claimed id, and the mentions and references the device sent (None: none sent).
    claimed: str = ""
    mentions: list[str] | None = None
    refs: list[Any] | None = None
    #: The device's sealed push for the people it mentions (format §8).
    push: Any = None
    #: Planner (None: not sent): the kind, (sent, quorum), named voters, a ranked vote.
    kind: str | None = None
    quorum: tuple[bool, int | None] = (False, None)
    show_voters: bool | None = None
    ranking: list[str] | None = None


def _plain_code(props: Mapping[str, Any], *, time: bool = False) -> list[str]:
    """Fields of an end-to-end poll that came plain (they are refused as ``plain_rejected``).

    *time*: a time poll, whose slots may have no label at all (their times are plain).
    """
    plain: list[str] = []
    if "question" in props and not e2ee.sealed_ok(props.get("question")):
        plain.append("question")
    options = props.get("options")
    if "options" in props and isinstance(options, list):

        def sealed_label(raw: Any) -> bool:
            if not isinstance(raw, Mapping):
                return False
            return e2ee.sealed_ok(raw.get("label")) or (time and raw.get("label") in (None, ""))

        if any(not sealed_label(raw) for raw in options):
            plain.append("options")
    return plain


def _planner_kind(props: Mapping[str, Any], current: str | None) -> str | None:
    """The kind *props* makes the poll (a new poll: *current* None), for reading its options."""
    from aird.next.polls import planner

    if not planner.on():
        return None
    kind = props.get("kind")
    if isinstance(kind, str) and kind in planner.KINDS:
        return kind
    if isinstance(props.get("multi"), bool):
        if props["multi"]:
            return "multi"
        return "single" if current in (None, "single", "multi") else current
    return current or "single"


def _checked(ctx: Ctx, props: Mapping[str, Any], *, creating: bool, sealed: bool = False, kind: str | None = None) -> _Edit:
    """The edit asked for. *sealed*: the poll is (or is made) end-to-end: sealed question and labels only.

    *kind*: the poll's kind now (an update with the planner flag on).
    """
    from aird.next.polls import planner

    planned = planner.on()
    allowed = (EDIT_FIELDS if creating else POLL_FIELDS) | (E2EE_FIELDS | (E2EE_CREATE if creating else frozenset()) if e2ee.on() else frozenset())
    if planned:
        allowed |= PLANNER_EDIT | (frozenset() if creating else PLANNER_VOTE)
    bad = sorted(str(name) for name in props if name not in allowed)
    edit = _Edit()
    final_kind = _planner_kind(props, None if creating else kind)
    if sealed:
        plain = _plain_code(props, time=final_kind == "time")
        if plain:
            raise _Refused("invalidProperties", "plain_rejected", plain)
        if props.get("visibility") == "public":
            raise _Refused("invalidProperties", "e2e", ["visibility"])
    if "question" in props or creating:
        edit.question = _question(props.get("question"), sealed)
        if edit.question is None:
            bad.append("question")
    if "options" in props or creating:
        edit.options = _options(props.get("options"), sealed, time=final_kind == "time")
        if edit.options is None:
            bad.append("options")
    if planned:
        if "kind" in props:
            if isinstance(props["kind"], str) and props["kind"] in planner.KINDS:
                edit.kind = props["kind"]
            else:
                bad.append("kind")
        if "quorum" in props:
            value = props["quorum"]
            if value is None or (isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= planner.QUORUM_MAX):
                edit.quorum = (True, value)
            else:
                bad.append("quorum")
        if "showVoters" in props:
            if isinstance(props["showVoters"], bool):
                edit.show_voters = props["showVoters"]
            else:
                bad.append("showVoters")
        if "ranking" in props:
            value = props["ranking"]
            if isinstance(value, list) and value and all(isinstance(v, str) for v in value) and len(set(value)) == len(value) and len(value) <= MAX_OPTIONS:
                edit.ranking = list(value)
            else:
                bad.append("ranking")
    if creating and "id" in props:
        edit.claimed = str(props["id"] or "")
        if not ID_RE.match(edit.claimed):
            bad.append("id")
    if "mentions" in props:
        edit.mentions = e2ee.shared.clean_names(props["mentions"])
        if edit.mentions is None:
            bad.append("mentions")
    if "push" in props:
        edit.push = props["push"]
    if "refs" in props:
        if isinstance(props["refs"], list) and len(props["refs"]) <= 200:
            edit.refs = list(props["refs"])
        else:
            bad.append("refs")
    if "multi" in props:
        if isinstance(props["multi"], bool):
            edit.multi = props["multi"]
        else:
            bad.append("multi")
    if "visibility" in props:
        if props["visibility"] in ("public", "private"):
            edit.visibility = str(props["visibility"])
        else:
            bad.append("visibility")
    if "people" in props:
        edit.people = _usernames(ctx, props["people"])
        if edit.people is None:
            bad.append("people")
    if "tagIds" in props:
        edit.tag_ids = _tag_ids(props["tagIds"])
        if edit.tag_ids is None:
            bad.append("tagIds")
    if "closesAt" in props:
        valid, stamp = _closes_at(props["closesAt"])
        if valid:
            edit.closes = (True, stamp)
        else:
            bad.append("closesAt")
    if "slug" in props:
        if isinstance(props["slug"], str) and len(props["slug"]) <= 80:
            edit.slug = props["slug"]
        else:
            bad.append("slug")
    for name in ("groups", "except"):
        if name in props:
            value = props[name]
            if isinstance(value, list) and all(isinstance(entry, str) for entry in value) and len(value) <= 200:
                if name == "groups":
                    edit.groups = list(dict.fromkeys(value))
                else:
                    edit.excepted = list(dict.fromkeys(value))
            else:
                bad.append(name)
    if "myVotes" in props:
        votes = props["myVotes"]
        if isinstance(votes, list) and all(isinstance(v, str) for v in votes) and len(votes) <= MAX_OPTIONS:
            edit.votes = list(dict.fromkeys(votes))
        else:
            bad.append("myVotes")
    if bad:
        raise _Refused("invalidProperties", "", sorted(set(bad)))
    return edit


def _taken_option_ids(conn: sqlite3.Connection, poll_id: str, options: list[_Option]) -> list[str]:
    """Ids among *options* that belong to another poll's option."""
    ids = [option.id for option in options]
    marks = ",".join("?" * len(ids))
    rows = conn.execute(f"SELECT id FROM poll_options WHERE id IN ({marks}) AND poll_id != ?", (*ids, poll_id)).fetchall()
    return [str(row[0]) for row in rows]


def _write_options(conn: sqlite3.Connection, poll_id: str, options: list[_Option]) -> None:
    """Make the poll's options exactly *options*: kept ids keep their votes, dropped ones lose them."""
    from aird.next.polls import planner

    keep = [option.id for option in options]
    marks = ",".join("?" * len(keep))
    conn.execute(f"DELETE FROM poll_votes WHERE poll_id = ? AND option_id NOT IN ({marks})", (poll_id, *keep))
    conn.execute(f"DELETE FROM poll_options WHERE poll_id = ? AND id NOT IN ({marks})", (poll_id, *keep))
    for index, option in enumerate(options):
        if planner.on():
            # A time poll's slots (other kinds: none).
            conn.execute(
                "INSERT INTO poll_options (id, poll_id, label, sort_order, starts_at, ends_at) VALUES (?,?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET label = excluded.label, sort_order = excluded.sort_order, "
                "starts_at = excluded.starts_at, ends_at = excluded.ends_at",
                (option.id, poll_id, option.label, index, option.starts_at, option.ends_at),
            )
            continue
        conn.execute(
            "INSERT INTO poll_options (id, poll_id, label, sort_order) VALUES (?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET label = excluded.label, sort_order = excluded.sort_order",
            (option.id, poll_id, option.label, index),
        )


def _write_people(conn: sqlite3.Connection, poll_id: str, organizer: str, private: bool, people: list[str] | None) -> set[str]:
    """Store who is on a private poll (the organizer too); returns the people it no longer has."""
    before = records.participants(conn, poll_id)
    if not private:
        conn.execute("DELETE FROM poll_participants WHERE poll_id = ?", (poll_id,))
        return set()
    names = {organizer, *(people if people is not None else before)}
    # People a chat gave access to stay: they come and go with that chat, not with this edit.
    from aird.plugins.collab import chat_access

    names |= chat_access.kept_people(conn, "poll", poll_id)
    conn.execute("DELETE FROM poll_participants WHERE poll_id = ?", (poll_id,))
    for name in sorted(names):
        conn.execute("INSERT OR IGNORE INTO poll_participants (poll_id, username) VALUES (?,?)", (poll_id, name))
    return before - names


def _write_tags(ctx: Ctx, poll_id: str, tag_ids: list[int] | None) -> None:
    if ctx.main is None or tag_ids is None:
        return
    from aird.db import user_tags as user_tags_db
    from aird.db.user_tag_collab import replace_artifact_tag_links

    replace_artifact_tag_links(ctx.main, owner_username=ctx.username, kind=user_tags_db.KIND_POLL, resource_key=poll_id, tag_ids=tag_ids)


def _write_groups(ctx: Ctx, poll_id: str, edit: _Edit, *, strict: bool) -> None:
    """Groups on the poll's people (only the organizer edits a poll). *strict*: a group they may not add is refused."""
    if edit.groups is None and edit.excepted is None:
        return
    from aird.next.tags import groups as tag_groups

    conn = ctx.conn
    current = [g["id"] for g in tag_groups.people_groups(conn, "poll", poll_id, ctx.username)]
    wanted = edit.groups if edit.groups is not None else current
    for group_id in set(current) | set(wanted):
        ctx.also_tell |= tag_groups.members(conn, group_id, via=ctx.username)
    try:
        from aird.next.lists.refs import set_groups

        excepted = edit.excepted
        if excepted is None and edit.groups == []:
            # Taking off every group forgets the exceptions there; keep them.
            excepted = tag_groups.people_except(conn, "poll", poll_id)
        set_groups(conn, "poll", poll_id, ctx.username, wanted, excepted)
        conn.commit()
    except tag_groups.GroupError as refused:
        conn.rollback()
        if strict:
            field_name = "except" if refused.field == "except" else "groups"
            raise _Refused("invalidProperties", refused.group_id or field_name, [field_name]) from refused


def _tell(conn: sqlite3.Connection, poll_id: str, actor: str, preview: str, recipients: set[str]) -> None:
    """A chat notification (and web push) through the collab notifier, as the old Polls page sends.

    An end-to-end poll's question is sealed, so its notifications say "A poll" instead.
    """
    if not recipients:
        return
    if e2ee.is_e2e(conn, poll_id):
        e2ee.tell(conn, poll_id, actor, preview, recipients)
        return
    from aird.plugins.collab.live import notify_event

    notify_event(conn, kind="poll", artifact_id=poll_id, actor=actor, preview=preview, recipients=recipients)


def _claim_ok(ctx: Ctx, poll_id: str) -> None:
    """A new end-to-end poll's id: claimed by the writer, not used yet, its space end-to-end."""
    conn = ctx.conn
    if e2ee.shared.claimed_by(conn, e2ee.KIND, poll_id) != ctx.username or records.poll_row(conn, poll_id) is not None:
        raise _Refused("invalidProperties", "claim", ["id"])
    if not e2ee.is_e2e(conn, poll_id):
        raise _Refused("invalidProperties", "not_e2e", ["id"])


def _sealed_saved(ctx: Ctx, poll_id: str, edit: _Edit) -> None:
    """References and @mentions of an end-to-end poll, as the device listed them (the question is sealed).

    Kept under the same place kind as a plain poll's (``polls.poll``); the place
    title is the sealed question, whole, which "Linked from" opens as
    ``poll:<id>`` / ``question``.
    """
    from aird.next.polls import refs as places_refs

    if edit.refs is not None:
        row = ctx.conn.execute("SELECT question FROM polls WHERE id = ?", (poll_id,)).fetchone()
        question = str(row[0] or "") if row is not None else ""
        e2ee.shared.refs_saved(ctx.conn, place_kind=places_refs.POLL, place_id=poll_id, place_title=question, author=ctx.username, tokens=edit.refs)
    if edit.mentions is not None:
        e2ee.shared.mentions_saved(
            ctx.conn,
            author=ctx.username,
            place_kind=places_refs.POLL,
            place_id=poll_id,
            url=places_refs.poll_url(poll_id),
            names=edit.mentions,
            may_view=lambda name: records.may_view(ctx.conn, records.poll_row(ctx.conn, poll_id), name),
            kind_title="a poll",
            sealed=edit.push,
            space=e2ee.space(poll_id),
        )


def _create(ctx: Ctx, props: Mapping[str, Any]) -> str:
    sealed = bool(props.get("id")) and e2ee.on()
    edit = _checked(ctx, props, creating=True, sealed=sealed)
    assert edit.question is not None and edit.options is not None
    conn = ctx.conn
    if sealed:
        _claim_ok(ctx, edit.claimed)
        edit.visibility = "private"
    poll_id = edit.claimed if sealed else _new_id()
    if _taken_option_ids(conn, poll_id, edit.options):
        raise _Refused("invalidProperties", "option ids in use", ["options"])
    if edit.closes[0] and edit.closes[1] is not None and records.iso(_now()) >= edit.closes[1]:
        raise _Refused("invalidProperties", "already closed", ["closesAt"])
    private = edit.visibility == "private"
    now = _now()
    from aird.next.polls import planner

    kind = _planner_kind(props, None) if planner.on() else None
    multi = (kind in planner.MANY) if kind is not None else bool(edit.multi)
    with conn:
        conn.execute(
            "INSERT INTO polls (id, organizer, question, visibility, allow_multi, closes_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
            (poll_id, ctx.username, edit.question, "private" if private else "public", 1 if multi else 0, edit.closes[1], now, now),
        )
        if kind is not None:
            conn.execute(
                "UPDATE polls SET kind = ?, quorum = ?, show_voters = ? WHERE id = ?",
                (kind, edit.quorum[1], 1 if edit.show_voters else 0, poll_id),
            )
        _write_options(conn, poll_id, edit.options)
        _write_people(conn, poll_id, ctx.username, private, edit.people or [])
        from aird.plugins.collab.slugs import assign_slug

        assign_slug(conn, "polls", poll_id, edit.question, edit.slug)
    _write_tags(ctx, poll_id, edit.tag_ids)
    # A group the organizer may not add is left off; the poll is made all the same.
    _write_groups(ctx, poll_id, edit, strict=False)
    ctx.touched.add(poll_id)
    ctx.members_touched.add(poll_id)
    if sealed:
        e2ee.shared.drop_claim(conn, e2ee.KIND, poll_id)
        conn.commit()
    if private:
        _tell(conn, poll_id, ctx.username, "Shared with you", {name for name in edit.people or [] if name != ctx.username})
    if kind is not None and edit.closes[1] is not None:
        planner.schedule_closing(conn, poll_id)
    if sealed:
        _sealed_saved(ctx, poll_id, edit)
        return poll_id
    # References, @mentions and #tags in the question.
    poll_refs.question_saved(ctx, poll_id)
    return poll_id


def _planner_edit(ctx: Ctx, row: sqlite3.Row, edit: _Edit, props: Mapping[str, Any]) -> tuple[str, bool] | None:
    """The poll's kind after the edit and whether the Planner's columns change; None with the flag off.

    Kind, quorum and named voters change only before the first vote (single and
    multiple choice switch as before); a poll becoming a time poll needs its slots.
    """
    from aird.next.polls import planner

    if not planner.on():
        return None
    poll_id = str(row["id"])
    current = planner.kind_of(row)
    kind = _planner_kind(props, current) or current
    voted = ctx.conn.execute("SELECT 1 FROM poll_votes WHERE poll_id = ? LIMIT 1", (poll_id,)).fetchone() is not None
    late: list[str] = []
    if kind != current and voted and not {kind, current} <= {"single", "multi"}:
        late.append("kind" if "kind" in props else "multi")
    if edit.quorum[0] and edit.quorum[1] != planner.quorum_of(row) and voted:
        late.append("quorum")
    if edit.show_voters is not None and edit.show_voters != planner.show_voters(row) and voted:
        late.append("showVoters")
    if late:
        raise _Refused("invalidProperties", "voted", sorted(late))
    if kind == "time" and current != "time" and edit.options is None:
        raise _Refused("invalidProperties", "slots", ["options"])
    changed = kind != current or edit.quorum[0] or edit.show_voters is not None or str(planner._col(row, "kind") or "") != kind
    return kind, bool(changed)


def _edit(ctx: Ctx, row: sqlite3.Row, edit: _Edit, props: Mapping[str, Any] | None = None) -> None:
    conn = ctx.conn
    poll_id = str(row["id"])
    if edit.options is not None and _taken_option_ids(conn, poll_id, edit.options):
        raise _Refused("invalidProperties", "option ids in use", ["options"])
    planned = _planner_edit(ctx, row, edit, props or {})
    _write_groups(ctx, poll_id, edit, strict=True)
    private = records.is_private(row) if edit.visibility is None else edit.visibility == "private"
    multi = bool(row["allow_multi"]) if edit.multi is None else edit.multi
    if planned is not None:
        from aird.next.polls import planner

        multi = planned[0] in planner.MANY
    before_people = records.participants(conn, poll_id) if private else set()
    with conn:
        conn.execute(
            "UPDATE polls SET question = ?, visibility = ?, allow_multi = ?, closes_at = ?, updated_at = ? WHERE id = ?",
            (
                edit.question or str(row["question"] or ""),
                "private" if private else "public",
                1 if multi else 0,
                edit.closes[1] if edit.closes[0] else row["closes_at"],
                _now(),
                poll_id,
            ),
        )
        if planned is not None and planned[1]:
            from aird.next.polls import planner

            conn.execute(
                "UPDATE polls SET kind = ?, quorum = ?, show_voters = ? WHERE id = ?",
                (
                    planned[0],
                    edit.quorum[1] if edit.quorum[0] else planner.quorum_of(row),
                    1 if (planner.show_voters(row) if edit.show_voters is None else edit.show_voters) else 0,
                    poll_id,
                ),
            )
        if edit.options is not None:
            _write_options(conn, poll_id, edit.options)
        if bool(row["allow_multi"]) and not multi:
            # One choice now: whoever picked more chooses again.
            conn.execute(
                "DELETE FROM poll_votes WHERE poll_id = ? AND username IN ("
                "SELECT username FROM poll_votes WHERE poll_id = ? GROUP BY username HAVING COUNT(*) > 1)",
                (poll_id, poll_id),
            )
        if edit.visibility is not None or edit.people is not None:
            _write_people(conn, poll_id, ctx.username, private, edit.people)
        if edit.slug is not None:
            from aird.plugins.collab.slugs import assign_slug

            assign_slug(conn, "polls", poll_id, edit.question or str(row["question"] or ""), edit.slug)
    _write_tags(ctx, poll_id, edit.tag_ids)
    if private and edit.people is not None:
        added = set(edit.people) - before_people - {ctx.username}
        _tell(conn, poll_id, ctx.username, "Shared with you", added)
    before_question = str(row["question"] or "")
    if edit.visibility is not None or edit.people is not None or edit.groups is not None or edit.excepted is not None or edit.tag_ids is not None:
        ctx.members_touched.add(poll_id)
    if e2ee.is_e2e(conn, poll_id):
        _sealed_saved(ctx, poll_id, edit)
        if edit.question is not None and edit.question != before_question:
            ctx.refs_changed.add(poll_id)
    elif edit.question is not None and edit.question != before_question:
        # Only mentions added in the edit notify; one removed within a minute is taken back.
        poll_refs.question_saved(ctx, poll_id, before=before_question)
        ctx.refs_changed.add(poll_id)
    if edit.closes[0] and edit.closes[1] != records.iso(row["closes_at"]):
        ctx.refs_changed.add(poll_id)
        if planned is not None:
            _deadline_moved(ctx, poll_id)


def _deadline_moved(ctx: Ctx, poll_id: str) -> None:
    """The organizer moved the deadline: a reopened poll has no decision, a past one is decided now; timers follow."""
    from aird.next.polls import planner

    row = records.poll_row(ctx.conn, poll_id)
    if row is None:
        return
    if records.is_open(row):
        planner.undecide(ctx.conn, poll_id)
        planner.schedule_closing(ctx.conn, poll_id)
        return
    planner.schedule_closing(ctx.conn, poll_id)
    planner.decide(ctx.conn, poll_id, actor=ctx.username)


def _vote(ctx: Ctx, row: sqlite3.Row, picks: list[str], ranking: list[str] | None = None) -> None:
    """Store the reader's vote: option ids (single, multiple, time) or, on a ranked poll, their order."""
    from aird.next.polls import planner

    conn = ctx.conn
    poll_id = str(row["id"])
    kind = planner.kind_of(row) if planner.on() else ("multi" if row["allow_multi"] else "single")
    field_name = "ranking" if ranking is not None else "myVotes"
    if ranking is not None and kind != "ranked":
        raise _Refused("invalidProperties", "", ["ranking"])
    if ranking is not None:
        picks = ranking
    if not records.is_open(row):
        raise _Refused("forbidden", "closed")
    valid = {str(r[0]) for r in conn.execute("SELECT id FROM poll_options WHERE poll_id = ?", (poll_id,)).fetchall()}
    many = kind == "ranked" or kind in planner.MANY or bool(row["allow_multi"])
    if any(pick not in valid for pick in picks) or (len(picks) > 1 and not many):
        raise _Refused("invalidProperties", "", [field_name])
    ranked = kind == "ranked"
    if ranked:
        before_rows = planner.ballots(
            [(o, v, r) for o, v, r in planner.vote_rows(conn, poll_id) if v == ctx.username], planner.option_ids(conn, poll_id)
        ).get(ctx.username, [])
        unchanged = before_rows == picks
    else:
        before = {str(r[0]) for r in conn.execute("SELECT option_id FROM poll_votes WHERE poll_id = ? AND username = ?", (poll_id, ctx.username)).fetchall()}
        unchanged = before == set(picks)
    if unchanged:
        return
    now = _now()
    with conn:
        conn.execute("DELETE FROM poll_votes WHERE poll_id = ? AND username = ?", (poll_id, ctx.username))
        for index, pick in enumerate(picks):
            if ranked:
                conn.execute(
                    "INSERT OR IGNORE INTO poll_votes (poll_id, option_id, username, created_at, rank) VALUES (?,?,?,?,?)",
                    (poll_id, pick, ctx.username, now, index + 1),
                )
                continue
            conn.execute(
                "INSERT OR IGNORE INTO poll_votes (poll_id, option_id, username, created_at) VALUES (?,?,?,?)",
                (poll_id, pick, ctx.username, now),
            )
        conn.execute("UPDATE polls SET updated_at = ? WHERE id = ?", (now, poll_id))
    organizer = str(row["organizer"] or "")
    if picks and organizer != ctx.username:
        _tell(conn, poll_id, ctx.username, "Voted", {organizer})
    if picks and planner.after_vote(conn, poll_id, actor=ctx.username):
        # The quorum is reached: closed now and decided; chips show it closed.
        ctx.refs_changed.add(poll_id)


def _update(ctx: Ctx, poll_id: str, props: Mapping[str, Any]) -> None:
    row = records.poll_row(ctx.conn, poll_id)
    if not records.may_view(ctx.conn, row, ctx.username):
        raise _Refused("notFound")
    assert row is not None
    from aird.next.polls import planner

    edit = _checked(ctx, props, creating=False, sealed=e2ee.is_e2e(ctx.conn, poll_id), kind=planner.kind_of(row))
    if set(props) & (EDIT_FIELDS | E2EE_FIELDS | PLANNER_EDIT):
        if str(row["organizer"] or "") != ctx.username:
            raise _Refused("forbidden", "Only the organizer changes a poll.")
        from aird.next.polls import live

        ctx.also_tell |= live.audience(ctx.conn, poll_id)
        _edit(ctx, row, edit, props)
        row = records.poll_row(ctx.conn, poll_id)
        assert row is not None
    if edit.ranking is not None:
        _vote(ctx, row, [], edit.ranking)
    elif edit.votes is not None:
        _vote(ctx, row, edit.votes)
    ctx.touched.add(poll_id)


def _destroy(ctx: Ctx, poll_id: str) -> None:
    row = records.poll_row(ctx.conn, poll_id)
    if not records.may_view(ctx.conn, row, ctx.username):
        raise _Refused("notFound")
    assert row is not None
    if str(row["organizer"] or "") != ctx.username:
        raise _Refused("forbidden", "Only the organizer deletes a poll.")
    from aird.next.polls import live
    from aird.plugins.collab import polls_db

    ctx.also_tell |= live.audience(ctx.conn, poll_id)
    # Old pages and chat cards hear about it while the poll can still be found.
    live.fan_out(ctx.conn, poll_id)
    polls_db.delete_poll(ctx.conn, poll_id, ctx.username)
    from aird.next.polls import planner

    if planner.on():
        # Its closing reminders go with it.
        planner.forget(ctx.conn, poll_id, ctx.username)
    ctx.deleted.add(poll_id)
    ctx.refs_changed.add(poll_id)


def set_(ctx: Ctx, type_: str, account: str, create: Any, update: Any, destroy: Any) -> dict[str, Any]:
    _check(type_, account)
    create = create if isinstance(create, dict) else {}
    update = update if isinstance(update, dict) else {}
    destroy = destroy if isinstance(destroy, list) else []
    if len(create) + len(update) + len(destroy) > MAX_SET:
        raise StoreError(413, "too_large", "too_many_changes")
    _before, old_state = _current(ctx)
    result = SetResult()
    for creation_id, raw in create.items():
        try:
            result.created[str(creation_id)] = {"id": _create(ctx, raw if isinstance(raw, Mapping) else {})}
        except _Refused as refused:
            result.not_created[str(creation_id)] = refused.error
    for poll_id, raw in update.items():
        try:
            _update(ctx, str(poll_id), raw if isinstance(raw, Mapping) else {})
            result.updated[str(poll_id)] = None
        except _Refused as refused:
            result.not_updated[str(poll_id)] = refused.error
    for poll_id in (str(value) for value in destroy):
        try:
            _destroy(ctx, poll_id)
            result.destroyed.append(poll_id)
        except _Refused as refused:
            result.not_destroyed[poll_id] = refused.error
    for poll_id in sorted(ctx.members_touched - ctx.deleted):
        # Who may hold the poll's key changed: grants, removed members' wraps, rotation, ready.
        e2ee.changed(ctx.conn, poll_id)
    after, new_state = _current(ctx)
    by_id = {record["id"]: record for record in after}
    for creation_id, made in list(result.created.items()):
        result.created[creation_id] = by_id.get(made["id"], made)
    for poll_id in list(result.updated):
        result.updated[poll_id] = by_id.get(poll_id)
    return {
        "oldState": old_state,
        "newState": new_state,
        "created": result.created,
        "updated": result.updated,
        "destroyed": result.destroyed,
        "notCreated": result.not_created,
        "notUpdated": result.not_updated,
        "notDestroyed": result.not_destroyed,
    }
