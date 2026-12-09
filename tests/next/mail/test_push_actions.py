"""POST /api/mail/act: signed, single-use notification buttons."""

from __future__ import annotations

import time

import pytest

from aird.next import flags
from aird.next.mail import push_actions
from tests.next.mail.conftest import MAIL_SECRET, Server, add_person, check
from tests.next.mail.fake_stalwart import JmapWorld


@pytest.fixture
async def act(conn, stalwart, flags_on):
    add_person(conn, stalwart, "ana", account="g")
    world = JmapWorld()
    stalwart.world = world
    world.add_mailbox("g", "inbox", "inbox")
    world.add_mailbox("g", "arch", "archive")
    world.add_email("g", "M1", mailboxIds={"inbox": True})
    server = Server(push_actions.routes(), conn)
    server.world = world
    yield server
    server.close()


async def post(server, token, **kwargs):
    kwargs.setdefault("user", None)
    kwargs.setdefault("xsrf", False)
    return await server.call("/api/mail/act", "POST", {"token": token}, **kwargs)


def test_actions_match_the_schema(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_SECRET", MAIL_SECRET)
    actions = push_actions.actions_for("ana", "g", "M1")
    assert [a["id"] for a in actions] == ["archive", "read"]
    payload = {"v": 2, "notifyId": "n1", "kind": "mail.new", "title": "t", "url": "/mail", "actions": actions}
    check("PushPayloadV2", payload)


async def test_mark_read_without_a_session_or_xsrf(act):
    response, data = await post(act, push_actions.make_token("ana", "read", "g", "M1"))
    assert response.code == 200 and data == {"ok": True, "action": "read"}
    assert act.world.account("g")["emails"]["M1"]["keywords"] == {"$seen": True}


async def test_archive_moves_out_of_the_inbox(act):
    response, data = await post(act, push_actions.make_token("ana", "archive", "g", "M1"))
    assert response.code == 200
    assert act.world.account("g")["emails"]["M1"]["mailboxIds"] == {"arch": True}


async def test_tokens_work_once(act):
    token = push_actions.make_token("ana", "read", "g", "M1")
    assert (await post(act, token))[0].code == 200
    response, data = await post(act, token)
    assert response.code == 409 and data == {"error": "conflict", "detail": "token_used"}


@pytest.mark.parametrize("mangle", [
    lambda t: t[:-2] + ("AA" if not t.endswith("AA") else "BB"),
    lambda t: "x" + t,
    lambda t: t.split(".")[0],
    lambda t: "",
])
async def test_tampered_tokens_are_refused(act, mangle):
    response, data = await post(act, mangle(push_actions.make_token("ana", "read", "g", "M1")))
    assert response.code == 403 and data["error"] == "forbidden"
    assert act.world.calls == []


async def test_expired_tokens_are_refused(act):
    token = push_actions.make_token("ana", "read", "g", "M1", now=time.time() - push_actions.TOKEN_TTL_S - 5)
    response, data = await post(act, token)
    assert response.code == 403 and data == {"error": "forbidden", "detail": "token_expired"}


async def test_a_session_must_match_the_token(act):
    add_person(act.app.settings["db_conn"], None, "ben", account="h")
    response, data = await post(act, push_actions.make_token("ana", "read", "g", "M1"), user="ben")
    assert response.code == 403 and data["detail"] == "other_person"
    response, _ = await post(act, push_actions.make_token("ana", "read", "g", "M1"), user="ana")
    assert response.code == 200


async def test_gone_messages_and_missing_archive(act):
    response, data = await post(act, push_actions.make_token("ana", "read", "g", "NOPE"))
    assert response.code == 404 and data["detail"] == "message_gone"
    del act.world.account("g")["mailboxes"]["arch"]
    response, data = await post(act, push_actions.make_token("ana", "archive", "g", "M1"))
    assert response.code == 409 and data["detail"] == "no_archive_mailbox"


async def test_flag_off(act, flags_on):
    flags_on.discard(flags.MAIL_LIVE)
    response, data = await post(act, push_actions.make_token("ana", "read", "g", "M1"))
    assert response.code == 404 and data == {"error": "disabled"}


def test_no_key_no_buttons(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_SECRET", "short")
    monkeypatch.delenv("AIRD_JWT_SECRET", raising=False)
    assert push_actions.actions_for("ana", "g", "M1") == []
