"""What a reference shows each viewer: ok / hidden / gone, live data, old chat signs, and hidden looking like missing."""

from __future__ import annotations

import pytest

from aird.next.refs import places, registry, resolve, shares, uses
from tests.next.refs.support import make_list, make_meet, make_poll, make_tag, write_file

KEYS = {"kind", "name", "state", "canOpen", "title", "owner", "entity", "live"}


def one(conn, viewer, kind, name):
    answer = resolve.resolve_one(conn, viewer, kind, name)
    assert KEYS <= set(answer)
    assert answer["canOpen"] is (answer["state"] == "ok")
    if answer["state"] != "ok":
        assert answer["entity"] is None and answer["live"] is None and "shareId" not in answer
    return answer


def blank(answer):
    return {k: v for k, v in answer.items() if k != "name"}


def chat(world, cid, *members, title=""):
    world.chats[cid] = set(members)
    world.chat_titles[cid] = title


def post(conn, cid, mid, author, text):
    return uses.set_uses(conn, place_kind=places.CHAT, place_id=f"{cid}/{mid}", author=author, text_or_tokens=text)


# --------------------------------------------------------------------------- people


def test_person_ok_gone_and_unknown(conn):
    ben = one(conn, "ana", "person", "ben")
    assert ben["state"] == "ok" and ben["title"] == "ben"
    assert ben["entity"] == {"kind": "person", "id": "ben", "url": "/r/person/ben"}
    assert one(conn, "ana", "person", "eve")["state"] == "gone", "a switched-off account is gone for everyone"
    assert one(conn, "ana", "person", "nobody")["state"] == "hidden"
    assert blank(one(conn, "ana", "person", "nobody")) == blank(one(conn, "ana", "person", "nobody2"))


def test_person_names_match_without_case_but_keep_the_account(conn):
    answer = one(conn, "ana", "person", "BEN")
    assert answer["state"] == "ok" and answer["entity"]["id"] == "ben"


# --------------------------------------------------------------------------- lists, lines, polls, meetings


def test_list_ok_with_progress(conn):
    made = make_list(conn, lines=("Milk", "Eggs", "Bread"))
    conn.execute("UPDATE list_items SET done = 1 WHERE id = ?", (made["items"][0]["id"],))
    conn.commit()
    answer = one(conn, "ana", "list", made["slug"])
    assert answer["state"] == "ok" and answer["title"] == "Groceries" and answer["owner"] == "ana"
    assert answer["entity"] == {"kind": "lists.list", "id": made["id"], "url": f"/lists?id={made['id']}"}
    assert answer["live"] == {"done": 1, "total": 3}


def test_list_participant_sees_it(conn):
    made = make_list(conn, people=["ben"])
    assert one(conn, "ben", "list", made["slug"])["state"] == "ok"
    assert one(conn, "cleo", "list", made["slug"])["state"] == "hidden"


def test_hidden_looks_exactly_like_missing(conn):
    made = make_list(conn)
    hidden = one(conn, "ben", "list", made["slug"])
    missing = one(conn, "ben", "list", "groceries-nov7-ffff")
    assert hidden["state"] == missing["state"] == "hidden"
    assert blank(hidden) == blank(missing)
    assert hidden["title"] == "" and hidden["owner"] is None
    for kind, name in (("poll", make_poll(conn)["slug"]), ("meet", make_meet(conn)["slug"])):
        assert blank(one(conn, "ben", kind, name)) == blank(one(conn, "ben", kind, "nothing-here")) | {"kind": kind}


def test_hidden_with_context_when_shown_in_a_place_you_open(conn, world):
    made = make_list(conn)
    chat(world, "c1", "ana", "ben")
    post(conn, "c1", "m1", "ana", "see $$" + made["slug"])
    answer = one(conn, "ben", "list", made["slug"])
    assert answer["state"] == "hidden" and answer["title"] == "Groceries" and answer["owner"] == "ana"
    # cleo isn't in the chat: for her it is still nothing at all
    assert blank(one(conn, "cleo", "list", made["slug"])) == blank(one(conn, "cleo", "list", "zzz"))


