"""References with end-to-end encryption: sealed titles kept as given, random names, explicit lists, sealed shares.

Builder G (docs/build-notes/e2ee-built-G.md "References"). The ``e2ee`` flag is turned on
per test; with it off everything is as before (the last tests show that).
"""

from __future__ import annotations

import base64
import json
import re

import pytest

from aird.next.refs import hub, mentions, places, registry, resolve, sealed, shares, uses
from aird.next.refs.handlers import name_for
from tests.next.refs.support import RefsHttpTest, make_list, make_meet, make_poll, make_tag, notifications


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def sealed_value(n: int = 0, size: int = 400) -> str:
    """A well-formed sealed field (format §6.1): longer than any plain limit, so cutting it would show."""
    return f"e2e1.3.{_b64u(bytes([n]) * 12)}.{_b64u(bytes([n + 1]) * size)}"


SEALED = sealed_value()
PUSH = {"v": 1, "space": "list:L1", "e": 3, "iv": _b64u(b"\x01" * 12), "ct": _b64u(b"\x02" * 40)}
RANDOM_NAME = re.compile(r"^[a-z][a-z0-9]{5}-[0-9a-f]{4}$")


@pytest.fixture
def on(world):
    world.flags_on.add("e2ee")
    return world


def make_e2e(conn, space: str) -> None:
    from aird.next.keys.schema import ready as keys_ready

    rows = keys_ready(conn)
    kind, _sep, ref = space.partition(":")
    rows.execute(
        "INSERT OR REPLACE INTO e2e_spaces (space, kind, ref_id, state, epoch, rotate_needed, created_at, updated_at) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (space, kind, ref, "e2e", 3, 0, 1, 1),
    )
    conn.commit()


def sealed_list(conn, owner="ana", people=None, title=SEALED, lines=()):
    made = make_list(conn, owner, "Groceries", people=people or [], lines=lines)
    conn.execute("UPDATE collab_lists SET title = ? WHERE id = ?", (title, made["id"]))
    conn.commit()
    return made


# --------------------------------------------------------------------------- titles


def test_a_sealed_list_title_is_passed_on_with_where_it_opens(conn, on):
    made = sealed_list(conn)
    [answer] = resolve.resolve(conn, "ana", [("list", made["slug"])])
    assert answer["state"] == "ok" and answer["title"] == SEALED
    assert answer["space"] == f"list:{made['id']}" and answer["field"] == "title"


def test_someone_who_only_saw_it_gets_no_ciphertext(conn, on, world):
    made = sealed_list(conn)
    world.chats["c1"] = {"ana", "ben"}
    uses.set_uses(conn, place_kind=places.CHAT, place_id="c1/m1", author="ana", text_or_tokens=[("list", made["slug"])])
    [answer] = resolve.resolve(conn, "ben", [("list", made["slug"])])
    assert answer["state"] == "hidden" and answer["title"] == "" and "space" not in answer


def test_lines_polls_and_meetings_say_their_fields(conn, on):
    made = make_list(conn, "ana", "Trip", lines=("Buy tickets",))
    item_id = made["items"][0]["id"]
    conn.execute("UPDATE list_items SET text = ? WHERE id = ?", (SEALED, item_id))
    conn.commit()
    short = name_for(registry_rows(conn), "ana", "line", item_id, "", "")
    [line] = resolve.resolve(conn, "ana", [("line", short)])
    assert line["title"] == SEALED and line["space"] == f"list:{made['id']}" and line["field"] == f"item:{item_id}:text"
    assert RANDOM_NAME.match(short.split("/", 1)[1]), "a sealed line gets a random name"

    poll = make_poll(conn, "ana")
    conn.execute("UPDATE polls SET question = ? WHERE id = ?", (SEALED, poll["id"]))
    meet = make_meet(conn, "ana")
    conn.execute("UPDATE meets SET title = ? WHERE id = ?", (SEALED, meet["id"]))
    conn.commit()
    answers = resolve.resolve(conn, "ana", [("poll", poll["slug"]), ("meet", meet["slug"])])
    assert [(a["space"], a["field"]) for a in answers] == [(f"poll:{poll['id']}", "question"), (f"meet:{meet['id']}", "title")]


