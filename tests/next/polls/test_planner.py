"""The Planner's polls (docs/planner-api.md §8, §9): kinds, ranked counting, slots, quorum, decisions, reminders, events."""

from __future__ import annotations

import json
import secrets
import sqlite3
from datetime import UTC, datetime, timedelta
from unittest import mock

import pytest

import aird.constants as constants
from aird.next.polls import planner
from tests.next.polls.support import PollsHttpTest

NOW = datetime(2026, 12, 22, 10, 0, tzinfo=UTC)
KINDS = {"poll.closing": "polls", "poll.remind": "polls", "poll.decided": "polls"}


def iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def slots(*hours: int, day: datetime | None = None) -> list[dict]:
    base = (day or datetime.now(UTC) + timedelta(days=3)).replace(minute=0, second=0, microsecond=0)
    return [{"label": "", "startsAt": iso(base.replace(hour=h)), "endsAt": iso(base.replace(hour=h + 1))} for h in hours]


# --------------------------------------------------------------------------- counting (pure)


def test_instant_runoff_drops_the_fewest_and_ties_drop_the_option_listed_last():
    order = ["a", "b", "c", "d"]
    cast = {"v1": ["a", "b"], "v2": ["b", "a"], "v3": ["c", "b"], "v4": ["d", "c"], "v5": ["a"]}
    winner, rounds = planner.instant_runoff(order, cast)
    assert winner == "a"
    assert [r["out"] for r in rounds] == ["d", "b", None]
    assert rounds[0]["counts"] == {"a": 2, "b": 1, "c": 1, "d": 1}
    assert rounds[-1]["counts"] == {"a": 3, "c": 2}
    # A tie for last drops the one listed last; a final tie goes the same way.
    assert planner.instant_runoff(["x", "y"], {"1": ["x"], "2": ["y"]}) == (
        "x",
        [{"counts": {"x": 1, "y": 1}, "out": "y"}, {"counts": {"x": 1}, "out": None}],
    )
    # A clear majority wins in the first round; nobody voted: no winner, no rounds.
    assert planner.instant_runoff(order, {"1": ["c"], "2": ["c", "a"], "3": ["a"]})[0] == "c"
    assert planner.instant_runoff(order, {}) == (None, [])


def test_instant_runoff_with_exhausted_ballots():
    # Round 1: b has the fewest and goes; ben ranked only b, so his ballot stops counting.
    # Round 2: a and c tie 2-2 of the 4 still counting; c (listed last) goes, and cleo's ballot is spent too.
    cast = {"ana": ["a"], "ben": ["b"], "cleo": ["c", "b"], "dee": ["a"], "eve": ["c"]}
    winner, rounds = planner.instant_runoff(["a", "b", "c"], cast)
    assert winner == "a"
    assert rounds == [
        {"counts": {"a": 2, "b": 1, "c": 2}, "out": "b"},
        {"counts": {"a": 2, "c": 2}, "out": "c"},
        {"counts": {"a": 2}, "out": None},
    ]


def test_live_result_is_an_open_ranked_polls_count_so_far():
    open_ranked = {"kind": "ranked", "closes_at": None}
    votes = [("a", "ana", 1), ("b", "ana", 2), ("b", "ben", 1), ("c", "cleo", 1), ("b", "cleo", 2)]
    # First choices a 1, b 1, c 1: c (listed last) goes, cleo's ballot moves to b, and b has 2 of 3.
    assert planner.live_result(open_ranked, ["a", "b", "c"], votes) == {
        "winner": "b",
        "rounds": [{"counts": {"a": 1, "b": 1, "c": 1}, "out": "c"}, {"counts": {"a": 1, "b": 2}, "out": None}],
    }
    # A tie of two: the one listed last goes, the other wins.
    assert planner.live_result(open_ranked, ["a", "b"], [("a", "ana", 1), ("b", "ben", 1)]) == {
        "winner": "a",
        "rounds": [{"counts": {"a": 1, "b": 1}, "out": "b"}, {"counts": {"a": 1}, "out": None}],
    }
    # Nobody voted: no winner, no rounds.
    assert planner.live_result(open_ranked, ["a", "b"], []) == {"winner": None, "rounds": []}
    # Not for closed polls or other kinds.
    assert planner.live_result({"kind": "ranked", "closes_at": "2020-01-01T00:00:00Z"}, ["a", "b"], votes) is None
    assert planner.live_result({"kind": "single", "closes_at": None}, ["a", "b"], votes) is None


