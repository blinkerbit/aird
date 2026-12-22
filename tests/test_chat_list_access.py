"""Lists and polls shared into chats: only the chat's people, and a switch for future group members.

Real chat groups (people join, accept, leave) and a real collab database.
See docs/chat-list-access-plan.md.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest

from aird.db import init_db
from aird.db.users import create_user
from aird.plugins.chat import db as chat_db
from aird.plugins.chat.mailbox import reset_pool
from aird.plugins.collab import chat_access, list_activity, lists_db, polls_db
from aird.plugins.collab.refs import link_ref, unlink_refs
from aird.plugins.collab.schema import ensure_collab_schema
from aird.next.polls import records as poll_records

PEOPLE = ("alice", "bob", "carol", "dave", "erin")


@pytest.fixture
def env(tmp_path):
    reset_pool()
    chat_access.forget_members()
    central = sqlite3.connect(":memory:")
    init_db(central)
    for name in PEOPLE:
        create_user(central, name, "secret", role="user")
    collab = sqlite3.connect(tmp_path / "collab.db")
    collab.row_factory = sqlite3.Row
    ensure_collab_schema(collab)
    with (
        patch("aird.constants.ROOT_DIR", str(tmp_path)),
        patch("aird.constants.MULTI_USER", True),
        patch.object(chat_access, "_chat_on", return_value=True),
    ):
        yield central, collab
    reset_pool()
    chat_access.forget_members()
    collab.close()
    central.close()


def _connect(central, left: str, right: str) -> str:
    left_id = chat_db.resolve_user_id(central, left)
    right_id = chat_db.resolve_user_id(central, right)
    conv = chat_db.find_dm_conversation(left, right) or chat_db.create_dm_conversation(central, left_id, right_id)
    chat_db.respond_to_request(actor=left, conversation_id=conv, action="accept")
    chat_db.respond_to_request(actor=right, conversation_id=conv, action="accept")
    return conv


def _group(central, members=("bob", "carol")) -> str:
    for name in ("bob", "carol", "dave", "erin"):
        _connect(central, "alice", name)
    conv = chat_db.create_group_conversation(central, creator_username="alice", title="Family", member_usernames=list(members))
    for name in members:
        chat_db.respond_to_request(actor=name, conversation_id=conv, action="accept")
    chat_access.forget_members()
    return conv


def _join(central, conv: str, name: str, accept: bool = True) -> None:
    chat_db.add_member(central, actor="alice", conversation_id=conv, username=name)
    if accept:
        chat_db.respond_to_request(actor=name, conversation_id=conv, action="accept")
    chat_access.forget_members()


def _leave(conv: str, name: str) -> None:
    chat_db.remove_member(actor="alice", conversation_id=conv, username=name)
    chat_access.forget_members()


def _list(collab, *, visibility="public", participants=None, age_s=0) -> str:
    made = lists_db.create_list(
        collab, organizer="alice", title="Groceries", kind="todo", visibility=visibility, items=[{"text": "Milk"}], participants=participants
    )
    if age_s:
        old = (datetime.now(timezone.utc) - timedelta(seconds=age_s)).isoformat()
        collab.execute("UPDATE collab_lists SET created_at = ? WHERE id = ?", (old, made["id"]))
        collab.commit()
    return str(made["id"])


def _share(collab, conv: str, kind: str, item_id: str, *, group: bool, follow: bool = False, by: str = "alice"):
    members = chat_access.conversation_of(by, conv)["members"]
    return link_ref(collab, conversation_id=conv, kind=kind, username=by, artifact_id=item_id, member_names=members, group=group, follow=follow)


def _sees(collab, list_id: str, name: str) -> bool:
    return lists_db.list_detail(collab, list_id, name) is not None


def _row(collab, list_id: str):
    return collab.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()


# --------------------------------------------------------------------------- made in a chat


def test_a_list_made_in_a_direct_chat_is_only_for_the_two_people(env):
    central, collab = env
    dm = _connect(central, "alice", "bob")
    list_id = _list(collab)
    ref = _share(collab, dm, "list", list_id, group=False)
    assert ref is not None
    assert _row(collab, list_id)["visibility"] == "private"
    assert _sees(collab, list_id, "bob")
    assert not _sees(collab, list_id, "carol")
    view = chat_access.describe(collab, "list", list_id, dm, "alice")
    assert view == {"access": "chat", "follow": False, "group": False, "canChange": True, "members": 2}


def test_a_list_made_in_a_group_is_for_the_people_there_now(env):
    central, collab = env
    conv = _group(central)
    list_id = _list(collab)
    _share(collab, conv, "list", list_id, group=True)
    assert all(_sees(collab, list_id, n) for n in ("bob", "carol"))
    _join(central, conv, "dave")
    assert not _sees(collab, list_id, "dave"), "switch off: someone who joins later gets nothing"
    # A list made long ago (not in this chat) that is public stays public.
    old = _list(collab, age_s=3600)
    _share(collab, conv, "list", old, group=True)
    assert _row(collab, old)["visibility"] == "public"
    assert chat_access.describe(collab, "list", old, conv, "alice")["access"] == "public"


def test_someone_still_deciding_on_a_group_invite_gets_nothing(env):
    central, collab = env
    conv = _group(central)
    _join(central, conv, "dave", accept=False)
    list_id = _list(collab)
    _share(collab, conv, "list", list_id, group=True, follow=True)
    assert not _sees(collab, list_id, "dave")
    chat_db.respond_to_request(actor="dave", conversation_id=conv, action="accept")
    chat_access.forget_members()
    assert _sees(collab, list_id, "dave")


# --------------------------------------------------------------------------- the switch


def test_switch_on_follows_the_group_both_ways(env):
    central, collab = env
    conv = _group(central)
    list_id = _list(collab, visibility="private", participants=["erin"])  # erin invited on her own
    _join(central, conv, "erin")
    _share(collab, conv, "list", list_id, group=True)
    chat_access.change(collab, kind="list", item_id=list_id, conversation_id=conv, viewer="alice", follow=True)
    assert chat_access.describe(collab, "list", list_id, conv, "alice")["access"] == "chat-live"
    _join(central, conv, "dave")
    assert _sees(collab, list_id, "dave")
    assert lists_db._user_may_edit_items(collab, _row(collab, list_id), "dave")
    _leave(conv, "carol")
    assert not _sees(collab, list_id, "carol"), "left the group: no access"
    _leave(conv, "erin")
    assert _sees(collab, list_id, "erin"), "invited on her own: keeps it"


def test_switch_off_keeps_the_people_there_now(env):
    central, collab = env
    conv = _group(central)
    list_id = _list(collab)
    _share(collab, conv, "list", list_id, group=True, follow=True)
    _join(central, conv, "dave")
    chat_access.change(collab, kind="list", item_id=list_id, conversation_id=conv, viewer="alice", follow=False)
    _join(central, conv, "erin")
    _leave(conv, "dave")
    assert _sees(collab, list_id, "dave"), "was in the group when the switch went off"
    assert not _sees(collab, list_id, "erin"), "joined after"


def test_removing_the_list_from_the_chat_takes_back_only_what_the_chat_gave(env):
    central, collab = env
    conv = _group(central)
    list_id = _list(collab, visibility="private", participants=["bob"])  # bob invited on his own
    _share(collab, conv, "list", list_id, group=True)
    assert _sees(collab, list_id, "carol")
    unlink_refs(collab, conv, [{"kind": "list", "id": list_id}])
    assert not _sees(collab, list_id, "carol")
    assert _sees(collab, list_id, "bob")
    # And a live group's access goes with it.
    _share(collab, conv, "list", list_id, group=True, follow=True)
    assert _sees(collab, list_id, "carol")
    unlink_refs(collab, conv, [{"kind": "list", "id": list_id}])
    assert not _sees(collab, list_id, "carol")


def test_only_people_in_this_chat_makes_a_public_list_private(env):
    central, collab = env
    conv = _group(central)
    list_id = _list(collab, age_s=3600)
    _share(collab, conv, "list", list_id, group=True)
    chat_access.change(collab, kind="list", item_id=list_id, conversation_id=conv, viewer="alice", chat_only=True)
    assert _row(collab, list_id)["visibility"] == "private"
    assert _sees(collab, list_id, "carol")
    assert not _sees(collab, list_id, "dave")


def test_who_may_change_it_and_where(env):
    central, collab = env
    conv = _group(central)
    dm = _connect(central, "alice", "bob")
    list_id = _list(collab)
    _share(collab, conv, "list", list_id, group=True)
    with pytest.raises(chat_access.AccessError) as err:
        chat_access.change(collab, kind="list", item_id=list_id, conversation_id=conv, viewer="bob", follow=True)
    assert err.value.status == 403
    assert chat_access.describe(collab, "list", list_id, conv, "bob")["canChange"] is False
    with pytest.raises(chat_access.AccessError) as err:
        chat_access.change(collab, kind="list", item_id=list_id, conversation_id=dm, viewer="alice", follow=True)
    assert err.value.status == 404  # not shared in that chat
    _share(collab, dm, "list", list_id, group=False)
    with pytest.raises(chat_access.AccessError) as err:
        chat_access.change(collab, kind="list", item_id=list_id, conversation_id=dm, viewer="alice", follow=True)
    assert err.value.status == 400  # a direct chat has no "people who join later"


# --------------------------------------------------------------------------- the list's own page


def test_saving_the_lists_people_keeps_the_chats(env):
    central, collab = env
    conv = _group(central)
    live = _group_two = chat_db.create_group_conversation(central, creator_username="alice", title="Work", member_usernames=["dave"])
    chat_db.respond_to_request(actor="dave", conversation_id=_group_two, action="accept")
    chat_access.forget_members()
    list_id = _list(collab)
    _share(collab, conv, "list", list_id, group=True)
    _share(collab, live, "list", list_id, group=True, follow=True)
    # The page sends only the people invited one by one (none here).
    lists_db.update_list(collab, list_id, "alice", participants=[])
    assert _sees(collab, list_id, "bob") and _sees(collab, list_id, "carol"), "the Family chat's people stay"
    assert _sees(collab, list_id, "dave"), "the live Work group isn't hidden by saving"
    chats = {c["title"]: c for c in chat_access.chats(collab, "list", list_id, "alice")}
    assert chats["Family"]["people"] == ["bob", "carol"] and chats["Family"]["follow"] is False
    assert chats["Work"]["follow"] is True and chats["Work"]["people"] == [] and chats["Work"]["members"] == 2
    assert chats["Family"]["canChange"] is True and chats["Family"]["mine"] is True
    # Someone outside a chat sees it counted, not named.
    seen_by_bob = {c["conversationId"]: c for c in chat_access.chats(collab, "list", list_id, "bob")}
    assert seen_by_bob[live]["mine"] is False and seen_by_bob[live]["title"] == ""


def test_alerts_go_only_to_people_who_can_open_it(env):
    central, collab = env
    conv = _group(central)
    list_id = _list(collab)
    _share(collab, conv, "list", list_id, group=True)
    _join(central, conv, "dave")
    assert "dave" not in list_activity.members(collab, list_id)
    chat_access.change(collab, kind="list", item_id=list_id, conversation_id=conv, viewer="alice", follow=True)
    assert {"bob", "carol", "dave"} <= list_activity.members(collab, list_id)


# --------------------------------------------------------------------------- polls


def _poll(collab, *, age_s=0) -> str:
    made = polls_db.create_poll(collab, organizer="alice", question="Lunch?", visibility="public", allow_multi=False, options=["Dosa", "Idli"])
    if age_s:
        old = (datetime.now(timezone.utc) - timedelta(seconds=age_s)).isoformat()
        collab.execute("UPDATE polls SET created_at = ? WHERE id = ?", (old, made["id"]))
        collab.commit()
    return str(made["id"])


def test_polls_follow_the_same_rules(env):
    central, collab = env
    conv = _group(central)
    poll_id = _poll(collab)
    _share(collab, conv, "poll", poll_id, group=True)
    row = poll_records.poll_row(collab, poll_id)
    assert poll_records.is_private(row)
    assert polls_db.poll_detail(collab, poll_id, "carol") is not None
    _join(central, conv, "dave")
    assert polls_db.poll_detail(collab, poll_id, "dave") is None
    chat_access.change(collab, kind="poll", item_id=poll_id, conversation_id=conv, viewer="alice", follow=True)
    assert poll_records.may_view(collab, row, "dave")
    assert polls_db._user_may_vote(collab, row, "dave")
    assert poll_id in {str(r["id"]) for r in poll_records.visible_rows(collab, "dave")}
    assert poll_id not in {str(r["id"]) for r in poll_records.visible_rows(collab, "erin")}
    record = poll_records.records(collab, None, "alice", [row])[0]
    assert record["chats"][0]["follow"] is True
    _leave(conv, "dave")
    assert poll_id not in {str(r["id"]) for r in poll_records.visible_rows(collab, "dave")}


# --------------------------------------------------------------------------- the one-time fix


def test_the_fix_makes_old_public_links_private_to_the_chat(env):
    central, collab = env
    conv = _group(central)
    list_id = _list(collab, age_s=86400)
    poll_id = _poll(collab, age_s=86400)
    _share(collab, conv, "list", list_id, group=True)
    _share(collab, conv, "poll", poll_id, group=True)
    plan = chat_access.fix_public_links(collab)
    assert {(p["kind"], p["id"]) for p in plan} == {("list", list_id), ("poll", poll_id)}
    assert plan[0]["chat"] == "Family" and sorted(plan[0]["members"]) == ["alice", "bob", "carol"]
    assert _row(collab, list_id)["visibility"] == "public", "a dry run changes nothing"
    chat_access.fix_public_links(collab, apply=True)
    assert _row(collab, list_id)["visibility"] == "private"
    assert _sees(collab, list_id, "carol") and not _sees(collab, list_id, "dave")
    undo = collab.execute("SELECT visibility, participants_json FROM collab_chat_access_undo WHERE kind = 'list' AND item_id = ?", (list_id,)).fetchone()
    assert undo[0] == "public" and json.loads(undo[1]) == []
    assert chat_access.fix_public_links(collab) == []
