"""References in chat (docs/references-plan.md, builder F): mentions, @@groups, @everyone, take-backs,
"Linked from" cleanup, membership hooks, automatic tags and personal pins on the shelf.

Real chat mailboxes and one database file that is both the main and the collab database (as in
production). Nobody is messaged or rung: deliveries are captured.
"""

from __future__ import annotations

import sqlite3
import time
from unittest.mock import patch

import pytest

from aird.db import init_db
from aird.db.users import create_user
from aird.next.notifications import store as feed
from aird.next.refs import registry, uses
from aird.next.refs.schema import forget_ready, ready
from aird.next.tags import groups as tag_groups
from aird.plugins.chat import autotags, db as chat_db, mentions, notify
from aird.plugins.chat.mailbox import reset_pool
from aird.plugins.collab import chat_access, lists_db, refs as collab_refs
from aird.plugins.collab.schema import ensure_collab_schema

PEOPLE = ("alice", "bob", "carol", "dave")
E2E = {"v": 1, "ct": "Y2lwaGVy", "iv": "aXZpdml2aXZpdml2"}


@pytest.fixture
def env(tmp_path):
    reset_pool()
    chat_access.forget_members()
    tag_groups.forget()
    forget_ready()
    path = tmp_path / "aird.db"
    central = sqlite3.connect(path)
    init_db(central)
    for name in PEOPLE:
        create_user(central, name, "secret", role="user")
    central.commit()
    collab = sqlite3.connect(path)
    collab.row_factory = sqlite3.Row
    ensure_collab_schema(collab)
    collab.commit()
    delivered: list[dict] = []
    with (
        patch("aird.constants.ROOT_DIR", str(tmp_path)),
        patch("aird.constants.MULTI_USER", True),
        patch("aird.constants.DB_PATH", str(path)),
        patch.object(chat_access, "_chat_on", return_value=True),
        patch.object(notify, "deliver", side_effect=lambda **kw: delivered.append(kw)),
        patch.object(notify, "dispatch_delivery", lambda *a, **k: None),
        patch("aird.notifications.engine.deliver", side_effect=lambda **kw: delivered.append({"feed": True, **kw})),
    ):
        yield {"central": central, "collab": collab, "delivered": delivered, "path": path}
    reset_pool()
    chat_access.forget_members()
    tag_groups.forget()
    collab.close()
    central.close()


def _dm(central, left: str, right: str) -> str:
    left_id = chat_db.resolve_user_id(central, left)
    right_id = chat_db.resolve_user_id(central, right)
    conv = chat_db.find_dm_conversation(left, right) or chat_db.create_dm_conversation(central, left_id, right_id)
    chat_db.respond_to_request(actor=left, conversation_id=conv, action="accept")
    chat_db.respond_to_request(actor=right, conversation_id=conv, action="accept")
    return conv


def _group(central, title: str, members: tuple[str, ...], creator: str = "alice", accept: tuple[str, ...] | None = None) -> str:
    for name in members:
        _dm(central, creator, name)
    conv = chat_db.create_group_conversation(central, creator_username=creator, title=title, member_usernames=list(members))
    for name in members if accept is None else accept:
        chat_db.respond_to_request(actor=name, conversation_id=conv, action="accept")
    chat_access.forget_members()
    tag_groups.forget()
    return conv


def _send(central, sender: str, conv: str, *, body: str = "", asked: list[str] | None = None) -> dict:
    meta = {"e2e": E2E, "mentions": asked} if asked is not None else None
    return chat_db.insert_message(central, username=sender, conversation_id=conv, msg_type="text", body=body, metadata=meta)


def _feed(conn, username: str) -> list[dict]:
    return feed.page(conn, username, filter_="mentions")["items"]


def _list(collab, title: str, visibility: str = "public") -> dict:
    made = lists_db.create_list(collab, organizer="alice", title=title, kind="todo", visibility=visibility, items=[{"text": "milk"}])
    collab.commit()
    return made


def _group_name(collab, conv: str, title: str) -> str:
    return registry.mint(ready(collab), kind="group", target_id=f"chat:{conv}", owner="", title=title)


# --------------------------------------------------------------------------- reading what a message asks for


