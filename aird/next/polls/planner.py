"""The Planner's polls: kinds, ranked counting, quorum, decisions, reminders and a time poll's event.

docs/planner-api.md §8 and §9; everything here is behind the ``planner`` flag
(:func:`on`), and what a poll does on its own (closing by quorum, the
notifications, the closing timers, the event) also needs
``aird.next.planner.allows`` for its organizer. With the flag off, polls are
as before: :mod:`aird.next.polls.store` doesn't take the new fields and
:mod:`aird.next.polls.records` doesn't send them.

Kinds (``polls.kind``; NULL is ``multi`` or ``single`` from ``allow_multi``):

``single`` / ``multi``
    As before. ``allow_multi`` stays the old routes' switch: 1 for ``multi``
    and ``time``, 0 for ``single`` and ``ranked``.
``ranked``
    A vote is ``{ranking: [optionId, …]}`` (at least one, no repeats), stored
    as one ``poll_votes`` row per option with ``rank`` 1, 2, …. It is counted
    by instant runoff (:func:`instant_runoff`). An old app's single pick has
    no rank: it counts as that voter's only choice.
``time``
    Options are slots with plain ``starts_at``/``ends_at``; a vote ticks every
    slot that suits, like multiple choice. Labels may be empty (and stay
    sealed on an end-to-end poll).

Results (:func:`result_of`): ``{winner, rounds: [{counts, out}], decidedAt}``.
Single, multiple and time polls have one round (votes per option; ``out``
null). Ranked polls drop the option with the fewest first choices each round
until one has more than half of the ballots still counting. Ties: the
option listed last is dropped, and among options tied for the most votes the
one listed first wins. Nobody voted: ``winner`` null and no rounds. A ballot
whose options have all gone out stops counting (it is exhausted).

While a ranked poll is open, its record carries ``liveResult``
(:func:`live_result`): ``{winner, rounds}``, the same count over the votes so
far ("if it closed now"), or null for other kinds, closed polls and organizers
outside the rollout. Like the open counts (``options[].others``) it goes to
everyone who may open the poll and names nobody; ``result`` stays null until
the poll closes, so old clients see no change.

A poll is decided once it is closed: when the number of voters reaches its
``quorum`` (it closes then, ``closesAt = now``), at its deadline (the timer
``poll.closing`` with ``when: "close"``) or when its organizer sets a past
deadline. :func:`decide` stores ``decided_at``/``result_json`` and sends
``poll.decided`` to the voters and the organizer.

Timers (``aird.next.core.timers``, kind ``poll.closing``, owner the organizer,
key ``<pollId>:<when>``) for ``when`` = ``day`` and ``hour`` (``poll.closing``
to people who may vote and haven't, a day and an hour before ``closesAt``)
and ``close`` (the decision); :func:`schedule_closing` sets them again
whenever ``closesAt`` changes.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from aird.next.polls import e2ee, records

logger = logging.getLogger(__name__)

KINDS = ("single", "multi", "ranked", "time")
#: Kinds that take several options in one vote.
MANY = frozenset({"multi", "time"})
QUORUM_MAX = 10000
CLOSING_KIND = "poll.closing"
#: ``when`` of a closing timer -> how long before ``closesAt`` it fires.
BEFORE = {"day": timedelta(days=1), "hour": timedelta(hours=1), "close": timedelta(0)}
REMIND_EVERY = timedelta(hours=1)
TITLE_MAX = 200

#: Notification words (docs/planner-api.md §8). An end-to-end poll's question is sealed: general words instead.
CLOSING_TITLE = "A poll closes soon"
DECIDED_TITLE = "A poll was decided"
CLOSING_WORDS = {"day": "Closes in a day", "hour": "Closes in an hour"}
SEALED_WORDS = "Open it to vote"
SEALED_DECIDED = "Open it to see the result"

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_poll_reminders (
    poll_id TEXT PRIMARY KEY,
    sent_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS next_poll_events (
    poll_id TEXT NOT NULL,
    option_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    PRIMARY KEY (poll_id, option_id)
);
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)


def on() -> bool:
    from aird.next import planner

    return planner.on()


def allows(conn: Any, organizer: str) -> bool:
    """The flag is on and the Planner applies to the poll's *organizer* (their poll's own behaviour)."""
    if not organizer:
        return False
    from aird.next import planner

    return planner.allows(getattr(conn, "conn", conn), organizer)


def _now(now: datetime | None = None) -> datetime:
    return (now or datetime.now(timezone.utc)).astimezone(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _when(value: Any) -> datetime | None:
    stamp = records.iso(value)
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")) if stamp else None


def _keys(row: Any) -> set[str]:
    try:
        return set(row.keys())
    except AttributeError:
        return set()


def _col(row: Any, name: str, default: Any = None) -> Any:
    return row[name] if row is not None and name in _keys(row) else default


def kind_of(row: Any) -> str:
    """The poll's kind; polls from before kinds are ``multi`` or ``single``."""
    kind = str(_col(row, "kind") or "")
    if kind in KINDS:
        return kind
    return "multi" if bool(_col(row, "allow_multi", 0)) else "single"


