"""Polls as one reader sees them: the engine's type ``Poll`` in account ``me``.

A record leaves the reader's own votes out of the counts (``options[].others``,
``othersVoted``) and lists them in ``myVotes``. The page shows ``others`` plus
its own picks, so a vote shows at once and an undo puts the counts back,
before the server has answered. Votes stay anonymous: nobody, the organizer
included, learns who picked what.

With the ``planner`` flag, records also carry ``kind``, ``quorum``,
``showVoters``, ``myRanking``, ``result``, ``liveResult`` and ``decided``, and options their
``startsAt``/``endsAt`` (and ``voters`` with ``showVoters``); see
:mod:`aird.next.polls.planner`.

Who sees a poll (and may vote while it is open): its organizer; everyone, for
a public poll; the people on a private poll; and people on one of the
organizer's tags linked to the poll. Only the organizer changes or deletes it.
"""

from __future__ import annotations

import sqlite3
from collections import defaultdict
from collections.abc import Iterable, Sequence
from datetime import datetime, timezone
from typing import Any

TYPE_POLL = "Poll"
ME = "me"
TYPES = (TYPE_POLL,)
#: Polls listed at most (newest activity first).
MAX_POLLS = 2000

# :tags is a JSON list of the tags that include :me, directly or through a group
# (aird.next.tags.groups.tag_ids_for, via _my_tags).
_TAGGED = """
    SELECT 1 FROM user_tags ut
    JOIN user_tag_links l ON l.tag_id = ut.id
    WHERE ut.owner_username = p.organizer AND ut.id IN (SELECT value FROM json_each(:tags))
      AND l.kind = 'poll' AND l.resource_key = p.id
"""


def _my_tags(conn: sqlite3.Connection, username: str) -> str:
    import json

    from aird.next.tags.groups import tag_ids_for

    return json.dumps(sorted(tag_ids_for(conn, username)))
_VISIBLE = """
    SELECT p.* FROM polls p
    WHERE p.organizer = :me
       OR lower(trim(coalesce(p.visibility, ''))) != 'private'
       OR EXISTS (SELECT 1 FROM poll_participants pp WHERE pp.poll_id = p.id AND pp.username = :me)
       {tagged}
    ORDER BY p.updated_at DESC, p.id
    LIMIT {limit}
"""


def is_private(row: sqlite3.Row) -> bool:
    return str(row["visibility"] or "").strip().lower() == "private"


