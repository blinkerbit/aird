"""End-to-end chat on the server (aird/plugins/chat/e2ee.py, docs/build-notes/e2ee-built-D.md).

A real Aird database and mailboxes in a temp folder (tests/next/keys/support.World);
nothing leaves the process. A conversation is made end-to-end by marking its
space ``e2e`` the way the keys module does once epoch 1 is posted.
"""

from __future__ import annotations

import json
import os
import secrets
from unittest import mock

import pytest

from aird.next.keys import wire
from aird.plugins.chat import db as chat_db
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat.mailbox import reset_pool
from tests.next.keys.support import KeysHttpTest, World, XSRF, _TestAuth


def b64u(n: int) -> str:
    return wire.b64u(secrets.token_bytes(n))


def v2(epoch: int = 1) -> dict:
    return {"v": 2, "e": epoch, "iv": b64u(12), "ct": b64u(64), "dev": b64u(16), "sig": b64u(64)}


def sealed_field(epoch: int = 1) -> str:
    return f"e2e1.{epoch}.{b64u(12)}.{b64u(40)}"


def v1() -> dict:
    return {"v": 1, "iv": b64u(12), "ct": b64u(40)}


def push_for(cid: str, epoch: int = 1) -> dict:
    return {"v": 1, "space": f"chat:{cid}", "e": epoch, "iv": b64u(12), "ct": b64u(80)}


def make_e2e(conn, cid: str, epoch: int = 1) -> None:
    """What the keys module does when a member's device posts epoch 1."""
    from aird.next import keys

    keys.members_changed(conn, f"chat:{cid}")
    conn.execute("UPDATE e2e_spaces SET state = 'e2e', epoch = ? WHERE space = ?", (epoch, f"chat:{cid}"))
    conn.commit()


def uid(conn, name: str) -> int:
    found = chat_db.resolve_user_id(conn, name)
    assert found is not None
    return found


def dm(conn, a: str, b: str) -> str:
    cid = chat_db.create_dm_conversation(conn, uid(conn, a), uid(conn, b))
    chat_db.respond_to_request(actor=b, conversation_id=cid, action="accept")
    return cid


def group(conn, creator: str, *others: str) -> str:
    for other in others:
        dm(conn, creator, other)
    cid = chat_db.create_group_conversation(conn, creator_username=creator, title="Family", member_usernames=list(others))
    for other in others:
        chat_db.respond_to_request(actor=other, conversation_id=cid, action="accept")
    return cid


@pytest.fixture
def world():
    reset_pool()
    w = World()
    w.start()
    yield w
    w.stop()
    reset_pool()


@pytest.fixture
def conn(world):
    c = world.connect()
    yield c
    c.close()


# --------------------------------------------------------------------------- members


def test_chat_space_kind_members_come_from_the_mailboxes(conn):
    from aird.next import keys

    cid = group(conn, "ana", "ben", "cleo")
    state = keys.space_state(conn, f"chat:{cid}")
    assert set(state.members) == {"ana", "ben", "cleo"}
    # The space was synced as it was made: its row and members are there.
    row = conn.execute("SELECT state FROM e2e_spaces WHERE space = ?", (f"chat:{cid}",)).fetchone()
    assert row is not None and row["state"] == "plain"


def test_a_removed_member_stale_mailbox_is_never_used(conn):
    from aird.next import keys

    cid = group(conn, "ana", "ben", "cleo")
    chat_db.remove_member(actor="ana", conversation_id=cid, username="cleo")
    # Only cleo is a hint: her mailbox still has the chat, without her in it.
    conn.execute(f"DELETE FROM {chat_e2ee.ANCHORS} WHERE username != 'cleo'")
    conn.commit()
    assert chat_e2ee.members(conn, cid) == set()
    chat_e2ee.anchor(conn, cid, ["ben"])
    assert keys.space_state(conn, f"chat:{cid}").members == ("ana", "ben")


def test_members_changed_runs_wherever_membership_changes(conn):
    calls: list[str] = []
    with mock.patch("aird.next.keys.members_changed", lambda _c, space: calls.append(space)):
        a, b = uid(conn, "ana"), uid(conn, "ben")
        cid = chat_db.create_dm_conversation(conn, a, b)
        assert calls == [f"chat:{cid}"]
        chat_db.respond_to_request(actor="ben", conversation_id=cid, action="accept")
        assert len(calls) == 2
        dm(conn, "ana", "cleo")
        calls.clear()
        gid = chat_db.create_group_conversation(conn, creator_username="ana", title="G", member_usernames=["ben"])
        chat_db.add_member(conn, actor="ana", conversation_id=gid, username="cleo")
        chat_db.remove_member(actor="ana", conversation_id=gid, username="cleo")
        assert calls == [f"chat:{gid}"] * 3
    forgotten: list[str] = []
    with mock.patch("aird.next.keys.forget_space", lambda _c, space: forgotten.append(space)):
        chat_db.delete_conversation("ana", gid, conn)
    assert forgotten == [f"chat:{gid}"]


def test_flag_off_changes_nothing(world, conn):
    world.flags_on.discard("e2ee")
    calls: list[str] = []
    with mock.patch("aird.next.keys.members_changed", lambda _c, space: calls.append(space)):
        cid = dm(conn, "ana", "ben")
    assert calls == []
    msg = chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="<p>hi</p>")
    assert msg["body"] == "<p>hi</p>"
    enc = chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="", metadata={"e2e": v1()})
    assert enc["e2e"] is True
    # Version 2 belongs to end-to-end chats only.
    with pytest.raises(ValueError):
        chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="", metadata={"e2e": v2()})
    reactions = chat_db.toggle_reaction(actor="ben", conversation_id=cid, message_id=msg["id"], emoji="x" * 100)
    assert reactions[0]["emoji"] == "x" * 64
    assert conn.execute("SELECT name FROM sqlite_master WHERE name = 'e2e_spaces'").fetchone() is not None
    assert conn.execute("SELECT COUNT(*) FROM e2e_spaces").fetchone()[0] == 0


# --------------------------------------------------------------------------- refusals