def test_deleted_list_is_gone_for_people_who_saw_it(conn, world):
    made = make_list(conn)
    chat(world, "c1", "ana", "ben")
    post(conn, "c1", "m1", "ana", "$$" + made["slug"])
    conn.execute("DELETE FROM collab_lists WHERE id = ?", (made["id"],))
    conn.commit()
    assert one(conn, "ben", "list", made["slug"])["state"] == "gone"
    assert one(conn, "cleo", "list", made["slug"])["state"] == "hidden"


def test_line_ok_done_and_gone(conn, world):
    from aird.next.refs.handlers import name_for

    made = make_list(conn, lines=("Buy milk", "Eggs"))
    item = made["items"][0]["id"]
    name = name_for(resolve.ready(conn), "ana", "line", item, "", "")
    assert name.startswith(made["slug"] + "/buy-milk-")
    answer = one(conn, "ana", "line", name)
    assert answer["state"] == "ok" and answer["title"] == "Buy milk"
    assert answer["entity"] == {"kind": "lists.item", "id": item, "url": f"/lists?id={made['id']}&note={item}"}
    assert answer["live"] == {"done": False}
    conn.execute("UPDATE list_items SET done = 1, text = 'Buy oat milk' WHERE id = ?", (item,))
    conn.commit()
    answer = one(conn, "ana", "line", name)
    assert answer["live"] == {"done": True} and answer["title"] == "Buy oat milk"
    # a line name under another list's slug is nothing
    other = make_list(conn, title="Other")
    assert one(conn, "ana", "line", other["slug"] + "/" + name.split("/")[1])["state"] == "hidden"
    chat(world, "c1", "ana", "ben")
    post(conn, "c1", "m1", "ana", "$$" + name)
    conn.execute("DELETE FROM list_items WHERE id = ?", (item,))
    conn.commit()
    assert one(conn, "ana", "line", name)["state"] == "gone"


def test_poll_ok_closed_and_private(conn):
    made = make_poll(conn, closes_at="2020-01-01T00:00:00+00:00")
    answer = one(conn, "ana", "poll", made["slug"])
    assert answer["state"] == "ok" and answer["title"] == "Trip dates?" and answer["live"] == {"closed": True}
    assert answer["entity"]["url"] == f"/polls?id={made['id']}"
    assert one(conn, "ben", "poll", made["slug"])["state"] == "hidden"
    public = make_poll(conn, question="Lunch?", private=False)
    assert one(conn, "ben", "poll", public["slug"])["live"] == {"closed": False}


def test_meeting_ok_with_its_state(conn):
    made = make_meet(conn, people=["ben"])
    answer = one(conn, "ben", "meet", made["slug"])
    assert answer["state"] == "ok" and answer["entity"]["url"] == f"/meet/{made['slug']}"
    assert answer["live"]["live"] is False and answer["live"]["state"]
    assert one(conn, "cleo", "meet", made["slug"])["state"] == "hidden"


def test_section_switched_off_or_not_theirs_hides(conn, world):
    made = make_list(conn, private=False)
    assert one(conn, "ben", "list", made["slug"])["state"] == "ok"
    world.flags_on.discard("lists")
    answer = one(conn, "ben", "list", made["slug"])
    assert answer["state"] == "hidden" and answer["off"] == "lists" and answer["title"] == ""
    assert one(conn, "ben", "list", "no-such-list")["off"] == "lists", "says nothing about the item"
    world.flags_on.add("lists")
    from aird.plugins import access as plugin_access

    plugin_access.set_assignment(conn, plugin_access.PLUGIN_POLLS, plugin_access.SCOPE_USERS, ["ana"])
    poll = make_poll(conn, private=False)
    assert one(conn, "ben", "poll", poll["slug"])["off"] == "polls", "the Polls plugin isn't ben's"
    assert "off" not in one(conn, "ana", "poll", poll["slug"])


