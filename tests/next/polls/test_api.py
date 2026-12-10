"""Polls over HTTP: the engine's calls, who sees and votes, edits that keep votes, live updates, search."""

from __future__ import annotations

from aird.plugins.access import PLUGIN_POLLS, SCOPE_NONE, set_assignment
from tests.next.polls.support import PollsHttpTest


def counts(record):
    """Option label -> votes as the reader sees them (others plus their own)."""
    return {o["label"]: o["others"] + (1 if o["id"] in record["myVotes"] else 0) for o in record["options"]}


class GateTest(PollsHttpTest):
    def test_signed_out_flag_off_and_plugin_off(self):
        assert self.call("/api/next/polls/query", "POST", {"type": "Poll", "account": "me"}, user=None) == (401, {"error": "auth_required"})
        self.flags_on = set()
        code, data = self.call("/api/next/polls/query", "POST", {"type": "Poll", "account": "me"})
        assert (code, data["error"]) == (404, "disabled")
        self.flags_on = {"polls"}
        set_assignment(self.db, PLUGIN_POLLS, SCOPE_NONE)
        code, data = self.call("/api/next/polls/query", "POST", {"type": "Poll", "account": "me"})
        assert (code, data["error"]) == (403, "forbidden")

    def test_bad_calls(self):
        assert self.engine("get", type="Nope", ids=None, expect=400)["detail"] == "unknown_type"
        assert self.engine("get", account="ben", ids=None, expect=404)["detail"] == "unknown_account"
        too_many = {f"c{n}": {"question": "x", "options": ["a", "b"]} for n in range(101)}
        assert self.engine("set", create=too_many, expect=413)["error"] == "too_large"


class CreateTest(PollsHttpTest):
    def test_create_query_and_changes(self):
        empty = self.engine("query", withRecords=True)
        assert empty["ids"] == [] and empty["total"] == 0
        since = empty["queryState"]
        made = self.make_poll(options=[{"id": "opt-dosa", "label": "Dosa"}, "  Pizza  "], multi=True)
        assert made["question"] == "Where to eat?" and made["mine"] and made["canEdit"] and made["canShare"]
        assert [o["label"] for o in made["options"]] == ["Dosa", "Pizza"] and made["options"][0]["id"] == "opt-dosa"
        assert made["multi"] is True and made["visibility"] == "public" and made["closesAt"] is None
        assert made["myVotes"] == [] and made["othersVoted"] == 0
        assert made["slug"].startswith("where-to-eat-")
        assert self.engine("changes", sinceState=since)["created"] == [made["id"]]
        assert self.engine("queryChanges", sinceQueryState=since)["added"] == [{"id": made["id"], "index": 0}]
        assert self.engine("changes", sinceState="0000")["cannotCalculateChanges"] is True

    def test_refusals(self):
        bad = self.engine(
            "set",
            create={
                "one": {"question": "Q", "options": ["Only"]},
                "same": {"question": "Q", "options": ["Tea", "tea "]},
                "odd": {"question": " ", "options": ["a", "b"], "colour": "red", "myVotes": []},
                "late": {"question": "Q", "options": ["a", "b"], "closesAt": "2020-01-01T00:00:00Z"},
                "nobody": {"question": "Q", "options": ["a", "b"], "visibility": "private", "people": ["nobody"]},
            },
        )["notCreated"]
        assert bad["one"]["properties"] == ["options"] and bad["same"]["properties"] == ["options"]
        assert bad["odd"]["properties"] == ["colour", "myVotes", "question"]
        assert bad["late"]["properties"] == ["closesAt"] and bad["nobody"]["properties"] == ["people"]
        first = self.make_poll(options=[{"id": "shared-id", "label": "a"}, "b"])
        taken = self.engine("set", create={"x": {"question": "Q", "options": [{"id": "shared-id", "label": "a"}, "b"]}})
        assert taken["notCreated"]["x"]["properties"] == ["options"]
        assert self.ids() == [first["id"]]


