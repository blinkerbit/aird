"""References in Lists: mentions in lines and notes, the line's people, #tags as labels, Undo, deleting, copies and groups.

A temp database with real chat groups (tests.next.tags.support); notifications,
pushes and live frames are recorded, never sent.
"""

from __future__ import annotations

from contextlib import ExitStack
from typing import Any
from unittest import mock

import pytest

from aird.next import flags
from aird.next.lists import refs as line_refs
from aird.next.lists import store
from aird.next.refs import mentions, places, registry, uses
from aird.next.tags import groups
from aird.plugins.collab import lists_db
from tests.next.tags.support import open_env

FLAGS = {"references", "lists", "polls"}


@pytest.fixture
def env(tmp_path):
    from aird.next import lists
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
            schema.forget_ready()
            lists.ensure_schema(found.db)
            ensure_schema(found.db)
            yield found


def ctx(env, user: str = "alice") -> store.Ctx:
    return store.Ctx(conn=env.db, main=env.db, username=user)


def make_list(env, title: str = "Groceries", *, user: str = "alice", **props: Any) -> str:
    reply = store.set_(ctx(env, user), "List", "me", {"new": {"title": title, "visibility": "private", **props}}, None, None)
    assert not reply["notCreated"], reply["notCreated"]
    return str(reply["created"]["new"]["id"])


def items(env, list_id: str, *, user: str = "alice", create=None, update=None, destroy=None, sent_at=None) -> dict[str, Any]:
    return store.set_(ctx(env, user), "ListItem", list_id, create, update, destroy, sent_at)


def add_line(env, list_id: str, text: str, *, user: str = "alice", item_id: str = "line-0001", **props: Any) -> str:
    reply = items(env, list_id, user=user, create={item_id: {"id": item_id, "text": text, "order": "a", **props}})
    assert not reply["notCreated"], reply["notCreated"]
    return item_id


def line(env, list_id: str, item_id: str, *, user: str = "alice") -> dict[str, Any] | None:
    found = store.get(ctx(env, user), "ListItem", list_id, [item_id])["list"]
    return found[0] if found else None


def mentions_of(env, username: str) -> list[dict[str, Any]]:
    return env.notes(username, "mention")


def age_mentions(env, seconds: int = 120) -> None:
    """As if the mentions were made *seconds* ago (past the minute in which they're taken back)."""
    with env.db:
        env.db.execute("UPDATE ref_mention_log SET at = at - ?", (seconds * 1000,))
        env.db.execute("UPDATE next_list_mention_people SET at = at - ?", (seconds * 1000,))


# --------------------------------------------------------------------------- mentions