# --------------------------------------------------------------------------- tags and groups


def test_tags_own_and_shared(conn):
    tag = make_tag(conn, "ana", "Q3 Review", members=("ben",))
    conn.execute("INSERT INTO user_tag_links (tag_id, kind, resource_key) VALUES (?, 'file', 'x')", (tag,))
    conn.commit()
    mine = one(conn, "ana", "tag", "q3-review")
    assert mine["state"] == "ok" and mine["title"] == "Q3 Review" and mine["live"] == {"items": 1}
    assert mine["entity"] == {"kind": "tags.tag", "id": str(tag), "url": f"/tags?tag={tag}"}
    assert one(conn, "ben", "tag", "q3-review")["owner"] == "ana"
    assert one(conn, "cleo", "tag", "q3-review")["state"] == "hidden"


def test_own_tag_wins_over_a_shared_one(conn):
    make_tag(conn, "ana", "urgent", members=("ben",))
    own = make_tag(conn, "ben", "Urgent")
    assert one(conn, "ben", "tag", "urgent")["entity"]["id"] == str(own)


def test_groups_with_and_without_the_groups_package(conn, world):
    name = registry.mint(conn, kind="group", target_id="chat:c1", owner="", title="Family")
    assert one(conn, "ana", "group", name)["state"] == "hidden", "no groups package: no groups"
    world.groups = {"chat:c1": {"ana", "ben"}}
    answer = one(conn, "ana", "group", name)
    assert answer["state"] == "ok" and answer["title"] == "Family" and answer["live"] == {"members": 2}
    assert answer["entity"] == {"kind": "group", "id": "chat:c1", "url": f"/r/group/{name}"}
    assert one(conn, "cleo", "group", name)["state"] == "hidden"


# --------------------------------------------------------------------------- old chat signs


def test_old_hash_name_is_a_list_when_no_tag_has_it(conn):
    made = make_list(conn)
    answer = one(conn, "ana", "tag", made["slug"])
    assert answer["state"] == "ok" and answer["kind"] == "list" and answer["via"] == "tag"
    make_tag(conn, "ana", made["slug"])
    tag = one(conn, "ana", "tag", made["slug"])
    assert tag["kind"] == "tag" and "via" not in tag, "a tag of that name comes first"


def test_old_dollar_name_is_a_poll_when_no_list_has_it(conn):
    made = make_poll(conn)
    answer = one(conn, "ana", "list", made["slug"])
    assert answer["state"] == "ok" and answer["kind"] == "poll" and answer["via"] == "list"


def test_old_sign_fallback_hidden_stays_blank(conn):
    made = make_poll(conn)
    assert blank(one(conn, "ben", "list", made["slug"])) == blank(one(conn, "ben", "list", "no-such-thing"))


def test_at_name_falls_back_to_the_viewers_contact(conn):
    name = registry.mint(conn, kind="contact", target_id="card1", account_id="a1", owner="ana", title="Ravi Kumar")
    answer = one(conn, "ana", "person", name)
    assert answer["state"] == "ok" and answer["kind"] == "contact" and answer["via"] == "person"
    assert answer["entity"]["url"] == "/contacts?account=a1&card=card1"
    assert one(conn, "ben", "person", name)["state"] == "hidden"


# --------------------------------------------------------------------------- personal items and shares


def test_mail_owner_shares_and_strangers(conn, world):
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title="Invoice March")
    mine = one(conn, "ana", "mail", name)
    assert mine["state"] == "ok" and mine["entity"] == {"kind": "mail.email", "id": "M1", "url": "/mail?account=a1&email=M1", "accountId": "a1"}
    assert blank(one(conn, "ben", "mail", name)) == blank(one(conn, "ben", "mail", "nothing-ab12"))
    chat(world, "c1", "ana", "ben")
    post(conn, "c1", "m1", "ana", ">>" + name)
    seen = one(conn, "ben", "mail", name)
    assert seen["state"] == "hidden" and seen["title"] == "Invoice March" and seen["owner"] == "ana"
    share = shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c1",
                          snapshot={"subject": "Invoice March", "text": "Hi"})
    shared = one(conn, "ben", "mail", name)
    assert shared["state"] == "ok" and shared["shareId"] == share["id"]
    assert shared["entity"]["url"] == f"/r/mail/{name}"
    assert one(conn, "cleo", "mail", name)["state"] == "hidden"


