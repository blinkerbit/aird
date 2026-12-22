"""Groups as people: chat groups, tags in tags and organization groups on tags, lists, polls and lines.

Real chat groups (people join, accept, leave), a temp database, no network.
"""

from __future__ import annotations

from unittest import mock

import pytest

from aird.db import user_tags
from aird.next.tags import groups
from aird.plugins.collab import lists_db, polls_db
from aird.services.user_tag_access import ACCESS_NONE, ACCESS_WRITE, collab_tag_access, file_tag_access
from tests.next.tags.support import open_env


@pytest.fixture
def env(tmp_path):
    yield from open_env(tmp_path)


def _family(env, members=("bob", "carol"), **kwargs):
    return env.group("Family", members, **kwargs)


def _tag_with_group(env, conv, *, name="Trip", owner="alice", people=(), except_names=None):
    tag_id = env.tag(name, owner, people)
    groups.set_tag_groups(env.db, owner, tag_id, [f"chat:{conv}"], except_names)
    return tag_id


# --------------------------------------------------------------------------- members


def test_chat_group_counts_only_accepted_members(env):
    conv = _family(env, pending=("dave",))
    assert groups.members(env.db, f"chat:{conv}", via="alice") == {"alice", "bob", "carol"}
    env.accept(conv, "dave")
    assert "dave" in groups.members(env.db, f"chat:{conv}", via="alice")
    assert f"chat:{conv}" in groups.groups_of(env.db, "dave")


def test_mention_expansion_reads_the_writers_chats(env):
    conv = _family(env)
    # Nobody put Family anywhere: the person writing @@Family (who is in it) is enough.
    assert groups.members(env.db, f"chat:{conv}", via="bob") == {"alice", "bob", "carol"}
    assert groups.members(env.db, f"chat:{conv}", via="erin") == set()
    # Without one, someone seen in it lately is asked.
    assert groups.members(env.db, f"chat:{conv}") == {"alice", "bob", "carol"}
    env.forget()
    assert groups.members(env.db, f"chat:{conv}") == set()


def test_pending_invites_do_not_count_for_access(env):
    conv = _family(env, pending=("dave",))
    tag_id = _tag_with_group(env, conv)
    assert tag_id in groups.tag_ids_for(env.db, "bob")
    assert tag_id not in groups.tag_ids_for(env.db, "dave")
    env.accept(conv, "dave")
    assert tag_id in groups.tag_ids_for(env.db, "dave")


def test_direct_members_behave_as_before(env):
    tag_id = env.tag("Plain", "alice", ("bob",))
    assert groups.tag_ids_for(env.db, "bob") == {tag_id}
    assert groups.tag_ids_for(env.db, "alice") == set()  # never your own
    assert groups.includes(env.db, "bob", {tag_id}) == {tag_id}
    assert groups.tag_members(env.db, tag_id) == {"bob"}


def test_joining_gives_access_and_leaving_takes_it_unless_added_directly(env):
    conv = _family(env)
    tag_id = _tag_with_group(env, conv, people=("carol",))
    env.link(tag_id, "file", "Trip/plan.txt")
    env.join(conv, "dave")
    assert file_tag_access(env.db, viewer="dave", owner_username="alice", rel_path="Trip/plan.txt") == ACCESS_WRITE
    env.leave(conv, "dave")
    assert file_tag_access(env.db, viewer="dave", owner_username="alice", rel_path="Trip/plan.txt") == ACCESS_NONE
    # Carol is on the tag herself: leaving the chat changes nothing for her.
    env.leave(conv, "carol")
    assert file_tag_access(env.db, viewer="carol", owner_username="alice", rel_path="Trip/plan.txt") == ACCESS_WRITE
    assert groups.tag_members(env.db, tag_id) == {"bob", "carol"}