def quorum_of(row: Any) -> int | None:
    value = _col(row, "quorum")
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def show_voters(row: Any) -> bool:
    return bool(_col(row, "show_voters", 0))


# --------------------------------------------------------------------------- counting


def ballots(votes: Iterable[tuple[str, str, Any]], order: Sequence[str]) -> dict[str, list[str]]:
    """{voter: option ids in their order} from (option id, voter, rank) rows.

    Ranked rows go by rank; rows without one (single and multiple choice, an old
    app's pick) come after, in the poll's option order. Options no longer on the
    poll are left out.
    """
    place = {option_id: index for index, option_id in enumerate(order)}
    picks: dict[str, list[tuple[int, int, str]]] = {}
    for option_id, voter, rank in votes:
        if option_id not in place:
            continue
        try:
            ranked = int(rank)
        except (TypeError, ValueError):
            ranked = 0
        key = (ranked, place[option_id]) if ranked > 0 else (len(order) + 1 + place[option_id], place[option_id])
        picks.setdefault(voter, []).append((key[0], key[1], option_id))
    return {voter: [option_id for _a, _b, option_id in sorted(rows)] for voter, rows in picks.items()}


def plurality(order: Sequence[str], cast: Mapping[str, Sequence[str]]) -> tuple[str | None, list[dict[str, Any]]]:
    """One round: voters per option. The most votes wins (a tie: the option listed first); nobody voted: no winner."""
    if not cast:
        return None, []
    counts = {option_id: 0 for option_id in order}
    for picked in cast.values():
        for option_id in set(picked):
            if option_id in counts:
                counts[option_id] += 1
    best = max(counts.values(), default=0)
    winner = next((option_id for option_id in order if counts[option_id] == best), None) if best > 0 else None
    return winner, [{"counts": counts, "out": None}]


def instant_runoff(order: Sequence[str], cast: Mapping[str, Sequence[str]]) -> tuple[str | None, list[dict[str, Any]]]:
    """Instant runoff over ranked ballots (see the module docstring for ties)."""
    if not any(cast.values()):
        return None, []
    remaining = list(order)
    rounds: list[dict[str, Any]] = []
    while remaining:
        counts = {option_id: 0 for option_id in remaining}
        counting = 0
        for ranking in cast.values():
            top = next((option_id for option_id in ranking if option_id in counts), None)
            if top is not None:
                counts[top] += 1
                counting += 1
        best = max(counts.values())
        leader = next(option_id for option_id in remaining if counts[option_id] == best)
        if len(remaining) == 1 or counting == 0 or best * 2 > counting:
            rounds.append({"counts": counts, "out": None})
            return (leader if best > 0 else None), rounds
        fewest = min(counts.values())
        out = [option_id for option_id in remaining if counts[option_id] == fewest][-1]
        rounds.append({"counts": counts, "out": out})
        remaining.remove(out)
    return None, rounds  # pragma: no cover - the loop always returns


def tally(kind: str, order: Sequence[str], votes: Iterable[tuple[str, str, Any]]) -> tuple[str | None, list[dict[str, Any]]]:
    cast = ballots(votes, order)
    return instant_runoff(order, cast) if kind == "ranked" else plurality(order, cast)


