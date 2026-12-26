"""End-to-end calls on the server (aird/plugins/calls/e2ee.py, docs/build-notes/e2ee-built-H.md).

Before ringing anyone or minting a LiveKit token, a call in an end-to-end chat or
meeting goes on only for a client that says it encrypts the call ("e2ee": true).
The old Android app gets words to show. With the flag off nothing changes. Nothing
on the server records or processes call media. LiveKit, push and sockets are fakes.
"""

from __future__ import annotations

import base64
import json
import sqlite3
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from aird.next import flags
from aird.plugins.calls import e2ee as calls_e2ee
from aird.plugins.calls import handlers as call_handlers
from aird.plugins.calls.token import create_participant_token
from aird.plugins.collab.schema import ensure_collab_schema
from aird.plugins.meet import handlers as meet_handlers
from tests.handler_helpers import authenticate, patch_db_conn, prepare_handler

# The meetings world (a real meetings database, fakes for the rest) is G's; reused as it is.
from tests.test_meetings_e2ee import _sealed_meeting, on, world  # noqa: F401

WEB = "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0"
OLD_APP = "Mozilla/5.0 (Linux; Android 14) AirdAndroid/3.0.4"
NEW_APP = "Mozilla/5.0 (Linux; Android 14) AirdAndroid/3.1.0 e2ee/1"


@pytest.fixture
def db(tmp_path):
    """A main database the gate opens itself (collab_conn), and the flag switch."""
    path = tmp_path / "aird.sqlite3"
    opened: list[int] = []

    def connect():
        opened.append(1)
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        ensure_collab_schema(conn)
        return conn

    from aird.next.keys import schema

    schema.forget_ready()
    state = {"on": False}
    real = flags.enabled
    with (
        patch("aird.plugins.collab.schema.collab_conn", connect),
        patch.object(flags, "enabled", side_effect=lambda name: state["on"] if name == "e2ee" else real(name)),
    ):
        yield type("DB", (), {"connect": staticmethod(connect), "state": state, "opened": opened, "path": path})
    schema.forget_ready()


def make_e2e(db, space: str, epoch: int = 3) -> None:
    """What a member device's first epoch (and later rotations) do to the space."""
    from aird.next.keys import schema

    conn = db.connect()
    schema.ready(conn)
    now = int(time.time() * 1000)
    kind, _sep, ref = space.partition(":")
    conn.execute(
        "INSERT OR REPLACE INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) VALUES (?, ?, ?, 'e2e', ?, 1, ?, ?)",
        (space, kind, ref, epoch, now, now),
    )
    conn.commit()
    conn.close()
    db.opened.clear()


# --- the gate ------------------------------------------------------------------------------------


def test_with_the_flag_off_the_gate_reads_nothing(db):
    make_e2e(db, "chat:c1")
    assert calls_e2ee.call_e2ee(None, "chat:c1", asked=False, user_agent=OLD_APP) is None
    handler = MagicMock()
    handler.request.body = b"not json"
    assert calls_e2ee.handler_call_e2ee(handler, None, "chat:c1") is None
    assert db.opened == []


def test_a_plain_space_stays_plain_whatever_the_client_says(db):
    db.state["on"] = True
    for asked in (False, True):
        assert calls_e2ee.call_e2ee(None, "chat:plain", asked=asked, user_agent=WEB) is None
        assert calls_e2ee.call_e2ee(None, "meet:m9", asked=asked, user_agent=OLD_APP) is None


def test_an_e2e_space_needs_a_client_that_encrypts(db):
    db.state["on"] = True
    make_e2e(db, "chat:c1", epoch=3)
    with pytest.raises(calls_e2ee.CallRefused) as refused:
        calls_e2ee.call_e2ee(None, "chat:c1", asked=False, user_agent=WEB)
    assert refused.value.status == 409
    assert refused.value.body == {"error": "e2ee_required", "detail": "This call is end-to-end encrypted, and this device doesn't have its key yet."}
    assert calls_e2ee.call_e2ee(None, "chat:c1", asked=True, user_agent=WEB) == {"space": "chat:c1", "epoch": 3}


def test_the_old_android_app_is_told_to_join_from_the_browser(db):
    db.state["on"] = True
    make_e2e(db, "meet:m1")
    for asked in (False, True):
        with pytest.raises(calls_e2ee.CallRefused) as refused:
            calls_e2ee.call_e2ee(None, "meet:m1", asked=asked, user_agent=OLD_APP)
        assert refused.value.status == 409
        assert refused.value.body == {
            "error": "This call is end-to-end encrypted; join from the browser",
            "detail": "This call is end-to-end encrypted; join from the browser",
            "reason": "e2ee_required",
            "e2e": "required-app-update",
        }
    assert calls_e2ee.call_e2ee(None, "meet:m1", asked=True, user_agent=NEW_APP) == {"space": "meet:m1", "epoch": 3}