def registry_rows(conn):
    from aird.next.refs.schema import ready

    return ready(conn)


def test_minted_names_for_sealed_titles_are_random_and_the_title_is_kept_whole(conn, on):
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title=SEALED)
    assert RANDOM_NAME.match(name) and "e2e" not in name
    assert registry.lookup(conn, "mail", name)["title"] == SEALED, "stored as given, not cut to 300"
    plain = registry.mint(conn, kind="mail", target_id="M2", account_id="a1", owner="ana", title="Invoice March")
    assert plain.startswith("invoice-march")
    other = sealed_value(5)
    assert registry.retitle(conn, "mail", "M1", other, owner="ana") == 1
    assert registry.lookup(conn, "mail", name)["title"] == other


def test_a_personal_sealed_title_opens_only_for_its_owner(conn, on, world):
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title=SEALED)
    [mine] = resolve.resolve(conn, "ana", [("mail", name)])
    assert mine["space"] == "self:ana" and mine["field"] == "ref:mail:title" and mine["title"] == SEALED
    world.chats["c1"] = {"ana", "ben"}
    shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c1", snapshot={"subject": "x"})
    [theirs] = resolve.resolve(conn, "ben", [("mail", name)])
    assert theirs["state"] == "ok" and theirs["title"] == "" and "space" not in theirs


def test_a_tag_with_a_sealed_name_answers_to_a_random_name(conn, on):
    tag_id = make_tag(conn, "ana", SEALED)
    name = name_for(registry_rows(conn), "ana", "tag", str(tag_id), "", "")
    assert RANDOM_NAME.match(name)
    [answer] = resolve.resolve(conn, "ana", [("tag", name)])
    assert answer["state"] == "ok" and answer["title"] == SEALED
    assert answer["space"] == "self:ana" and answer["field"] == f"tag:{tag_id}:name"
    assert resolve.exists(conn, "tag", name)


def test_a_shared_tag_name_opens_for_its_people_in_its_own_space(conn, on):
    from aird.next.tags import e2ee as tag_e2ee

    tag_id = make_tag(conn, "ana", SEALED, members=("ben",))
    name = name_for(registry_rows(conn), "ana", "tag", str(tag_id), "", "")
    [personal] = resolve.resolve(conn, "ben", [("tag", name)])
    assert personal["state"] == "ok" and personal["title"] == "", "self:ana is only ana's"
    tag_e2ee.remember(conn, tag_id, f"tag:{tag_id}")
    [shared] = resolve.resolve(conn, "ben", [("tag", name)])
    assert shared["title"] == SEALED and shared["space"] == f"tag:{tag_id}" and shared["field"] == f"tag:{tag_id}:name"


def test_plain_text_gives_fallback_words_never_ciphertext(conn, on):
    made = sealed_list(conn)
    assert resolve.plain_text(conn, "ana", SEALED) == sealed.SEALED_TEXT
    assert resolve.plain_text(conn, "ana", f"see ${'$'}{made['slug']} today") == "see a list today"


# --------------------------------------------------------------------------- mentions and uses


def test_explicit_mentions_for_sealed_text(conn, on, world):
    world.groups = {"chat:c9": {"ana", "dee"}}
    team = registry.mint(conn, kind="group", target_id="chat:c9", owner="", title="Team")
    told = mentions.on_text(conn, author="ana", place_kind=places.LIST, place_id="L1", place_title=SEALED, url="/lists?id=L1",
                            before="", after=SEALED, excerpt=SEALED, kind_title="a list", mentions=["ben", "@cleo", f"@@{team}"],
                            push=PUSH)
    assert told == ["ben", "cleo", "dee"]
    [item] = notifications(conn, "ben", "mention")
    assert item["title"] == "ana mentioned you in a list" and item["body"] == "", "no ciphertext in the feed"
    assert json.loads(item["sealed_json"])["space"] == "list:L1", "the sealed push is stored with it"
    # The same list again: they were told already.
    again = mentions.on_text(conn, author="ana", place_kind=places.LIST, place_id="L1", after=SEALED, mentions=["ben", "@cleo"])
    assert again == []
    # ben left the list of names within a minute: his unread notification goes.
    mentions.on_text(conn, author="ana", place_kind=places.LIST, place_id="L1", after=SEALED, mentions=["cleo"])
    assert notifications(conn, "ben", "mention") == []