def option_ids(conn: Any, poll_id: str) -> list[str]:
    return [str(r[0]) for r in conn.execute("SELECT id FROM poll_options WHERE poll_id = ? ORDER BY sort_order, rowid", (poll_id,)).fetchall()]


def vote_rows(conn: Any, poll_id: str) -> list[tuple[str, str, Any]]:
    """(option id, voter, rank) of every vote on the poll."""
    try:
        rows = conn.execute("SELECT option_id, username, rank FROM poll_votes WHERE poll_id = ?", (poll_id,)).fetchall()
    except sqlite3.OperationalError:
        rows = [(r[0], r[1], None) for r in conn.execute("SELECT option_id, username FROM poll_votes WHERE poll_id = ?", (poll_id,)).fetchall()]
    return [(str(r[0]), str(r[1]), r[2]) for r in rows]


def result_of(row: Any, order: Sequence[str], votes: Iterable[tuple[str, str, Any]]) -> dict[str, Any]:
    winner, rounds = tally(kind_of(row), order, votes)
    decided = records.iso(_col(row, "decided_at")) or records.iso(_col(row, "closes_at")) or ""
    return {"winner": winner, "rounds": rounds, "decidedAt": decided}


def live_result(row: Any, order: Sequence[str], votes: Iterable[tuple[str, str, Any]]) -> dict[str, Any] | None:
    """An open ranked poll's count so far, ``{winner, rounds}`` (no ``decidedAt``); None for anything else.

    The same instant runoff as the decision, over the ballots cast until now.
    Nobody voted yet: ``winner`` null and no rounds.
    """
    if kind_of(row) != "ranked" or not records.is_open(row):
        return None
    winner, rounds = instant_runoff(order, ballots(votes, order))
    return {"winner": winner, "rounds": rounds}


# --------------------------------------------------------------------------- record fields


def record_fields(
    row: Any,
    options: list[dict[str, Any]],
    option_rows: Sequence[Any],
    votes: Sequence[tuple[str, str, Any]],
    username: str,
    *,
    live: bool = False,
) -> dict[str, Any]:
    """The Planner's fields of one poll record (§9); also fills ``startsAt``/``endsAt``/``voters`` on *options*.

    On a ranked poll an option's ``others`` (and ``voters``) count first choices.
    *live*: the Planner applies to the poll's organizer, so an open ranked poll
    carries its count so far (``liveResult``).
    """
    kind = kind_of(row)
    order = [str(_col(o, "id")) for o in option_rows]
    cast = ballots(votes, order)
    named = show_voters(row)
    by_option: dict[str, list[str]] = {option_id: [] for option_id in order}
    for voter, picked in cast.items():
        for option_id in (picked[:1] if kind == "ranked" else picked):
            by_option.setdefault(option_id, []).append(voter)
    times = {str(_col(o, "id")): (records.iso(_col(o, "starts_at")), records.iso(_col(o, "ends_at"))) for o in option_rows}
    for option in options:
        option_id = option["id"]
        starts, ends = times.get(option_id, (None, None)) if kind == "time" else (None, None)
        option["startsAt"] = starts
        option["endsAt"] = ends
        if kind == "ranked":
            option["others"] = sum(1 for voter in by_option.get(option_id, []) if voter != username)
        if named:
            option["voters"] = sorted(by_option.get(option_id, []), key=str.casefold)
    mine = cast.get(username, [])
    decided = not records.is_open(row)
    return {
        "kind": kind,
        "multi": kind == "multi",
        "quorum": quorum_of(row),
        "showVoters": named,
        "myRanking": list(mine) if kind == "ranked" else [],
        "result": result_of(row, order, votes) if decided else None,
        "liveResult": live_result(row, order, votes) if live and not decided else None,
        "decided": decided,
    }


# --------------------------------------------------------------------------- deciding


def voters(conn: Any, poll_id: str) -> set[str]:
    return {str(r[0]) for r in conn.execute("SELECT DISTINCT username FROM poll_votes WHERE poll_id = ?", (poll_id,)).fetchall() if r[0]}


def _words(row: Any, conn: Any, sealed_words: str) -> str:
    if e2ee.is_e2e(conn, str(row["id"])):
        return sealed_words
    question = " ".join(str(row["question"] or "").split())
    return question if len(question) <= TITLE_MAX else question[: TITLE_MAX - 1].rstrip() + "\u2026"