def test_split_reads_names_groups_and_everyone():
    asked = mentions.split(["bob", "@@Family", "@everyone", "bob", "", "@@not a name", 7])
    assert asked.names == ("bob", "7")
    assert asked.groups == ("family",)
    assert asked.everyone is True
    assert not mentions.split(None)
    assert not mentions.split("bob")


def test_plain_bodies_read_tokens_but_never_code():
    asked = mentions.from_body("hi @bob and @@family, @everyone! `@carol` <code>@dave</code>")
    assert asked.names == ("bob",)
    assert asked.groups == ("family",)
    assert asked.everyone
    # Old clients' highlighted names (a dotted username) still count; inside code they don't.
    assert mentions.from_body("ping @a.b").names == ("a.b",)
    assert mentions.from_body("<strong>@bob</strong> <code>@carol</code>").names == ("bob",)
    assert mentions.token_text("a <code>`x` @bob</code> b") == "a `'x' @bob` b"


# --------------------------------------------------------------------------- who is mentioned


def test_plain_and_old_encrypted_mentions_keep_working(env):
    central = env["central"]
    conv = _group(central, "Family", ("bob", "carol"))
    plain = _send(central, "alice", conv, body="hi @bob and @zed")
    assert plain["mentions"] == ["bob"]
    assert "mention_all" not in plain["metadata"]
    old = _send(central, "alice", conv, asked=["carol", "zed", "alice"])
    assert old["mentions"] == ["carol"], "only people in the chat, never the writer"
    assert old["metadata"]["mentions"] == ["carol"]


def test_group_mention_tells_its_members_who_are_in_this_chat(env):
    central, collab = env["central"], env["collab"]
    family = _group(central, "Family", ("bob", "carol"))
    trip = _group(central, "Trip", ("bob", "dave"))
    name = _group_name(collab, family, "Family")
    msg = _send(central, "alice", trip, asked=[f"@@{name}"])
    # Family is alice, bob, carol; Trip has bob and dave: only bob.
    assert msg["mentions"] == ["bob"]
    assert msg["metadata"]["mention_groups"] == [name]
    assert "mention_all" not in msg["metadata"]
    plain = _send(central, "alice", trip, body=f"hey @@{name}")
    assert plain["mentions"] == ["bob"]


def test_group_mention_needs_the_writer_in_the_group(env):
    central, collab = env["central"], env["collab"]
    family = _group(central, "Family", ("bob", "carol"))
    trip = _group(central, "Trip", ("bob", "dave"))
    name = _group_name(collab, family, "Family")
    msg = _send(central, "dave", trip, asked=[f"@@{name}"])
    assert msg["mentions"] == [], "dave is not in Family"
    assert _send(central, "alice", trip, asked=["@@no-such-group"])["mentions"] == []


def test_group_mention_skips_people_who_have_not_accepted_here(env):
    central, collab = env["central"], env["collab"]
    family = _group(central, "Family", ("bob", "carol"))
    trip = _group(central, "Trip", ("bob", "carol"), accept=("bob",))
    name = _group_name(collab, family, "Family")
    assert _send(central, "alice", trip, asked=[f"@@{name}"])["mentions"] == ["bob"]


def test_everyone_tells_all_members_at_most_every_ten_minutes(env):
    central = env["central"]
    conv = _group(central, "Family", ("bob", "carol"))
    first = _send(central, "alice", conv, asked=["@everyone"])
    assert sorted(first["mentions"]) == ["bob", "carol"]
    assert first["metadata"]["mention_all"] is True
    assert first["metadata"]["mention_direct"] == []
    again = _send(central, "bob", conv, asked=["@everyone"])
    assert again["mentions"] == [], "a second @everyone within ten minutes is plain text"
    assert "mention_all" not in again["metadata"]
    # Ten minutes later it counts again.
    env["collab"].execute("UPDATE chat_everyone_log SET at = at - ?", (mentions.EVERYONE_GAP_S * 1000 + 1,))
    env["collab"].commit()
    later = _send(central, "bob", conv, body="@everyone dinner")
    assert sorted(later["mentions"]) == ["alice", "carol"]


def test_everyone_with_a_name_keeps_the_name_direct(env):
    central = env["central"]
    conv = _group(central, "Family", ("bob", "carol"))
    msg = _send(central, "alice", conv, asked=["@everyone", "bob"])
    assert msg["mentions"] == ["bob", "carol"]
    assert msg["metadata"]["mention_direct"] == ["bob"]