def test_exceptions_win_over_groups_and_direct_people(env):
    conv = _family(env)
    tag_id = _tag_with_group(env, conv, people=("dave",), except_names=["Carol", "dave"])
    env.link(tag_id, "poll", "p1")
    assert groups.tag_except(env.db, tag_id) == ["carol", "dave"]
    assert "carol" not in groups.tag_members(env.db, tag_id)
    assert tag_id not in groups.tag_ids_for(env.db, "carol")
    # Saving an exception takes the name off the tag's people too.
    assert user_tags.get_tag(env.db, tag_id)["members"] == []
    assert collab_tag_access(env.db, viewer="carol", organizer="alice", kind="poll", resource_id="p1") == ACCESS_NONE
    assert collab_tag_access(env.db, viewer="bob", organizer="alice", kind="poll", resource_id="p1") == ACCESS_WRITE
    with pytest.raises(groups.GroupError) as caught:
        groups.set_tag_groups(env.db, "alice", tag_id, [f"chat:{conv}"], ["nobody"])
    assert caught.value.field == "except"


def test_only_groups_you_are_in_can_be_added(env):
    conv = _family(env)
    tag_id = env.tag("Erin's", "erin")
    with pytest.raises(groups.GroupError) as caught:
        groups.set_tag_groups(env.db, "erin", tag_id, [f"chat:{conv}"])
    assert caught.value.field == "groups"
    other = env.tag("Bob's", "bob")
    with pytest.raises(groups.GroupError):
        groups.set_tag_groups(env.db, "alice", env.tag("Mine"), [f"tag:{other}"])
    with pytest.raises(groups.GroupError):
        groups.set_tag_groups(env.db, "alice", env.tag("Junk"), ["nope:1"])


def test_owner_leaving_pauses_the_group_and_tells_them_once(env):
    conv = _family(env, members=("bob", "carol", "dave"))
    tag_id = env.tag("Trip", "bob")
    groups.set_tag_groups(env.db, "bob", tag_id, [f"chat:{conv}"])
    env.link(tag_id, "file", "plan.txt")
    assert tag_id in groups.tag_ids_for(env.db, "carol")
    env.leave(conv, "bob")
    # Bob left: Family no longer gives his tag's access, to anyone.
    assert tag_id not in groups.tag_ids_for(env.db, "carol")
    assert groups.tag_members(env.db, tag_id) == set()
    groups.sweep(env.db)
    groups.sweep(env.db)
    notes = env.notes("bob")
    assert len(notes) == 1 and "You left Family" in notes[0]["title"] and "#Trip" in notes[0]["title"]
    shown = groups.tag_groups(env.db, tag_id, "bob")
    assert shown[0]["state"] == "paused" and "people" not in shown[0]
    # Back in the chat: it gives access again, and nobody already there is told again.
    env.join(conv, "bob")
    groups.sweep(env.db)
    assert tag_id in groups.tag_ids_for(env.db, "carol")
    assert env.notes("carol") == [] and len(env.notes("bob")) == 1


def test_deleted_group_gives_nothing_and_says_so(env):
    conv = _family(env)
    tag_id = _tag_with_group(env, conv)
    env.delete_chat(conv)
    assert tag_id not in groups.tag_ids_for(env.db, "bob")
    assert groups.tag_groups(env.db, tag_id, "alice")[0]["state"] == "gone"
    groups.sweep(env.db)
    assert env.notes("alice") == []


def test_people_joining_get_one_quiet_notification(env):
    conv = _family(env)
    tag_id = _tag_with_group(env, conv)
    env.link(tag_id, "file", "a.txt")
    env.link(tag_id, "file", "b.txt")
    groups.sweep(env.db)
    assert env.notes("bob") == []  # in it from the start: not "new"
    with mock.patch("aird.next.notifications.store._alert") as pushed:
        env.join(conv, "dave")
        groups.sweep(env.db)
        groups.sweep(env.db)
    notes = env.notes("dave")
    assert not pushed.called  # quiet: no device push
    assert len(notes) == 1
    assert notes[0]["title"] == "You can now open 2 items alice tagged #Trip"
    assert notes[0]["url"] == f"/tags?tag={tag_id}"