def _url(poll_id: str) -> str:
    from aird.next.polls.refs import poll_url

    return poll_url(poll_id)


def _put(conn: Any, names: Iterable[str], *, kind: str, poll_id: str, part: str, title: str, body: str, actor: str = "", sealed: Any = None) -> int:
    """One notification each; returns how many were stored."""
    from aird.next.notifications import store as feed

    sent = 0
    for name in sorted({n for n in names if n and n.casefold() != actor.casefold()}, key=str.casefold):
        item = feed.put(
            getattr(conn, "conn", conn),
            name,
            kind=kind,
            group=f"poll:{poll_id}:{part}",
            title=title,
            body=body,
            url=_url(poll_id),
            actors=[actor] if actor else [],
            replace=True,
            push=True,
            sealed=sealed,
        )
        sent += 1 if item is not None else 0
    return sent


def decide(conn: Any, poll_id: str, *, now: datetime | None = None, actor: str = "", close: bool = False) -> bool:
    """Decide a closed poll (with *close*, close it now first): store the result, tell voters and organizer.

    Returns whether it was decided by this call (False: not closed, already decided, or gone).
    """
    moment = _now(now)
    row = records.poll_row(conn, poll_id)
    if row is None or _col(row, "decided_at"):
        return False
    if close:
        conn.execute("UPDATE polls SET closes_at = ?, updated_at = ? WHERE id = ?", (moment.isoformat(), moment.isoformat(), poll_id))
        row = records.poll_row(conn, poll_id)
    elif records.is_open(row, moment):
        return False
    result = result_of({**dict(row), "decided_at": moment.isoformat()}, option_ids(conn, poll_id), vote_rows(conn, poll_id))
    conn.execute(
        "UPDATE polls SET decided_at = ?, result_json = ? WHERE id = ? AND decided_at IS NULL",
        (moment.isoformat(), json.dumps(result, separators=(",", ":")), poll_id),
    )
    conn.commit()
    organizer = str(row["organizer"] or "")
    if allows(conn, organizer):
        people = voters(conn, poll_id) | {organizer}
        _put(conn, people, kind="poll.decided", poll_id=poll_id, part="decided", title=DECIDED_TITLE,
             body=_words(row, conn, SEALED_DECIDED), actor=actor)
    if close:
        schedule_closing(conn, poll_id, now=moment)
    return True


def undecide(conn: Any, poll_id: str) -> None:
    """The poll is open again (its deadline moved on or was taken off): it has no decision."""
    try:
        conn.execute("UPDATE polls SET decided_at = NULL, result_json = NULL WHERE id = ?", (poll_id,))
        conn.commit()
    except sqlite3.OperationalError:
        pass


def after_vote(conn: Any, poll_id: str, *, actor: str = "", now: datetime | None = None) -> bool:
    """A vote was stored: with a quorum reached, the poll closes now and is decided. Returns whether it closed."""
    if not on():
        return False
    row = records.poll_row(conn, poll_id)
    if row is None or not records.is_open(row, _now(now)):
        return False
    quorum = quorum_of(row)
    if quorum is None or not allows(conn, str(row["organizer"] or "")):
        return False
    if len(voters(conn, poll_id)) < quorum:
        return False
    return decide(conn, poll_id, now=now, actor=actor, close=True)


# --------------------------------------------------------------------------- who hasn't voted


def audience(conn: Any, poll_id: str) -> set[str]:
    """The people the poll was for, organizer included: its people, its chats' members, its tags' and groups' people.

    Only those who may open it now. A public poll is for the people it was
    shared with, not for everyone who could open it.
    """
    from aird.plugins.collab.live import audience_names

    row = records.poll_row(conn, poll_id)
    if row is None:
        return set()
    names = set(audience_names(conn, "poll", poll_id)) | records.participants(conn, poll_id) | {str(row["organizer"] or "")}
    names.discard("")
    return {name for name in names if records.may_view(conn, row, name)}


def waiting(conn: Any, poll_id: str) -> set[str]:
    """People who may vote and haven't (:func:`audience` without the voters)."""
    done = {name.casefold() for name in voters(conn, poll_id)}
    return {name for name in audience(conn, poll_id) if name.casefold() not in done}