def test_ballots_and_plurality():
    rows = [("b", "ana", 2), ("a", "ana", 1), ("c", "ben", None), ("gone", "ben", 1), ("a", "cleo", None), ("b", "cleo", None)]
    assert planner.ballots(rows, ["a", "b", "c"]) == {"ana": ["a", "b"], "ben": ["c"], "cleo": ["a", "b"]}
    assert planner.plurality(["a", "b", "c"], {"ana": ["a", "b"], "ben": ["b"]}) == ("b", [{"counts": {"a": 1, "b": 2, "c": 0}, "out": None}])
    # A tie for the most: the option listed first.
    assert planner.plurality(["a", "b"], {"ana": ["b"], "ben": ["a"]})[0] == "a"
    assert planner.plurality(["a", "b"], {}) == (None, [])


# --------------------------------------------------------------------------- over HTTP


class _PlannerPolls(PollsHttpTest):
    def setUp(self):
        super().setUp()
        self.flags_on = {"polls", "planner"}
        #: Every notification stored: {username, kind, title, body, …}.
        self.feed: list[dict] = []

        def put(_conn, username, **fields):
            self.feed.append({"username": username, **fields})
            return {"id": f"n{len(self.feed)}"}

        for patcher in (
            mock.patch("aird.next.notifications.store.put", put),
            mock.patch.dict("aird.next.notifications.store.GROUP_OF", KINDS),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(constants.DB_PATH)
        conn.row_factory = sqlite3.Row
        self.addCleanup(conn.close)
        return conn

    def kinds(self, kind: str) -> dict[str, dict]:
        return {entry["username"]: entry for entry in self.feed if entry["kind"] == kind}

    def private(self, **props) -> dict:
        props.setdefault("visibility", "private")
        props.setdefault("people", ["ben", "cleo", "Dee"])
        return self.make_poll("Offsite city?", props.pop("options", ("Lisbon", "Porto", "Madrid")), **props)


class FlagTest(_PlannerPolls):
    def test_flag_off_takes_none_of_it(self):
        self.flags_on = {"polls"}
        refused = self.engine("set", create={"n": {"question": "Q", "options": ["a", "b"], "kind": "ranked", "quorum": 2, "showVoters": True}})
        assert refused["notCreated"]["n"]["properties"] == ["kind", "quorum", "showVoters"]
        made = self.make_poll()
        assert not {"kind", "quorum", "showVoters", "result", "liveResult", "decided", "myRanking"} & set(made)
        assert "startsAt" not in made["options"][0]
        assert self.update(made["id"], ranking=[made["options"][0]["id"]])["notUpdated"][made["id"]]["properties"] == ["ranking"]
        assert self.call(f"/api/next/polls/{made['id']}/remind", "POST", {})[0] == 404

    def test_old_polls_read_with_their_kind(self):
        made = self.make_poll(multi=True)
        assert (made["kind"], made["multi"], made["quorum"], made["showVoters"]) == ("multi", True, None, False)
        assert made["result"] is None and made["liveResult"] is None and made["decided"] is False and made["myRanking"] == []
        assert made["options"][0]["startsAt"] is None and "voters" not in made["options"][0]


class RankedTest(_PlannerPolls):
    def test_ranked_votes_first_choices_and_the_runoff(self):
        made = self.private(kind="ranked")
        assert made["kind"] == "ranked" and made["multi"] is False
        lisbon, porto, madrid = (o["id"] for o in made["options"])
        voted = self.update(made["id"], user="ben", ranking=[porto, lisbon])["updated"][made["id"]]
        assert voted["myRanking"] == [porto, lisbon] and voted["myVotes"] == [lisbon, porto]
        self.update(made["id"], user="cleo", ranking=[madrid, lisbon])
        self.update(made["id"], user="Dee", ranking=[lisbon])
        # Others count first choices on a ranked poll.
        mine = self.poll(made["id"])
        assert {o["id"]: o["others"] for o in mine["options"]} == {lisbon: 1, porto: 1, madrid: 1}
        assert mine["othersVoted"] == 3
        # myVotes on a ranked poll is a ranking in its order; [] takes it back.
        assert self.vote(made["id"], madrid, porto, user="ben")["updated"][made["id"]]["myRanking"] == [madrid, porto]
        assert self.vote(made["id"], user="ben")["updated"][made["id"]]["myRanking"] == []
        self.update(made["id"], user="ben", ranking=[porto, lisbon])
        for bad in ([], [lisbon, lisbon], ["nope"]):
            assert self.update(made["id"], user="ben", ranking=bad)["notUpdated"][made["id"]]["properties"] == ["ranking"]
        # Closed: decided, with the rounds. Tie of 1-1-1: Madrid (listed last) goes, Cleo's vote moves to Lisbon.
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        closed = self.poll(made["id"])
        assert closed["decided"] is True
        assert closed["result"]["winner"] == lisbon
        assert [r["out"] for r in closed["result"]["rounds"]] == [madrid, None]
        assert closed["result"]["rounds"][-1]["counts"] == {lisbon: 2, porto: 1}
        assert closed["result"]["decidedAt"]

    def test_an_open_ranked_poll_shows_its_count_so_far(self):
        made = self.private(kind="ranked")
        lisbon, porto, madrid = (o["id"] for o in made["options"])
        assert made["liveResult"] == {"winner": None, "rounds": []}
        self.update(made["id"], user="ben", ranking=[porto, lisbon])
        self.update(made["id"], user="cleo", ranking=[madrid, lisbon])
        self.update(made["id"], user="Dee", ranking=[lisbon])
        expected = {
            "winner": lisbon,
            "rounds": [{"counts": {lisbon: 1, porto: 1, madrid: 1}, "out": madrid}, {"counts": {lisbon: 2, porto: 1}, "out": None}],
        }
        # The same count for everyone who may open it (voters' own ballots included), and no names.
        for who in ("ana", "ben", "Dee"):
            seen = self.poll(made["id"], user=who)
            assert seen["liveResult"] == expected and seen["result"] is None and seen["decided"] is False
        assert "voters" not in self.poll(made["id"])["options"][0]
        # A vote's answer carries the new count: Porto now has 2 of 3 first choices, a majority in round 1.
        moved = self.update(made["id"], user="Dee", ranking=[porto])["updated"][made["id"]]
        assert moved["liveResult"] == {"winner": porto, "rounds": [{"counts": {lisbon: 0, porto: 2, madrid: 1}, "out": None}]}
        # Closed: the decision, and no count so far.
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        closed = self.poll(made["id"], user="ben")
        assert closed["liveResult"] is None and closed["result"]["winner"] == porto
        # Other kinds have none.
        assert self.make_poll()["liveResult"] is None

    def test_no_count_so_far_for_organizers_outside_the_rollout(self):
        from aird.db.config import save_json_server_config

        save_json_server_config(self.db, "planner_preview", {"people": ["ben"]})
        made = self.private(kind="ranked")
        self.update(made["id"], user="ben", ranking=[made["options"][0]["id"]])
        assert self.poll(made["id"], user="ben")["liveResult"] is None
        mine = self.private(kind="ranked", user="ben", people=["ana"])
        assert self.poll(mine["id"], user="ana")["liveResult"] == {"winner": None, "rounds": []}

    def test_ranking_on_another_kind_is_refused(self):
        made = self.make_poll()
        assert self.update(made["id"], user="ben", ranking=[made["options"][0]["id"]])["notUpdated"][made["id"]]["properties"] == ["ranking"]


class KindRulesTest(_PlannerPolls):
    def test_kind_quorum_and_show_voters_only_before_the_first_vote(self):
        made = self.make_poll()
        assert made["kind"] == "single"
        changed = self.update(made["id"], kind="ranked", quorum=3, showVoters=True)["updated"][made["id"]]
        assert (changed["kind"], changed["quorum"], changed["showVoters"]) == ("ranked", 3, True)
        self.update(made["id"], user="ben", ranking=[made["options"][0]["id"]])
        late = self.update(made["id"], kind="single", quorum=2, showVoters=False)["notUpdated"][made["id"]]
        assert late == {"type": "invalidProperties", "description": "voted", "properties": ["kind", "quorum", "showVoters"]}
        # The same values again are fine; only ben's vote is there.
        assert made["id"] in self.update(made["id"], kind="ranked", quorum=3, showVoters=True)["updated"]
        bad = self.engine("set", create={"n": {"question": "Q", "options": ["a", "b"], "kind": "poll", "quorum": 0, "showVoters": "yes"}})
        assert bad["notCreated"]["n"]["properties"] == ["kind", "quorum", "showVoters"]

    def test_single_and_multi_still_switch_after_votes(self):
        made = self.make_poll(multi=True)
        dosa, pizza, _ = (o["id"] for o in made["options"])
        self.vote(made["id"], dosa, pizza, user="ben")
        single = self.update(made["id"], multi=False)["updated"][made["id"]]
        assert single["kind"] == "single" and single["othersVoted"] == 0  # ben picked two: he chooses again
        assert self.update(made["id"], kind="multi")["updated"][made["id"]]["kind"] == "multi"

    def test_named_voters(self):
        made = self.private(showVoters=True)
        lisbon = made["options"][0]["id"]
        self.vote(made["id"], lisbon, user="ben")
        self.vote(made["id"], lisbon, user="cleo")
        assert self.poll(made["id"], user="Dee")["options"][0]["voters"] == ["ben", "cleo"]
        anonymous = self.private()
        self.vote(anonymous["id"], anonymous["options"][0]["id"], user="ben")
        assert "voters" not in self.poll(anonymous["id"])["options"][0]


class TimePollTest(_PlannerPolls):
    def test_slots(self):
        made = self.make_poll("Design review?", slots(9, 14), kind="time")
        assert made["kind"] == "time" and made["multi"] is False
        first, second = made["options"]
        assert first["label"] == "" and second["label"] == ""
        assert first["startsAt"].endswith("09:00:00Z") and first["endsAt"].endswith("10:00:00Z")
        # Ticks like multiple choice.
        assert self.vote(made["id"], first["id"], second["id"], user="ben")["updated"][made["id"]]["myVotes"] == [first["id"], second["id"]]
        stored = self.conn().execute("SELECT allow_multi, kind FROM polls WHERE id = ?", (made["id"],)).fetchone()
        assert tuple(stored) == (1, "time")

    def test_bad_slots(self):
        one = slots(9, 14)
        cases = {
            "plain": ["9am", "2pm"],
            "no_end": [{"startsAt": one[0]["startsAt"]}, one[1]],
            "backwards": [{"startsAt": one[0]["endsAt"], "endsAt": one[0]["startsAt"]}, one[1]],
            "twice": [one[0], dict(one[0])],
        }
        refused = self.engine("set", create={name: {"question": "When?", "options": opts, "kind": "time"} for name, opts in cases.items()})["notCreated"]
        assert {name: refused[name]["properties"] for name in cases} == {name: ["options"] for name in cases}
        # Becoming a time poll needs its slots.
        made = self.make_poll()
        assert self.update(made["id"], kind="time")["notUpdated"][made["id"]] == {
            "type": "invalidProperties", "description": "slots", "properties": ["options"]}
        assert self.update(made["id"], kind="time", options=one)["updated"][made["id"]]["kind"] == "time"


class QuorumTest(_PlannerPolls):
    def test_the_quorum_closes_and_decides(self):
        made = self.private(quorum=2, closesAt=iso(datetime.now(UTC) + timedelta(days=2)))
        lisbon, porto, _ = (o["id"] for o in made["options"])
        self.vote(made["id"], porto, user="ben")
        assert self.poll(made["id"])["decided"] is False
        self.vote(made["id"], porto, user="cleo")
        done = self.poll(made["id"])
        assert done["decided"] is True and done["result"]["winner"] == porto
        assert datetime.fromisoformat(done["closesAt"].replace("Z", "+00:00")) <= datetime.now(UTC)
        # Voters and the organizer hear it, not the voter who closed it.
        decided = self.kinds("poll.decided")
        assert set(decided) == {"ana", "ben"}
        assert decided["ana"]["title"] == "A poll was decided" and decided["ana"]["body"] == "Offsite city?"
        assert decided["ana"]["url"] == f"/polls?id={made['id']}"
        stored = self.conn().execute("SELECT decided_at, result_json FROM polls WHERE id = ?", (made["id"],)).fetchone()
        assert stored["decided_at"] and json.loads(stored["result_json"])["winner"] == porto
        # Closed: no more votes.
        assert self.vote(made["id"], lisbon, user="Dee")["notUpdated"][made["id"]]["description"] == "closed"

    def test_the_old_routes_count_towards_the_quorum(self):
        from aird.plugins.collab import polls_db

        made = self.private(quorum=1)
        polls_db.cast_vote(self.conn(), made["id"], "ben", [made["options"][0]["id"]])
        assert self.poll(made["id"])["decided"] is True

    def test_not_for_organizers_outside_the_rollout(self):
        from aird.db.config import save_json_server_config

        save_json_server_config(self.db, "planner_preview", {"people": ["ben"]})
        made = self.private(quorum=1)
        self.vote(made["id"], made["options"][0]["id"], user="ben")
        assert self.poll(made["id"])["decided"] is False
        assert self.kinds("poll.decided") == {}

    def test_a_past_deadline_decides_and_reopening_undecides(self):
        made = self.private()
        self.vote(made["id"], made["options"][1]["id"], user="ben")
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        assert set(self.kinds("poll.decided")) == {"ben"}  # ana closed it herself
        assert self.conn().execute("SELECT decided_at FROM polls WHERE id = ?", (made["id"],)).fetchone()[0]
        reopened = self.update(made["id"], closesAt=None)["updated"][made["id"]]
        assert reopened["decided"] is False and reopened["result"] is None
        assert self.conn().execute("SELECT decided_at, result_json FROM polls WHERE id = ?", (made["id"],)).fetchone()[:] == (None, None)


class ClosingTimersTest(_PlannerPolls):
    def setUp(self):
        super().setUp()
        known = mock.patch("aird.next.core.timers.known_kinds", lambda: frozenset({"poll.closing", "booking.reminder"}))
        known.start()
        self.addCleanup(known.stop)

    def pending(self) -> dict[str, dict]:
        rows = self.conn().execute(
            "SELECT dedupe_key, due_at, payload_json, owner FROM next_timers WHERE kind = 'poll.closing' AND state = 'pending'"
        ).fetchall()
        return {str(r[0]).split(":", 1)[1]: {"due": r[1], "payload": json.loads(r[2]), "owner": r[3]} for r in rows}

    def test_scheduled_moved_and_cleared(self):
        closes = (datetime.now(UTC) + timedelta(days=3)).replace(microsecond=0)
        made = self.private(closesAt=iso(closes))
        timers = self.pending()
        assert set(timers) == {"day", "hour", "close"}
        assert timers["day"]["due"] == iso(closes - timedelta(days=1)) and timers["close"]["due"] == iso(closes)
        assert timers["hour"]["payload"] == {"pollId": made["id"], "when": "hour", "closesAt": iso(closes)}
        assert timers["close"]["owner"] == "ana"
        later = closes + timedelta(days=1)
        self.update(made["id"], closesAt=iso(later))
        assert {when: t["due"] for when, t in self.pending().items()} == {
            "day": iso(later - timedelta(days=1)), "hour": iso(later - timedelta(hours=1)), "close": iso(later)}
        # Soon: only the hour's reminder still lies ahead … and with no deadline, none.
        soon = (datetime.now(UTC) + timedelta(hours=5)).replace(microsecond=0)
        self.update(made["id"], closesAt=iso(soon))
        assert set(self.pending()) == {"hour", "close"}
        self.update(made["id"], closesAt=None)
        assert self.pending() == {}

    def test_what_the_timers_do(self):
        closes = NOW + timedelta(days=1)
        made = self.private(closesAt=iso(datetime.now(UTC) + timedelta(days=5)))
        # Vote while the poll is open by the real clock; only then give it the pinned deadline.
        self.vote(made["id"], made["options"][0]["id"], user="ben")
        conn = self.conn()
        conn.execute("UPDATE polls SET closes_at = ? WHERE id = ?", (closes.isoformat(), made["id"]))
        conn.commit()
        payload = {"pollId": made["id"], "when": "day", "closesAt": iso(closes)}
        assert planner.run_closing(conn, payload, now=NOW) == "told 3"
        closing = self.kinds("poll.closing")
        assert set(closing) == {"ana", "cleo", "Dee"}  # ben voted; the organizer hasn't voted yet either
        assert closing["cleo"]["title"] == "A poll closes soon" and closing["cleo"]["body"] == "Offsite city?"
        assert planner.run_closing(conn, {**payload, "closesAt": "2030-01-01T00:00:00Z"}, now=NOW) == "moved"
        from aird.next.core.timers import TimerDefer

        with pytest.raises(TimerDefer):
            planner.run_closing(conn, {**payload, "when": "close"}, now=NOW)
        after = closes + timedelta(seconds=5)
        assert planner.run_closing(conn, {**payload, "when": "close"}, now=after) == "decided-now"
        assert set(self.kinds("poll.decided")) == {"ana", "ben"}
        assert planner.run_closing(conn, {**payload, "when": "close"}, now=after) == "decided"
        assert planner.run_closing(conn, {**payload, "when": "hour"}, now=after) == "closed"
        assert planner.run_closing(conn, {"pollId": "missing-poll", "when": "day"}, now=after) == "gone"

    def test_deleting_the_poll_takes_its_timers(self):
        made = self.private(closesAt=iso(datetime.now(UTC) + timedelta(days=3)))
        assert len(self.pending()) == 3
        self.engine("set", destroy=[made["id"]])
        assert self.pending() == {}

    def test_without_the_timer_kind_polls_still_work(self):
        with mock.patch("aird.next.core.timers.known_kinds", lambda: frozenset({"booking.reminder"})):
            made = self.private(closesAt=iso(datetime.now(UTC) + timedelta(days=3)))
        assert made["closesAt"] and self.pending() == {}

    def test_the_package_hands_the_timer_kind_over(self):
        from aird.next import polls

        assert set(polls.timer_handlers()) == {"poll.closing"}


class RemindTest(_PlannerPolls):
    def remind(self, poll_id: str, user: str = "ana", body: dict | None = None):
        return self.call(f"/api/next/polls/{poll_id}/remind", "POST", body or {}, user=user)

    def test_remind_people_who_have_not_voted_once_an_hour(self):
        made = self.private()
        self.vote(made["id"], made["options"][0]["id"], user="ben")
        moment = datetime.now(UTC).replace(microsecond=0)
        with mock.patch.object(planner, "_now", lambda now=None: moment):
            code, data = self.remind(made["id"])
            assert code == 200 and data == {"sent": 2, "nextAt": iso(moment + timedelta(hours=1))}
            reminded = self.kinds("poll.remind")
            assert set(reminded) == {"cleo", "Dee"}
            assert reminded["cleo"]["title"] == "ana asked for your vote" and reminded["cleo"]["body"] == "Offsite city?"
            assert reminded["cleo"]["actors"] == ["ana"]
            code, data = self.remind(made["id"])
            assert code == 429 and data["error"] == "too_soon" and data["retryAt"] == iso(moment + timedelta(hours=1))
        with mock.patch.object(planner, "_now", lambda now=None: moment + timedelta(hours=1, seconds=1)):
            assert self.remind(made["id"])[0] == 200

    def test_who_may_remind(self):
        made = self.private()
        assert self.remind(made["id"], user="ben")[1]["error"] == "forbidden"
        assert self.remind(made["id"], user="adam")[0] in (401, 404)
        assert self.remind("nonexistent-id")[1]["error"] == "not_found"
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        assert self.remind(made["id"])[1]["error"] == "closed"

    def test_an_encrypted_poll_says_general_words_and_carries_the_device_push(self):
        made = self.private()
        sealed_push = {"v": 1, "space": f"poll:{made['id']}", "e": 1, "iv": "aaaa", "ct": "bbbb"}
        with mock.patch("aird.next.polls.e2ee.is_e2e", lambda _conn, poll_id: True), mock.patch(
            "aird.next.keys.sealed_push", lambda value: value
        ):
            assert self.remind(made["id"], body={"push": sealed_push})[0] == 200
        reminded = self.kinds("poll.remind")
        assert reminded["cleo"]["body"] == "Open it to vote" and reminded["cleo"]["sealed"] == sealed_push


class _FakeCalendarJmap:
    """Stalwart for the organizer, as booking's tests answer."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def jmap_session(self, address, secret):
        from aird.next.calendar.jmap import CALENDARS, PRINCIPALS

        return "http://127.0.0.1:28080/jmap/", {
            "primaryAccounts": {CALENDARS: "c"},
            "accounts": {"c": {"accountCapabilities": {PRINCIPALS: {"currentUserPrincipalId": "p7"}}}},
        }

    def jmap_user(self, address, secret, using, calls, *, api=None):
        out = []
        for name, args, cid in calls:
            self.calls.append((name, args))
            if name == "Calendar/get":
                out.append((name, {"list": [{"id": "b", "isDefault": True, "timeZone": "Asia/Kolkata"}]}, cid))
            elif name == "CalendarEvent/set":
                out.append((name, {"created": {"poll": {"id": "ev9"}}}, cid))
            else:
                out.append((name, {"list": []}, cid))
        return out


class EventTest(_PlannerPolls):
    def setUp(self):
        super().setUp()
        self.flags_on = {"polls", "planner", "calendar"}
        from aird.next.polls.event import PollEventCalendar

        self.fake = _FakeCalendarJmap()
        addresses = {"ana": "ana@example.com", "ben": "ben@example.com", "cleo": "cleo@example.com"}
        cal = PollEventCalendar(
            credentials=lambda person: (addresses[person], "secret") if person in addresses else None,
            base_url=lambda: "http://127.0.0.1:28080",
            client_factory=lambda base: self.fake,
        )
        patcher = mock.patch("aird.next.polls.event.calendar", lambda: cal)
        patcher.start()
        self.addCleanup(patcher.stop)

    def event(self, poll_id: str, body: dict, user: str = "ana"):
        return self.call(f"/api/next/polls/{poll_id}/event", "POST", body, user=user)

    def test_the_slot_becomes_an_event_inviting_its_voters(self):
        made = self.private(kind="time", options=slots(9, 14))
        nine, two = (o["id"] for o in made["options"])
        self.vote(made["id"], nine, two, user="ben")
        self.vote(made["id"], nine, user="cleo")
        self.vote(made["id"], nine, user="Dee")  # no mailbox: left out
        self.vote(made["id"], two)
        assert self.event(made["id"], {"optionId": nine, "title": "Design review"})[1]["error"] == "open"
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        code, data = self.event(made["id"], {"optionId": nine, "title": "  Design   review "})
        assert (code, data) == (200, {"eventId": "ev9", "optionId": nine, "again": False})
        name, args = self.fake.calls[-1]
        assert name == "CalendarEvent/set" and args["sendSchedulingMessages"] is True
        body = args["create"]["poll"]
        assert body["title"] == "Design review" and body["duration"] == "PT1H" and body["freeBusyStatus"] == "busy"
        assert body["uid"] == f"aird-poll-{made['id']}-{nine}@example.com"
        people = {p["email"]: p for p in body["participants"].values()}
        assert set(people) == {"ana@example.com", "ben@example.com", "cleo@example.com"}
        assert people["ana@example.com"]["roles"]["owner"] is True and people["ben@example.com"]["participationStatus"] == "needs-action"
        # Asked again: the same event, nothing new made; one event per poll, whatever the slot.
        calls = len(self.fake.calls)
        assert self.event(made["id"], {"optionId": nine, "title": "Design review"})[1] == {"eventId": "ev9", "optionId": nine, "again": True}
        assert self.event(made["id"], {"optionId": two, "title": "Design review"})[1] == {"eventId": "ev9", "optionId": nine, "again": True}
        assert self.event(made["id"], {"title": "Design review"})[1] == {"eventId": "ev9", "optionId": nine, "again": True}
        assert len(self.fake.calls) == calls

    def guests(self) -> set[str]:
        name, args = self.fake.calls[-1]
        assert name == "CalendarEvent/set"
        return {p["email"] for p in args["create"]["poll"]["participants"].values()} - {"ana@example.com"}

    def test_without_a_slot_the_winner(self):
        made = self.private(kind="time", options=slots(9, 14))
        nine, two = (o["id"] for o in made["options"])
        self.vote(made["id"], nine, two, user="ben")
        self.vote(made["id"], two, user="cleo")
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        assert self.event(made["id"], {"title": "Design review"})[1] == {"eventId": "ev9", "optionId": two, "again": False}
        assert self.guests() == {"ben@example.com", "cleo@example.com"}

    def test_nobody_voted_the_organizer_picks_and_the_polls_people_are_invited(self):
        made = self.private(kind="time", options=slots(9, 14))
        nine, two = (o["id"] for o in made["options"])
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        assert self.poll(made["id"])["result"]["winner"] is None
        # No winner to fall back on.
        code, data = self.event(made["id"], {"title": "Design review"})
        assert (code, data["error"], data["detail"]) == (422, "malformed", "optionId")
        code, data = self.event(made["id"], {"optionId": two, "title": "Design review"})
        assert (code, data) == (200, {"eventId": "ev9", "optionId": two, "again": False})
        name, args = self.fake.calls[-1]
        assert args["create"]["poll"]["uid"] == f"aird-poll-{made['id']}-{two}@example.com"
        # The poll's people (Dee has no mailbox); adam, who can't open it, is never asked.
        assert self.guests() == {"ben@example.com", "cleo@example.com"}
        assert args["sendSchedulingMessages"] is True

    def test_a_tie_the_organizer_picks_either_slot(self):
        made = self.private(kind="time", options=slots(9, 14))
        nine, two = (o["id"] for o in made["options"])
        self.vote(made["id"], nine, user="ben")
        self.vote(made["id"], two, user="cleo")
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        assert self.event(made["id"], {"optionId": two, "title": "Design review"})[1]["optionId"] == two
        assert self.guests() == {"cleo@example.com"}

    def test_nobody_picked_that_slot_or_its_voters_left(self):
        made = self.private(kind="time", options=slots(9, 14), people=["ben", "cleo"])
        nine, two = (o["id"] for o in made["options"])
        self.vote(made["id"], nine, user="ben")
        self.vote(made["id"], two, user="cleo")
        # ben is taken off the poll's people: he can't open it any more.
        self.update(made["id"], people=["cleo"])
        assert self.conn().execute("SELECT 1 FROM poll_votes WHERE poll_id = ? AND username = 'ben'", (made["id"],)).fetchone()
        self.update(made["id"], closesAt="2020-01-01T00:00:00Z")
        # Nobody who can still open it picked 9:00: the people it is for now.
        assert self.event(made["id"], {"optionId": nine, "title": "Design review"})[0] == 200
        assert self.guests() == {"cleo@example.com"}
        # A public poll is for the people it was shared with, not for everyone who could open it.
        public = self.make_poll("Retro?", slots(9, 14), kind="time")
        self.update(public["id"], closesAt="2020-01-01T00:00:00Z")
        assert self.event(public["id"], {"optionId": public["options"][1]["id"], "title": "Retro"})[0] == 200
        assert self.guests() == set()
        assert self.fake.calls[-1][1]["sendSchedulingMessages"] is False

    def test_refusals(self):
        plain = self.private()
        self.update(plain["id"], closesAt="2020-01-01T00:00:00Z")
        assert self.event(plain["id"], {"optionId": plain["options"][0]["id"], "title": "T"})[1]["error"] == "not_time"
        timed = self.private(kind="time", options=slots(9, 14))
        self.update(timed["id"], closesAt="2020-01-01T00:00:00Z")
        assert self.event(timed["id"], {"optionId": "nope-nope", "title": "T"})[1]["detail"] == "optionId"
        # Only that poll's own time options: another poll's option, or a number, is refused the same way.
        other = self.private(kind="time", options=slots(9, 14))
        assert self.event(timed["id"], {"optionId": other["options"][0]["id"], "title": "T"})[1]["detail"] == "optionId"
        assert self.event(timed["id"], {"optionId": 7, "title": "T"})[1]["detail"] == "optionId"
        assert self.event(plain["id"], {"title": "T"})[1]["error"] == "not_time"
        assert self.event(timed["id"], {"optionId": timed["options"][0]["id"], "title": " "})[1]["detail"] == "title"
        assert self.event(timed["id"], {"optionId": timed["options"][0]["id"], "title": "T"}, user="ben")[1]["error"] == "forbidden"
        self.flags_on = {"polls", "planner"}
        assert self.event(timed["id"], {"optionId": timed["options"][0]["id"], "title": "T"})[1]["detail"] == "calendar"


class OldRoutesTest(_PlannerPolls):
    def test_old_app_edits_leave_ranked_and_time_polls_whole(self):
        from aird.plugins.collab import polls_db

        made = self.private(kind="time", options=slots(9, 14))
        conn = self.conn()
        assert polls_db.update_poll(conn, made["id"], "ana", options=["a", "b"]) is None
        assert polls_db.update_poll(conn, made["id"], "ana", allow_multi=False) is None
        detail = polls_db.update_poll(conn, made["id"], "ana", question="When shall we meet?")
        assert detail["question"] == "When shall we meet?"
        # The old app sees each slot's time where there is no label.
        assert detail["options"][0]["label"].endswith("UTC") and "\u2013" in detail["options"][0]["label"]


class SealedTimePollTest(_PlannerPolls):
    def setUp(self):
        super().setUp()
        self.flags_on = {"polls", "planner", "e2ee"}
        from aird.next.keys.schema import ensure_schema

        conn = sqlite3.connect(constants.DB_PATH)
        ensure_schema(conn)
        conn.execute("INSERT INTO e2e_accounts (username, state, keyring_json, created_at, updated_at) VALUES ('ana', 'on', '{}', 1, 1)")
        conn.commit()
        conn.close()

    def test_slots_are_plain_and_labels_sealed_or_empty(self):
        code, data = self.call("/api/next/polls/e2ee/claim", "POST", {})
        poll_id = data["id"]
        conn = self.conn()
        conn.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) VALUES (?, 'poll', ?, 'e2e', 1, 1, 1, 1)",
            (f"poll:{poll_id}", poll_id),
        )
        conn.commit()
        sealed = f"e2e1.1.{secrets.token_urlsafe(12)}.{secrets.token_urlsafe(24)}"
        two = slots(9, 14)
        plain = [{**two[0], "id": "slot-aaaa", "label": "Morning"}, {**two[1], "id": "slot-bbbb"}]
        refused = self.engine("set", create={"n": {"id": poll_id, "question": sealed, "options": plain, "kind": "time"}})
        assert refused["notCreated"]["n"]["description"] == "plain_rejected"
        good = [{**two[0], "id": "slot-aaaa", "label": sealed}, {**two[1], "id": "slot-bbbb", "label": ""}]
        made = self.engine("set", create={"n": {"id": poll_id, "question": sealed, "options": good, "kind": "time"}})["created"]["n"]
        assert made["e2e"] is True and made["kind"] == "time"
        assert [o["label"] for o in made["options"]] == [sealed, ""]
        assert made["options"][1]["startsAt"] == two[1]["startsAt"]