def test_shared_mailbox_people_open_it_as_their_own(conn, monkeypatch):
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="shared1", owner="ana", title="Order")
    monkeypatch.setattr("aird.next.mail.accounts.can_reach", lambda c, user, account: user == "ben" and account == "shared1")
    answer = one(conn, "ben", "mail", name)
    assert answer["state"] == "ok" and answer["entity"]["url"] == "/mail?account=shared1&email=M1"


def test_file_ok_then_gone_when_moved_away(conn, world):
    write_file(world, "ana", "Docs/q3.pdf", b"%PDF")
    name = registry.mint(conn, kind="file", target_id="Docs/q3.pdf", owner="ana", title="q3.pdf")
    answer = one(conn, "ana", "file", name)
    assert answer["state"] == "ok" and answer["entity"]["url"] == "/files/Docs/q3.pdf"
    from aird.core.bulk.paths import user_root_for_username
    import os

    os.remove(os.path.join(user_root_for_username("ana"), "Docs", "q3.pdf"))
    assert one(conn, "ana", "file", name)["state"] == "gone"


def test_event_live_start_from_its_share(conn, world):
    name = registry.mint(conn, kind="event", target_id="E1", account_id="a1", owner="ana", title="Dentist")
    chat(world, "c1", "ana", "ben")
    shares.create(conn, owner="ana", kind="event", name=name, place_kind=places.CHAT, place_id="c1",
                  snapshot={"title": "Dentist", "start": "2026-12-21T10:00:00Z"})
    assert one(conn, "ben", "event", name)["live"] == {"start": "2026-12-21T10:00:00Z"}


# --------------------------------------------------------------------------- the batch


def test_batch_is_in_order_with_repeats_and_bad_tokens(conn):
    made = make_list(conn)
    answers = resolve.resolve(conn, "ana", [("list", made["slug"]), ("nope", "x"), ("list", "Bad Name"), ("list", made["slug"])])
    assert [a["state"] for a in answers] == ["ok", "hidden", "hidden", "ok"]
    assert answers[0] is not answers[3]


def test_batch_limit(conn):
    assert len(resolve.resolve(conn, "ana", [("person", "ben")] * 250)) == resolve.MAX_TOKENS


def test_one_failing_token_never_fails_the_batch(conn, monkeypatch):
    def boom(v, name):
        raise RuntimeError("x")

    monkeypatch.setattr(resolve, "_poll", boom)
    answers = resolve.resolve(conn, "ana", [("poll", "a"), ("person", "ben")])
    assert [a["state"] for a in answers] == ["hidden", "ok"]


def test_exists_for_signed_out_counting(conn):
    made = make_list(conn)
    assert resolve.exists(conn, "list", made["slug"]) and not resolve.exists(conn, "list", "nope")
    assert resolve.exists(conn, "tag", made["slug"]), "old #name of a list"
    assert resolve.exists(conn, "person", "ben") and not resolve.exists(conn, "person", "zed")


def test_plain_text_uses_titles_the_viewer_may_see(conn):
    made = make_list(conn)
    assert resolve.plain_text(conn, "ana", "Tick $$" + made["slug"] + ", @ben!") == "Tick Groceries, ben!"
    assert resolve.plain_text(conn, "cleo", "Tick $$" + made["slug"]) == f"Tick {made['slug']}"


@pytest.mark.parametrize("viewer", ["", "nobody"])
def test_strangers_see_nothing(conn, viewer):
    made = make_list(conn)
    assert one(conn, viewer, "list", made["slug"])["state"] == "hidden"