# --------------------------------------------------------------------------- closing timers


def _timers_ready(conn: Any) -> Any:
    from aird.next.core import timers

    raw = getattr(conn, "conn", conn)
    timers.ensure_schema(raw)
    return timers


def _cancel(conn: Any, organizer: str, poll_id: str, whens: Iterable[str]) -> None:
    timers = _timers_ready(conn)
    wanted = set(whens)
    for timer in timers.timers_for(getattr(conn, "conn", conn), organizer, CLOSING_KIND):
        payload = timer.get("payload") or {}
        if timer.get("state") == "pending" and payload.get("pollId") == poll_id and payload.get("when") in wanted:
            timers.cancel(getattr(conn, "conn", conn), timer["id"])


def schedule_closing(conn: Any, poll_id: str, *, now: datetime | None = None) -> list[str]:
    """(Re)set the poll's closing timers from its ``closesAt``; returns the ``when``s scheduled.

    No deadline, a closed poll, or the Planner not applying to the organizer: none (any pending ones go).
    """
    if not on():
        return []
    row = records.poll_row(conn, poll_id)
    if row is None:
        return []
    organizer = str(row["organizer"] or "")
    moment = _now(now)
    closes = _when(row["closes_at"])
    try:
        if closes is None or closes <= moment or not allows(conn, organizer):
            if organizer:
                _cancel(conn, organizer, poll_id, BEFORE)
            return []
        timers = _timers_ready(conn)
        made: list[str] = []
        for when, before in BEFORE.items():
            due = closes - before
            if due <= moment and when != "close":
                _cancel(conn, organizer, poll_id, [when])
                continue
            timers.schedule(
                getattr(conn, "conn", conn),
                kind=CLOSING_KIND,
                owner=organizer,
                due_at=max(due, moment),
                payload={"pollId": poll_id, "when": when, "closesAt": records.iso(row["closes_at"])},
                key=f"{poll_id}:{when}",
            )
            made.append(when)
        return made
    except ValueError:
        # The timer kind isn't known to this build's wire schema yet: no reminders, the rest works.
        logger.warning("polls: closing timers for %s not scheduled", poll_id, exc_info=True)
        return []


def forget(conn: Any, poll_id: str, organizer: str) -> None:
    """A deleted poll: its pending closing timers and its reminder and event rows go."""
    try:
        _cancel(conn, organizer, poll_id, BEFORE)
        conn.execute("DELETE FROM next_poll_reminders WHERE poll_id = ?", (poll_id,))
        conn.execute("DELETE FROM next_poll_events WHERE poll_id = ?", (poll_id,))
        conn.commit()
    except sqlite3.Error:
        logger.debug("polls: could not forget the Planner rows of %s", poll_id, exc_info=True)


def notify_closing(conn: Any, poll_id: str, when: str) -> int:
    row = records.poll_row(conn, poll_id)
    if row is None:
        return 0
    sealed = e2ee.is_e2e(conn, poll_id)
    body = CLOSING_WORDS.get(when, CLOSING_WORDS["hour"]) if sealed else _words(row, conn, "")
    return _put(conn, waiting(conn, poll_id), kind=CLOSING_KIND, poll_id=poll_id, part="closing", title=CLOSING_TITLE, body=body)


def run_closing(conn: Any, payload: Mapping[str, Any], *, now: datetime | None = None) -> str:
    """What a ``poll.closing`` timer does; returns what happened (for logs and tests)."""
    poll_id = str(payload.get("pollId") or "")
    when = str(payload.get("when") or "")
    row = records.poll_row(conn, poll_id) if poll_id else None
    if row is None or when not in BEFORE:
        return "gone"
    if records.iso(row["closes_at"]) != payload.get("closesAt"):
        return "moved"  # its deadline changed; those timers were set again
    if not on() or not allows(conn, str(row["organizer"] or "")):
        return "off"
    moment = _now(now)
    if when == "close":
        if records.is_open(row, moment):
            from aird.next.core.timers import TimerDefer

            closes = _when(row["closes_at"])
            raise TimerDefer(closes or moment + timedelta(minutes=1), "not closed yet")
        if not decide(conn, poll_id, now=moment):
            return "decided"
        _changed(conn, poll_id)
        return "decided-now"
    if not records.is_open(row, moment):
        return "closed"
    return f"told {notify_closing(conn, poll_id, when)}"


