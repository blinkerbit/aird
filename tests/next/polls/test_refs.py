"""References in Polls: mentions in the question, #tags, deleting, and groups on a poll's people.

A temp database with real chat groups (tests.next.tags.support); notifications,
pushes and live frames are recorded, never sent.
"""

from __future__ import annotations

from contextlib import ExitStack
from typing import Any
from unittest import mock

import pytest

from aird.next import flags
from aird.next.polls import records, store
from aird.next.refs import mentions, places, uses
from aird.plugins.collab import polls_db
from tests.next.tags.support import open_env

FLAGS = {"references", "lists", "polls"}


@pytest.fixture
def env(tmp_path):
    from aird.next import lists, polls
    from aird.next.refs import ensure_schema, schema

    for found in open_env(tmp_path):
        with ExitStack() as stack:
            found.published = []

            def publish(username, topic, changed, *, account_id=None):
                found.published.append((username, topic, dict(changed)))
                return True

            stack.enter_context(mock.patch.object(flags, "enabled", lambda name: name in FLAGS))
            stack.enter_context(mock.patch("aird.next.live.publish_state", publish))
            stack.enter_context(mock.patch("aird.next.live.notify", lambda *a, **k: "nid"))
            stack.enter_context(mock.patch("aird.notifications.engine.deliver", lambda **k: "id"))
            stack.enter_context(mock.patch("aird.notifications.engine.enqueue_push", lambda **k: True))
            stack.enter_context(mock.patch("aird.plugins.collab.live.notify_changed", lambda *a, **k: None))
            stack.enter_context(mock.patch("aird.plugins.collab.live.notify_event", lambda *a, **k: None))
            schema.forget_ready()
            lists.ensure_schema(found.db)
            polls.ensure_schema(found.db)
            ensure_schema(found.db)
            yield found


def ctx(env, user: str = "alice") -> store.Ctx:
    return store.Ctx(conn=env.db, main=env.db, username=user)


def make_poll(env, question: str = "Trip dates?", *, user: str = "alice", **props: Any) -> str:
    body = {"question": question, "options": ["Fri", "Sat"], "visibility": "private", **props}
    reply = store.set_(ctx(env, user), "Poll", "me", {"new": body}, None, None)
    assert not reply["notCreated"], reply["notCreated"]
    return str(reply["created"]["new"]["id"])


def edit(env, poll_id: str, *, user: str = "alice", **patch: Any) -> dict[str, Any]:
    return store.set_(ctx(env, user), "Poll", "me", None, {poll_id: patch}, None)


def seen_by(env, user: str) -> list[str]:
    return [r["id"] for r in store.get(ctx(env, user), "Poll", "me", None)["list"]]


def mentions_of(env, username: str) -> list[dict[str, Any]]:
    return env.notes(username, "mention")


def poll_tags(env, poll_id: str) -> list[str]:
    rows = env.db.execute(
        "SELECT t.name FROM user_tag_links l JOIN user_tags t ON t.id = l.tag_id WHERE l.kind = 'poll' AND l.resource_key = ? ORDER BY t.name",
        (poll_id,),
    ).fetchall()
    return [str(r[0]) for r in rows]


def test_a_mention_in_the_question_tells_people_who_can_open_it(env):
    poll_id = make_poll(env, "Where to, @bob and @carol?", people=["bob"])
    [note] = mentions_of(env, "bob")
    assert note["title"] == "alice mentioned you in a poll"
    assert note["body"] == "Where to, bob and carol?"
    assert note["url"] == f"/polls?id={poll_id}"
    assert note["group_key"] == mentions.group_key(places.POLL, poll_id)
    assert mentions_of(env, "carol") == [], "carol can't open the private poll: a mention alone gives no access"
    assert mentions_of(env, "alice") == []


def test_only_mentions_added_in_an_edit_notify(env):
    poll_id = make_poll(env, "Lunch @bob?", visibility="public")
    edit(env, poll_id, question="Lunch @bob? Also @carol")
    assert len(mentions_of(env, "bob")) == 1
    assert len(mentions_of(env, "carol")) == 1


def test_a_mention_removed_within_a_minute_is_taken_back(env):
    poll_id = make_poll(env, "Lunch @bob?", visibility="public")
    assert mentions_of(env, "bob")
    edit(env, poll_id, question="Lunch?")
    assert mentions_of(env, "bob") == []