def test_end_to_end_chat_refuses_plain_and_version_1(conn):
    cid = dm(conn, "ana", "ben")
    make_e2e(conn, cid)
    with pytest.raises(chat_e2ee.PlainRejected) as plain:
        chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="secret")
    assert plain.value.fields == ["e2e", "body"]
    with pytest.raises(chat_e2ee.PlainRejected):
        chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="", metadata={"e2e": v1()})
    meta = v2()
    msg = chat_db.insert_message(
        conn, username="ana", conversation_id=cid, msg_type="text", body="", metadata={"e2e": meta, "mentions": ["ben"]}
    )
    assert msg["metadata"]["e2e"] == meta
    assert msg["e2e"] is True and msg["body"] == ""
    assert msg["mentions"] == ["ben"]
    listed = chat_db.list_conversations(conn, "ben")[0]
    assert listed["last_preview"] == "Encrypted message"
    assert listed["last_e2e"] == meta
    assert chat_db.search_messages("ben", "secret") == []
    # A GIF from the GIF search is a public picture: allowed.
    gif = chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="gif", body="", metadata={"klipy": {"id": "k1", "url": "https://x.example/a.gif"}})
    assert gif["msg_type"] == "gif"


def test_a_bad_version_2_meta_is_refused(conn):
    cid = dm(conn, "ana", "ben")
    make_e2e(conn, cid)
    for broken in ({**v2(), "e": 0}, {**v2(), "sig": "short"}, {**v2(), "dev": "x"}, {**v2(), "iv": "!" * 16}):
        with pytest.raises(ValueError):
            chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="", metadata={"e2e": broken})


def test_edits_follow_the_chat(conn):
    plain = dm(conn, "ana", "ben")
    sealed = dm(conn, "ana", "cleo")
    make_e2e(conn, sealed)
    m1 = chat_db.insert_message(conn, username="ana", conversation_id=plain, msg_type="text", body="one")
    with pytest.raises(ValueError):
        chat_db.edit_message(actor="ana", conversation_id=plain, message_id=m1["id"], body="", e2e=v2())
    m2 = chat_db.insert_message(conn, username="ana", conversation_id=sealed, msg_type="text", body="", metadata={"e2e": v2()})
    with pytest.raises(chat_e2ee.PlainRejected):
        chat_db.edit_message(actor="ana", conversation_id=sealed, message_id=m2["id"], body="two")
    with pytest.raises(chat_e2ee.PlainRejected):
        chat_db.edit_message(actor="ana", conversation_id=sealed, message_id=m2["id"], body="", e2e=v1())
    meta = v2()
    edited = chat_db.edit_message(actor="ana", conversation_id=sealed, message_id=m2["id"], body="", e2e=meta)
    assert edited["metadata"]["e2e"] == meta


def test_reactions_and_titles_are_sealed(conn):
    cid = group(conn, "ana", "ben")
    make_e2e(conn, cid)
    msg = chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="", metadata={"e2e": v2()})
    with pytest.raises(chat_e2ee.PlainRejected):
        chat_db.toggle_reaction(actor="ben", conversation_id=cid, message_id=msg["id"], emoji="👍")
    value = sealed_field()
    assert len(value) > 64
    got = chat_db.toggle_reaction(actor="ben", conversation_id=cid, message_id=msg["id"], emoji=value)
    assert got[0]["emoji"] == value
    # The same sealed value takes it back.
    assert chat_db.toggle_reaction(actor="ben", conversation_id=cid, message_id=msg["id"], emoji=value) == []
    with pytest.raises(chat_e2ee.PlainRejected):
        chat_db.rename_group(actor="ana", conversation_id=cid, title="Plain name")
    title = sealed_field()
    renamed = chat_db.rename_group(actor="ana", conversation_id=cid, title=title)
    assert renamed["title"] == title
    assert chat_db.conversation_labels("ana")[cid]["title"] == ""


def test_cards_in_an_end_to_end_chat_keep_only_the_item_and_counts(conn):
    from aird.plugins.collab.chat_cards import share_card_to_conversation

    cid = dm(conn, "ana", "ben")
    make_e2e(conn, cid)
    with mock.patch("aird.plugins.collab.chat_cards.dispatch_message"):
        msg = share_card_to_conversation(
            conn, username="ana", user_id=uid(conn, "ana"), conversation_id=cid, kind="list", artifact_id="L1",
            title="Groceries", snapshot={"done": 1, "total": 3, "first": "milk"},
        )
    card = msg["metadata"]["card"]
    assert card == {"kind": "list", "id": "L1", "title": "", "snapshot": {"done": 1, "total": 3}}
    with pytest.raises(chat_e2ee.PlainRejected):
        chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="card", body="", metadata={"card": {"kind": "list", "id": "L1", "title": "Groceries"}})


def test_a_meeting_card_keeps_its_own_sealed_title_and_space(conn):
    """An end-to-end meeting's card (docs/build-notes/e2ee-built-G.md): its title sealed in meet:<id> may stay, with that space."""
    from aird.plugins.collab.chat_cards import share_card_to_conversation

    cid = dm(conn, "ana", "ben")
    make_e2e(conn, cid)
    title = sealed_field()
    with mock.patch("aird.plugins.collab.chat_cards.dispatch_message"):
        msg = share_card_to_conversation(
            conn, username="ana", user_id=uid(conn, "ana"), conversation_id=cid, kind="meet", artifact_id="M1",
            title=title, snapshot={"title": title, "live": True, "slug": "team-sync", "space": "meet:M1"},
        )
    assert msg["metadata"]["card"] == {"kind": "meet", "id": "M1", "title": title, "snapshot": {"live": True, "space": "meet:M1"}}
    # Another item's space, or a plain title, is not kept.
    with mock.patch("aird.plugins.collab.chat_cards.dispatch_message"):
        other = share_card_to_conversation(
            conn, username="ana", user_id=uid(conn, "ana"), conversation_id=cid, kind="meet", artifact_id="M2",
            title=title, snapshot={"live": False, "space": "meet:M1"},
        )
        plain = share_card_to_conversation(
            conn, username="ana", user_id=uid(conn, "ana"), conversation_id=cid, kind="meet", artifact_id="M3",
            title="Team sync", snapshot={"live": False, "space": "meet:M3"},
        )
    assert other["metadata"]["card"] == {"kind": "meet", "id": "M2", "title": "", "snapshot": {"live": False}}
    assert plain["metadata"]["card"]["title"] == ""
    # A device's card may name only its own space.
    with pytest.raises(chat_e2ee.PlainRejected):
        chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="card", body="", metadata={"e2e": v2(), "card": {"kind": "meet", "id": "M1", "title": "", "snapshot": {"space": "chat:x"}}})
    chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="card", body="", metadata={"e2e": v2(), "card": {"kind": "meet", "id": "M1", "title": "", "snapshot": {"space": "meet:M1"}}})