def poll_row(conn: sqlite3.Connection, poll_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM polls WHERE id = ?", (poll_id,)).fetchone()


def participants(conn: sqlite3.Connection, poll_id: str) -> set[str]:
    rows = conn.execute("SELECT username FROM poll_participants WHERE poll_id = ?", (poll_id,)).fetchall()
    return {str(row[0]) for row in rows if row[0]}


def _tagged(conn: sqlite3.Connection, row: sqlite3.Row, username: str) -> bool:
    try:
        found = conn.execute(
            "SELECT 1 FROM (SELECT :id AS id, :organizer AS organizer) p WHERE EXISTS (" + _TAGGED + ")",
            {"id": str(row["id"]), "organizer": str(row["organizer"] or ""), "me": username, "tags": _my_tags(conn, username)},
        ).fetchone()
    except sqlite3.Error:
        return False
    return found is not None


def may_view(conn: sqlite3.Connection, row: sqlite3.Row | None, username: str) -> bool:
    """Whether *username* may open (and vote in) the poll of *row*."""
    if row is None or not username:
        return False
    if str(row["organizer"] or "") == username or not is_private(row):
        return True
    if username in participants(conn, str(row["id"])) or _tagged(conn, row, username):
        return True
    from aird.plugins.collab import chat_access

    if chat_access.live_grant(conn, "poll", str(row["id"]), username):
        return True
    # One of my groups (a chat group, an access tag, an organization group) is on the poll's people.
    from aird.next.tags import groups as tag_groups

    return tag_groups.people_group_grants(conn, "poll", str(row["id"]), username)


def visible_rows(conn: sqlite3.Connection, username: str) -> list[sqlite3.Row]:
    """Every poll *username* may open, most recent activity first."""
    from aird.plugins.collab import chat_access

    params: dict[str, Any] = {"me": username, "tags": _my_tags(conn, username)}
    from aird.next.tags import groups as tag_groups

    # Polls a group chat gives access to now (people who join later), and those a group on their people gives.
    live = sorted(set(chat_access.live_item_ids(conn, "poll", username)) | tag_groups.people_item_ids(conn, "poll", username))
    chats = ""
    if live:
        chats = "OR p.id IN (" + ",".join(f":live{n}" for n in range(len(live))) + ")"
        params.update({f"live{n}": poll_id for n, poll_id in enumerate(live)})
    try:
        return conn.execute(_VISIBLE.format(tagged=f"OR EXISTS ({_TAGGED}) {chats}", limit=MAX_POLLS), params).fetchall()
    except sqlite3.OperationalError:
        # No tag tables (a bare collab database): tags grant nothing.
        return conn.execute(_VISIBLE.format(tagged=chats, limit=MAX_POLLS), params).fetchall()


def iso(value: Any) -> str | None:
    """A stored time as ISO 8601 in UTC, or None."""
    text = str(value or "").strip()
    if not text:
        return None
    try:
        moment = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith("Z") else text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def is_open(row: sqlite3.Row, now: datetime | None = None) -> bool:
    closes = iso(row["closes_at"])
    if closes is None:
        return True
    moment = now or datetime.now(timezone.utc)
    return moment < datetime.fromisoformat(closes.replace("Z", "+00:00"))


def _chunks(ids: Sequence[str], size: int = 500) -> Iterable[Sequence[str]]:
    for start in range(0, len(ids), size):
        yield ids[start : start + size]


def _options(conn: sqlite3.Connection, ids: Sequence[str]) -> dict[str, list[sqlite3.Row]]:
    found: dict[str, list[sqlite3.Row]] = defaultdict(list)
    for chunk in _chunks(ids):
        marks = ",".join("?" * len(chunk))
        try:
            # A time poll's slots (the Planner's columns) come along.
            rows = conn.execute(
                f"SELECT id, poll_id, label, sort_order, starts_at, ends_at FROM poll_options WHERE poll_id IN ({marks}) ORDER BY sort_order, rowid",
                tuple(chunk),
            ).fetchall()
        except sqlite3.OperationalError:
            rows = conn.execute(
                f"SELECT id, poll_id, label, sort_order FROM poll_options WHERE poll_id IN ({marks}) ORDER BY sort_order, rowid",
                tuple(chunk),
            ).fetchall()
        for row in rows:
            found[str(row["poll_id"])].append(row)
    return found


def _votes(conn: sqlite3.Connection, ids: Sequence[str]) -> dict[str, list[tuple[str, str, Any]]]:
    """(option id, username, rank) of every vote, by poll (rank: ranked polls only, else None)."""
    found: dict[str, list[tuple[str, str, Any]]] = defaultdict(list)
    for chunk in _chunks(ids):
        marks = ",".join("?" * len(chunk))
        try:
            rows = conn.execute(
                f"SELECT poll_id, option_id, username, rank FROM poll_votes WHERE poll_id IN ({marks})", tuple(chunk)
            ).fetchall()
        except sqlite3.OperationalError:
            rows = [
                (*row, None)
                for row in conn.execute(
                    f"SELECT poll_id, option_id, username FROM poll_votes WHERE poll_id IN ({marks})", tuple(chunk)
                ).fetchall()
            ]
        for row in rows:
            found[str(row[0])].append((str(row[1]), str(row[2]), row[3]))
    return found


def _people(conn: sqlite3.Connection, ids: Sequence[str]) -> dict[str, set[str]]:
    found: dict[str, set[str]] = defaultdict(set)
    for chunk in _chunks(ids):
        marks = ",".join("?" * len(chunk))
        for row in conn.execute(
            f"SELECT poll_id, username FROM poll_participants WHERE poll_id IN ({marks})", tuple(chunk)
        ).fetchall():
            if row[1]:
                found[str(row[0])].add(str(row[1]))
    return found


def _tags(main: sqlite3.Connection | None, organizer: str, poll_id: str, username: str) -> tuple[list[dict[str, Any]], list[int]]:
    """Tags shown on a poll (the organizer's shared ones and the reader's own) and the organizer's tag ids."""
    if main is None:
        return [], []
    try:
        from aird.db import user_tags as user_tags_db
        from aird.db.user_tag_collab import augment_detail_tag_ids, tags_for_resource_display

        shown = tags_for_resource_display(main, organizer, user_tags_db.KIND_POLL, poll_id, username) or []
        detail = augment_detail_tag_ids(main, {"id": poll_id, "organizer": organizer}, viewer=username, kind=user_tags_db.KIND_POLL) or {}
    except Exception:
        return [], []
    tags = [
        {
            "id": int(tag["id"]) if str(tag.get("id") or "").isdigit() else None,
            "name": str(tag.get("name") or ""),
            "label": str(tag.get("display_name") or tag.get("name") or ""),
            "color": str(tag.get("color") or ""),
        }
        for tag in shown
        if isinstance(tag, dict) and tag.get("name")
    ]
    ids = sorted({int(value) for value in (detail.get("tag_ids") or []) if str(value).isdigit()})
    return tags, ids


def _record(
    row: sqlite3.Row,
    options: list[sqlite3.Row],
    votes: list[tuple[str, str, Any]],
    people: set[str],
    tags: tuple[list[dict[str, Any]], list[int]],
    username: str,
    live: bool = False,
) -> dict[str, Any]:
    organizer = str(row["organizer"] or "")
    private = is_private(row)
    others: dict[str, int] = defaultdict(int)
    other_voters: set[str] = set()
    mine: set[str] = set()
    for option_id, voter, _rank in votes:
        if voter == username:
            mine.add(option_id)
        else:
            others[option_id] += 1
            other_voters.add(voter)
    keys = row.keys()
    record = {
        "id": str(row["id"]),
        "slug": str(row["slug"] or "") if "slug" in keys else "",
        "question": str(row["question"] or ""),
        "organizer": organizer,
        "mine": organizer == username,
        "visibility": "private" if private else "public",
        "multi": bool(row["allow_multi"]),
        "options": [{"id": str(o["id"]), "label": str(o["label"] or ""), "others": int(others.get(str(o["id"]), 0))} for o in options],
        "othersVoted": len(other_voters),
        "myVotes": [str(o["id"]) for o in options if str(o["id"]) in mine],
        "people": sorted(people - {organizer}, key=str.casefold) if private else [],
        "tags": tags[0],
        "tagIds": tags[1],
        "closesAt": iso(row["closes_at"]),
        "createdAt": iso(row["created_at"]) or "",
        "updatedAt": iso(row["updated_at"]) or "",
        "canEdit": organizer == username,
        # Add to chat: anyone may pin a public poll; a private one only its organizer.
        "canShare": organizer == username or not private,
    }
    from aird.next.polls import planner

    if planner.on():
        # Kinds, ranked votes, time slots, quorum, named voters and the decision (docs/planner-api.md §9).
        record.update(planner.record_fields(row, record["options"], options, votes, username, live=live))
    return record


def records(conn: sqlite3.Connection, main: sqlite3.Connection | None, username: str, rows: Sequence[sqlite3.Row]) -> list[dict[str, Any]]:
    ids = [str(row["id"]) for row in rows]
    options = _options(conn, ids)
    votes = _votes(conn, ids)
    people = _people(conn, ids)
    from aird.next.polls import e2ee
    from aird.plugins.collab import chat_access

    # Only with the e2ee flag: whether a poll's space is end-to-end (its question and option labels are sealed).
    sealed = e2ee.e2e_ids(conn, ids) if e2ee.on() else None
    # An open ranked poll's count so far, when the Planner applies to its organizer (asked once per organizer).
    live: dict[str, bool] = {}
    out = []
    for row in rows:
        organizer = str(row["organizer"] or "")
        if organizer not in live:
            live[organizer] = _planner_allows(conn, organizer)
        record = _record(
            row,
            options.get(str(row["id"]), []),
            votes.get(str(row["id"]), []),
            people.get(str(row["id"]), set()),
            _tags(main, organizer, str(row["id"]), username),
            username,
            live[organizer],
        )
        # The chats that give access to it (see docs/chat-list-access-api.md).
        record["chats"] = chat_access.chats(conn, "poll", str(row["id"]), username)
        # Groups on the poll's people ("@@Family · 5 people"; names only for the group's members) and exceptions.
        record["groups"] = _people_groups(conn, str(row["id"]), username)
        record["except"] = _people_except(conn, str(row["id"]))
        if sealed is not None:
            record["e2e"] = str(row["id"]) in sealed
        out.append(record)
    return out


def _planner_allows(conn: sqlite3.Connection, organizer: str) -> bool:
    from aird.next.polls import planner

    return planner.on() and planner.allows(conn, organizer)


def _people_groups(conn: sqlite3.Connection, poll_id: str, username: str) -> list[dict[str, Any]]:
    from aird.next.tags import groups as tag_groups

    try:
        return tag_groups.people_groups(conn, "poll", poll_id, username)
    except sqlite3.Error:
        return []


def _people_except(conn: sqlite3.Connection, poll_id: str) -> list[str]:
    from aird.next.tags import groups as tag_groups

    try:
        return tag_groups.people_except(conn, "poll", poll_id)
    except sqlite3.Error:
        return []


def polls(conn: sqlite3.Connection, main: sqlite3.Connection | None, username: str) -> list[dict[str, Any]]:
    """Every poll record *username* sees, most recent activity first."""
    return records(conn, main, username, visible_rows(conn, username))