def test_tags_in_the_question_put_the_tag_on_the_poll(env):
    poll_id = make_poll(env, "Which venue? #urgent")
    assert poll_tags(env, poll_id) == ["urgent"]
    [record] = [r for r in store.get(ctx(env), "Poll", "me", [poll_id])["list"]]
    assert record["tagIds"], "it shows on the poll as one of the organizer's tags"
    edit(env, poll_id, question="Which venue?")
    assert poll_tags(env, poll_id) == []


def test_an_existing_tag_is_used_not_made_again(env):
    tag_id = env.tag("Urgent", "alice")
    poll_id = make_poll(env, "Now? #urgent")
    assert poll_tags(env, poll_id) == ["Urgent"]
    assert env.db.execute("SELECT COUNT(*) FROM user_tags WHERE owner_username = 'alice'").fetchone()[0] == 1
    assert env.db.execute("SELECT tag_id FROM user_tag_links WHERE resource_key = ?", (poll_id,)).fetchone()[0] == tag_id


def test_references_in_the_question_are_linked_from_the_poll(env):
    from aird.plugins.collab import lists_db

    made = lists_db.create_list(env.db, organizer="alice", title="Groceries", kind="todo", visibility="private", items=[])
    slug = env.db.execute("SELECT slug FROM collab_lists WHERE id = ?", (made["id"],)).fetchone()[0]
    poll_id = make_poll(env, f"Shop from $${slug}?")
    [place] = uses.linked_from(env.db, "alice", "list", slug)
    assert place["place_kind"] == places.POLL and place["place_id"] == poll_id
    assert place["title"] == "Shop from Groceries?"


def test_deleting_a_poll_takes_back_mentions_and_references(env):
    poll_id = make_poll(env, "Lunch @bob?", visibility="public")
    with env.db:
        env.db.execute("UPDATE ref_mention_log SET at = at - 120000")
    store.set_(ctx(env), "Poll", "me", None, None, [poll_id])
    assert mentions_of(env, "bob") == []
    assert env.db.execute("SELECT COUNT(*) FROM ref_uses WHERE place_id = ?", (poll_id,)).fetchone()[0] == 0


def test_poll_people_can_be_a_group_with_exceptions(env):
    conv = env.group("Family", ("bob", "carol", "dave"))
    poll_id = make_poll(env, groups=[f"chat:{conv}"], **{"except": ["dave"]})
    assert seen_by(env, "bob") == [poll_id]
    assert seen_by(env, "dave") == []
    assert seen_by(env, "erin") == []
    [record] = store.get(ctx(env), "Poll", "me", [poll_id])["list"]
    assert record["groups"][0]["name"] == "Family" and record["groups"][0]["members"] == 4
    assert record["except"] == ["dave"]
    # Group members vote like people invited.
    row = records.poll_row(env.db, poll_id)
    assert polls_db._user_may_vote(env.db, row, "bob")
    option = record["options"][0]["id"]
    reply = edit(env, poll_id, user="bob", myVotes=[option])
    assert poll_id in reply["updated"]
    # Leaving the chat takes it away.
    env.leave(conv, "bob")
    assert seen_by(env, "bob") == []
    # Taking every group off works too.
    edit(env, poll_id, groups=[])
    assert seen_by(env, "carol") == []


def test_only_groups_you_are_in(env):
    conv = env.group("Family", ("bob", "carol"), by="bob")
    poll_id = make_poll(env, user="dave")
    reply = edit(env, poll_id, user="dave", groups=[f"chat:{conv}"])
    assert reply["notUpdated"][poll_id]["properties"] == ["groups"]


def test_deleting_a_poll_forgets_its_groups(env):
    conv = env.group("Family", ("bob",))
    poll_id = make_poll(env, groups=[f"chat:{conv}"])
    store.set_(ctx(env), "Poll", "me", None, None, [poll_id])
    assert env.db.execute("SELECT COUNT(*) FROM collab_people_groups WHERE item_id = ?", (poll_id,)).fetchone()[0] == 0


def test_chips_refresh_when_a_poll_closes_or_its_question_changes(env):
    from aird.next.polls import live

    poll_id = make_poll(env, "Lunch?", people=["bob"])
    for patch in ({"closesAt": "2020-01-01T00:00:00Z"}, {"question": "Dinner?"}):
        env.published.clear()
        c = ctx(env)
        store.set_(c, "Poll", "me", None, {poll_id: patch}, None)
        live.announce(c)
        refs = {name for name, topic, changed in env.published if topic == "refs" and "poll" in changed}
        assert refs >= {"alice", "bob"}, patch
    env.published.clear()
    c = ctx(env)
    store.set_(c, "Poll", "me", None, {poll_id: {"myVotes": []}}, None)
    live.announce(c)
    assert not [1 for _n, topic, _c in env.published if topic == "refs"]