class VoteTest(PollsHttpTest):
    def test_votes_counts_and_taking_back(self):
        poll = self.make_poll()
        dosa, pizza, thali = (o["id"] for o in poll["options"])
        self.told.clear()
        voted = self.vote(poll["id"], pizza, user="ben")["updated"][poll["id"]]
        assert voted["myVotes"] == [pizza] and voted["othersVoted"] == 0 and counts(voted)["Pizza"] == 1
        assert self.told == [(poll["id"], "ben", "Voted", {"ana"})]
        mine = self.poll(poll["id"])
        assert mine["myVotes"] == [] and mine["othersVoted"] == 1 and counts(mine) == {"Dosa": 0, "Pizza": 1, "Thali": 0}

        # Ben moves his vote; a single-choice poll takes one option.
        assert self.vote(poll["id"], thali, user="ben")["updated"][poll["id"]]["myVotes"] == [thali]
        two = self.vote(poll["id"], dosa, pizza, user="ben")["notUpdated"][poll["id"]]
        assert two == {"type": "invalidProperties", "properties": ["myVotes"]}
        unknown = self.vote(poll["id"], "nope", user="ben")["notUpdated"][poll["id"]]
        assert unknown["properties"] == ["myVotes"]

        # Ana votes for herself: no notification; Ben takes his vote back.
        self.told.clear()
        self.vote(poll["id"], dosa)
        assert self.told == []
        assert self.vote(poll["id"], user="ben")["updated"][poll["id"]]["myVotes"] == []
        assert counts(self.poll(poll["id"])) == {"Dosa": 1, "Pizza": 0, "Thali": 0}

    def test_multi_choice_and_closing(self):
        poll = self.make_poll(multi=True)
        dosa, pizza, _thali = (o["id"] for o in poll["options"])
        assert self.vote(poll["id"], dosa, pizza, user="ben")["updated"][poll["id"]]["myVotes"] == [dosa, pizza]
        assert self.poll(poll["id"])["othersVoted"] == 1

        # Closing now: no more votes, until it reopens.
        self.update(poll["id"], closesAt="2020-01-01T00:00:00+00:00")
        assert self.poll(poll["id"])["closesAt"] == "2020-01-01T00:00:00Z"
        closed = self.vote(poll["id"], dosa, user="cleo")["notUpdated"][poll["id"]]
        assert closed == {"type": "forbidden", "description": "closed"}
        self.update(poll["id"], closesAt=None)
        assert self.vote(poll["id"], dosa, user="cleo")["updated"][poll["id"]]["myVotes"] == [dosa]
        assert self.update(poll["id"], closesAt="soon")["notUpdated"][poll["id"]]["properties"] == ["closesAt"]


class AccessTest(PollsHttpTest):
    def test_private_polls_people_and_tags(self):
        self.told.clear()
        private = self.make_poll("Team lunch?", visibility="private", people=["BEN", "Dee"])
        assert private["people"] == ["ben", "Dee"] and private["visibility"] == "private"
        assert self.told == [(private["id"], "ana", "Shared with you", {"ben", "Dee"})]
        assert self.ids(user="ben") == [private["id"]] and self.ids(user="cleo") == []
        assert self.poll(private["id"], user="ben")["canShare"] is False
        assert self.vote(private["id"], private["options"][0]["id"], user="cleo")["notUpdated"][private["id"]]["type"] == "notFound"

        # Cleo is on one of Ana's tags; linking the tag to the poll lets her in.
        from aird.db.user_tags import create_tag

        tag = create_tag(self.db, owner_username="ana", name="lunch-crew", members=["cleo"])
        self.update(private["id"], tagIds=[tag["id"]])
        assert self.poll(private["id"])["tagIds"] == [tag["id"]]
        assert self.ids(user="cleo") == [private["id"]]
        assert self.vote(private["id"], private["options"][0]["id"], user="cleo")["updated"][private["id"]]["myVotes"]
        assert self.poll(private["id"], user="cleo")["tagIds"] == []

        # Only the organizer edits or deletes.
        refused = self.update(private["id"], user="ben", question="Mine now")["notUpdated"][private["id"]]
        assert refused["type"] == "forbidden"
        assert self.engine("set", user="ben", destroy=[private["id"]])["notDestroyed"][private["id"]]["type"] == "forbidden"

        # Going public drops the people list; Dee no longer on it is told.
        self.published.clear()
        self.update(private["id"], visibility="public")
        assert self.poll(private["id"])["people"] == []
        assert {"ben", "Dee"} <= {name for name, *_rest in self.published}