def test_a_call_never_goes_out_plain_when_the_state_cant_be_read(db):
    db.state["on"] = True

    def broken():
        raise sqlite3.OperationalError("disk I/O error")

    with patch("aird.plugins.collab.schema.collab_conn", broken), pytest.raises(calls_e2ee.CallRefused) as refused:
        calls_e2ee.call_e2ee(None, "chat:c1", asked=True, user_agent=WEB)
    assert refused.value.status == 503 and refused.value.body["error"] == "e2ee_unavailable"


def test_asking_means_exactly_true():
    assert calls_e2ee.asked_e2ee({"e2ee": True})
    for body in ({"e2ee": "true"}, {"e2ee": 1}, {}, [], None, "e2ee"):
        assert not calls_e2ee.asked_e2ee(body)
    assert calls_e2ee.old_android(OLD_APP) and not calls_e2ee.old_android(NEW_APP) and not calls_e2ee.old_android(WEB)


# --- POST /api/chat/conversations/{cid}/call -------------------------------------------------------


def chat_call(body: dict, agent: str = WEB, *, db_conn=None):
    app = MagicMock()
    app.settings = {"cookie_secret": "test_secret"}
    handler = prepare_handler(call_handlers.ChatCallHandler(app, MagicMock()))
    authenticate(handler, role="user", username="ana")
    handler.request.body = json.dumps(body).encode()
    handler.request.headers = {"User-Agent": agent}
    handler.request.host = "aird.test"
    invites: list[dict] = []
    tokens: list[dict] = []

    def mint(**kwargs):
        tokens.append(kwargs)
        return create_participant_token(**kwargs) if db_conn is not None else "tok"

    with (
        patch_db_conn(db_conn if db_conn is not None else MagicMock(), modules=["aird.plugins.calls.handlers"]),
        patch.object(call_handlers, "_require_calls", return_value=True),
        patch.object(call_handlers, "get_username_string_for_db", return_value="ana"),
        patch.object(call_handlers.chat_db, "exchange_open", return_value=True),
        patch.object(call_handlers.chat_db, "resolve_user_id", return_value=1),
        patch.object(call_handlers, "call_record", return_value=None),
        patch.object(call_handlers, "create_participant_token", side_effect=mint),
        patch.object(call_handlers, "livekit_api_key", return_value="k"),
        patch.object(call_handlers, "livekit_api_secret", return_value="s" * 32),
        patch.object(call_handlers, "livekit_client_url", return_value="wss://lk.test"),
        patch.object(call_handlers, "dispatch_call_invite", side_effect=lambda **kw: invites.append(kw)),
        patch.object(call_handlers, "dispatch_call_invite_more", side_effect=lambda **kw: invites.append(kw)),
    ):
        handler.post("c1")
    status = handler.set_status.call_args.args[0] if handler.set_status.call_args else 200
    return status, handler.write.call_args.args[0], invites, tokens


def test_chat_calls_are_unchanged_with_the_flag_off(db):
    make_e2e(db, "chat:c1")
    status, answer, invites, tokens = chat_call({"mode": "video"}, agent=OLD_APP)
    assert status == 200 and "e2ee" not in answer
    assert set(answer) == {"url", "token", "room", "mode", "call_id", "limits"}
    assert len(invites) == 1 and len(tokens) == 1


def test_an_e2e_chat_rings_nobody_until_the_client_says_it_encrypts(db):
    db.state["on"] = True
    make_e2e(db, "chat:c1", epoch=2)
    status, answer, invites, tokens = chat_call({"mode": "video"})
    assert status == 409 and answer["error"] == "e2ee_required"
    assert invites == [] and tokens == []
    status, answer, invites, tokens = chat_call({"mode": "video", "e2ee": True})
    assert status == 200
    assert answer["e2ee"] == {"space": "chat:c1", "epoch": 2}
    assert answer["room"] == f"aird-call-{answer['call_id']}"
    assert len(invites) == 1 and len(tokens) == 1


def test_an_e2e_chat_refuses_the_old_app(db):
    db.state["on"] = True
    make_e2e(db, "chat:c1")
    status, answer, invites, tokens = chat_call({"mode": "audio", "e2ee": True}, agent=OLD_APP)
    assert status == 409 and answer["e2e"] == "required-app-update"
    assert answer["error"] == "This call is end-to-end encrypted; join from the browser"
    assert invites == [] and tokens == []


def test_a_plain_chat_with_the_flag_on_calls_as_before(db):
    db.state["on"] = True
    status, answer, invites, _tokens = chat_call({"mode": "audio"}, agent=OLD_APP)
    assert status == 200 and "e2ee" not in answer and len(invites) == 1