# --------------------------------------------------------------------------- notifications


def test_end_to_end_pushes_carry_the_sealed_text_with_general_words(world, conn):
    from aird.plugins.chat import notify

    cid = group(conn, "ana", "ben")
    make_e2e(conn, cid)
    msg = chat_db.insert_message(
        conn, username="ana", conversation_id=cid, msg_type="text", body="", metadata={"e2e": v2(), "mentions": ["ben"]}
    )
    sent: list[dict] = []
    push = push_for(cid)
    with mock.patch.object(notify, "deliver", lambda **kw: sent.append(kw)), mock.patch.object(notify, "get_chat_hub"):
        notify.dispatch_message(msg, sender_id=uid(conn, "ana"), sender_username="ana", push=chat_e2ee.sealed_push(cid, push))
    assert len(sent) == 1
    payload = sent[0]["push_payload"]
    assert payload["title"] == "Aird"
    assert payload["body"].startswith("New message from")
    assert payload["e2e"] == push
    assert sent[0]["socket_payload"]["push"] == push
    note = next(n for n in world.notes if n["username"] == "ben")
    assert note["sealed"] == push
    assert "Family" not in note["title"] and note["body"] == ""
    # A push for another space is not taken.
    assert chat_e2ee.sealed_push(cid, push_for("other")) is None


def test_plain_chat_pushes_are_as_before(world, conn):
    from aird.plugins.chat import notify

    cid = dm(conn, "ana", "ben")
    msg = chat_db.insert_message(conn, username="ana", conversation_id=cid, msg_type="text", body="hello there")
    sent: list[dict] = []
    with mock.patch.object(notify, "deliver", lambda **kw: sent.append(kw)), mock.patch.object(notify, "get_chat_hub"):
        notify.dispatch_message(msg, sender_id=uid(conn, "ana"), sender_username="ana")
    payload = sent[0]["push_payload"]
    assert payload["title"] == "ana" and "e2e" not in payload
    assert "hello there" in payload["body"]


# --------------------------------------------------------------------------- HTTP