def test_sealed_text_without_a_list_is_never_parsed(conn, on):
    assert mentions.on_text(conn, author="ana", place_kind=places.LIST, place_id="L1", after=SEALED) == []
    assert mentions.named(conn, SEALED) == set()
    assert mentions.named(conn, f"{SEALED}\n{sealed_value(9)}") == set(), "a line's text and notes, joined"


def test_sealing_a_line_takes_back_no_ones_mention(conn, on):
    told = mentions.on_text(conn, author="ana", place_kind=places.LIST, place_id="L2", before="", after="hi @ben")
    assert told == ["ben"]
    assert mentions.on_text(conn, author="ana", place_kind=places.LIST, place_id="L2", before="hi @ben",
                            after=f"{SEALED}\n{sealed_value(9)}") == []
    assert len(notifications(conn, "ben", "mention")) == 1


def test_uses_come_from_the_browsers_tokens_for_sealed_text(conn, on):
    made = make_list(conn, "ana", "Groceries")
    changed = uses.set_uses(conn, place_kind=places.POLL, place_id="P1", place_title=SEALED, author="ana",
                            text_or_tokens=SEALED, tokens=[f"$${made['slug']}", "not a token"])
    assert changed["added"] == [("list", made["slug"])]
    row = conn.execute("SELECT place_title FROM ref_uses WHERE place_id = 'P1'").fetchone()
    assert row["place_title"] == SEALED, "kept whole"
    # Sealed text with no tokens leaves them as they were (also a line's text and notes joined).
    for text in (sealed_value(7), f"{sealed_value(7)}\n{sealed_value(8)}"):
        assert uses.set_uses(conn, place_kind=places.POLL, place_id="P1", author="ana", text_or_tokens=text) == {
            "added": [], "removed": []}
    assert conn.execute("SELECT COUNT(*) FROM ref_uses WHERE place_id = 'P1'").fetchone()[0] == 1


def test_linked_from_says_where_a_sealed_place_title_opens(conn, on):
    target = make_list(conn, "ana", "Target")
    place = sealed_list(conn)
    uses.set_uses(conn, place_kind=places.LIST, place_id=place["id"], author="ana", text_or_tokens=f"$${target['slug']}")
    [entry] = uses.linked_from(conn, "ana", "list", target["slug"])
    assert entry["title"] == SEALED and entry["space"] == f"list:{place['id']}" and entry["field"] == "title"


# --------------------------------------------------------------------------- shares


def _mail(conn):
    return registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title="Invoice")


def test_a_copy_for_an_end_to_end_chat_must_be_sealed(conn, on, world):
    from aird.next import keys

    world.chats["c1"] = {"ana", "ben"}
    make_e2e(conn, "chat:c1")
    name = _mail(conn)
    with pytest.raises(keys.PlainRejected):
        shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c1",
                      snapshot={"subject": "Invoice"})
    row = shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c1",
                        snapshot={"e2e": SEALED, "files": [{"size": 4}], "subject": "dropped"})
    snap = shares.snapshot_of(row)
    assert snap == {"e2e": SEALED, "files": [{"size": 4}]}
    public = shares.public(row, conn)
    assert public["space"] == "chat:c1" and public["field"] == f"share:mail:{name}"
    shares.store_file(conn, row, 0, b"\x00ct!")
    path, kind, filename = shares.file_to_serve(shares.get(conn, row["id"]), 0, "ben")
    assert open(path, "rb").read() == b"\x00ct!" and kind == "application/octet-stream" and filename.endswith(".e2e")


