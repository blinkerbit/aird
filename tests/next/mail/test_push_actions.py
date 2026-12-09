"""POST /api/mail/act: the Archive / Mark read buttons, on the foundation's push tokens."""

from __future__ import annotations

import pytest

from aird.next import flags
from aird.next import live as next_live
from aird.next.core import push
from aird.next.mail import push_actions
from tests.next.mail.conftest import Server, add_person
from tests.next.mail.fake_stalwart import JmapWorld


@pytest.fixture
async def act(conn, stalwart, flags_on, pushes):
    add_person(conn, stalwart, "ana", account="g")
    world = JmapWorld()
    stalwart.world = world
    world.add_mailbox("g", "inbox", "inbox")
    world.add_mailbox("g", "arch", "archive")
    world.add_email("g", "M1", mailboxIds={"inbox": True})
    server = Server(push_actions.routes(), conn)
    server.world = world
    server.conn = conn
    yield server
    server.close()


def tokens(conn, email_id="M1", username="ana", account_id="g") -> dict[str, str]:
    """Button id -> token, issued the way live.notify(push=True) issues them."""
    actions = push.issue(conn, username, f"n-{email_id}", push_actions.buttons_for(account_id, email_id))
    return {a["id"]: a["token"] for a in actions}


async def post(server, token, user="ana"):
    # The service worker sends the session cookie but no XSRF token.
    return await server.call("/api/mail/act", "POST", {"token": token}, user=user, xsrf=False)


def test_new_mail_pushes_carry_both_buttons(conn, pushes):
    next_live.notify("ana", kind="mail.new", title="Ben", url="/mail?account=g&email=M1", push=True,
                     buttons=push_actions.buttons_for("g", "M1"))
    (queued,) = pushes
    actions = queued["payload"]["actions"]
    assert [(a["id"], a["title"], a["endpoint"]) for a in actions] == [
        ("archive", "Archive", "/api/mail/act"), ("read", "Mark read", "/api/mail/act")]
    claim = push.redeem(conn, actions[1]["token"], "ana")
    assert claim.action == "mail.read" and claim.data == {"accountId": "g", "emailId": "M1"}


async def test_mark_read_without_xsrf(act):
    response, _ = await post(act, tokens(act.conn)["read"])
    assert response.code == 204
    assert act.world.account("g")["emails"]["M1"]["keywords"] == {"$seen": True}


async def test_archive_moves_out_of_the_inbox(act):
    response, _ = await post(act, tokens(act.conn)["archive"])
    assert response.code == 204
    assert act.world.account("g")["emails"]["M1"]["mailboxIds"] == {"arch": True}


async def test_one_button_spends_both(act):
    issued = tokens(act.conn)
    assert (await post(act, issued["read"]))[0].code == 204
    for token in issued.values():
        response, data = await post(act, token)
        assert response.code == 410 and data == {"error": "gone", "detail": "token_spent"}
    assert act.world.account("g")["emails"]["M1"]["mailboxIds"] == {"inbox": True}


@pytest.mark.parametrize("token", ["x" * 43, "", 12345])
async def test_unknown_tokens_are_refused(act, token):
    response, data = await post(act, token)
    assert response.code in (400, 410) and data["error"] in ("bad_request", "gone")
    assert act.world.calls == []


async def test_a_token_works_only_for_its_person(act):
    add_person(act.conn, None, "ben", account="h")
    issued = tokens(act.conn)
    response, data = await post(act, issued["read"], user="ben")
    assert response.code == 410 and data["detail"] == "token_spent"
    assert (await post(act, issued["read"], user=None))[0].code == 401
    assert (await post(act, issued["read"]))[0].code == 204


async def test_gone_messages_and_missing_archive(act):
    response, data = await post(act, tokens(act.conn, "NOPE")["read"])
    assert response.code == 404 and data["detail"] == "message_gone"
    del act.world.account("g")["mailboxes"]["arch"]
    response, data = await post(act, tokens(act.conn)["archive"])
    assert response.code == 409 and data["detail"] == "no_archive_mailbox"


async def test_actions_and_ids_are_checked(act):
    odd = push.Button(id="delete", title="Delete", endpoint=push_actions.ENDPOINT, action="mail.delete",
                      data={"accountId": "g", "emailId": "M1"})
    bad_id = push.Button(id="read", title="Mark read", endpoint=push_actions.ENDPOINT, action="mail.read",
                         data={"accountId": "g", "emailId": "../M1"})
    for button in (odd, bad_id):
        (issued,) = push.issue(act.conn, "ana", f"n-{button.id}", [button])
        response, data = await post(act, issued["token"])
        assert response.code == 400 and data["detail"] == "bad_action"
    assert act.world.calls == []


async def test_flag_and_plugin(act, flags_on, monkeypatch):
    flags_on.discard(flags.MAIL_LIVE)
    response, data = await post(act, tokens(act.conn)["read"])
    assert response.code == 404 and data == {"error": "disabled"}
    flags_on.add(flags.MAIL_LIVE)
    monkeypatch.setattr(push_actions.ActHandler, "_plugin_allowed", lambda self, plugin: False)
    response, data = await post(act, tokens(act.conn)["read"])
    assert response.code == 403 and data["detail"] == "plugin_not_allowed"