class ChatHttp(KeysHttpTest):
    """Chat's routes and the keys routes, signed in as X-Test-User."""

    def get_app(self):
        import tornado.web

        from aird.next.keys import routes as keys_routes
        from aird.plugins.chat import handlers as h
        from aird.plugins.chat.e2ee_http import routes as e2ee_routes

        from aird.plugins.chat.collab_refs_http import ChatConversationRefsHandler

        cid = r"([^/]+)"
        mid = r"([^/]+)"
        chat = [
            (r"/api/chat/conversations", h.ChatConversationsHandler),
            (rf"/api/chat/conversations/{cid}/e2e", h.ChatConversationE2EHandler),
            (rf"/api/chat/conversations/{cid}/avatar", h.ChatGroupAvatarHandler),
            (rf"/api/chat/conversations/{cid}/messages/{mid}/file", h.ChatMessageFileHandler),
            (rf"/api/chat/conversations/{cid}/messages", h.ChatConversationMessagesHandler),
            (rf"/api/chat/conversations/{cid}/attach", h.ChatAttachHandler),
            (rf"/api/chat/conversations/{cid}/cards", h.ChatConversationCardsHandler),
            (rf"/api/chat/conversations/{cid}/refs", ChatConversationRefsHandler),
            (r"/api/chat/e2e/identity", h.ChatE2EIdentityHandler),
            *e2ee_routes(),
            *keys_routes(),
        ]
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in chat]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db, login_url="/login")

    def setUp(self):
        reset_pool()
        super().setUp()
        for target, value in (
            ("aird.plugins.chat.is_chat_enabled", True),
            ("aird.plugins.chat.handlers.is_chat_enabled", True),
            ("aird.plugins.access.user_may_use_plugin", True),
        ):
            patcher = mock.patch(target, lambda *a, _v=value, **k: _v)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(reset_pool)
        with mock.patch("aird.plugins.chat.notify.get_chat_hub"):
            pass

    def chat(self, path, method="GET", body=None, *, user="ana", headers=None, raw=False):
        sent = {"Accept": "application/json", "X-Test-User": user, **(headers or {})}
        if method != "GET":
            sent["Cookie"] = f"_xsrf={XSRF}"
            sent["X-XSRFToken"] = XSRF
            if body is not None and not isinstance(body, bytes):
                body = json.dumps(body)
                sent.setdefault("Content-Type", "application/json")
        with mock.patch("aird.plugins.chat.notify.get_chat_hub"), mock.patch("aird.plugins.chat.notify.deliver"):
            response = self.fetch(path, method=method, body=body, headers=sent, raise_error=False, allow_nonstandard_methods=True)
        if raw:
            return response
        data = json.loads(response.body) if response.body and response.headers.get("Content-Type", "").startswith("application/json") else None
        return response.code, data

    def test_starting_a_direct_chat_again_says_it_is_end_to_end(self):
        """Blinks' replies start the direct chat and send at once: the answer must say it is end to end."""
        cid = dm(self.db, "ana", "ben")
        code, data = self.chat("/api/chat/conversations", "POST", {"username": "ben"})
        assert code == 200 and data["conversation"]["id"] == cid and "e2ee" not in data["conversation"]
        make_e2e(self.db, cid)
        code, data = self.chat("/api/chat/conversations", "POST", {"username": "ben"})
        assert code == 200 and data["conversation"]["id"] == cid and data["conversation"]["e2ee"] == "e2e"

    def test_no_conversation_key_for_an_end_to_end_chat(self):
        from aird.plugins.chat.e2e import conv_key_path

        plain = dm(self.db, "ana", "ben")
        code, data = self.chat(f"/api/chat/conversations/{plain}/e2e")
        assert code == 200 and data["conv_key"]
        sealed = dm(self.db, "ana", "cleo")
        make_e2e(self.db, sealed)
        code, data = self.chat(f"/api/chat/conversations/{sealed}/e2e")
        assert code == 200 and data["conv_key"] == "" and data["e2ee"] == "e2e"
        assert not os.path.exists(conv_key_path("ana", sealed))
        code, data = self.chat(f"/api/chat/conversations/{sealed}/e2e", "PUT", {"conv_key": "A" * 44})
        assert code == 409

    def test_messages_refuse_plain_and_old_apps_are_told_to_update(self):
        cid = dm(self.db, "ana", "ben")
        make_e2e(self.db, cid)
        code, data = self.chat(f"/api/chat/conversations/{cid}/messages", "POST", {"type": "text", "body": "hi"})
        assert code == 422 and data["error"] == "plain_rejected" and "e2e" in data["fields"]
        code, data = self.chat(f"/api/chat/conversations/{cid}/messages", "POST", {"type": "text", "e2e": v2(), "mentions": [], "push": push_for(cid)})
        assert code == 200 and data["message"]["metadata"]["e2e"]["v"] == 2
        old = {"User-Agent": "AirdAndroid/3.0.4"}
        code, data = self.chat("/api/chat/conversations", user="ben", headers=old)
        conv = next(c for c in data["conversations"] if c["id"] == cid)
        assert conv["e2e"] == "required-app-update" and conv["e2ee"] == "e2e"
        code, data = self.chat(f"/api/chat/conversations/{cid}/messages", user="ben", headers=old)
        assert data["messages"][-1]["e2e"] == "required-app-update"
        code, data = self.chat(f"/api/chat/conversations/{cid}/messages", user="ben", headers={"User-Agent": "AirdAndroid/3.1 e2ee/1"})
        assert data["messages"][-1]["e2e"] is True

    def _multipart(self, fields: dict, files: list[tuple[str, bytes]]) -> tuple[bytes, str]:
        boundary = "----aird" + secrets.token_hex(8)
        parts: list[bytes] = []
        for key, value in fields.items():
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
        for name, data in files:
            parts.append(
                f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n".encode() + data + b"\r\n"
            )
        parts.append(f"--{boundary}--\r\n".encode())
        return b"".join(parts), f"multipart/form-data; boundary={boundary}"

    def test_attachments_must_be_encrypted_objects_and_read_in_ranges(self):
        cid = dm(self.db, "ana", "ben")
        make_e2e(self.db, cid)
        meta = json.dumps(v2())
        body, kind = self._multipart({"e2e": meta, "mentions": "[]"}, [("photo.jpg", b"\xff\xd8plain jpeg")])
        code, data = self.chat(f"/api/chat/conversations/{cid}/attach", "POST", body, headers={"Content-Type": kind})
        assert code == 422 and "attachments" in data["fields"] and "attachments.name" in data["fields"], (code, data)
        blob = chat_e2ee.MAGIC + secrets.token_bytes(400)
        name = b64u(16) + ".e2e"
        body, kind = self._multipart({"e2e": meta, "mentions": "[]"}, [(name, blob)])
        code, data = self.chat(f"/api/chat/conversations/{cid}/attach", "POST", body, headers={"Content-Type": kind})
        assert code == 200, data
        msg = data["message"]
        att = msg["metadata"]["attachments"][0]
        assert att["e2e"] == 1 and att["media_kind"] == "file" and att["original_name"] == name
        response = self.chat(f"/api/chat/conversations/{cid}/messages/{msg['id']}/file?i=0&dl=1", user="ben", headers={"Range": "bytes=8-23"}, raw=True)
        assert response.code == 206 and response.body == blob[8:24]
        assert response.headers["Content-Range"] == f"bytes 8-23/{len(blob)}"
        whole = self.chat(f"/api/chat/conversations/{cid}/messages/{msg['id']}/file?i=0", user="ben", raw=True)
        assert whole.code == 200 and whole.body == blob

    def test_group_photo_is_sealed_in_an_end_to_end_group(self):
        cid = group(self.db, "ana", "ben")
        make_e2e(self.db, cid)
        boundary = "----aird1"
        def form(data: bytes, epoch: str = "") -> tuple[bytes, dict]:
            head = f'--{boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode()
            tail = f"\r\n--{boundary}--\r\n".encode()
            return head + data + tail, {"Content-Type": f"multipart/form-data; boundary={boundary}"}
        body, headers = form(b"\xff\xd8\xff plain")
        code, data = self.chat(f"/api/chat/conversations/{cid}/avatar", "POST", body, headers=headers)
        assert code == 422
        blob = chat_e2ee.MAGIC + secrets.token_bytes(200)
        body, headers = form(blob)
        code, data = self.chat(f"/api/chat/conversations/{cid}/avatar?e2e_epoch=1", "POST", body, headers=headers)
        assert code == 200, data
        assert "e2e=1&e=1" in data["conversation"]["avatar_url"]
        got = self.chat(f"/api/chat/conversations/{cid}/avatar?e2e=1", user="ben", raw=True)
        assert got.code == 200 and got.body == blob

    def test_cleanup_is_signed_and_only_for_end_to_end_chats(self):
        from aird.plugins.chat.e2e import conv_key_path, save_conv_key

        ana = self.turn_on("ana")
        cid = dm(self.db, "ana", "ben")
        for who in ("ana", "ben"):
            save_conv_key(who, cid, {"v": 1, "conversation_id": cid, "key": wire.b64u(secrets.token_bytes(32))})
        path = f"/api/chat/e2ee/conversations/{cid}/cleanup"
        self.call(path, "POST", {}, user="ana", expect=409)
        make_e2e(self.db, cid)
        self.call(path, "POST", {}, user="ana", sign=False, expect=401)
        data = self.call(path, "POST", {}, user="ana", device=ana.device, expect=200)
        assert data["keys"] == 2
        assert not os.path.exists(conv_key_path("ana", cid)) and not os.path.exists(conv_key_path("ben", cid))
        self.call(path, "POST", {}, user="cleo", expect=401)

    def test_sync_anchors_every_conversation(self):
        ana = self.turn_on("ana")
        cid = dm(self.db, "ana", "ben")
        self.db.execute(f"DELETE FROM {chat_e2ee.ANCHORS}")
        self.db.execute("DELETE FROM e2e_spaces")
        self.db.commit()
        data = self.call("/api/chat/e2ee/sync", "POST", {}, user="ana", device=ana.device, expect=200)
        assert data["count"] >= 1 and data["e2e"] == []
        assert self.db.execute(f"SELECT COUNT(*) FROM {chat_e2ee.ANCHORS} WHERE conversation_id = ?", (cid,)).fetchone()[0] == 1
        assert self.db.execute("SELECT COUNT(*) FROM e2e_spaces WHERE space = ?", (f"chat:{cid}",)).fetchone()[0] == 1

    def test_the_server_drops_its_private_chat_key_for_people_who_are_on(self):
        from aird.plugins.chat.e2e import load_identity_backup, save_identity_backup

        jwk_pub = {"kty": "EC", "crv": "P-256", "x": "x" * 43, "y": "y" * 43}
        bundle = {"v": 1, "kind": "aird-chat-e2e-identity", "username": "ana", "publicJwk": jwk_pub, "kid": "kid12345"}
        with mock.patch("aird.plugins.chat.e2e.validate_public_jwk", lambda raw: raw), mock.patch(
            "aird.plugins.chat.e2e._validate_private_jwk", lambda raw, pub: raw
        ), mock.patch("aird.plugins.chat.handlers.put_identity_key", lambda *a, **k: jwk_pub):
            save_identity_backup("ana", {**bundle, "privateJwk": {**jwk_pub, "d": "d" * 43}})
            code, _ = self.chat("/api/chat/e2e/identity", "PUT", {"backup": bundle})
            assert code == 200
            assert load_identity_backup("ana").get("privateJwk")
            self.turn_on("ana")
            code, _ = self.chat("/api/chat/e2e/identity", "PUT", {"backup": bundle})
            assert code == 200
            assert "privateJwk" not in load_identity_backup("ana")

    def test_the_signed_identity_route_drops_the_private_key_once_on(self):
        from aird.plugins.chat.e2e import load_identity_backup, save_identity_backup

        jwk_pub = {"kty": "EC", "crv": "P-256", "x": "x" * 43, "y": "y" * 43}
        bundle = {"v": 1, "kind": "aird-chat-e2e-identity", "username": "ana", "publicJwk": jwk_pub, "kid": "kid12345"}
        with mock.patch("aird.plugins.chat.e2e.validate_public_jwk", lambda raw: raw), mock.patch(
            "aird.plugins.chat.e2e._validate_private_jwk", lambda raw, pub: raw
        ):
            save_identity_backup("ana", {**bundle, "privateJwk": {**jwk_pub, "d": "d" * 43}})
            ana = self.turn_on("ana")
            self.call("/api/chat/e2ee/identity", "POST", {}, user="ana", sign=False, expect=401)
            data = self.call("/api/chat/e2ee/identity", "POST", {}, user="ana", device=ana.device, expect=200)
            assert data == {"ok": True, "identity": True}
            assert "privateJwk" not in load_identity_backup("ana")
            again = self.call("/api/chat/e2ee/identity", "POST", {}, user="ana", device=ana.device, expect=200)
            assert again["identity"] is False

    # ----------------------------------------------------------------------- Wave 4: sealing old messages

    def _seal_path(self, cid: str) -> str:
        return f"/api/chat/e2ee/conversations/{cid}/seal"

    def _plain_path(self, cid: str, query: str = "") -> str:
        return f"/api/chat/e2ee/conversations/{cid}/plain{query}"

    def _object(self, user: str, cid: str) -> str:
        """An encrypted object *user*'s device uploaded into the chat's folder (as the ranged upload leaves it)."""
        from aird.plugins.chat.files import owner_abs_path

        rel = f".aird-chats/c/{cid}/k{secrets.token_hex(3)}/{b64u(16)}.e2e"
        path = owner_abs_path(user, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(chat_e2ee.MAGIC + secrets.token_bytes(300))
        return rel

    def _raw_bytes(self, user: str) -> bytes:
        from aird.plugins.chat.mailbox import mailbox_path_for

        path = mailbox_path_for(user)
        out = b""
        for name in (path, path + "-wal"):
            if os.path.exists(name):
                with open(name, "rb") as fh:
                    out += fh.read()
        return out

    def test_an_old_message_is_sealed_and_nothing_readable_is_left(self):
        from aird.next.notifications import store
        from aird.notifications import engine
        from aird.plugins.chat.mentions import group_key

        ana = self.turn_on("ana")
        self.turn_on("ben")
        cid = dm(self.db, "ana", "ben")
        msg = chat_db.insert_message(self.db, username="ana", conversation_id=cid, msg_type="text", body="Perfect, thank you zebracorn")
        mid = msg["id"]
        chat_db.toggle_reaction(actor="ben", conversation_id=cid, message_id=mid, emoji="👍")
        store.ensure_schema(self.db)
        self.db.execute(
            "INSERT INTO notifications (id, username, kind, group_key, title, body, url, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            ("n1", "ben", "mention", group_key(cid, mid), "Ana mentioned you in Family", "Perfect, thank you zebracorn", "/chat", 1, 1),
        )
        self.db.commit()
        outbox = engine._connect()
        outbox.execute(
            "INSERT INTO notify_outbox (id, username, kind, payload, created_at, expire_at, push_after, push_ttl) VALUES (?,?,?,?,?,?,?,?)",
            ("o1", "ben", "chat", json.dumps({"message_id": mid, "body": "Perfect, thank you zebracorn"}), 1.0, 9e12, 1.0, 60),
        )
        outbox.commit()
        outbox.close()
        created = msg["created_at"]
        make_e2e(self.db, cid)
        page = self.call(self._plain_path(cid), user="ana", device=ana.device, expect=200)
        assert [m["id"] for m in page["messages"]] == [mid] and page["next"] is None
        assert page["messages"][0]["readable"] == ["body", "reactions"]
        # The author's own pass sees it; the others' pass doesn't.
        assert self.call(self._plain_path(cid, "?mine=0"), user="ana", device=ana.device, expect=200)["messages"] == []
        body = {"messages": [{"id": mid, "e2e": v2(), "reactions": {"ben": sealed_field()}}]}
        data = self.call(self._seal_path(cid), "POST", body, user="ana", device=ana.device, expect=200)
        assert data == {"ok": True, "sealed": [mid], "refused": {}}
        for who in ("ana", "ben"):
            got = chat_db.get_message(who, mid)
            assert got["body"] == "" and got["metadata"]["e2e"]["v"] == 2
            assert got["sender_username"] == "ana" and got["created_at"] == created
            assert got["metadata"]["sealedBy"] == "ana" and got["metadata"]["sealedAt"]
            assert [chat_e2ee.is_sealed(r["emoji"]) for r in got["reactions"]] == [True]
            from aird.plugins.chat.mailbox import mailbox

            with mailbox(who) as box:
                assert box.conn.execute("SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH 'zebracorn'").fetchone()[0] == 0
            # Not in the mailbox file at all: the rows' bytes were zeroed and the search index rewritten.
            assert b"zebracorn" not in self._raw_bytes(who), who
        note = self.db.execute("SELECT title, body FROM notifications WHERE id = 'n1'").fetchone()
        assert tuple(note) == ("Ana mentioned you", "")
        assert self.db.execute("SELECT COUNT(*) FROM notify_outbox WHERE id = 'o1'").fetchone()[0] == 0
        # Nothing readable left: it's not listed again, and a second swap is refused.
        assert self.call(self._plain_path(cid), user="ana", device=ana.device, expect=200)["messages"] == []
        again = self.call(self._seal_path(cid), "POST", body, user="ana", device=ana.device, expect=200)
        assert again["sealed"] == [] and again["refused"] == {mid: "not_readable"}
        # The nightly VACUUM compacts the mailboxes and the main database (old pages of earlier edits).
        from aird.next.keys import vacuum

        assert {"main", "chat:ana", "chat:ben"} <= set(vacuum.dirty(self.db))
        # The sender editing it later makes it theirs again.
        edited = chat_db.edit_message(actor="ana", conversation_id=cid, message_id=mid, body="", e2e=v2(), mentions=[])
        assert "sealedBy" not in edited["metadata"] and "sealedAt" not in edited["metadata"]

    def test_sealing_refuses_what_it_must(self):
        ana = self.turn_on("ana")
        self.turn_on("cleo")
        cid = dm(self.db, "ana", "ben")
        plain = chat_db.insert_message(self.db, username="ana", conversation_id=cid, msg_type="text", body="hello")["id"]
        liked = chat_db.insert_message(self.db, username="ana", conversation_id=cid, msg_type="text", body="liked")["id"]
        chat_db.toggle_reaction(actor="ben", conversation_id=cid, message_id=liked, emoji="👍")
        path = self._seal_path(cid)
        one = {"messages": [{"id": plain, "e2e": v2()}]}
        # A plain chat: its old messages are as they should be.
        self.call(path, "POST", one, user="ana", device=ana.device, expect=409)
        self.call(self._plain_path(cid), user="ana", device=ana.device, expect=409)
        make_e2e(self.db, cid)
        sealed = chat_db.insert_message(self.db, username="ana", conversation_id=cid, msg_type="text", metadata={"e2e": v2(), "mentions": []})["id"]
        self.call(path, "POST", one, user="ana", sign=False, expect=401)
        # Not in it: cleo's mailbox has no such chat; someone removed from a group keeps a stale copy without themselves.
        self.call(path, "POST", one, user="cleo", expect=404)
        gid = group(self.db, "ana", "ben", "cleo")
        chat_db.remove_member(actor="ana", conversation_id=gid, username="cleo")
        make_e2e(self.db, gid)
        self.call(self._seal_path(gid), "POST", one, user="cleo", expect=403)
        self.call(path, "POST", {"messages": []}, user="ana", device=ana.device, expect=400)
        self.call(path, "POST", {"messages": [{"id": plain}] * 21}, user="ana", device=ana.device, expect=400)
        cases = {
            "nope": ({"id": "nope", "e2e": v2()}, "not_found"),
            sealed: ({"id": sealed, "e2e": v2()}, "not_readable"),
            plain: ({"id": plain, "e2e": {**v2(), "v": 1}}, "bad_e2e"),
            liked: ({"id": liked, "e2e": v2()}, "bad_reactions"),
        }
        data = self.call(path, "POST", {"messages": [item for item, _ in cases.values()]}, user="ana", device=ana.device, expect=200)
        assert data["sealed"] == [] and data["refused"] == {mid: code for mid, (_, code) in cases.items()}
        data = self.call(path, "POST", {"messages": [{"id": plain, "e2e": v2(epoch=2)}]}, user="ana", device=ana.device, expect=200)
        assert data["refused"] == {plain: "bad_epoch"}
        data = self.call(path, "POST", {"messages": [{"id": plain}]}, user="ana", device=ana.device, expect=200)
        assert data["refused"] == {plain: "bad_e2e"}
        data = self.call(path, "POST", {"messages": [{"id": liked, "e2e": v2(), "reactions": {"ben": sealed_field(epoch=2)}}]},
                         user="ana", device=ana.device, expect=200)
        assert data["refused"] == {liked: "bad_epoch"}
        # While a removed member still holds the current epoch, nothing old is sealed under it.
        self.db.execute("UPDATE e2e_spaces SET rotate_needed = 1 WHERE space = ?", (f"chat:{cid}",))
        self.db.commit()
        self.call(path, "POST", one, user="ana", device=ana.device, expect=409)
        self.db.execute("UPDATE e2e_spaces SET rotate_needed = 0 WHERE space = ?", (f"chat:{cid}",))
        self.db.commit()
        # Flag off: no such route.
        self.world.flags_on.discard("e2ee")
        self.call(path, "POST", one, user="ana", device=ana.device, expect=404)
        self.world.flags_on.add("e2ee")
        for mid, words in ((plain, "hello"), (liked, "liked")):
            assert chat_db.get_message("ben", mid)["body"] == words

    def test_sealing_a_file_swaps_it_for_the_encrypted_object(self):
        from aird.plugins.chat.files import attachment_meta, owner_abs_path, pack_attachments, store_upload

        ana = self.turn_on("ana")
        self.turn_on("ben")
        cid = dm(self.db, "ana", "ben")
        other = dm(self.db, "ana", "cleo")
        source = os.path.join(self.world.tmp, "photo.jpg")
        with open(source, "wb") as fh:
            fh.write(b"\xff\xd8 plain picture")
        rels = []
        for _ in range(2):
            rel, size = store_upload(sender_username="ana", conversation_id=cid, source_abs=source, original_name="photo.jpg")
            rels.append((rel, size))
        def file_message(conversation_id, rel, size, caption=""):
            meta = pack_attachments([attachment_meta(original_name="photo.jpg", owner_username="ana", owner_rel=rel, size_bytes=size)])
            return chat_db.insert_message(self.db, username="ana", conversation_id=conversation_id, msg_type="file", body=caption, metadata=meta)["id"]
        mid = file_message(cid, *rels[0], caption="our holiday")
        kept = file_message(cid, *rels[1])
        # A forward of the second one elsewhere still points at its chat copy.
        file_message(other, *rels[1])
        make_e2e(self.db, cid)
        page = self.call(self._plain_path(cid, "?mine=1"), user="ana", device=ana.device, expect=200)
        assert {m["id"] for m in page["messages"]} == {mid, kept}
        # Each plain file needs its object (or to be gone from disk).
        data = self.call(self._seal_path(cid), "POST", {"messages": [{"id": mid, "e2e": v2()}]}, user="ana", device=ana.device, expect=200)
        assert data["refused"] == {mid: "bad_objects"}
        bad = {"id": mid, "e2e": v2(), "missing": [0]}
        assert self.call(self._seal_path(cid), "POST", {"messages": [bad]}, user="ana", device=ana.device, expect=200)["refused"] == {mid: "bad_objects"}
        theirs = self._object("ben", cid)
        bad = {"id": mid, "e2e": v2(), "objects": [{"path": theirs, "of": 0}]}
        assert self.call(self._seal_path(cid), "POST", {"messages": [bad]}, user="ana", device=ana.device, expect=200)["refused"] == {mid: "bad_objects"}
        obj, obj2 = self._object("ana", cid), self._object("ana", cid)
        items = [
            {"id": mid, "e2e": v2(), "objects": [{"path": obj, "of": 0}]},
            {"id": kept, "e2e": v2(), "objects": [{"path": obj2, "of": 0}]},
        ]
        data = self.call(self._seal_path(cid), "POST", {"messages": items}, user="ana", device=ana.device, expect=200)
        assert sorted(data["sealed"]) == sorted([mid, kept]) and data["refused"] == {}
        got = chat_db.get_message("ben", mid)
        att = got["metadata"]["attachments"][0]
        assert got["body"] == "" and got["msg_type"] == "file" and got["metadata"]["sealedBy"] == "ana"
        assert att == {**att, "e2e": 1, "media_kind": "file", "owner_username": "ana", "owner_rel": obj, "original_name": os.path.basename(obj)}
        assert "photo" not in json.dumps(got["metadata"])
        # The object stays with the files of its sender; the readable copy is gone.
        assert os.path.isfile(owner_abs_path("ana", obj))
        assert not os.path.exists(owner_abs_path("ana", rels[0][0]))
        # The forwarded one elsewhere still needs its copy.
        assert os.path.isfile(owner_abs_path("ana", rels[1][0]))
        served = self.chat(f"/api/chat/conversations/{cid}/messages/{mid}/file?i=0", user="ben", raw=True)
        assert served.code == 200 and served.body.startswith(chat_e2ee.MAGIC)

    def test_objects_of_a_refused_message_are_deleted(self):
        from aird.plugins.chat.files import owner_abs_path

        ben = self.turn_on("ben")
        cid = dm(self.db, "ana", "ben")
        make_e2e(self.db, cid)
        sealed = chat_db.insert_message(self.db, username="ben", conversation_id=cid, msg_type="text", metadata={"e2e": v2(), "mentions": []})["id"]
        obj = self._object("ben", cid)
        item = {"id": sealed, "e2e": v2(), "objects": [{"path": obj, "of": 0}]}
        data = self.call(self._seal_path(cid), "POST", {"messages": [item]}, user="ben", device=ben.device, expect=200)
        assert data["refused"] == {sealed: "not_readable"}
        assert not os.path.exists(owner_abs_path("ben", obj))

    def test_a_card_in_an_end_to_end_chat_keeps_its_counts_and_the_shelf_gives_them_now(self):
        """A sealed card (chat's quick list) starts at the list's counts, not 0/0, and the refs carry them as they change."""
        from aird.plugins.collab import lists_db
        from aird.plugins.collab.schema import collab_conn

        self.turn_on("ana")
        self.turn_on("ben")
        cid = dm(self.db, "ana", "ben")
        make_e2e(self.db, cid)
        collab = collab_conn()
        try:
            made = lists_db.create_list(collab, organizer="ana", title="Groceries", kind="todo", visibility="private",
                                        items=[{"text": "milk"}, {"text": "eggs"}])
            lid = str(made["id"])
            lines = {item["text"]: str(item["id"]) for item in lists_db.list_detail(collab, lid, "ana")["items"]}
            assert lists_db.patch_item(collab, lid, lines["eggs"], "ana", done=True) is not None
            collab.commit()
        finally:
            collab.close()
        with mock.patch("aird.plugins.collab.chat_cards.dispatch_message"):
            code, data = self.chat(f"/api/chat/conversations/{cid}/cards", "POST", {"kind": "list", "id": lid, "e2e": v2()})
        assert code == 200, data
        card = data["message"]["metadata"]["card"]
        assert card == {"kind": "list", "id": lid, "title": "", "snapshot": {"done": 1, "total": 2}}
        collab = collab_conn()
        try:
            assert lists_db.patch_item(collab, lid, lines["milk"], "ana", done=True) is not None
            assert lists_db.add_item(collab, lid, "ana", "bread") is not None
            collab.commit()
        finally:
            collab.close()
        # The card linked the list (no second card from the refs route), and the refs give its counts now, to both.
        for who in ("ana", "ben"):
            code, data = self.chat(f"/api/chat/conversations/{cid}/refs", user=who)
            assert code == 200, data
            ref = next(r for r in data["refs"] if r["kind"] == "list" and r["id"] == lid)
            assert ref["counts"] == {"done": 2, "total": 3}, who
        # Only numbers: nothing of the list's words.
        assert "milk" not in json.dumps(ref["counts"]) and "Groceries" not in json.dumps(ref["counts"])

    def test_only_the_sender_seals_unless_they_are_no_longer_in_the_chat(self):
        """Nobody else's device may put words in a current member's mouth; a former member's messages any member seals."""
        from aird.plugins.chat.files import attachment_meta, owner_abs_path, pack_attachments, store_upload

        ana = self.turn_on("ana")
        self.turn_on("ben")
        self.turn_on("cleo")
        gid = group(self.db, "ana", "ben", "cleo")
        mine = chat_db.insert_message(self.db, username="ana", conversation_id=gid, msg_type="text", body="ana says")["id"]
        bens = chat_db.insert_message(self.db, username="ben", conversation_id=gid, msg_type="text", body="ben says")["id"]
        # Only a reaction readable on ben's message: it rides with the message, so it is ben's device's too.
        liked = chat_db.insert_message(self.db, username="ben", conversation_id=gid, msg_type="text", metadata={"e2e": v1(), "mentions": []})["id"]
        chat_db.toggle_reaction(actor="ana", conversation_id=gid, message_id=liked, emoji="👍")
        source = os.path.join(self.world.tmp, "cleo.jpg")
        with open(source, "wb") as fh:
            fh.write(b"\xff\xd8 cleo's picture")
        rel, size = store_upload(sender_username="cleo", conversation_id=gid, source_abs=source, original_name="cleo.jpg")
        meta = pack_attachments([attachment_meta(original_name="cleo.jpg", owner_username="cleo", owner_rel=rel, size_bytes=size)])
        cleos = chat_db.insert_message(self.db, username="cleo", conversation_id=gid, msg_type="file", body="cleo says", metadata=meta)["id"]
        make_e2e(self.db, gid)
        path = self._seal_path(gid)
        # Listed: ana's own only, while ben and cleo are in the chat.
        page = self.call(self._plain_path(gid), user="ana", device=ana.device, expect=200)
        assert [m["id"] for m in page["messages"]] == [mine]
        assert self.call(self._plain_path(gid, "?mine=0"), user="ana", device=ana.device, expect=200)["messages"] == []
        obj = self._object("ana", gid)
        items = [
            {"id": bens, "e2e": v2()},
            {"id": liked, "reactions": {"ana": sealed_field()}},
            {"id": cleos, "e2e": v2(), "objects": [{"path": obj, "of": 0}]},
        ]
        data = self.call(path, "POST", {"messages": items}, user="ana", device=ana.device, expect=200)
        assert data["sealed"] == [] and data["refused"] == {bens: "not_sender", liked: "not_sender", cleos: "not_sender"}
        # Their words stay as they were, and the object uploaded for a refused message goes.
        assert chat_db.get_message("ben", bens)["body"] == "ben says"
        assert not chat_e2ee.is_sealed(chat_db.get_message("ben", liked)["reactions"][0]["emoji"])
        assert chat_db.get_message("ben", cleos)["body"] == "cleo says"
        assert not os.path.exists(owner_abs_path("ana", obj))
        # Cleo is removed: her old messages may be sealed by any member now, and are listed for them.
        chat_db.remove_member(actor="ana", conversation_id=gid, username="cleo")
        page = self.call(self._plain_path(gid, "?mine=0"), user="ana", device=ana.device, expect=200)
        assert [m["id"] for m in page["messages"]] == [cleos]
        # (Sealed under the epoch made after she left: what the rotation does.)
        self.db.execute("UPDATE e2e_spaces SET epoch = 2, rotate_needed = 0 WHERE space = ?", (f"chat:{gid}",))
        self.db.commit()
        obj = self._object("ana", gid)
        data = self.call(path, "POST", {"messages": [{"id": cleos, "e2e": v2(epoch=2), "objects": [{"path": obj, "of": 0}]}]},
                         user="ana", device=ana.device, expect=200)
        assert data == {"ok": True, "sealed": [cleos], "refused": {}}
        got = chat_db.get_message("ben", cleos)
        assert got["body"] == "" and got["sender_username"] == "cleo" and got["metadata"]["sealedBy"] == "ana"
        # The object moved beside cleo's files (quota follows); her readable copy is gone.
        assert os.path.isfile(owner_abs_path("cleo", obj)) and not os.path.exists(owner_abs_path("ana", obj))
        assert not os.path.exists(owner_abs_path("cleo", rel))
        # Ben's message is still only his to seal.
        data = self.call(path, "POST", {"messages": [{"id": bens, "e2e": v2(epoch=2)}]}, user="ana", device=ana.device, expect=200)
        assert data["refused"] == {bens: "not_sender"}

    def test_people_who_are_on_get_no_old_key_backup_to_compare(self):
        """A new browser of someone who is on made its own old chat key: no "differs from the account backup" warning."""
        from aird.plugins.chat.e2e import save_identity_backup

        jwk_pub = {"kty": "EC", "crv": "P-256", "x": "x" * 43, "y": "y" * 43}
        save_identity_backup("ana", {"v": 1, "kind": "aird-chat-e2e-identity", "username": "ana", "publicJwk": jwk_pub, "kid": "kid12345"})
        code, data = self.chat("/api/chat/e2e/identity")
        assert code == 200 and data["backup"]["kid"] == "kid12345"
        self.turn_on("ana")
        code, data = self.chat("/api/chat/e2e/identity")
        assert code == 200 and data["backup"] is None
        self.world.flags_on.discard("e2ee")
        code, data = self.chat("/api/chat/e2e/identity")
        assert code == 200 and data["backup"]["kid"] == "kid12345"


# --------------------------------------------------------------------------- Wave 4: what is readable


def test_whose_messages_a_member_may_seal(conn):
    """Their own; others' only once the sender is no longer a member: not in the chat now, or no account any more."""
    from aird.plugins.chat.e2ee_seal import sealable_by

    may = sealable_by(conn, "ana", ["ana", "ben", "ghost"])
    assert may("ana") is True
    assert may("ben") is False
    # Left or removed: not among the members now.
    assert may("cleo") is True
    # Still listed, but the account is gone.
    assert may("ghost") is True


def test_readable_parts_names_what_the_server_can_read():
    from aird.plugins.chat.e2ee_seal import readable_parts

    def msg(**kw):
        return {"msg_type": "text", "body": "", "metadata": {}, "reactions": [], **kw}

    assert readable_parts(msg(body="hi")) == ["body"]
    assert readable_parts(msg(metadata={"e2e": v1()})) == []
    assert readable_parts(msg(metadata={"e2e": v1()}, reactions=[{"username": "ben", "emoji": "👍"}])) == ["reactions"]
    assert readable_parts(msg(metadata={"e2e": v2()}, reactions=[{"username": "ben", "emoji": sealed_field()}])) == []
    assert readable_parts(msg(msg_type="missed", body="Missed call")) == []
    assert readable_parts(msg(msg_type="gif", metadata={"klipy": {"id": "x"}})) == []
    att = {"original_name": "a.jpg", "owner_username": "ana", "owner_rel": ".aird-chats/c/x/a.jpg", "size_bytes": 1}
    assert readable_parts(msg(msg_type="file", metadata={"e2e": v1(), "attachments": [att]})) == ["files"]
    assert readable_parts(msg(msg_type="file", metadata={"e2e": v2(), "attachments": [{**att, "e2e": 1}]})) == []
    assert readable_parts(msg(msg_type="card", metadata={"card": {"kind": "list", "id": "l1", "title": "Plan", "snapshot": {"done": 1}}})) == ["card"]
    assert readable_parts(msg(msg_type="card", metadata={"card": {"kind": "list", "id": "l1", "title": "", "snapshot": {"done": 1}}})) == []
