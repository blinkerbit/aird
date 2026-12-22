"""Ask for access: once a day per item, the owner's Allow / Deny (feed, push buttons), and what Allow does."""

from __future__ import annotations

import time

import pytest

from aird.next.refs import access, places, registry, resolve, shares
from tests.next.refs.support import make_list, make_meet, make_poll, notifications


def state(conn, viewer, kind, name):
    return resolve.resolve_one(conn, viewer, kind, name)["state"]


def test_ask_notifies_the_owner_with_allow_and_deny(conn, world):
    groceries = make_list(conn)
    rid = access.ask(conn, "ben", "list", groceries["slug"])
    assert rid and rid.startswith("ar_")
    [item] = notifications(conn, "ana", access.KIND)
    assert item["title"] == "ben asks to open Groceries"
    assert item["body"] == "An Aird list"
    assert item["url"] == f"/r/list/{groceries['slug']}?request={rid}"
    [toast] = [n for n in world.notified if n["username"] == "ana"]
    assert toast["kind"] == access.KIND and toast["push"] is True
    assert [b.action for b in toast["buttons"]] == ["refs.allow", "refs.deny"]
    assert all(b.endpoint == "/api/refs/access/act" and b.data == {"id": rid} for b in toast["buttons"])


def test_once_a_day_per_item(conn, monkeypatch):
    groceries = make_list(conn)
    assert access.ask(conn, "ben", "list", groceries["slug"])
    assert access.ask(conn, "ben", "list", groceries["slug"]) is None
    assert len(notifications(conn, "ana", access.KIND)) == 1
    tomorrow = time.time() + 86400 + 60
    monkeypatch.setattr("aird.next.refs.access.now_ms", lambda: int(tomorrow * 1000))
    assert access.ask(conn, "ben", "list", groceries["slug"])


def test_at_most_twenty_requests_a_day(conn):
    made = [make_list(conn, title=f"L{i}") for i in range(access.MAX_PER_DAY + 2)]
    asked = [access.ask(conn, "ben", "list", m["slug"]) for m in made]
    assert sum(1 for a in asked if a) == access.MAX_PER_DAY


@pytest.mark.parametrize("case", ["missing", "own", "already_ok", "not_askable", "bad_name"])
def test_ask_does_nothing(conn, case):
    groceries = make_list(conn, people=["ben"])
    kind, name, who = {
        "missing": ("list", "no-such-list", "ben"),
        "own": ("list", groceries["slug"], "ana"),
        "already_ok": ("list", groceries["slug"], "ben"),
        "not_askable": ("person", "ana", "ben"),
        "bad_name": ("list", "Bad Name", "ben"),
    }[case]
    assert access.ask(conn, who, kind, name) is None
    assert notifications(conn, "ana", access.KIND) == []


def test_allow_a_list_adds_the_person(conn, world):
    groceries = make_list(conn, people=["cleo"])
    rid = access.ask(conn, "ben", "list", groceries["slug"])
    assert state(conn, "ben", "list", groceries["slug"]) == "hidden"
    assert access.decide(conn, "ana", rid, True) == {"ok": True, "state": "allowed"}
    assert state(conn, "ben", "list", groceries["slug"]) == "ok"
    assert state(conn, "cleo", "list", groceries["slug"]) == "ok", "the people already on it stay"
    [told] = notifications(conn, "ben", "share")
    assert told["title"] == "ana let you open Groceries" and told["url"] == f"/r/list/{groceries['slug']}"
    [request] = notifications(conn, "ana", access.KIND)
    assert request["read_at"] is not None, "the request is marked read"
    assert any(u == "ben" and topic == "refs" for u, topic, _ in world.published)


def test_allow_a_line_invites_to_that_line(conn):
    from aird.next.refs.handlers import name_for

    groceries = make_list(conn, lines=("Buy milk",))
    name = name_for(resolve.ready(conn), "ana", "line", groceries["items"][0]["id"], "", "")
    rid = access.ask(conn, "ben", "line", name)
    access.decide(conn, "ana", rid, True)
    assert state(conn, "ben", "line", name) == "ok"