def _changed(conn: Any, poll_id: str) -> None:
    """Tell open pages and chat cards (a decision made by a timer, outside an engine call)."""
    from aird.next.polls import live

    live.changed_elsewhere(conn, poll_id)
    live.fan_out(conn, poll_id)


def closing_timer(timer: Mapping[str, Any]) -> None:
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        raise RuntimeError("the database is not open")
    try:
        ensure_schema(conn)
        outcome = run_closing(conn, timer.get("payload") or {})
        logger.debug("polls: closing timer %s: %s", timer.get("id"), outcome)
    finally:
        conn.close()


# --------------------------------------------------------------------------- remind


class Refusal(Exception):
    """A route's answer: (HTTP status, code, detail, retry after seconds)."""

    def __init__(self, status: int, code: str, detail: str = "", retry_after: float | None = None, extra: dict[str, Any] | None = None) -> None:
        super().__init__(detail or code)
        self.status = status
        self.code = code
        self.detail = detail
        self.retry_after = retry_after
        self.extra = extra or {}


def _own_poll(conn: Any, poll_id: str, username: str) -> Any:
    row = records.poll_row(conn, poll_id)
    if not records.may_view(conn, row, username):
        raise Refusal(404, "not_found")
    if str(row["organizer"] or "") != username:
        raise Refusal(403, "forbidden", "Only the organizer does this.")
    if not allows(conn, username):
        raise Refusal(404, "disabled", "planner")
    return row


def remind(conn: Any, poll_id: str, username: str, *, push: Any = None, now: datetime | None = None) -> dict[str, Any]:
    """The organizer's "Remind": ``poll.remind`` to people who may vote and haven't, at most once an hour."""
    from aird.next.refs.people import name_of

    ensure_schema(conn)
    row = _own_poll(conn, poll_id, username)
    moment = _now(now)
    if not records.is_open(row, moment):
        raise Refusal(409, "closed", "The poll is closed.")
    last = conn.execute("SELECT sent_at FROM next_poll_reminders WHERE poll_id = ?", (poll_id,)).fetchone()
    sent_at = _when(last[0]) if last is not None else None
    if sent_at is not None and moment - sent_at < REMIND_EVERY:
        again = sent_at + REMIND_EVERY
        raise Refusal(429, "too_soon", "once an hour", retry_after=(again - moment).total_seconds(), extra={"retryAt": _iso(again)})
    people = waiting(conn, poll_id) - {username}
    if not people:
        return {"sent": 0, "nextAt": None}
    sealed = None
    if e2ee.is_e2e(conn, poll_id) and push is not None:
        from aird.next import keys

        checked = keys.sealed_push(push)
        # The device's sealed words, only for this poll's own space.
        sealed = checked if checked is not None and checked.get("space") == e2ee.space(poll_id) else None
    who = name_of(getattr(conn, "conn", conn), username)
    body = _words(row, conn, SEALED_WORDS)
    sent = _put(conn, people, kind="poll.remind", poll_id=poll_id, part="remind", title=f"{who} asked for your vote",
                body=body, actor=username, sealed=sealed)
    conn.execute(
        "INSERT INTO next_poll_reminders (poll_id, sent_at) VALUES (?, ?) ON CONFLICT(poll_id) DO UPDATE SET sent_at = excluded.sent_at",
        (poll_id, moment.isoformat()),
    )
    conn.commit()
    return {"sent": sent, "nextAt": _iso(moment + REMIND_EVERY)}


# --------------------------------------------------------------------------- a time poll's event


@dataclass(frozen=True)
class SlotEvent:
    """What the organizer's calendar event is made from."""

    poll_id: str
    option_id: str
    title: str
    start: datetime
    end: datetime
    guests: tuple[str, ...]
    description: str


@dataclass(frozen=True)
class MadeEvent:
    """The event the poll already has (one per poll), and the slot it is at."""

    event_id: str
    option_id: str