class EditTest(PollsHttpTest):
    def test_edits_keep_votes_where_they_can(self):
        poll = self.make_poll(multi=True)
        dosa, pizza, thali = (o["id"] for o in poll["options"])
        self.vote(poll["id"], dosa, pizza, user="ben")
        self.vote(poll["id"], pizza, user="cleo")

        # Rename Dosa, drop Thali, add Biryani: Dosa keeps its vote.
        edited = self.update(
            poll["id"],
            question="Where to eat on Friday?",
            options=[{"id": dosa, "label": "Masala dosa"}, {"id": pizza, "label": "Pizza"}, "Biryani"],
        )["updated"][poll["id"]]
        assert edited["question"] == "Where to eat on Friday?"
        assert counts(edited) == {"Masala dosa": 1, "Pizza": 2, "Biryani": 0}
        assert thali not in {o["id"] for o in edited["options"]}

        # One choice now: Ben picked two, so he chooses again; Cleo's vote stays.
        single = self.update(poll["id"], multi=False)["updated"][poll["id"]]
        assert counts(single) == {"Masala dosa": 0, "Pizza": 1, "Biryani": 0}
        assert self.poll(poll["id"], user="ben")["myVotes"] == []

    def test_delete(self):
        poll = self.make_poll(visibility="private", people=["ben"])
        self.published.clear()
        self.fanned.clear()
        assert self.engine("set", destroy=[poll["id"]])["destroyed"] == [poll["id"]]
        assert self.ids() == [] and self.ids(user="ben") == []
        # Old pages heard while the poll was still there; Ben's tabs hear too.
        assert self.fanned == [("poll", poll["id"], True)]
        assert {name for name, *_rest in self.published} == {"ana", "ben"}
        assert self.db.execute("SELECT COUNT(*) FROM poll_options WHERE poll_id = ?", (poll["id"],)).fetchone()[0] == 0


class LiveTest(PollsHttpTest):
    def test_who_hears_about_a_vote(self):
        from aird.next.polls import live

        area = live.area()
        assert area.authorize("cleo", None) and not area.authorize("cleo", "x")
        public = self.make_poll()
        private = self.make_poll("Secret?", visibility="private", people=["ben"])
        area.on_subscribe("cleo", frozenset())
        self.published.clear()
        self.vote(public["id"], public["options"][0]["id"], user="ben")
        heard = {name for name, topic, changed, account in self.published if topic == "polls" and account == "me" and "Poll" in changed}
        assert heard == {"ana", "ben", "cleo"}
        self.published.clear()
        self.vote(private["id"], private["options"][0]["id"], user="ben")
        assert {name for name, *_rest in self.published} == {"ana", "ben"}
        # Old pages get the old frame; the new topic went out already, so not a second time.
        assert self.fanned_new_topics and not any(self.fanned_new_topics)

        # A change through the old page or chat (notify_changed calls this) reaches the same people.
        from aird.plugins.collab.schema import collab_conn

        conn = collab_conn()
        try:
            self.published.clear()
            live.changed_elsewhere(conn, public["id"])
            assert {name for name, *_rest in self.published} == {"ana", "cleo"}
            self.published.clear()
            live.changed_elsewhere(conn, private["id"])
            live.changed_elsewhere(conn, "no-such-poll")
            assert {name for name, *_rest in self.published} == {"ana", "ben"}
        finally:
            conn.close()
        assert all(topic == "polls" and account == "me" for _name, topic, _c, account in self.published)


class SearchTest(PollsHttpTest):
    def test_search(self):
        lunch = self.make_poll("Lunch on Friday?", options=["Dosa", "Pizza"])
        self.make_poll("Secret plans", options=["Dosa", "Tea"], user="ben", visibility="private")
        code, data = self.call("/api/next/polls/search?q=dosa")
        assert code == 200 and [hit["id"] for hit in data["hits"]] == [lunch["id"]]
        assert self.call("/api/next/polls/search?q=friday")[1]["hits"][0]["question"] == "Lunch on Friday?"
        assert self.call("/api/next/polls/search?q=d")[1] == {"hits": []}