def test_tags_in_tags_three_deep_and_loops_refused(env):
    a = env.tag("A", people=("bob",))
    b = env.tag("B", people=("carol",))
    c = env.tag("C", people=("dave",))
    d = env.tag("D")
    groups.set_tag_groups(env.db, "alice", b, [f"tag:{a}"])
    groups.set_tag_groups(env.db, "alice", c, [f"tag:{b}"])
    assert groups.tag_members(env.db, c) == {"bob", "carol", "dave"}
    assert c in groups.tag_ids_for(env.db, "bob") and b in groups.tag_ids_for(env.db, "bob")
    # A fourth level is refused; so is a loop, and a tag holding itself.
    with pytest.raises(groups.GroupError) as caught:
        groups.set_tag_groups(env.db, "alice", d, [f"tag:{c}"])
    assert caught.value.field == "depth"
    with pytest.raises(groups.GroupError) as caught:
        groups.set_tag_groups(env.db, "alice", a, [f"tag:{c}"])
    assert caught.value.field == "loop"
    with pytest.raises(groups.GroupError) as caught:
        groups.set_tag_groups(env.db, "alice", a, [f"tag:{a}"])
    assert caught.value.field == "loop"


def test_member_names_only_for_members(env):
    conv = _family(env)
    tag_id = _tag_with_group(env, conv)
    mine = groups.info(env.db, f"chat:{conv}", "bob")
    assert mine["name"] == "Family" and mine["members"] == 3 and mine["people"] == ["alice", "bob", "carol"]
    theirs = groups.info(env.db, f"chat:{conv}", "erin")
    assert theirs["members"] == 3 and "people" not in theirs
    assert groups.tag_groups(env.db, tag_id, "alice")[0]["people"] == ["alice", "bob", "carol"]


def test_search_lists_only_my_groups(env):
    conv = _family(env)
    env.tag("Football", "alice", ("bob",))
    found = groups.search(env.db, "bob", "")
    assert {entry["id"] for entry in found} >= {f"chat:{conv}"}
    assert any(entry["kind"] == "tag" and entry["owner"] == "alice" for entry in found)
    assert all(entry["token"].startswith("@@") for entry in found)
    assert groups.search(env.db, "erin", "fam") == []
    assert [entry["name"] for entry in groups.search(env.db, "bob", "fam")] == ["Family"]


def test_org_groups_from_authentik_without_the_network(env):
    with (
        mock.patch.object(groups, "_org_configured", return_value=True),
        mock.patch.object(groups, "_fetch_org", return_value={"g1": groups.OrgGroup("Staff", frozenset({"bob", "dave"}))}) as fetch,
    ):
        groups.forget()
        tag_id = env.tag("Staff only", "bob")
        groups.set_tag_groups(env.db, "bob", tag_id, ["org:g1"])
        assert tag_id in groups.tag_ids_for(env.db, "dave")
        assert groups.members(env.db, "org:g1") == {"bob", "dave"}
        assert "org:g1" in groups.groups_of(env.db, "dave")
        groups.tag_ids_for(env.db, "dave")
        assert fetch.call_count == 1  # remembered for 5 minutes
        with pytest.raises(groups.GroupError):
            groups.set_tag_groups(env.db, "alice", env.tag("Not hers"), ["org:g1"])
    # Not set up: no groups, no errors.
    groups.forget()
    assert groups.org_groups(env.db) == {}


def test_org_failure_keeps_the_last_answer(env):
    with mock.patch.object(groups, "_org_configured", return_value=True):
        with mock.patch.object(groups, "_fetch_org", return_value={"g1": groups.OrgGroup("Staff", frozenset({"bob"}))}):
            groups.forget()
            assert groups.org_groups(env.db)["g1"].members == {"bob"}
        groups._org_cache["until"] = 0.0
        with mock.patch.object(groups, "_fetch_org", side_effect=OSError("down")):
            assert groups.org_groups(env.db)["g1"].members == {"bob"}


# --------------------------------------------------------------------------- lists, polls, lines


def _list(env, organizer="alice"):
    made = lists_db.create_list(env.db, organizer=organizer, title="Groceries", kind="todo", visibility="private", items=[{"text": "Milk"}])
    return str(made["id"])