def test_everyone_is_for_groups_only(env):
    central = env["central"]
    conv = _dm(central, "alice", "bob")
    assert _send(central, "alice", conv, asked=["@everyone"])["mentions"] == []
    assert _send(central, "alice", conv, body="@everyone hi")["mentions"] == []


def test_a_forward_never_tells_a_group_or_everyone(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob", "carol"))
    name = _group_name(collab, conv, "Family")
    meta = {"forwarded_from": {"username": "carol"}}
    msg = chat_db.insert_message(central, username="alice", conversation_id=conv, msg_type="text", body=f"@everyone @@{name} @bob", metadata=meta)
    assert msg["mentions"] == ["bob"]
    assert "mention_all" not in msg["metadata"] and "mention_groups" not in msg["metadata"]
    # It didn't use up the chat's @everyone either.
    assert mentions.claim_everyone(ready(collab), conv, "alice") is True


# --------------------------------------------------------------------------- notifications


def _pushes(env, username: str) -> list[dict]:
    return [d for d in env["delivered"] if d.get("username") == username and not d.get("feed")]


def test_mentions_land_in_notifications_and_a_muted_chat_only_hears_direct_ones(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob", "carol"))
    chat_db.set_muted("carol", conv, True)
    msg = _send(central, "alice", conv, asked=["@everyone", "bob"])
    notify.dispatch_message(msg, sender_id=chat_db.resolve_user_id(central, "alice"), sender_username="alice")
    # bob was named: a push (the message's own) and a mention in Notifications.
    assert _pushes(env, "bob") and _pushes(env, "bob")[0]["socket_payload"]["mention"] is True
    bob = _feed(collab, "bob")
    assert len(bob) == 1 and bob[0]["title"] == "alice mentioned you in Family"
    assert bob[0]["url"] == f"/chat?c={conv}&m={msg['id']}"
    # carol muted the chat and was only in @everyone: Notifications, no push.
    assert _pushes(env, "carol") == []
    carol = _feed(collab, "carol")
    assert len(carol) == 1 and carol[0]["title"] == "alice mentioned everyone in Family"
    assert not [d for d in env["delivered"] if d.get("feed") and d.get("username") == "carol"]


def test_a_direct_mention_reaches_a_muted_chat(env):
    central = env["central"]
    conv = _group(central, "Family", ("bob", "carol"))
    chat_db.set_muted("bob", conv, True)
    msg = _send(central, "alice", conv, asked=["bob"])
    notify.dispatch_message(msg, sender_id=chat_db.resolve_user_id(central, "alice"), sender_username="alice")
    assert _pushes(env, "bob"), "named: told even in a muted chat"
    assert [p["socket_payload"]["mention"] for p in _pushes(env, "carol")] == [False]
    assert _feed(env["collab"], "carol") == []


def test_push_text_shows_titles_not_signs(env):
    central, collab = env["central"], env["collab"]
    conv = _dm(central, "alice", "bob")
    made = _list(collab, "Groceries")
    slug = made["slug"]
    msg = _send(central, "alice", conv, body=f"buy from $${slug} @bob")
    with patch("aird.next.refs.places.section_on", return_value=True):
        notify.dispatch_message(msg, sender_id=chat_db.resolve_user_id(central, "alice"), sender_username="alice")
    body = _pushes(env, "bob")[0]["push_payload"]["body"]
    assert "Groceries" in body and "$$" not in body


def test_an_edit_tells_new_names_and_takes_back_removed_ones_within_a_minute(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob", "carol"))
    msg = _send(central, "alice", conv, asked=["bob"])
    notify.dispatch_message(msg, sender_id=chat_db.resolve_user_id(central, "alice"), sender_username="alice")
    assert len(_feed(collab, "bob")) == 1
    before = chat_db.get_message("alice", msg["id"])
    after = chat_db.edit_message(actor="alice", conversation_id=conv, message_id=msg["id"], body="", e2e=E2E, mentions=["carol"])
    assert after["mentions"] == ["carol"]
    env["delivered"].clear()
    notify.dispatch_mentions_edited("alice", before, after)
    assert _feed(collab, "bob") == [], "bob's name came out within a minute: taken back"
    assert len(_feed(collab, "carol")) == 1
    assert [d for d in env["delivered"] if d.get("feed") and d.get("username") == "carol"], "a new mention is pushed"
    # Later than a minute, a removed name stays told.
    collab.execute("UPDATE ref_mention_log SET at = at - ?", (mentions.TAKE_BACK_S * 1000 + 1,))
    collab.commit()
    before = chat_db.get_message("alice", msg["id"])
    after = chat_db.edit_message(actor="alice", conversation_id=conv, message_id=msg["id"], body="", e2e=E2E, mentions=[])
    notify.dispatch_mentions_edited("alice", before, after)
    assert len(_feed(collab, "carol")) == 1


def test_an_edit_keeping_everyone_does_not_use_up_the_limit(env):
    central = env["central"]
    conv = _group(central, "Family", ("bob", "carol"))
    msg = _send(central, "alice", conv, asked=["@everyone"])
    assert msg["metadata"]["mention_all"]
    edited = chat_db.edit_message(actor="alice", conversation_id=conv, message_id=msg["id"], body="", e2e=E2E, mentions=["@everyone"])
    assert edited["metadata"]["mention_all"] is True
    assert sorted(edited["mentions"]) == ["bob", "carol"]


def test_deleting_a_message_takes_back_its_mentions_and_references(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob", "carol"))
    msg = _send(central, "alice", conv, asked=["bob"])
    notify.dispatch_message(msg, sender_id=chat_db.resolve_user_id(central, "alice"), sender_username="alice")
    rows = ready(collab)
    rows.execute(
        "INSERT INTO ref_uses (kind, name, place_kind, place_id, place_title, author, audience_json, at) VALUES (?,?,?,?,?,?,?,?)",
        ("list", "groceries", mentions.PLACE, f"{conv}/{msg['id']}", "Family", "alice", None, 1),
    )
    rows.commit()
    assert _feed(collab, "bob")
    chat_db.delete_message(actor="alice", conversation_id=conv, message_id=msg["id"])
    assert _feed(collab, "bob") == []
    assert collab.execute("SELECT COUNT(*) FROM ref_uses WHERE place_id = ?", (f"{conv}/{msg['id']}",)).fetchone()[0] == 0


def test_deleting_a_chat_takes_back_everything_it_sent(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob", "carol"))
    msg = _send(central, "alice", conv, asked=["@everyone"])
    notify.dispatch_message(msg, sender_id=chat_db.resolve_user_id(central, "alice"), sender_username="alice")
    assert _feed(collab, "bob") and _feed(collab, "carol")
    chat_db.delete_conversation("alice", conv, central)
    assert _feed(collab, "bob") == [] and _feed(collab, "carol") == []
    assert collab.execute("SELECT COUNT(*) FROM ref_mention_log WHERE place_id LIKE ?", (f"{conv}/%",)).fetchone()[0] == 0
    assert collab.execute("SELECT COUNT(*) FROM chat_everyone_log WHERE conversation_id = ?", (conv,)).fetchone()[0] == 0


def test_taking_back_never_raises_without_a_database():
    with patch("aird.constants.DB_PATH", None):
        assert mentions.take_back("c", "m", ["bob"]) == []
        assert mentions.on_deleted("c", "m") == 0
        assert mentions.on_chat_deleted("c") == 0
        assert mentions.notify({"conversation_id": "c", "id": "m"}, sender="a", usernames=["b"]) == []


# --------------------------------------------------------------------------- membership changes


def test_membership_changes_tell_groups(env):
    central = env["central"]
    seen: list[str] = []
    with patch.object(tag_groups, "chat_changed", side_effect=lambda conn, cid: seen.append(cid)):
        conv = _group(central, "Family", ("bob",))
        _dm(central, "alice", "carol")
        chat_db.add_member(central, actor="alice", conversation_id=conv, username="carol")
        chat_db.respond_to_request(actor="carol", conversation_id=conv, action="accept")
        chat_db.remove_member(actor="alice", conversation_id=conv, username="carol")
        assert seen.count(conv) >= 4, seen
        seen.clear()
        chat_db.delete_conversation("alice", conv, central)
        assert seen == [conv]


def test_a_broken_groups_hook_never_stops_the_chat(env):
    central = env["central"]
    with patch.object(tag_groups, "chat_changed", side_effect=RuntimeError("boom")):
        conv = _group(central, "Family", ("bob",))
        assert chat_db.get_conversation("bob", conv)["members"]


# --------------------------------------------------------------------------- automatic tags


def test_files_sent_from_files_get_chat_attachment_and_voice_note(env):
    central = env["central"]
    conv = _group(central, "Family", ("bob",))
    applied: list[tuple] = []
    meta = {
        "attachments": [
            {"owner_username": "alice", "owner_rel": "docs/plan.pdf", "original_name": "plan.pdf"},
            {"owner_username": "alice", "owner_rel": "memos/hello.webm", "original_name": "voice-2026.webm"},
            {"owner_username": "alice", "owner_rel": ".aird-chats/c/x/upload.png", "original_name": "upload.png"},
            {"owner_username": "bob", "owner_rel": "his.txt", "original_name": "his.txt"},
        ]
    }
    msg = {"id": "m1", "conversation_id": conv, "metadata": meta}
    with patch("aird.next.tags.auto.apply", side_effect=lambda *a, **k: applied.append((a[1:5], k.get("origin")))):
        count = autotags.sent("alice", msg)
    assert count == 2
    keys = [(a[0][1], a[0][3]) for a in applied]
    assert ("chat-attachment", "docs/plan.pdf") in keys
    assert ("chat-attachment", "memos/hello.webm") in keys
    voice = [k for k in keys if k[0] == "voice-note"]
    from aird.plugins.chat.files import is_voice_filename

    assert voice == ([("voice-note", "memos/hello.webm")] if is_voice_filename("voice-2026.webm") else [])
    origin = applied[0][1]
    assert origin["kind"] == "chat.conversation" and origin["id"] == conv and origin["messageId"] == "m1"
    assert origin["title"] == "Family" and origin["url"] == f"/chat?c={conv}&m=m1"


def test_saving_an_attachment_into_files_tags_the_copy(env):
    central = env["central"]
    conv = _dm(central, "alice", "bob")
    applied: list[tuple] = []
    with patch("aird.next.tags.auto.apply", side_effect=lambda *a, **k: applied.append(a[1:5])):
        assert autotags.saved("bob", conv, "m9", "Downloads/plan.pdf", "plan.pdf") is True
    assert ("bob", "chat-attachment", "file", "Downloads/plan.pdf") in applied
    assert autotags.saved("bob", conv, "m9", "") is False


def test_linking_a_list_tags_it_from_chat_for_its_owner(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob",))
    item = _list(collab, "Groceries", visibility="private")
    applied: list[tuple] = []
    with patch("aird.next.tags.auto.apply", side_effect=lambda *a, **k: applied.append((a[1:5], k.get("origin"))) or True):
        ref = collab_refs.link_ref(collab, conversation_id=conv, kind="list", username="alice", artifact_id=str(item["id"]), member_names=["alice", "bob"], group=True)
        assert ref is not None
        collab_refs.link_ref(collab, conversation_id=conv, kind="list", username="alice", artifact_id=str(item["id"]), member_names=["alice", "bob"], group=True)
    assert [a[0] for a in applied] == [("alice", "from-chat", "list", str(item["id"]))], "once, for the owner"
    assert applied[0][1]["url"] == f"/chat?c={conv}"


def test_autotags_never_raise():
    with patch("aird.next.tags.auto.apply", side_effect=RuntimeError("boom")):
        assert autotags.saved("bob", "c", "m", "a.txt") is False
        assert autotags.sent("bob", {"conversation_id": "c", "metadata": {"attachments": [{"owner_username": "bob", "owner_rel": "a.txt"}]}}) == 0
        assert autotags.linked(None, "bob", "list", "1", "c") is False


# --------------------------------------------------------------------------- the shelf


def test_linked_items_carry_the_new_sign_and_keep_the_old_one(env):
    collab = env["collab"]
    item = _list(collab, "Groceries")
    slug = item["slug"]
    public = collab_refs._public("list", item)
    assert public["token"] == f"#{slug}"
    assert public["ref_token"] == f"$${slug.lower()}"
    assert collab_refs.ref_token("poll", "Lunch") == "%%lunch"
    assert collab_refs.ref_token("meet", "standup") == "//standup"
    assert collab_refs.ref_token("file", "x") == ""


def _fake_resolve(ok: set[tuple[str, str]]):
    def answer(conn, viewer, wanted):
        out = []
        for kind, name in wanted:
            if (kind, name) in ok:
                out.append({"kind": kind, "name": name, "state": "ok", "canOpen": True, "title": f"T {name}", "owner": "alice",
                            "entity": {"kind": "files.file", "id": name, "url": f"/files?p={name}"}})
            else:
                out.append({"kind": kind, "name": name, "state": "hidden", "canOpen": False, "title": ""})
        return out

    return answer


def test_pinning_an_email_event_or_file_needs_one_you_can_open(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob",))
    fake = _fake_resolve({("file", "plan-ab12"), ("mail", "invoice-cd34")})
    with patch("aird.next.refs.resolve.resolve", side_effect=fake):
        pin = collab_refs.pin_personal(collab, conversation_id=conv, kind="file", name="plan-ab12", username="alice", chat_title="Family")
        assert pin is not None and pin["_new"] is True
        assert pin["ref_token"] == "~/plan-ab12" and pin["title"] == "T plan-ab12" and pin["mine"] is True
        assert collab_refs.pin_personal(collab, conversation_id=conv, kind="file", name="plan-ab12", username="alice")["_new"] is False
        assert collab_refs.pin_personal(collab, conversation_id=conv, kind="event", name="secret-ef56", username="alice") is None
        assert collab_refs.pin_personal(collab, conversation_id=conv, kind="list", name="plan-ab12", username="alice") is None
        assert collab_refs.pin_personal(collab, conversation_id=conv, kind="mail", name="invoice-cd34", username="alice")
        # The pins are references of the chat itself, so the shares follow the chat while pinned.
        used = {(r["kind"], r["name"]) for r in collab.execute("SELECT kind, name FROM ref_uses WHERE place_kind = ? AND place_id = ?", (mentions.PLACE, conv))}
        assert used == {("file", "plan-ab12"), ("mail", "invoice-cd34")}
        assert uses.uses_in_scope(collab, "file", "plan-ab12", mentions.PLACE, conv) == 1
        pins = collab_refs.list_pins(collab, conv, "bob")
        assert sorted((p["kind"], p["id"]) for p in pins) == [("file", "plan-ab12"), ("mail", "invoice-cd34")]
        assert all(p["pinned_by"] == "alice" for p in pins)
        # Lists, polls and meetings are not mixed in with pins, and old readers never see pins in refs.
        assert collab_refs.list_refs(collab, conv, "bob") == []
        removed = collab_refs.unpin_personal(collab, conv, [("file", "plan-ab12"), ("poll", "x")], "alice", "Family")
        assert removed == 1
        used = {(r["kind"], r["name"]) for r in collab.execute("SELECT kind, name FROM ref_uses WHERE place_kind = ? AND place_id = ?", (mentions.PLACE, conv))}
        assert used == {("mail", "invoice-cd34")}


def test_unpinning_drops_a_share_nothing_else_here_refers_to(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob",))
    fake = _fake_resolve({("file", "plan-ab12")})
    dropped: list = []
    with (
        patch("aird.next.refs.resolve.resolve", side_effect=fake),
        patch("aird.next.refs.shares.drop_unused", side_effect=lambda conn, removed, kind, pid: dropped.append((removed, kind, pid))),
    ):
        collab_refs.pin_personal(collab, conversation_id=conv, kind="file", name="plan-ab12", username="alice")
        collab_refs.unpin_personal(collab, conv, [("file", "plan-ab12")], "alice")
    assert dropped == [([("file", "plan-ab12")], mentions.PLACE, conv)]


def test_deleting_the_chat_drops_pin_references(env):
    central, collab = env["central"], env["collab"]
    conv = _group(central, "Family", ("bob",))
    with patch("aird.next.refs.resolve.resolve", side_effect=_fake_resolve({("file", "plan-ab12")})):
        collab_refs.pin_personal(collab, conversation_id=conv, kind="file", name="plan-ab12", username="alice")
    chat_db.delete_conversation("alice", conv, central)
    assert collab.execute("SELECT COUNT(*) FROM ref_uses WHERE place_kind = ? AND place_id = ?", (mentions.PLACE, conv)).fetchone()[0] == 0
