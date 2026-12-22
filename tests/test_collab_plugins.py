"""Polls, lists, meet ACL and expiry."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta, timezone

import pytest

from aird.plugins.collab.acl import VISIBILITY_PRIVATE, VISIBILITY_PUBLIC, can_access
from aird.plugins.collab.lists_db import (
    claim_due_reminders,
    create_group,
    add_item,
    create_list,
    delete_list,
    leave_shared_list,
    get_list,
    cancel_event,
    involved_usernames,
    send_event_invites,
    set_event_attendees,
    list_calendar,
    list_detail,
    list_preview,
    list_index,
    patch_item,
    schedule_event,
    group_calendar,
    schedule_group_event,
    set_group_participants,
    set_item_members,
    set_list_group,
    shared_with_usernames,
    update_list,
    user_may_share,
)
from aird.plugins.collab.live import audience_names, notify_changed
from aird.plugins.collab.meet_db import (
    MEET_TTL_HOURS,
    claim_session_start,
    create_meet,
    delete_meet,
    end_meet,
    get_meet,
    meet_join_allowed,
)
from aird.plugins.collab.polls_db import cast_vote, create_poll, delete_poll, get_poll, poll_detail, update_poll
from aird.plugins.collab.refs import link_ref, list_refs, suggest, unlink_refs
from aird.plugins.collab.slugs import slugify
from aird.plugins.collab.schema import ensure_collab_schema


@pytest.fixture
def collab_db(tmp_path):
    path = tmp_path / "collab.db"
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    ensure_collab_schema(conn)
    yield conn
    conn.close()


def test_acl_public_private():
    assert can_access(
        visibility=VISIBILITY_PUBLIC,
        organizer="alice",
        username="bob",
        participants=set(),
    )
    assert not can_access(
        visibility=VISIBILITY_PRIVATE,
        organizer="alice",
        username="bob",
        participants={"carol"},
    )
    assert can_access(
        visibility=VISIBILITY_PRIVATE,
        organizer="alice",
        username="carol",
        participants={"carol"},
    )


def test_poll_private_participant(collab_db):
    poll = create_poll(
        collab_db,
        organizer="alice",
        question="Lunch?",
        visibility="private",
        allow_multi=False,
        options=["Pizza", "Salad"],
        participants=["bob"],
    )
    assert poll_detail(collab_db, poll["id"], "bob")
    assert poll_detail(collab_db, poll["id"], "eve") is None


def test_question_edit_resets_votes(collab_db):
    poll = create_poll(
        collab_db,
        organizer="alice",
        question="Lunch?",
        visibility="public",
        allow_multi=False,
        options=["Pizza", "Salad"],
    )
    option_id = poll_detail(collab_db, poll["id"], "alice")["options"][0]["id"]
    cast_vote(collab_db, poll["id"], "bob", [option_id])
    updated = update_poll(collab_db, poll["id"], "alice", question="Dinner?")
    assert updated["question"] == "Dinner?"
    assert updated["total_votes"] == 0


def test_meet_expiry(collab_db):
    meet = create_meet(collab_db, organizer="alice", title="Standup", visibility="public")
    ok, _ = meet_join_allowed(collab_db, meet["id"], "bob")
    assert ok
    exp = datetime.now(timezone.utc) - timedelta(hours=MEET_TTL_HOURS + 1)
    collab_db.execute(
        "UPDATE meets SET expires_at = ? WHERE id = ?",
        (exp.isoformat(), meet["id"]),
    )
    collab_db.commit()
    ok2, reason = meet_join_allowed(collab_db, meet["id"], "bob")
    assert not ok2
    assert "expired" in reason.lower()


def test_slug_and_conversation_shelf(collab_db):
    poll = create_poll(
        collab_db,
        organizer="alice",
        question="Grocery run",
        visibility="private",
        allow_multi=False,
        options=["Milk", "Bread"],
        participants=[],
        slug="grocery-nov1",
    )
    assert poll["slug"].startswith("grocery-nov1-")
    assert slugify("Grocery").startswith("grocery-")
    pinned = link_ref(
        collab_db,
        conversation_id="conv1",
        kind="poll",
        username="alice",
        artifact_id=poll["id"],
        member_names=["bob"],
    )
    assert pinned["token"] == "$$" + poll["slug"]
    assert list_refs(collab_db, "conv1", "bob")
    removed = unlink_refs(
        collab_db,
        "conv1",
        [{"kind": "poll", "id": poll["id"]}],
    )
    assert removed == 1
    assert not list_refs(collab_db, "conv1", "bob")
    again = create_poll(
        collab_db,
        organizer="alice",
        question="Grocery run",
        visibility="public",
        allow_multi=False,
        options=["Milk", "Bread"],
        slug="grocery-nov1",
    )
    assert again["slug"] != poll["slug"]


def test_inactive_poll_list_and_meet(collab_db):
    poll = create_poll(
        collab_db,
        organizer="alice",
        question="Lunch?",
        visibility="public",
        allow_multi=False,
        options=["Pizza", "Salad"],
    )
    past = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    collab_db.execute("UPDATE polls SET closes_at = ? WHERE id = ?", (past, poll["id"]))
    collab_db.commit()
    closed = poll_detail(collab_db, poll["id"], "alice")
    assert closed["active"] is False
    assert cast_vote(collab_db, poll["id"], "alice", [closed["options"][0]["id"]]) is None

    done = create_list(
        collab_db,
        organizer="alice",
        title="Groceries",
        kind="todo",
        visibility="public",
        items=[{"text": "Milk", "done": True}],
    )
    assert list_detail(collab_db, done["id"], "alice")["active"] is False
    open_list = create_list(
        collab_db,
        organizer="alice",
        title="Notes",
        kind="bullet",
        visibility="public",
        items=[{"text": "Milk", "done": True}],
    )
    assert list_detail(collab_db, open_list["id"], "alice")["active"] is True

    meet = create_meet(collab_db, organizer="alice", title="Standup", visibility="public")
    pinned = link_ref(
        collab_db,
        conversation_id="conv1",
        kind="meet",
        username="alice",
        artifact_id=meet["id"],
    )
    assert pinned["active"] is True
    assert end_meet(collab_db, meet["id"], "alice")
    shelf = list_refs(collab_db, "conv1", "alice")
    assert shelf[0]["active"] is False


def test_shared_list_items_can_be_checked(collab_db):
    public = create_list(
        collab_db,
        organizer="alice",
        title="Groceries",
        kind="todo",
        visibility="public",
        items=[{"text": "Milk"}],
    )
    item_id = list_detail(collab_db, public["id"], "bob")["items"][0]["id"]
    checked = patch_item(collab_db, public["id"], item_id, "bob", done=True)
    assert checked["items"][0]["done"] is True
    private = create_list(
        collab_db,
        organizer="alice",
        title="Home",
        kind="todo",
        visibility="private",
        items=[{"text": "Keys"}],
        participants=["bob"],
    )
    private_item = list_detail(collab_db, private["id"], "bob")["items"][0]["id"]
    assert patch_item(collab_db, private["id"], private_item, "bob", done=True)["items"][0]["done"] is True
    assert patch_item(collab_db, private["id"], private_item, "carol", done=False) is None


def test_public_list_change_reaches_open_clients(collab_db, monkeypatch):
    sent = {}

    class Hub:
        def connected_user_ids(self):
            return {4, 9}

        def username_for(self, user_id):
            return {4: "alice", 9: "bob"}.get(user_id)

        def broadcast_user_ids(self, ids, payload):
            sent.setdefault("calls", []).append((set(ids), payload))

    monkeypatch.setattr("aird.plugins.chat.service.get_chat_hub", lambda: Hub())
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Groceries",
        kind="todo",
        visibility="public",
        items=[{"text": "Milk"}],
    )
    notify_changed(collab_db, "list", lst["id"])
    sent["ids"] = set().union(*(ids for ids, _payload in sent["calls"]))
    assert sent["ids"] == {4, 9}
    assert all("conversation_ids" not in payload or payload["id"] == lst["id"] for _ids, payload in sent["calls"])
    public_only = [payload for ids, payload in sent["calls"] if 9 in ids and 4 not in ids]
    assert public_only and "conversation_ids" not in public_only[0]
    assert sent["calls"][0][1]["type"] == "collab_update"
    assert sent["calls"][0][1]["kind"] == "list"
    assert sent["calls"][0][1]["id"] == lst["id"]


def test_private_list_updates_without_a_chat_share(collab_db, monkeypatch):
    sent = {}

    class Hub:
        def connected_user_ids(self):
            return {4, 9, 12}

        def username_for(self, user_id):
            return {4: "alice", 9: "bob", 12: "carol"}.get(user_id)

        def broadcast_user_ids(self, ids, payload):
            sent["ids"] = set(ids)
            sent["payload"] = payload

    monkeypatch.setattr("aird.plugins.chat.service.get_chat_hub", lambda: Hub())
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Groceries",
        kind="todo",
        visibility="private",
        items=[{"text": "Milk"}],
        participants=["bob"],
    )
    notify_changed(collab_db, "list", lst["id"])
    assert sent["ids"] == {4, 9}
    assert sent["payload"]["conversation_ids"] == []
    assert sent["payload"]["kind"] == "list"


def test_list_audience_is_shared_people(collab_db):
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Groceries",
        kind="todo",
        visibility="private",
        items=[{"text": "Milk"}],
        participants=["bob"],
    )
    assert audience_names(collab_db, "list", lst["id"]) == {"alice", "bob"}


def test_meet_call_starts_again_after_it_stops_but_an_ended_link_stays_dead(collab_db):
    from aird.plugins.collab.meet_db import note_call_stopped

    meet = create_meet(collab_db, organizer="alice", title="Standup", visibility="public")
    assert claim_session_start(collab_db, meet["id"], "alice") is True
    assert claim_session_start(collab_db, meet["id"], "bob") is False
    assert note_call_stopped(collab_db, meet["id"]) is True
    assert claim_session_start(collab_db, meet["id"], "bob") is True
    ok, _reason = meet_join_allowed(collab_db, meet["id"], "carol")
    assert ok
    assert end_meet(collab_db, meet["id"], "alice")
    assert claim_session_start(collab_db, meet["id"], "bob") is False
    assert meet_join_allowed(collab_db, meet["id"], "carol") == (False, "Meeting ended")


def test_list_notes_groups_and_one_reminder(collab_db):
    past = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Groceries",
        kind="todo",
        visibility="public",
        notes="Bring bags",
        items=[{"text": "Milk", "notes": "Oat", "due_at": past}],
    )
    detail = list_detail(collab_db, lst["id"], "alice")
    assert detail["notes"] == "Bring bags"
    assert detail["items"][0]["notes"] == "Oat"
    home = create_group(collab_db, "alice", "Home")
    family = create_group(collab_db, "bob", "Family")
    assert set_list_group(collab_db, lst["id"], "bob", home["id"]) is False
    assert set_list_group(collab_db, lst["id"], "alice", home["id"])
    assert set_list_group(collab_db, lst["id"], "bob", family["id"])
    alice = list_index(collab_db, "alice")["lists"][0]["group_id"]
    bob = list_index(collab_db, "bob")["lists"][0]["group_id"]
    assert alice == home["id"]
    assert bob == family["id"]
    assert len(claim_due_reminders(collab_db)) == 1
    assert claim_due_reminders(collab_db) == []


def test_list_forwarding_is_per_list_and_author_only(collab_db):
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Trip",
        kind="todo",
        visibility="private",
        items=[{"text": "Pack"}],
        participants=["bob"],
    )
    assert lst["allow_forward"] is False
    assert lst["organizer"] == "alice"
    assert user_may_share(collab_db, lst["id"], "alice")
    assert not user_may_share(collab_db, lst["id"], "bob")
    assert update_list(collab_db, lst["id"], "bob", allow_forward=True) is None
    assert link_ref(
        collab_db,
        conversation_id="conv-bob",
        kind="list",
        username="bob",
        artifact_id=lst["id"],
        member_names=["carol"],
    ) is None
    visible = suggest(collab_db, "bob", "list", "trip")
    assert visible and visible[0]["id"] == lst["id"]
    assert visible[0]["may_share"] is False
    assert list_detail(collab_db, lst["id"], "carol") is None
    turned = update_list(collab_db, lst["id"], "alice", allow_forward=True)
    assert turned["allow_forward"] is True
    assert user_may_share(collab_db, lst["id"], "bob")
    pinned = link_ref(
        collab_db,
        conversation_id="conv-bob",
        kind="list",
        username="bob",
        artifact_id=lst["id"],
        member_names=["carol"],
    )
    assert pinned["id"] == lst["id"]
    assert list_detail(collab_db, lst["id"], "carol") is not None


def test_only_author_can_delete_list_poll_and_meet(collab_db):
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Trip",
        kind="todo",
        visibility="public",
        items=[{"text": "Pack"}],
    )
    poll = create_poll(
        collab_db,
        organizer="alice",
        question="Lunch?",
        visibility="public",
        allow_multi=False,
        options=["Pizza", "Salad"],
    )
    meet = create_meet(collab_db, organizer="alice", title="Standup", visibility="public")
    assert delete_list(collab_db, lst["id"], "bob") is False
    assert delete_poll(collab_db, poll["id"], "bob") is False
    assert delete_meet(collab_db, meet["id"], "bob") is False
    assert get_list(collab_db, lst["id"])
    assert delete_list(collab_db, lst["id"], "alice") is True
    assert delete_poll(collab_db, poll["id"], "alice") is True
    assert delete_meet(collab_db, meet["id"], "alice") is True
    assert get_list(collab_db, lst["id"]) is None
    assert get_poll(collab_db, poll["id"]) is None
    assert get_meet(collab_db, meet["id"]) is None
    assert collab_db.execute("SELECT COUNT(*) FROM list_items WHERE list_id = ?", (lst["id"],)).fetchone()[0] == 0


def test_shared_user_delete_revokes_only_their_access(collab_db):
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Trip",
        kind="todo",
        visibility="private",
        items=[{"text": "Pack"}],
        participants=["bob"],
    )
    assert list_detail(collab_db, lst["id"], "bob") is not None
    assert leave_shared_list(collab_db, lst["id"], "bob") is True
    assert list_detail(collab_db, lst["id"], "bob") is None
    assert get_list(collab_db, lst["id"]) is not None
    assert list_detail(collab_db, lst["id"], "alice") is not None
    assert "bob" not in [name.lower() for name in shared_with_usernames(collab_db, lst["id"])]
    assert leave_shared_list(collab_db, lst["id"], "alice") is False


def test_index_collects_open_items_that_are_coming_up(collab_db):
    today = datetime.now(timezone.utc) + timedelta(hours=1)
    create_list(
        collab_db,
        organizer="alice",
        title="Groceries",
        kind="todo",
        visibility="public",
        items=[
            {"text": "Milk", "due_at": today.isoformat()},
            {"text": "Later", "due_at": (today + timedelta(days=3)).isoformat()},
            {"text": "Someday"},
            {"text": "Bought", "done": True},
        ],
    )
    index = list_index(collab_db, "alice")
    assert [row["text"] for row in index["reminders"]] == ["Milk", "Later"]
    assert {row["title"] for row in index["reminders"]} == {"Groceries"}
    assert index["lists"][0]["progress"]["done"] == 1


def test_list_share_names_can_be_added_and_removed(collab_db):
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Open list",
        kind="todo",
        visibility="public",
        items=[{"text": "Peas"}],
    )
    added = update_list(collab_db, lst["id"], "alice", participants=["bob"])
    assert "bob" in added["participants"]
    assert shared_with_usernames(collab_db, lst["id"]) == ["bob"]
    kept = update_list(collab_db, lst["id"], "alice", visibility="public")
    assert "bob" in kept["participants"]
    removed = update_list(collab_db, lst["id"], "alice", participants=[])
    assert "bob" not in removed["participants"]
    assert shared_with_usernames(collab_db, lst["id"]) == []
    collab_db.execute(
        "INSERT INTO list_participants (list_id, username) VALUES (?, ?)",
        (lst["id"], "bob"),
    )
    collab_db.commit()
    assert shared_with_usernames(collab_db, lst["id"]) == []
    restored = update_list(collab_db, lst["id"], "alice", participants=["bob"])
    assert shared_with_usernames(collab_db, lst["id"]) == ["bob"]
    assert restored["participants"]


def test_shared_todo_is_writable_until_author_locks(collab_db):
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Veges",
        kind="todo",
        visibility="private",
        items=[{"text": "Peas"}],
        participants=["bob"],
    )
    assert lst["read_only"] is False
    assert add_item(collab_db, lst["id"], "bob", "Carrots")
    locked = update_list(collab_db, lst["id"], "alice", read_only=True)
    assert locked["read_only"] is True
    assert locked["can_edit"] is True
    assert add_item(collab_db, lst["id"], "bob", "More") is None
    detail = list_detail(collab_db, lst["id"], "bob")
    assert detail["can_edit"] is False
    assert add_item(collab_db, lst["id"], "alice", "Still mine")


def test_item_invite_and_shared_calendars(collab_db):
    from aird.mail.store import events_for_user

    lst = create_list(
        collab_db,
        organizer="alice",
        title="Plan",
        kind="todo",
        visibility="private",
        items=[{"text": "Draft"}, {"text": "Ship"}],
    )
    opened = list_detail(collab_db, lst["id"], "alice")
    draft = next(item for item in opened["items"] if item["text"] == "Draft")
    ship = next(item for item in opened["items"] if item["text"] == "Ship")
    shared = set_item_members(collab_db, lst["id"], draft["id"], "alice", ["bob"])
    invited = next(item for item in shared["items"] if item["id"] == draft["id"])
    assert invited["members"] == ["bob"]
    assert list_detail(collab_db, lst["id"], "eve") is None
    bob = list_detail(collab_db, lst["id"], "bob")
    assert bob["can_edit"] is False
    assert next(item for item in bob["items"] if item["id"] == draft["id"])["can_edit"] is True
    assert next(item for item in bob["items"] if item["id"] == ship["id"])["can_edit"] is False
    assert patch_item(collab_db, lst["id"], draft["id"], "bob", text="Draft v2")
    assert patch_item(collab_db, lst["id"], ship["id"], "bob", text="Nope") is None
    assert add_item(collab_db, lst["id"], "bob", "Extra") is None
    assert set_item_members(collab_db, lst["id"], draft["id"], "bob", ["carol"]) is None

    update_list(collab_db, lst["id"], "alice", participants=["carol"])
    start = "2026-06-01T15:00:00+00:00"
    end = "2026-06-01T16:00:00+00:00"
    event = schedule_event(
        collab_db,
        lst["id"],
        "bob",
        title="Review",
        starts_at=start,
        ends_at=end,
        item_id=draft["id"],
    )
    assert event["item_id"] == draft["id"]
    assert involved_usernames(collab_db, lst["id"]) == ["alice", "bob", "carol"]
    for person in ("alice", "bob", "carol"):
        assert "Review" in [row["title"] for row in events_for_user(collab_db, person)]
    from aird.mail.store import upsert_event

    upsert_event(
        collab_db,
        username="alice",
        source="meet",
        source_id="other-meet",
        title="asdf",
        starts_at=start,
        ends_at=end,
        location="https://example.net/meet/asdf",
    )
    cal = list_calendar(collab_db, lst["id"], "carol")
    assert cal["people"] == ["alice", "bob", "carol"]
    assert any(row["title"] == "Review" and row["username"] == "alice" for row in cal["events"])
    assert "asdf" not in [card["title"] for card in cal["cards"]]
    assert "asdf" not in [row["title"] for row in cal["events"]]
    review_cards = [card for card in cal["cards"] if card["title"] == "Review"]
    assert len(review_cards) == 1
    assert review_cards[0]["people"] == ["bob", "alice", "carol"]
    assert list_calendar(collab_db, lst["id"], "eve") is None
    assert set_event_attendees(collab_db, lst["id"], event["id"], "carol", ["dave"]) is None
    changed = set_event_attendees(collab_db, lst["id"], event["id"], "alice", ["dave"])
    assert changed["id"] == event["id"]
    assert "Review" not in [row["title"] for row in events_for_user(collab_db, "alice")]
    assert "Review" not in [row["title"] for row in events_for_user(collab_db, "carol")]
    assert "Review" in [row["title"] for row in events_for_user(collab_db, "bob")]
    assert "Review" in [row["title"] for row in events_for_user(collab_db, "dave")]
    narrowed = [card for card in list_calendar(collab_db, lst["id"], "alice")["cards"] if card["title"] == "Review"]
    assert len(narrowed) == 1
    assert narrowed[0]["people"] == ["bob", "dave"]

    meet = schedule_event(
        collab_db,
        lst["id"],
        "alice",
        title="Standup",
        starts_at=start,
        ends_at=end,
        meet=True,
    )
    assert meet["join_path"].startswith("/meet/")
    standup_cards = [card for card in list_calendar(collab_db, lst["id"], "bob")["cards"] if card["title"] == "Standup"]
    assert len(standup_cards) == 1
    assert standup_cards[0]["people"] == ["alice", "bob", "carol"]
    assert standup_cards[0]["join"].startswith("/meet/")
    assert set_event_attendees(collab_db, lst["id"], meet["id"], "alice", ["bob"])["id"] == meet["id"]
    assert "Standup" not in [row["title"] for row in events_for_user(collab_db, "carol")]
    left = [card for card in list_calendar(collab_db, lst["id"], "bob")["cards"] if card["title"] == "Standup"]
    assert left[0]["people"] == ["alice", "bob"]
    standup = [row for row in events_for_user(collab_db, "bob") if row["title"] == "Standup"]
    assert standup
    assert standup[0]["starts_at"].startswith("2026-06-01T15:00:00")
    assert cancel_event(collab_db, lst["id"], event["id"], "carol") is False
    assert cancel_event(collab_db, lst["id"], event["id"], "alice") is True
    assert "Review" not in [row["title"] for row in events_for_user(collab_db, "bob")]


def test_calendar_invite_references_the_list(collab_db, monkeypatch):
    from aird.mail.calendar import _list_link, render_event
    from aird.mail.store import events_for_user
    from aird.plugins.collab.lists_db import preview_url

    monkeypatch.setattr("aird.services.email_service.public_base_url", lambda: "https://example.net")
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Plan",
        kind="todo",
        visibility="private",
        items=[{"text": "One"}, {"text": "Two"}, {"text": "Three"}, {"text": "Four"}],
        participants=["bob"],
    )
    opened = list_detail(collab_db, lst["id"], "alice")
    first, second = opened["items"][0], opened["items"][1]
    patch_item(collab_db, lst["id"], first["id"], "alice", done=True)
    patch_item(collab_db, lst["id"], second["id"], "alice", text="Two revised")
    view = list_preview(collab_db, lst["id"], "bob")
    assert [row["text"] for row in view["items"]] == ["One", "Two revised", "Three", "Four"]
    assert [row["done"] for row in view["items"]] == [True, False, False, False]
    assert list_preview(collab_db, lst["id"], "eve") is None
    event = schedule_event(
        collab_db,
        lst["id"],
        "alice",
        title="Review",
        starts_at="2026-12-07T15:00:00+00:00",
        ends_at="2026-12-07T16:00:00+00:00",
        item_id=first["id"],
    )
    link = preview_url(lst["id"], first["id"])
    stored = next(row for row in events_for_user(collab_db, "bob") if row["title"] == "Review")
    assert stored["description"].startswith("Item:\nOne")
    assert f"List: {link}" in stored["description"]
    assert "Two revised" not in stored["description"]
    assert _list_link(stored) == link
    assert "URL:" in render_event(stored)
    scoped = list_preview(collab_db, lst["id"], "alice", event["item_id"])
    assert [row["text"] for row in scoped["items"]] == ["One"]


def test_resend_invite_emails_guests(collab_db, monkeypatch):
    from aird.mail.calendar import render_request

    ics = render_request(
        {
            "source": "list-event",
            "source_id": "evt",
            "title": "Review",
            "starts_at": "2026-12-07T15:00:00+00:00",
            "ends_at": "2026-12-07T16:00:00+00:00",
            "rrule": "FREQ=WEEKLY;BYDAY=MO",
            "location": "https://example/meet/abc",
            "username": "alice",
        },
        "alice",
        ["alice", "bob"],
    )
    assert "METHOD:REQUEST" in ics
    assert "ORGANIZER" in ics and "mailto:alice@" in ics
    assert "mailto:bob@" in ics
    assert "RRULE:FREQ=WEEKLY;BYDAY=MO" in ics

    lst = create_list(
        collab_db,
        organizer="alice",
        title="Plan",
        kind="todo",
        visibility="private",
        items=[{"text": "Draft"}],
        participants=["bob"],
    )
    event = schedule_event(
        collab_db,
        lst["id"],
        "alice",
        title="Review",
        starts_at="2026-12-07T15:00:00+00:00",
        ends_at="2026-12-07T16:00:00+00:00",
    )
    assert send_event_invites(collab_db, lst["id"], event["id"], "bob") is None
    sent = []

    def fake_send(conn, username, recipient, subject, body, **kwargs):
        sent.append((username, recipient, subject, kwargs.get("calendar_ics") or "", body))
        return True

    monkeypatch.setattr("aird.mail.send.send_from_mailbox", fake_send)
    result = send_event_invites(collab_db, lst["id"], event["id"], "alice")
    assert result["emailed"] == ["bob"]
    assert sent[0][0] == "alice"
    assert sent[0][1].startswith("bob@")
    assert sent[0][2] == "Invite: Review"
    assert "METHOD:REQUEST" in sent[0][3]
    assert "ORGANIZER" in sent[0][3] and "mailto:alice@" in sent[0][3]
    assert "Items:" in sent[0][4] and "Draft" in sent[0][4]


def test_group_share_opens_its_lists_and_invite_names_them(collab_db, monkeypatch):
    from aird.mail.store import events_for_user

    monkeypatch.setattr("aird.services.email_service.public_base_url", lambda: "https://example.net")
    alpha = create_list(
        collab_db,
        organizer="alice",
        title="Alpha",
        kind="todo",
        visibility="private",
        items=[{"text": "Secret"}],
    )
    beta = create_list(
        collab_db,
        organizer="alice",
        title="Beta",
        kind="todo",
        visibility="private",
        items=[{"text": "Other"}],
    )
    group = create_group(collab_db, "alice", "Crew")
    assert set_list_group(collab_db, alpha["id"], "alice", group["id"])
    assert set_list_group(collab_db, beta["id"], "alice", group["id"])
    assert set_group_participants(collab_db, group["id"], "alice", ["bob"]) == ["bob"]
    assert list_detail(collab_db, alpha["id"], "bob")["title"] == "Alpha"
    assert list_detail(collab_db, alpha["id"], "bob")["group_id"] == group["id"]
    assert list_detail(collab_db, alpha["id"], "eve") is None
    assert list_calendar(collab_db, alpha["id"], "bob") is not None
    assert list_calendar(collab_db, alpha["id"], "eve") is None
    indexed = list_index(collab_db, "bob")
    assert any(row["id"] == group["id"] and row["can_edit"] is False for row in indexed["groups"])
    assert next(row for row in indexed["lists"] if row["id"] == alpha["id"])["group_id"] == group["id"]
    listed = schedule_event(
        collab_db,
        alpha["id"],
        "alice",
        title="All items",
        starts_at="2026-12-08T15:00:00+00:00",
        ends_at="2026-12-08T16:00:00+00:00",
    )
    assert listed
    own = next(row for row in events_for_user(collab_db, "alice") if row["title"] == "All items")
    assert own["description"].startswith("Items:\nSecret")
    event = schedule_group_event(
        collab_db,
        group["id"],
        "alice",
        title="Standup",
        starts_at="2026-12-09T15:00:00+00:00",
        ends_at="2026-12-09T16:00:00+00:00",
    )
    assert event and event["group_id"] == group["id"]
    assert not event.get("list_id")
    stored = next(row for row in events_for_user(collab_db, "bob") if row["title"] == "Standup")
    assert "Lists:" in stored["description"]
    assert "Alpha" in stored["description"] and "Beta" in stored["description"]
    assert "Secret" not in stored["description"]
    viewed = group_calendar(collab_db, group["id"], "bob")
    assert viewed is not None
    card = next(row for row in viewed["cards"] if row["title"] == "Standup")
    assert card["item_id"] == ""
    assert "Secret" not in card.values()
    assert group_calendar(collab_db, group["id"], "eve") is None


def test_repeat_rules_match_outlook_patterns():
    from datetime import datetime, timedelta, timezone

    from aird.plugins.collab.recurrence import build_rrule, describe_rrule, expand_between

    weekday = build_rrule({"freq": "daily", "daily_mode": "weekday"})
    assert weekday == "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"
    assert describe_rrule(weekday) == "Every weekday"
    weekend = build_rrule({"freq": "weekly", "interval": 1, "by_day": ["SA", "SU"], "end": "never"})
    assert weekend == "FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,SA"
    assert describe_rrule(weekend) == "Every weekend"
    monthly = build_rrule({
        "freq": "monthly",
        "monthly_mode": "nth",
        "nth": -1,
        "nth_day": "FR",
        "interval": 1,
        "end": "count",
        "count": 6,
    })
    assert monthly == "FREQ=MONTHLY;INTERVAL=1;BYDAY=-1FR;COUNT=6"
    yearly = build_rrule({
        "freq": "yearly",
        "yearly_mode": "day",
        "year_month": 12,
        "month_day": 25,
        "interval": 1,
    })
    assert "BYMONTH=12" in yearly and "BYMONTHDAY=25" in yearly
    start = datetime(2026, 12, 7, 15, 0, tzinfo=timezone.utc)
    days = expand_between(
        start,
        start + timedelta(hours=1),
        weekday,
        window_start=start,
        window_end=start + timedelta(days=6),
        limit=10,
    )
    assert [item[0].date().isoformat() for item in days] == [
        "2026-12-07",
        "2026-12-08",
        "2026-12-09",
        "2026-12-10",
        "2026-12-11",
    ]


def test_recurring_meeting_is_copied_to_every_calendar(collab_db):
    from aird.mail.calendar import render_ics
    from aird.mail.store import events_for_user

    # The list shows upcoming dates only, so start on the next Monday.
    now = datetime.now(timezone.utc)
    monday = (now + timedelta(days=7 - now.weekday())).replace(hour=15, minute=0, second=0, microsecond=0)
    lst = create_list(
        collab_db,
        organizer="alice",
        title="Plan",
        kind="todo",
        visibility="private",
        items=[{"text": "Draft"}],
        participants=["bob"],
    )
    event = schedule_event(
        collab_db,
        lst["id"],
        "alice",
        title="Review",
        starts_at=monday.isoformat(),
        ends_at=(monday + timedelta(hours=1)).isoformat(),
        meet=True,
        repeat={"freq": "weekly", "interval": 1, "by_day": ["MO", "WE"], "end": "count", "count": 4},
    )
    assert event["rrule"] == "FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;COUNT=4"
    assert "Monday" in event["repeat_label"]
    for person in ("alice", "bob"):
        stored = [row for row in events_for_user(collab_db, person) if row["title"] == "Review"]
        assert len(stored) == 1
        assert stored[0]["rrule"].endswith("COUNT=4")
        assert "RRULE:FREQ=WEEKLY" in render_ics(stored, person)
    shown = [
        row["starts_at"][:10]
        for row in list_calendar(collab_db, lst["id"], "bob")["events"]
        if row["title"] == "Review" and row["username"] == "alice"
    ]
    assert shown == [(monday + timedelta(days=d)).date().isoformat() for d in (0, 2, 7, 9)]
    # Its room is a scheduled meeting that works until 6 hours after the last occurrence.
    from aird.plugins.collab.meet_db import get_meet

    room = get_meet(collab_db, event["meet_id"])
    assert room["kind"] == "scheduled" and not room["no_expiry"]
    last_end = monday + timedelta(days=9, hours=1)
    assert datetime.fromisoformat(room["expires_at"]) == last_end + timedelta(hours=6)
    # The list's calendar copies stay when the room changes.
    from aird.plugins.collab.meet_db import update_meet

    update_meet(collab_db, room["id"], "alice", title="Review (moved)")
    assert len([row for row in events_for_user(collab_db, "bob") if row["title"] == "Review"]) == 1


def test_a_list_event_series_with_no_end_keeps_its_room(collab_db):
    from aird.plugins.collab.meet_db import get_meet

    start = (datetime.now(timezone.utc) + timedelta(days=1)).replace(microsecond=0)
    lst = create_list(collab_db, organizer="alice", title="Weekly", kind="todo", visibility="private", items=[])
    event = schedule_event(
        collab_db,
        lst["id"],
        "alice",
        title="Standup",
        starts_at=start.isoformat(),
        ends_at=(start + timedelta(hours=1)).isoformat(),
        meet=True,
        repeat={"freq": "daily", "interval": 1},
    )
    assert "COUNT" not in event["rrule"] and "UNTIL" not in event["rrule"]
    room = get_meet(collab_db, event["meet_id"])
    assert room["kind"] == "scheduled" and room["no_expiry"] and room["live"]