def test_list_and_poll_people_can_hold_groups(env):
    conv = _family(env)
    list_id = _list(env)
    assert lists_db.list_detail(env.db, list_id, "bob") is None
    groups.set_people_groups(env.db, "list", list_id, "alice", [f"chat:{conv}"], ["carol"])
    env.db.commit()
    assert lists_db.list_detail(env.db, list_id, "bob") is not None
    assert lists_db.list_detail(env.db, list_id, "carol") is None  # the exception
    assert lists_db.list_detail(env.db, list_id, "dave") is None
    env.join(conv, "dave")
    assert lists_db.list_detail(env.db, list_id, "dave") is not None
    assert groups.people_item_ids(env.db, "list", "dave") == {list_id}

    poll = polls_db.create_poll(env.db, organizer="alice", question="Where?", options=["Here", "There"], visibility="private", allow_multi=False)
    poll_id = str(poll["id"])
    row = env.db.execute("SELECT * FROM polls WHERE id = ?", (poll_id,)).fetchone()
    assert not polls_db._user_may_view(env.db, row, "bob")
    groups.set_people_groups(env.db, "poll", poll_id, "alice", [f"chat:{conv}"])
    env.db.commit()
    assert polls_db._user_may_view(env.db, row, "bob")
    # Alice leaves her own group: it stops giving access.
    env.leave(conv, "alice", by="bob")
    assert not polls_db._user_may_view(env.db, row, "bob")
    assert lists_db.list_detail(env.db, list_id, "bob") is None


def test_line_people_can_hold_groups(env):
    conv = _family(env)
    list_id = _list(env)
    item_id = env.db.execute("SELECT id FROM list_items WHERE list_id = ?", (list_id,)).fetchone()[0]
    assert not lists_db._is_item_member(env.db, item_id, "bob")
    groups.set_people_groups(env.db, "line", item_id, "alice", [f"chat:{conv}"])
    env.db.commit()
    assert lists_db._is_item_member(env.db, item_id, "bob")
    assert lists_db._is_item_member_of_list(env.db, list_id, "bob")
    assert lists_db.list_detail(env.db, list_id, "bob") is not None
    groups.forget_item(env.db, "line", item_id)
    env.db.commit()
    assert not lists_db._is_item_member(env.db, item_id, "bob")


def test_tag_group_gives_poll_access_through_records(env):
    from aird.next.polls import records

    conv = _family(env)
    poll = polls_db.create_poll(env.db, organizer="alice", question="Where?", options=["Here", "There"], visibility="private", allow_multi=False)
    tag_id = _tag_with_group(env, conv)
    env.link(tag_id, "poll", str(poll["id"]))
    row = records.poll_row(env.db, str(poll["id"]))
    assert records.may_view(env.db, row, "bob")
    assert str(poll["id"]) in {str(r["id"]) for r in records.visible_rows(env.db, "bob")}
    assert not records.may_view(env.db, row, "erin")
    assert str(poll["id"]) not in {str(r["id"]) for r in records.visible_rows(env.db, "erin")}


def test_blinks_audience_and_live_alerts_follow_groups(env):
    from aird.next.blinks import audience
    from aird.plugins.collab import live

    conv = _family(env)
    tag_id = _tag_with_group(env, conv, people=("dave",))
    assert {t["id"]: t["members"] for t in audience.own_tags(env.db, "alice")}[tag_id] == ["bob", "carol", "dave"]
    assert audience._tag_members(env.db, "alice", tag_id) == ["bob", "carol", "dave"]
    assert audience._tag_members(env.db, "bob", tag_id) is None
    list_id = _list(env)
    env.link(tag_id, "list", list_id)
    assert {"bob", "carol", "dave"} <= set(live.audience_names(env.db, "list", list_id))


def test_system_tags_never_give_access(env):
    from aird.next.tags import auto

    auto.apply(env.db, "alice", "document", "file", "a.pdf")
    system = auto.system_tag_id(env.db, "alice", "document", create=False)
    assert system is not None
    with pytest.raises(groups.GroupError):
        groups.set_tag_groups(env.db, "alice", system, [f"chat:{_family(env)}"])
    with env.db:
        env.db.execute("INSERT INTO user_tag_members (tag_id, username) VALUES (?, 'bob')", (system,))
    assert system not in groups.tag_ids_for(env.db, "bob")
    assert file_tag_access(env.db, viewer="bob", owner_username="alice", rel_path="a.pdf") == ACCESS_NONE
    assert user_tags.update_tag(env.db, system, owner_username="alice", members=["bob"]) is None
