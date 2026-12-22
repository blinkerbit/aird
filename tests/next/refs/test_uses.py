"""Linked from: what is recorded, who sees which places, and shares going when their last reference goes."""

from __future__ import annotations

from aird.next.refs import places, registry, shares, uses
from tests.next.refs.support import make_list, make_poll, used


def chat(world, cid, *members, title=""):
    world.chats[cid] = set(members)
    world.chat_titles[cid] = title


def post(conn, cid, mid, author, text):
    return uses.set_uses(conn, place_kind=places.CHAT, place_id=f"{cid}/{mid}", author=author, text_or_tokens=text)


def stored(conn, place_kind=None):
    sql = "SELECT kind, name, place_kind, place_id FROM ref_uses"
    args = ()
    if place_kind:
        sql += " WHERE place_kind = ?"
        args = (place_kind,)
    return {tuple(r) for r in conn.execute(sql, args).fetchall()}


def test_set_uses_replaces_and_reports_the_difference(conn, world):
    groceries = make_list(conn)
    trip = make_poll(conn)
    chat(world, "c1", "ana", "ben")
    first = post(conn, "c1", "m1", "ana", f"$${groceries['slug']} and @ben and $${groceries['slug']}")
    assert first == {"added": [("list", groceries["slug"]), ("person", "ben")], "removed": []}
    second = post(conn, "c1", "m1", "ana", f"%%{trip['slug']} @ben")
    assert second == {"added": [("poll", trip["slug"])], "removed": [("list", groceries["slug"])]}
    assert stored(conn) == {("poll", trip["slug"], places.CHAT, "c1/m1"), ("person", "ben", places.CHAT, "c1/m1")}


def test_only_what_the_writer_may_open_is_recorded(conn, world):
    private = make_list(conn, title="Secret")
    chat(world, "c1", "ana", "ben")
    result = post(conn, "c1", "m1", "ben", f"guess $${private['slug']} and $$made-up and @nobody and @ben")
    assert result["added"] == [("person", "ben")]


def test_old_signs_are_recorded_as_what_they_are(conn, world):
    groceries = make_list(conn)
    chat(world, "c1", "ana", "ben")
    post(conn, "c1", "m1", "ana", f"old style #{groceries['slug']}")
    assert stored(conn) == {("list", groceries["slug"], places.CHAT, "c1/m1")}


def test_linked_from_lists_only_places_the_viewer_opens(conn, world):
    groceries = make_list(conn, private=False)
    secret = make_list(conn, title="Ana's plans", lines=("Note",))
    secret_line = secret["items"][0]["id"]
    chat(world, "c1", "ana", "ben", title="Family")
    chat(world, "c2", "ana", "cleo", title="Work")
    post(conn, "c1", "m1", "ana", "$$" + groceries["slug"])
    post(conn, "c1", "m2", "ana", "again $$" + groceries["slug"])
    post(conn, "c2", "m1", "ana", "$$" + groceries["slug"])
    uses.set_uses(conn, place_kind=places.LINE, place_id=secret_line, author="ana", text_or_tokens="$$" + groceries["slug"])

    ana = uses.linked_from(conn, "ana", "list", groceries["slug"])
    assert sorted((p["place_kind"], p["place_id"]) for p in ana) == sorted(
        [(places.LINE, secret_line), (places.CHAT, "c2"), (places.CHAT, "c1")]
    ), "a chat is listed once, however many of its messages reference it"

    ben = uses.linked_from(conn, "ben", "list", groceries["slug"])
    assert [(p["place_kind"], p["place_id"], p["title"]) for p in ben] == [(places.CHAT, "c1", "Family")]
    assert ben[0]["url"].startswith("/chat?c=c1")
    assert uses.linked_from(conn, "dee", "list", groceries["slug"]) == []