def test_allow_a_poll_and_a_meeting(conn):
    poll = make_poll(conn)
    meet = make_meet(conn)
    for kind, item in (("poll", poll), ("meet", meet)):
        rid = access.ask(conn, "ben", kind, item["slug"])
        access.decide(conn, "ana", rid, True)
        assert state(conn, "ben", kind, item["slug"]) == "ok"


def test_deny_changes_nothing_and_tells_nobody(conn):
    groceries = make_list(conn)
    rid = access.ask(conn, "ben", "list", groceries["slug"])
    assert access.decide(conn, "ana", rid, False) == {"ok": True, "state": "denied"}
    assert state(conn, "ben", "list", groceries["slug"]) == "hidden"
    assert notifications(conn, "ben") == []
    assert access.decide(conn, "ana", rid, True) == {"ok": True, "state": "denied"}, "answered once"


def test_only_the_owner_decides(conn):
    groceries = make_list(conn)
    rid = access.ask(conn, "ben", "list", groceries["slug"])
    for who in ("ben", "cleo"):
        with pytest.raises(access.AccessError) as problem:
            access.decide(conn, who, rid, True)
        assert problem.value.status == 404
    with pytest.raises(access.AccessError):
        access.decide(conn, "ana", "ar_0000000000000000", True)


def test_allow_a_personal_item_makes_a_person_share(conn, world):
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title="Invoice")
    rid = access.ask(conn, "ben", "mail", name)
    [toast] = [n for n in world.notified if n["username"] == "ana"]
    assert toast["buttons"] == (), "the first copy of an email needs the owner's browser: no push buttons"
    with pytest.raises(access.AccessError) as problem:
        access.decide(conn, "ana", rid, True)
    assert (problem.value.status, problem.value.detail) == (409, "snapshot_needed")
    assert access.get(conn, rid)["state"] == "pending"
    access.decide(conn, "ana", rid, True, snapshot={"subject": "Invoice", "text": "Pay by Friday"})
    answer = resolve.resolve_one(conn, "ben", "mail", name)
    assert answer["state"] == "ok" and answer["shareId"]
    share = shares.get(conn, answer["shareId"])
    assert (share["place_kind"], share["place_id"]) == (places.PERSON, "ben")
    assert state(conn, "cleo", "mail", name) == "hidden"


def test_push_buttons_when_the_server_can_finish(conn, world, tmp_path):
    from tests.next.refs.support import write_file

    write_file(world, "ana", "Docs/q3.pdf", b"%PDF")
    name = registry.mint(conn, kind="file", target_id="Docs/q3.pdf", owner="ana", title="q3.pdf")
    rid = access.ask(conn, "ben", "file", name)
    [toast] = [n for n in world.notified if n["username"] == "ana"]
    assert len(toast["buttons"]) == 2
    access.decide(conn, "ana", rid, True)
    assert state(conn, "ben", "file", name) == "ok"


def test_quiet_hours_or_app_only_mean_no_push(conn, world, monkeypatch):
    groceries = make_list(conn)
    monkeypatch.setattr("aird.next.notifications.store.quiet_now", lambda c, u, now=None: True)
    access.ask(conn, "ben", "list", groceries["slug"])
    [toast] = [n for n in world.notified if n["username"] == "ana"]
    assert toast["push"] is False and toast["buttons"] == ()


def test_public_shape(conn):
    groceries = make_list(conn)
    rid = access.ask(conn, "ben", "list", groceries["slug"])
    data = access.public(conn, access.get(conn, rid))
    assert data == {"id": rid, "kind": "list", "name": groceries["slug"], "title": "Groceries", "requester": "ben",
                    "requesterName": "ben", "state": "pending", "createdAt": data["createdAt"]}


def test_prune_expires_and_forgets(conn, monkeypatch):
    groceries = make_list(conn)
    rid = access.ask(conn, "ben", "list", groceries["slug"])
    later = time.time() + 31 * 86400
    monkeypatch.setattr("aird.next.refs.access.now_ms", lambda: int(later * 1000))
    access.prune(conn)
    assert access.get(conn, rid)["state"] == "expired"
    later = time.time() + 91 * 86400
    access.prune(conn)
    assert access.get(conn, rid) is None