def _slot(conn: Any, poll_id: str, option_id: Any) -> tuple[datetime, datetime]:
    """The start and end of one of the poll's own time options; 422 ``malformed`` ``optionId`` for anything else."""
    option = conn.execute("SELECT * FROM poll_options WHERE id = ? AND poll_id = ?", (option_id, poll_id)).fetchone() if isinstance(option_id, str) else None
    start, end = (_when(_col(option, "starts_at")), _when(_col(option, "ends_at"))) if option is not None else (None, None)
    if start is None or end is None or end <= start:
        raise Refusal(422, "malformed", "optionId")
    return start, end


def _guests(conn: Any, row: Any, option_id: str, organizer: str) -> list[str]:
    """Who the event invites: the people who picked that slot; when nobody did, the people the poll was for.

    Never anyone who can't open the poll now (a voter taken off a private
    poll's people counts as nobody), and never the organizer (they host it).
    """
    poll_id = str(row["id"])

    def guest(name: str) -> bool:
        return bool(name) and name.casefold() != organizer.casefold()

    rows = conn.execute("SELECT DISTINCT username FROM poll_votes WHERE poll_id = ? AND option_id = ?", (poll_id, option_id)).fetchall()
    picked = {str(r[0]) for r in rows if guest(str(r[0] or "")) and records.may_view(conn, row, str(r[0]))}
    people = picked or {name for name in audience(conn, poll_id) if guest(name)}
    return sorted(people, key=str.casefold)


def event_plan(conn: Any, poll_id: str, username: str, body: Mapping[str, Any], *, now: datetime | None = None) -> SlotEvent | MadeEvent:
    """The checked request for a time poll's event, or the event the poll already has.

    ``optionId`` is any of the poll's slots; without one, the winning slot (422
    ``malformed`` ``optionId`` when nobody voted). A poll makes one event: asked
    again, whatever the slot, the answer is that event.
    """
    ensure_schema(conn)
    row = _own_poll(conn, poll_id, username)
    if kind_of(row) != "time":
        raise Refusal(422, "not_time", "Only a time poll makes an event.")
    if records.is_open(row, _now(now)) and not _col(row, "decided_at"):
        raise Refusal(409, "open", "The poll is still open.")
    option_id = body.get("optionId")
    title = " ".join(str(body.get("title") or "").split()) if isinstance(body.get("title"), str) else ""
    if not title or len(title) > TITLE_MAX:
        raise Refusal(422, "malformed", "title")
    if option_id is not None:
        _slot(conn, poll_id, option_id)  # only the poll's own slots, even when it has its event already
    made = conn.execute(
        "SELECT event_id, option_id FROM next_poll_events WHERE poll_id = ? ORDER BY created_at, rowid LIMIT 1", (poll_id,)
    ).fetchone()
    if made is not None:
        return MadeEvent(str(made[0]), str(made[1]))
    if option_id is None:
        # No choice: the winner, as the result says (votes per slot; a tie goes to the slot listed first).
        option_id, _rounds = tally(kind_of(row), option_ids(conn, poll_id), vote_rows(conn, poll_id))
        if option_id is None:
            raise Refusal(422, "malformed", "optionId")
    start, end = _slot(conn, poll_id, option_id)
    organizer = str(row["organizer"] or "")
    try:
        from aird.services.email_service import public_base_url

        link = f"{public_base_url().rstrip('/')}{_url(poll_id)}"
    except Exception:  # noqa: BLE001
        link = ""
    description = f"Picked in an Aird poll.\n\n{link}".strip()
    return SlotEvent(poll_id, str(option_id), title, start, end, tuple(_guests(conn, row, str(option_id), organizer)), description)


def event_made(conn: Any, plan: SlotEvent, event_id: str, account_id: str) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO next_poll_events (poll_id, option_id, event_id, account_id, created_at) VALUES (?,?,?,?,?)",
        (plan.poll_id, plan.option_id, event_id, account_id, _iso(_now())),
    )
    conn.commit()


def event_uid(plan: SlotEvent, host_email: str) -> str:
    domain = (host_email or "aird.local").split("@", 1)[-1]
    return f"aird-poll-{plan.poll_id}-{plan.option_id}@{domain}"