def test_a_sealed_copy_is_never_reused_elsewhere(conn, on, world):
    world.chats["c1"] = {"ana", "ben"}
    world.chats["c2"] = {"ana", "cleo"}
    make_e2e(conn, "chat:c1")
    name = _mail(conn)
    shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c1", snapshot={"e2e": SEALED})
    with pytest.raises(shares.ShareError) as problem:
        shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c2")
    assert problem.value.code == "conflict" and problem.value.detail == "snapshot_needed"
    with pytest.raises(shares.ShareError) as nowhere:
        shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.PERSON, place_id="ben",
                      snapshot={"e2e": SEALED}, check_place=False)
    assert nowhere.value.detail == "snapshot"


# --------------------------------------------------------------------------- hub, access


def test_the_hub_reads_no_sealed_titles(conn, on):
    made = sealed_list(conn, people=["ben"])
    answer = hub.hub(conn, "ana", "ben")
    [entry] = answer["lists"]
    assert entry["title"] == "" and entry["sealedTitle"] == SEALED and entry["space"] == f"list:{made['id']}"


def test_access_requests_never_put_a_sealed_title_in_a_notification(conn, on):
    from aird.next.refs import access

    made = sealed_list(conn)
    request_id = access.ask(conn, "ben", "list", made["slug"])
    assert request_id
    [item] = notifications(conn, "ana", "access.request")
    assert "e2e1" not in item["title"] and "a list" in item["title"]
    public = access.public(conn, access.get(conn, request_id))
    assert public["title"] == SEALED and public["space"] == f"list:{made['id']}" and public["state"] == "pending"


# --------------------------------------------------------------------------- flag off


def test_with_the_flag_off_nothing_changes(conn, world):
    assert "e2ee" not in world.flags_on
    made = sealed_list(conn)
    [answer] = resolve.resolve(conn, "ana", [("list", made["slug"])])
    assert answer["title"] == SEALED and "space" not in answer and "field" not in answer
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title="Invoice")
    assert name.startswith("invoice-")
    assert resolve.plain_text(conn, "ana", "plain words") == "plain words"
    world.chats["c1"] = {"ana", "ben"}
    row = shares.create(conn, owner="ana", kind="mail", name=name, place_kind=places.CHAT, place_id="c1",
                        snapshot={"e2e": SEALED, "subject": "Invoice"})
    assert shares.snapshot_of(row)["subject"] == "Invoice" and "e2e" not in shares.snapshot_of(row)
    assert "space" not in shares.public(row, conn)


# --------------------------------------------------------------------------- HTTP


class SealedHttp(RefsHttpTest):
    def setUp(self):
        super().setUp()
        self.world.flags_on.add("e2ee")

    def test_old_android_gets_required_app_update(self):
        made = sealed_list(self.db)
        body = {"tokens": [{"kind": "list", "name": made["slug"]}]}
        plain = self.call("/api/refs/resolve", "POST", body, expect=200)["items"][0]
        assert plain["space"] == f"list:{made['id']}" and "e2e" not in plain
        response = self.raw("/api/refs/resolve", "POST", body, headers={"User-Agent": "AirdAndroid/3.0.4"})
        assert json.loads(response.body)["items"][0]["e2e"] == "required-app-update"
        response = self.raw("/api/refs/resolve", "POST", body, headers={"User-Agent": "AirdAndroid/3.1 e2ee/1"})
        assert "e2e" not in json.loads(response.body)["items"][0]

    def test_uses_take_written_out_tokens_and_keep_a_sealed_title(self):
        target = make_list(self.db, "ana", "Target")
        self.world.chats["c1"] = {"ana", "ben"}
        reply = self.call("/api/refs/uses", "POST", {"place": {"kind": "chat.conversation", "id": "c1", "title": SEALED},
                                                     "tokens": [f"$${target['slug']}"]}, expect=200)
        assert reply["added"] == [{"kind": "list", "name": target["slug"]}]
        row = self.db.execute("SELECT place_title FROM ref_uses WHERE place_id = 'c1'").fetchone()
        assert row["place_title"] == SEALED

    def test_names_keep_a_sealed_title_whole(self):
        reply = self.call("/api/refs/names", "POST", {"kind": "mail", "id": "M9", "accountId": "a1", "title": SEALED}, expect=200)
        assert RANDOM_NAME.match(reply["name"])
        assert registry.lookup(self.db, "mail", reply["name"])["title"] == SEALED