@pytest.mark.parametrize("label, expected", [(" Ana: Example ", "Ana: Example"), (" ", "ana"), (None, "ana")])
def test_chat_call_token_uses_display_name_without_changing_identity(db, label, expected):
    # Exercise the HTTP handler with a real account row and signed token.
    conn = db.connect()
    conn.execute("CREATE TABLE users (username TEXT, display_name TEXT)")
    conn.execute("INSERT INTO users VALUES (?, ?)", ("ana", label))
    body = {"mode": "audio", "display_name": "Spoofed"}
    try:
        status, answer, invites, _ = chat_call(body, db_conn=conn)
        assert status == 200
        payload = json.loads(base64.urlsafe_b64decode(answer["token"].split(".")[1] + "=="))
        assert payload["name"] == expected
        assert payload["sub"].split(":")[0] == "ana"
        assert len(payload["sub"].split(":")[1]) == 8
        assert payload["video"]["room"] == answer["room"]
        assert invites[0]["caller_username"] == "ana"
    finally:
        conn.close()


# --- POST /api/meet/{id}/token ---------------------------------------------------------------------


def meet_token(meet_id: str, body: dict, agent: str = WEB):
    from tests.test_meetings_e2ee import call

    with (
        patch.object(meet_handlers, "livekit_configured", return_value=True),
        patch.object(meet_handlers, "livekit_api_key", return_value="k"),
        patch.object(meet_handlers, "livekit_api_secret", return_value="s" * 32),
        patch.object(meet_handlers, "livekit_client_url", return_value="wss://lk"),
        patch.object(meet_handlers, "notify_event"),
        patch.object(meet_handlers.meet_db, "claim_session_start", wraps=meet_handlers.meet_db.claim_session_start) as claim,
    ):
        handler = call(meet_handlers.MeetTokenHandler, "bo", "post", meet_id, body=body, agent=agent)
    status = handler.set_status.call_args.args[0] if handler.set_status.call_args else 200
    return status, handler.write.call_args.args[0], claim


def test_an_e2e_meeting_starts_nothing_for_a_client_that_doesnt_encrypt(on):  # noqa: F811
    meet_id = _sealed_meeting(on)
    status, answer, claim = meet_token(meet_id, {})
    assert status == 409 and answer["error"] == "e2ee_required"
    claim.assert_not_called()
    assert on.started == []
    status, answer, claim = meet_token(meet_id, {}, agent=OLD_APP)
    assert status == 409 and answer["e2e"] == "required-app-update"
    claim.assert_not_called()


def test_an_e2e_meeting_joins_with_the_space_for_a_client_that_encrypts(on):  # noqa: F811
    meet_id = _sealed_meeting(on)
    status, answer, claim = meet_token(meet_id, {"e2ee": True})
    assert status == 200
    assert answer["room"] == f"aird-meet-{meet_id}"
    assert answer["e2ee"] == {"space": f"meet:{meet_id}", "epoch": 1}
    claim.assert_called_once()


def test_a_plain_meeting_with_the_flag_on_joins_as_before(on):  # noqa: F811
    from aird.plugins.collab import meet_db

    conn = on.connect()
    made = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", participants=["bo"])
    conn.close()
    status, answer, _claim = meet_token(made["id"], {}, agent=OLD_APP)
    assert status == 200 and "e2ee" not in answer


@pytest.mark.parametrize("label, expected", [(" Bo: Example ", "Bo: Example"), (" ", "bo"), (None, "bo")])
def test_meeting_token_uses_display_name_without_changing_identity(on, label, expected):  # noqa: F811
    from aird.plugins.collab import meet_db

    conn = on.connect()
    made = meet_db.create_meet(conn, organizer="ana", title="Plan", visibility="private", participants=["bo"])
    conn.execute("CREATE TABLE users (username TEXT, display_name TEXT)")
    conn.execute("INSERT INTO users VALUES (?, ?)", ("bo", label))
    conn.commit()
    try:
        with patch_db_conn(conn, modules=["aird.plugins.meet.handlers"]):
            status, answer, _ = meet_token(made["id"], {"display_name": "Spoofed"})
        assert status == 200
        payload = json.loads(base64.urlsafe_b64decode(answer["token"].split(".")[1] + "=="))
        assert payload["name"] == expected
        assert payload["sub"].split(":")[0] == "bo"
        assert len(payload["sub"].split(":")[1]) == 8
        assert payload["video"]["room"] == answer["room"]
    finally:
        conn.close()


# --- nothing records or processes call media ---------------------------------------------------------


def test_call_tokens_grant_no_recording_agent_or_admin_rights():
    token = create_participant_token(api_key="k", api_secret="s" * 32, room="aird-call-k1", identity="ana:1", name="ana")
    payload = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "=="))
    video = payload["video"]
    for right in ("roomRecord", "roomAdmin", "roomCreate", "roomList", "recorder", "agent", "ingressAdmin", "hidden"):
        assert not video.get(right), right
    assert "kind" not in payload or payload["kind"] in ("", "standard")


def test_aird_runs_no_egress_ingress_or_agents():
    root = Path(__file__).resolve().parents[1]
    sources = "\n".join(path.read_text(encoding="utf-8") for path in (root / "aird" / "plugins" / "calls").glob("*.py") if path.name != "e2ee.py")
    found = [name for name in ("Egress", "Ingress", "AgentDispatch", "egress_", "ingress_") if name in sources]
    assert found == []