def test_linked_from_line_place_has_the_lists_title_and_link(conn, world):
    groceries = make_list(conn, private=False)
    host = make_list(conn, title="Weekend", private=False, lines=("Shop",))
    line = host["items"][0]["id"]
    uses.set_uses(conn, place_kind=places.LINE, place_id=line, author="ana", text_or_tokens="$$" + groceries["slug"])
    [place] = uses.linked_from(conn, "ben", "list", groceries["slug"])
    assert place["place_kind"] == places.LINE and "Weekend" in place["title"]
    assert place["url"] == f"/lists?id={host['id']}&note={line}"


def test_mail_places_use_the_reported_audience(conn):
    groceries = make_list(conn, private=False)
    uses.set_uses(conn, place_kind=places.MAIL, place_id="acct/M1", place_title="Plans", author="ana",
                  audience=["ben"], text_or_tokens="$$" + groceries["slug"])
    assert [p["title"] for p in uses.linked_from(conn, "ben", "list", groceries["slug"])] == ["Plans"]
    assert [p["title"] for p in uses.linked_from(conn, "ana", "list", groceries["slug"])] == ["Plans"]
    assert uses.linked_from(conn, "cleo", "list", groceries["slug"]) == []


def _mail_share(conn, world, cid="c1"):
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title="Invoice")
    chat(world, cid, "ana", "ben")
    post(conn, cid, "m1", "ana", ">>" + name)
    post(conn, cid, "m2", "ana", "and again >>" + name)
    share = shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id=f"{cid}/m1",
                          snapshot={"subject": "Invoice", "text": "Pay by Friday"})
    return name, share


def test_share_goes_when_the_last_reference_in_the_place_goes(conn, world):
    name, share = _mail_share(conn, world)
    assert share["place_kind"] == places.CHAT and share["place_id"] == "c1", "a share follows the chat, not one message"
    charged = used(conn, "ana")
    assert charged == share["bytes"] > 0
    post(conn, "c1", "m1", "ana", "edited, no reference")
    assert shares.get(conn, share["id"]) is not None, "m2 still references it"
    post(conn, "c1", "m2", "ana", "")
    assert shares.get(conn, share["id"]) is None
    assert used(conn, "ana") == 0, "the storage it used is given back"
    assert any(topic == "refs" and user == "ben" for user, topic, _ in world.published)


def test_share_stays_while_another_place_uses_it_but_each_place_has_its_own(conn, world):
    name, share = _mail_share(conn, world)
    chat(world, "c2", "ana", "cleo")
    post(conn, "c2", "m1", "ana", ">>" + name)
    other = shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c2")
    assert other["id"] != share["id"]
    assert shares.snapshot_of(other)["subject"] == "Invoice", "a later share reuses the last snapshot"
    post(conn, "c2", "m1", "ana", "")
    assert shares.get(conn, other["id"]) is None and shares.get(conn, share["id"]) is not None


def test_removing_a_chat_takes_its_references_and_shares(conn, world):
    name, share = _mail_share(conn, world)
    uses.place_removed(conn, places.CHAT, "c1")
    assert stored(conn, places.CHAT) == set()
    assert shares.get(conn, share["id"]) is None


def test_removing_one_message_keeps_the_rest(conn, world):
    name, share = _mail_share(conn, world)
    uses.place_removed(conn, places.CHAT, "c1/m1")
    assert stored(conn, places.CHAT) == {("mail", name, places.CHAT, "c1/m2")}
    assert shares.get(conn, share["id"]) is not None


def test_authors_of(conn, world):
    chat(world, "c1", "ana", "ben")
    post(conn, "c1", "m1", "ana", "@ben")
    assert uses.authors_of(conn, places.CHAT, "c1/m1") == {"ana"}
    assert uses.authors_of(conn, places.CHAT, "c1/m2") == set()


def test_a_mail_place_links_to_its_account_and_email() -> None:
    # Mail's place id is "<account>/<email id>"; its link is Mail's own (/mail?account=…&email=…).
    _title, url = places._mail_describe(None, "ravi", "acc1/M42", "Invoice")
    assert url == "/mail?account=acc1&email=M42"
    assert places._mail_describe(None, "ravi", "M42", "Invoice")[1] == "/mail?email=M42"