def test_a_mention_in_a_line_adds_the_person_and_tells_them(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Buy milk @bob")
    assert line(env, list_id, item_id)["members"] == ["bob"]
    [note] = mentions_of(env, "bob")
    assert note["title"] == "alice mentioned you in Groceries"
    assert note["body"] == "Buy milk bob"
    assert note["url"] == f"/lists?id={list_id}&note={item_id}"
    assert note["group_key"] == mentions.group_key(places.LINE, item_id)
    # Now on the line's people: bob can open the list and edit the line.
    row = lists_db.get_list(env.db, list_id)
    assert row is not None
    assert line(env, list_id, item_id, user="bob") is not None
    reply = items(env, list_id, user="bob", update={item_id: {"text": "Buy milk @bob, done"}})
    assert item_id in reply["updated"]


def test_a_mention_in_the_notes_counts_too(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Plan trip")
    items(env, list_id, update={item_id: {"notes": "ask @carol about dates"}})
    assert line(env, list_id, item_id)["members"] == ["carol"]
    [note] = mentions_of(env, "carol")
    assert note["body"] == "Plan trip"


def test_only_new_mentions_notify_and_never_the_writer(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "@alice @bob")
    assert mentions_of(env, "alice") == []
    assert line(env, list_id, item_id)["members"] == ["bob"]
    items(env, list_id, update={item_id: {"text": "@alice @bob, and @carol"}})
    assert len(mentions_of(env, "bob")) == 1
    assert len(mentions_of(env, "carol")) == 1


def test_the_same_person_twice_is_one_notification_and_one_member(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "@bob and @bob again", notes="and @bob")
    assert len(mentions_of(env, "bob")) == 1
    assert line(env, list_id, item_id)["members"] == ["bob"]


def test_removed_within_a_minute_takes_back_and_takes_off(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Call @bob")
    assert mentions_of(env, "bob")
    items(env, list_id, update={item_id: {"text": "Call"}})
    assert mentions_of(env, "bob") == []
    assert line(env, list_id, item_id)["members"] == []


def test_removed_later_keeps_the_notification_and_the_person(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Call @bob")
    age_mentions(env)
    items(env, list_id, update={item_id: {"text": "Call"}})
    assert len(mentions_of(env, "bob")) == 1
    assert line(env, list_id, item_id)["members"] == ["bob"]


def test_people_added_by_hand_stay_when_a_mention_goes(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Call", members=["bob"])
    items(env, list_id, update={item_id: {"text": "Call @bob"}})
    items(env, list_id, update={item_id: {"text": "Call"}})
    assert line(env, list_id, item_id)["members"] == ["bob"]


def test_undo_of_an_edit_takes_the_notification_back(env):
    """The engine's Undo sends the text as it was: the mention goes, and so does its notification."""
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Milk")
    items(env, list_id, update={item_id: {"text": "Milk @bob"}})
    assert mentions_of(env, "bob")
    items(env, list_id, update={item_id: {"text": "Milk"}})
    assert mentions_of(env, "bob") == []


def test_a_mention_of_someone_who_cannot_open_the_list_needs_an_editor(env):
    """A line member edits only their line: they can't add people, so nobody new is told."""
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Task", members=["bob"])
    items(env, list_id, user="bob", update={item_id: {"text": "Task for @carol"}})
    assert line(env, list_id, item_id)["members"] == ["bob"]
    assert mentions_of(env, "carol") == []


def test_people_who_can_open_the_list_are_told_without_being_added_twice(env):
    list_id = make_list(env, participants=["bob"])
    item_id = add_line(env, list_id, "@bob")
    assert len(mentions_of(env, "bob")) == 1
    assert line(env, list_id, item_id)["members"] == ["bob"]


def test_the_owner_is_never_put_on_a_line(env):
    list_id = make_list(env, participants=["bob"])
    item_id = add_line(env, list_id, "for @alice", user="bob")
    assert line(env, list_id, item_id)["members"] == []
    [note] = mentions_of(env, "alice")
    assert note["title"] == "bob mentioned you in Groceries"


def test_references_off_still_adds_people_but_tells_nobody(env):
    FLAGS.discard("references")
    try:
        list_id = make_list(env)
        item_id = add_line(env, list_id, "Call @bob")
    finally:
        FLAGS.add("references")
    assert mentions_of(env, "bob") == []
    assert line(env, list_id, item_id)["members"] == ["bob"]


# --------------------------------------------------------------------------- groups


def test_a_group_mention_puts_the_group_on_the_line(env):
    conv = env.group("Family", ("bob", "carol"))
    family = registry.mint(env.db, kind="group", target_id=f"chat:{conv}", owner="", title="Family")
    list_id = make_list(env)
    item_id = add_line(env, list_id, f"Dinner @@{family}")
    record = line(env, list_id, item_id)
    assert [g["id"] for g in record["groups"]] == [f"chat:{conv}"]
    assert record["groups"][0]["members"] == 3
    assert "people" not in record["groups"][0], "line records are the same for every reader: no names"
    assert {n["username"] for n in env.db.execute("SELECT username FROM notifications WHERE kind = 'mention'")} == {"bob", "carol"}
    assert lists_db._is_item_member(env.db, item_id, "carol")
    # Removed within a minute: the group comes off and the notifications go.
    items(env, list_id, update={item_id: {"text": "Dinner"}})
    assert line(env, list_id, item_id)["groups"] == []
    assert mentions_of(env, "carol") == []


def test_a_group_you_are_not_in_is_not_added(env):
    conv = env.group("Family", ("bob", "carol"), by="bob")
    family = registry.mint(env.db, kind="group", target_id=f"chat:{conv}", owner="", title="Family")
    list_id = make_list(env, user="dave")
    item_id = add_line(env, list_id, f"@@{family}", user="dave")
    assert line(env, list_id, item_id, user="dave")["groups"] == []
    assert mentions_of(env, "bob") == []


def test_list_people_can_be_a_group_with_exceptions(env):
    conv = env.group("Family", ("bob", "carol"))
    list_id = make_list(env, groups=[f"chat:{conv}"], **{"except": ["carol"]})
    bob = store.all_records(ctx(env, "bob"), "List", "me")
    assert [r["id"] for r in bob] == [list_id]
    [shown] = [r for r in store.all_records(ctx(env, "alice"), "List", "me") if r["id"] == list_id]
    assert shown["groups"][0]["name"] == "Family" and shown["groups"][0]["members"] == 3
    assert shown["groups"][0]["people"] == ["alice", "bob", "carol"], "alice is in Family, so she sees the names"
    assert shown["except"] == ["carol"]
    assert store.all_records(ctx(env, "carol"), "List", "me") == []
    # Group members edit like people invited.
    row = lists_db.get_list(env.db, list_id)
    assert row is not None
    assert lists_db._user_may_edit_items(env.db, env.db.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone(), "bob")
    # Only the owner changes the people.
    reply = store.set_(ctx(env, "bob"), "List", "me", None, {list_id: {"groups": []}}, None)
    assert reply["notUpdated"][list_id]["type"] == "forbidden"
    # Leaving the chat takes access away at once.
    env.leave(conv, "bob")
    assert store.all_records(ctx(env, "bob"), "List", "me") == []


def test_a_list_group_you_are_not_in_is_refused(env):
    conv = env.group("Family", ("bob", "carol"), by="bob")
    list_id = make_list(env, user="dave")
    reply = store.set_(ctx(env, "dave"), "List", "me", None, {list_id: {"groups": [f"chat:{conv}"]}}, None)
    assert reply["notUpdated"][list_id]["properties"] == ["groups"]


def test_line_people_can_be_a_group(env):
    conv = env.group("Family", ("bob", "carol"))
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Shared task")
    reply = items(env, list_id, update={item_id: {"groups": [f"chat:{conv}"], "except": ["carol"]}})
    assert item_id in reply["updated"]
    record = line(env, list_id, item_id)
    assert record["except"] == ["carol"]
    assert [r["id"] for r in store.all_records(ctx(env, "bob"), "List", "me")] == [list_id]
    assert store.all_records(ctx(env, "carol"), "List", "me") == []
    # Deleting the line forgets its groups.
    items(env, list_id, destroy=[item_id])
    assert env.db.execute("SELECT COUNT(*) FROM collab_people_groups WHERE item_id = ?", (item_id,)).fetchone()[0] == 0


# --------------------------------------------------------------------------- tags


def test_tags_typed_in_a_line_become_its_labels(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Fix the tap #urgent #home")
    assert line(env, list_id, item_id)["labels"] == ["urgent", "home"]
    items(env, list_id, update={item_id: {"text": "Fix the tap #home"}})
    assert line(env, list_id, item_id)["labels"] == ["home"]


def test_labels_given_by_hand_stay(env):
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Tap", labels=["Chores"])
    items(env, list_id, update={item_id: {"text": "Tap #urgent"}})
    assert line(env, list_id, item_id)["labels"] == ["Chores", "urgent"]
    items(env, list_id, update={item_id: {"text": "Tap"}})
    assert line(env, list_id, item_id)["labels"] == ["Chores"]


# --------------------------------------------------------------------------- references, deleting, undo, copies


def test_references_in_a_line_are_linked_from_it(env):
    groceries = make_list(env, "Groceries")
    trip = make_list(env, "Trip")
    slug = env.db.execute("SELECT slug FROM collab_lists WHERE id = ?", (groceries,)).fetchone()[0]
    item_id = add_line(env, trip, f"Buy snacks from ${'$'}{slug}")
    [place] = uses.linked_from(env.db, "alice", "list", slug)
    assert place["place_kind"] == places.LINE and place["place_id"] == item_id
    assert place["title"] == "Trip: Buy snacks from Groceries"
    assert place["url"] == f"/lists?id={trip}&note={item_id}"


def test_only_references_the_writer_can_open_are_kept(env):
    secret = make_list(env, "Secret", user="dave")
    slug = env.db.execute("SELECT slug FROM collab_lists WHERE id = ?", (secret,)).fetchone()[0]
    mine = make_list(env, "Mine")
    add_line(env, mine, f"see ${'$'}{slug}")
    assert env.db.execute("SELECT COUNT(*) FROM ref_uses WHERE name = ?", (slug,)).fetchone()[0] == 0


def test_deleting_a_line_takes_back_its_mentions_and_references(env):
    groceries = make_list(env, "Groceries")
    slug = env.db.execute("SELECT slug FROM collab_lists WHERE id = ?", (groceries,)).fetchone()[0]
    trip = make_list(env, "Trip")
    item_id = add_line(env, trip, f"@bob ${'$'}{slug}")
    age_mentions(env)
    assert mentions_of(env, "bob")
    items(env, trip, destroy=[item_id])
    assert mentions_of(env, "bob") == [], "taken back even after a minute"
    assert uses.linked_from(env.db, "alice", "list", slug) == []


def test_undo_of_a_delete_brings_references_back_quietly(env):
    groceries = make_list(env, "Groceries")
    slug = env.db.execute("SELECT slug FROM collab_lists WHERE id = ?", (groceries,)).fetchone()[0]
    trip = make_list(env, "Trip")
    item_id = add_line(env, trip, f"@bob ${'$'}{slug}")
    items(env, trip, destroy=[item_id])
    assert mentions_of(env, "bob") == []
    # The Undo toast makes the line again with quiet: true.
    add_line(env, trip, f"@bob ${'$'}{slug}", item_id=item_id, quiet=True, members=["bob"])
    assert mentions_of(env, "bob") == [], "Undo doesn't notify again"
    assert len(uses.linked_from(env.db, "alice", "list", slug)) == 1
    assert line(env, trip, item_id)["members"] == ["bob"]


def test_quiet_must_be_true_or_false(env):
    list_id = make_list(env)
    reply = items(env, list_id, create={"x": {"id": "line-0009", "text": "a", "quiet": "yes"}})
    assert reply["notCreated"]["x"]["properties"] == ["quiet"]


def test_deleting_a_list_takes_back_every_mention_in_it(env):
    list_id = make_list(env)
    add_line(env, list_id, "@bob", item_id="line-0001")
    add_line(env, list_id, "@carol", item_id="line-0002")
    age_mentions(env)
    store.set_(ctx(env), "List", "me", None, None, [list_id])
    assert mentions_of(env, "bob") == [] and mentions_of(env, "carol") == []
    assert env.db.execute("SELECT COUNT(*) FROM ref_mention_log").fetchone()[0] == 0


def test_a_duplicated_list_keeps_references_and_notifies_nobody(env):
    groceries = make_list(env, "Groceries")
    slug = env.db.execute("SELECT slug FROM collab_lists WHERE id = ?", (groceries,)).fetchone()[0]
    trip = make_list(env, "Trip")
    add_line(env, trip, f"@bob ${'$'}{slug} #urgent", notes="see @carol")
    before = len(env.db.execute("SELECT * FROM notifications WHERE kind = 'mention'").fetchall())
    copy = make_list(env, "Trip (copy)", copyOf=trip)
    [copied] = store.all_records(ctx(env), "ListItem", copy)
    assert copied["text"] == f"@bob ${'$'}{slug} #urgent"
    assert copied["notes"] == "see @carol"
    assert copied["labels"] == ["urgent"]
    assert copied["members"] == [], "people aren't copied"
    assert len(env.db.execute("SELECT * FROM notifications WHERE kind = 'mention'").fetchall()) == before
    assert {p["place_id"] for p in uses.linked_from(env.db, "alice", "list", slug)} == {"line-0001", copied["id"]}


def test_copy_of_a_list_you_cannot_open_copies_nothing(env):
    secret = make_list(env, "Secret", user="dave")
    add_line(env, secret, "hidden", user="dave")
    copy = make_list(env, "Copy", copyOf=secret)
    assert store.all_records(ctx(env), "ListItem", copy) == []


def test_chips_of_a_list_refresh_when_its_progress_changes(env):
    list_id = make_list(env, participants=["bob"])
    env.published.clear()
    item_id = add_line(env, list_id, "Milk")
    from aird.next.lists import live

    def announce(c):
        live.announce(c)
        return [(name, changed) for name, topic, changed in env.published if topic == "refs"]

    c = ctx(env)
    store.set_(c, "ListItem", list_id, None, {item_id: {"done": True}}, None)
    frames = announce(c)
    assert {name for name, _changed in frames} >= {"alice", "bob"}
    assert all(set(changed) == {"list", "line"} for _name, changed in frames)
    # Typing doesn't change a chip's count: no refs frame.
    env.published.clear()
    c = ctx(env)
    store.set_(c, "ListItem", list_id, None, {item_id: {"text": "Oat milk"}}, None)
    assert announce(c) == []


def test_line_place_titles_follow_the_line(env):
    list_id = make_list(env, "Groceries")
    item_id = add_line(env, list_id, "Buy @bob a gift")
    title, url = places.describe(env.db, "alice", places.LINE, item_id)
    assert title == "Groceries: Buy bob a gift"
    assert url == f"/lists?id={list_id}&note={item_id}"
    assert line_refs.combined("a", "") == "a" and line_refs.combined(" ", "n") == "\nn"


def test_taking_off_the_last_group_takes_access_away(env):
    conv = env.group("Family", ("bob", "carol"))
    list_id = make_list(env, groups=[f"chat:{conv}"], **{"except": ["carol"]})
    assert [r["id"] for r in store.all_records(ctx(env, "bob"), "List", "me")] == [list_id]
    reply = store.set_(ctx(env), "List", "me", None, {list_id: {"groups": []}}, None)
    assert list_id in reply["updated"]
    assert store.all_records(ctx(env, "bob"), "List", "me") == []
    [shown] = store.all_records(ctx(env), "List", "me")
    assert shown["groups"] == []
    assert shown["except"] == ["carol"], "exceptions are kept as names"


def test_group_people_on_a_line_come_off_by_hand(env):
    conv = env.group("Family", ("bob", "carol"))
    list_id = make_list(env)
    item_id = add_line(env, list_id, "Task", groups=[f"chat:{conv}"])
    assert [g["id"] for g in line(env, list_id, item_id)["groups"]] == [f"chat:{conv}"]
    items(env, list_id, update={item_id: {"groups": []}})
    assert line(env, list_id, item_id)["groups"] == []
    assert not lists_db._is_item_member(env.db, item_id, "bob")


def test_a_deleted_group_shows_as_gone_and_gives_nothing(env):
    conv = env.group("Family", ("bob", "carol"))
    list_id = make_list(env, groups=[f"chat:{conv}"])
    env.delete_chat(conv)
    [shown] = store.all_records(ctx(env), "List", "me")
    assert shown["groups"][0]["state"] == "gone"
    assert store.all_records(ctx(env, "bob"), "List", "me") == []


# --------------------------------------------------------------------------- "Give people here access?"


def _lists(env, user: str) -> list[dict[str, Any]]:
    return store.get(ctx(env, user), "List", "me", None)["list"]


def test_the_owner_gives_people_access_from_a_reference(env):
    from aird.next.lists import live

    list_id = make_list(env)
    env.published.clear()
    c = ctx(env)
    reply = store.set_(c, "List", "me", None, {list_id: {"addPeople": ["bob", "carol", "alice", "BOB", "nobody-here"]}}, None)
    assert list_id in reply["updated"], reply["notUpdated"]
    live.announce(c)
    [record] = [entry for entry in _lists(env, "alice") if entry["id"] == list_id]
    assert sorted(record["participants"]) == ["bob", "carol"]
    # They can open it now, and are told it was shared with them.
    assert any(entry["id"] == list_id for entry in _lists(env, "bob"))
    assert env.notes("bob", "list.shared") or env.notes("bob")
    # Their chips update: a refs frame goes to them.
    assert any(user == "bob" and topic == "refs" for user, topic, _changed in env.published)
    # Asking again adds nobody twice, and takes nobody off.
    store.set_(ctx(env), "List", "me", None, {list_id: {"addPeople": ["bob"]}}, None)
    [record] = [entry for entry in _lists(env, "alice") if entry["id"] == list_id]
    assert sorted(record["participants"]) == ["bob", "carol"]


def test_only_people_who_may_pass_the_list_on_give_access(env):
    list_id = make_list(env, participants=["bob"])
    reply = store.set_(ctx(env, "bob"), "List", "me", None, {list_id: {"addPeople": ["carol"]}}, None)
    assert reply["notUpdated"][list_id]["type"] == "forbidden"
    assert not any(entry["id"] == list_id for entry in _lists(env, "carol"))
    # With "others may pass it on", bob may.
    store.set_(ctx(env), "List", "me", None, {list_id: {"allowForward": True}}, None)
    reply = store.set_(ctx(env, "bob"), "List", "me", None, {list_id: {"addPeople": ["carol"]}}, None)
    assert list_id in reply["updated"], reply["notUpdated"]
    assert any(entry["id"] == list_id for entry in _lists(env, "carol"))
    # Someone who can't open it can't give it out.
    other = make_list(env, "Private")
    reply = store.set_(ctx(env, "carol"), "List", "me", None, {other: {"addPeople": ["dave"]}}, None)
    assert reply["notUpdated"][other]["type"] == "notFound"


def test_giving_access_brings_back_someone_taken_off(env):
    list_id = make_list(env, participants=["bob"])
    store.set_(ctx(env), "List", "me", None, {list_id: {"participants": []}}, None)
    assert not any(entry["id"] == list_id for entry in _lists(env, "bob"))
    store.set_(ctx(env), "List", "me", None, {list_id: {"addPeople": ["bob"]}}, None)
    assert any(entry["id"] == list_id for entry in _lists(env, "bob"))


def test_add_people_is_for_updates_only_and_takes_names(env):
    reply = store.set_(ctx(env), "List", "me", {"new": {"title": "X", "addPeople": ["bob"]}}, None, None)
    assert "addPeople" in reply["notCreated"]["new"]["properties"]
    list_id = make_list(env)
    reply = store.set_(ctx(env), "List", "me", None, {list_id: {"addPeople": "bob"}}, None)
    assert reply["notUpdated"][list_id]["type"] == "invalidProperties"
