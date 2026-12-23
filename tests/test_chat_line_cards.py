"""A list line's card in a chat (the Planner; aird/plugins/collab/line_cards.py).

Posted through chat's cards route as ``{kind: 'line', id: <itemId>}``. It never
gives the chat's people the list; its tick works only for people who may change
the line; in an end-to-end chat, or for an end-to-end list, the server keeps no
words it didn't already have; the refs route gives each card's done state now,
and a change to the list tells the chat's people who can't open it to reload.
"""

from __future__ import annotations

import json
from typing import Any
from unittest import mock

from aird.plugins.chat import db as chat_db
from aird.plugins.chat.mailbox import reset_pool
from aird.plugins.collab import lists_db
from aird.plugins.collab.schema import collab_conn
from tests.next.keys.support import KeysHttpTest, XSRF, _TestAuth
from tests.test_chat_e2ee import group, make_e2e, push_for, sealed_field, uid, v2


class _Hub:
    def __init__(self, online: dict[int, str]) -> None:
        self.online = online
        self.sent: list[tuple[list[int], dict]] = []

    def connected_user_ids(self) -> list[int]:
        return list(self.online)

    def username_for(self, user_id: int) -> str:
        return self.online.get(user_id, "")

    def broadcast_user_ids(self, ids: list[int], frame: dict) -> None:
        self.sent.append((sorted(ids), dict(frame)))


class LineCardsHttp(KeysHttpTest):
    """Chat's cards and refs routes and the Planner's tick, signed in as X-Test-User, with ``planner`` and ``e2ee`` on."""

    def get_app(self):
        import tornado.web

        from aird.next.keys import routes as keys_routes
        from aird.next.planner.handlers import routes as planner_routes
        from aird.plugins.chat import handlers as h
        from aird.plugins.chat.collab_refs_http import ChatConversationRefsHandler

        cid = r"([^/]+)"
        routes = [
            (rf"/api/chat/conversations/{cid}/cards", h.ChatConversationCardsHandler),
            (rf"/api/chat/conversations/{cid}/refs", ChatConversationRefsHandler),
            *planner_routes(),
            *keys_routes(),
        ]
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in routes]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db, login_url="/login")

    def setUp(self):
        reset_pool()
        super().setUp()
        self.world.flags_on |= {"planner", "lists"}
        from aird.next import lists, planner

        lists.ensure_schema(self.db)
        planner.ensure_schema(self.db)
        #: (kind, id) of every collab_update fan-out the writes asked for.
        self.fanned: list[tuple[str, str]] = []
        for target, value in (
            ("aird.plugins.chat.is_chat_enabled", lambda *a, **k: True),
            ("aird.plugins.chat.handlers.is_chat_enabled", lambda *a, **k: True),
            ("aird.plugins.access.user_may_use_plugin", lambda *a, **k: True),
            ("aird.plugins.lists.is_lists_enabled", lambda *a, **k: True),
            ("aird.plugins.collab.chat_cards.dispatch_message", lambda *a, **k: None),
            ("aird.mail.bridge.on_task", lambda *a, **k: None),
            ("aird.notifications.engine.deliver", lambda **k: "id"),
            ("aird.plugins.collab.live.notify_changed", lambda _c, kind, aid, **k: self.fanned.append((kind, aid))),
        ):
            patcher = mock.patch(target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(reset_pool)

    # --- helpers

    def chat(self, path: str, method: str = "GET", body: Any = None, *, user: str = "ana") -> tuple[int, Any]:
        sent = {"Accept": "application/json", "X-Test-User": user}
        if method != "GET":
            sent["Cookie"] = f"_xsrf={XSRF}"
            sent["X-XSRFToken"] = XSRF
            sent["Content-Type"] = "application/json"
            body = json.dumps(body if body is not None else {})
        response = self.fetch(path, method=method, body=body, headers=sent, raise_error=False)
        data = json.loads(response.body) if response.body and response.headers.get("Content-Type", "").startswith("application/json") else None
        return response.code, data

    def trip(self, *, lines: tuple[str, ...] = ("Book the hall",), participants: list[str] | None = None, kind: str = "todo") -> tuple[str, list[str]]:
        """ana's private list; its id and its lines' ids, in order."""
        collab = collab_conn()
        try:
            made = lists_db.create_list(collab, organizer="ana", title="Trip", kind=kind, visibility="private",
                                        items=[{"text": text} for text in lines], participants=participants)
            lid = str(made["id"])
            ids = [str(row[0]) for row in collab.execute("SELECT id FROM list_items WHERE list_id = ? ORDER BY order_key", (lid,))]
            collab.commit()
        finally:
            collab.close()
        return lid, ids

    def post(self, cid: str, item_id: str, *, user: str = "ana", **extra: Any) -> tuple[int, Any]:
        return self.chat(f"/api/chat/conversations/{cid}/cards", "POST", {"kind": "line", "id": item_id, **extra}, user=user)

    def lines(self, cid: str, user: str) -> list[dict[str, Any]]:
        code, data = self.chat(f"/api/chat/conversations/{cid}/refs", user=user)
        assert code == 200, data
        return data.get("lines")

    def tick(self, item_id: str, done: bool, user: str) -> int:
        code, _data = self.chat(f"/api/next/planner/tasks/{item_id}", "POST", {"done": done}, user=user)
        return code

    def roles(self, lid: str, **given: str) -> None:
        collab = collab_conn()
        try:
            assert lists_db.set_roles(collab, lid, "ana", dict(given)) is not None
            collab.commit()
        finally:
            collab.close()

    # --- tests

    def test_a_line_card_names_the_task_and_gives_the_chat_nothing(self):
        lid, (hall,) = self.trip(participants=["cleo"])
        self.roles(lid, cleo="viewer")
        cid = group(self.db, "ana", "ben", "cleo")
        code, data = self.post(cid, hall)
        assert code == 200, data
        assert data["message"]["metadata"]["card"] == {"kind": "line", "id": hall, "title": "Book the hall", "snapshot": {"done": False}}
        assert data["message"]["msg_type"] == "card"
        # Not linked: no shelf entry, and ben (in the chat, not on the list) still can't open the list.
        collab = collab_conn()
        try:
            assert collab.execute("SELECT COUNT(*) FROM collab_conv_refs WHERE conversation_id = ?", (cid,)).fetchone()[0] == 0
            assert lists_db.list_detail(collab, lid, "ben") is None
        finally:
            collab.close()
        code, data = self.chat(f"/api/chat/conversations/{cid}/refs", user="ben")
        assert code == 200 and data["refs"] == []
        # Everyone in the chat sees whether it is done; only people who may change the line may tick it.
        assert self.lines(cid, "ana") == [{"id": hall, "done": False, "task": True, "canChange": True, "canOpen": True}]
        assert self.lines(cid, "ben") == [{"id": hall, "done": False, "task": True, "canChange": False, "canOpen": False}]
        # cleo, a viewer, may open the list but not tick.
        assert self.lines(cid, "cleo") == [{"id": hall, "done": False, "task": True, "canChange": False, "canOpen": True}]
        # The tick's own route says no to them too.
        assert self.tick(hall, True, "ben") == 404
        assert self.tick(hall, True, "cleo") == 403
        assert self.tick(hall, True, "ana") == 200
        # The card's done state follows the line.
        assert self.lines(cid, "ben") == [{"id": hall, "done": True, "task": True, "canChange": False, "canOpen": False}]

    def test_an_assignee_who_may_act_on_the_line_may_tick_it(self):
        lid, (hall,) = self.trip(participants=["cleo"])
        self.roles(lid, cleo="commenter")
        cid = group(self.db, "ana", "cleo")
        assert self.post(cid, hall)[0] == 200
        assert self.lines(cid, "cleo")[0]["canChange"] is False
        code, _ = self.chat(f"/api/next/planner/tasks/{hall}", "POST", {"take": True}, user="cleo")
        assert code == 200
        assert self.lines(cid, "cleo")[0]["canChange"] is True
        assert self.tick(hall, True, "cleo") == 200

    def test_who_may_post_one(self):
        lid, (hall,) = self.trip(lines=("Book the hall",))
        cid = group(self.db, "ana", "ben")
        # ben can't open ana's list.
        assert self.post(cid, hall, user="ben") == (403, {"error": "Forbidden"})
        # Someone outside the chat.
        assert self.post(cid, hall, user="cleo")[0] == 403
        # Only tasks: a bullet line isn't sent.
        _, (note,) = self.trip(lines=("Bring snacks",), kind="bullet")
        assert self.post(cid, note) == (400, {"error": "Only tasks can be sent"})
        # A line that isn't there.
        assert self.post(cid, "nosuchline12345678")[0] == 403
        # Without the Planner, chat doesn't know the kind (and the refs carry no lines).
        self.world.flags_on.discard("planner")
        assert self.post(cid, hall) == (400, {"error": "Unknown kind"})
        assert self.lines(cid, "ana") is None
        assert lid

    def test_in_an_end_to_end_chat_the_words_stay_in_the_sealed_message(self):
        self.turn_on("ana")
        self.turn_on("ben")
        _lid, (hall,) = self.trip()
        cid = group(self.db, "ana", "ben")
        make_e2e(self.db, cid)
        code, data = self.post(cid, hall)
        assert code == 422 and data["error"] == "plain_rejected"
        code, data = self.post(cid, hall, e2e=v2(), push=push_for(cid))
        assert code == 200, data
        card = data["message"]["metadata"]["card"]
        assert card == {"kind": "line", "id": hall, "title": "", "snapshot": {"done": False}}
        assert data["message"]["metadata"]["e2e"]["v"] == 2
        stored = chat_db.get_message("ben", data["message"]["id"])
        assert "Book the hall" not in json.dumps(stored)
        # The state is the same yes or no a list card's counts are: no words.
        assert "Book the hall" not in json.dumps(self.lines(cid, "ben"))

    def test_an_end_to_end_list_never_gives_its_words_to_a_plain_chat(self):
        sealed = sealed_field()
        lid, (hall,) = self.trip(lines=(sealed,))
        self.db.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, ready, created_at, updated_at) VALUES (?, 'list', ?, 'e2e', 1, 1, 1, 1)",
            (f"list:{lid}", lid),
        )
        self.db.commit()
        cid = group(self.db, "ana", "ben")
        code, data = self.post(cid, hall, title="Book the hall")
        assert code == 200, data
        # Neither the request's words nor the sealed text: the server never had the words.
        assert data["message"]["metadata"]["card"] == {"kind": "line", "id": hall, "title": "", "snapshot": {"done": False}}
        # People who may open the list get what their device opens the words from; the others don't.
        assert self.lines(cid, "ana") == [{"id": hall, "done": False, "task": True, "canChange": True, "canOpen": True, "listId": lid, "text": sealed}]
        assert self.lines(cid, "ben") == [{"id": hall, "done": False, "task": True, "canChange": False, "canOpen": False}]

    def test_a_removed_line_shows_as_gone(self):
        lid, (hall,) = self.trip()
        cid = group(self.db, "ana", "ben")
        assert self.post(cid, hall)[0] == 200
        collab = collab_conn()
        try:
            assert lists_db.delete_item(collab, lid, hall, "ana")
            collab.commit()
        finally:
            collab.close()
        assert self.lines(cid, "ben") == [{"id": hall, "gone": True}]

    def test_the_preview_names_a_task(self):
        from aird.plugins.chat.service import message_preview

        msg = {"msg_type": "card", "metadata": {"card": {"kind": "line", "id": "x", "title": "Book the hall"}}}
        assert message_preview(msg) == "Task: Book the hall"
        assert message_preview({"msg_type": "card", "metadata": {"card": {"kind": "line", "id": "x", "title": ""}}}) == "Task"


    def test_a_change_tells_the_chats_people_who_cannot_open_the_list(self):
        from aird.plugins.collab import live

        lid, (hall,) = self.trip()
        cid = group(self.db, "ana", "ben", "cleo")
        assert self.post(cid, hall)[0] == 200
        ana, ben, cleo = (uid(self.db, name) for name in ("ana", "ben", "cleo"))
        hub = _Hub({ana: "ana", ben: "ben"})
        collab = collab_conn()
        try:
            with mock.patch("aird.plugins.chat.service.get_chat_hub", lambda: hub):
                live._fanout(collab, "list", lid)
            # Without the Planner: as before.
            self.world.flags_on.discard("planner")
            quiet = _Hub({ana: "ana", ben: "ben"})
            with mock.patch("aird.plugins.chat.service.get_chat_hub", lambda: quiet):
                live._fanout(collab, "list", lid)
        finally:
            collab.close()
        # ana (who may open it) hears about the list as before; ben only that the chat's cards changed; cleo is offline.
        assert ([ana], {"type": "collab_update", "kind": "list", "id": lid, "conversation_ids": []}) in hub.sent
        assert ([ben], {"type": "chat_refs_changed", "conversation_id": cid}) in hub.sent
        assert all(lid not in json.dumps(frame) for ids, frame in hub.sent if ben in ids)
        assert all(cleo not in ids for ids, _frame in hub.sent)
        assert all(frame["type"] != "chat_refs_changed" for _ids, frame in quiet.sent)

    def test_a_deleted_line_still_tells_the_chats_people_who_cannot_open_the_list(self):
        from aird.plugins.collab import live

        lid, (hall,) = self.trip()
        cid = group(self.db, "ana", "ben")
        assert self.post(cid, hall)[0] == 200
        ana, ben = (uid(self.db, name) for name in ("ana", "ben"))
        hub = _Hub({ana: "ana", ben: "ben"})
        collab = collab_conn()
        try:
            assert lists_db.delete_item(collab, lid, hall, "ana")
            collab.commit()
            with mock.patch("aird.plugins.chat.service.get_chat_hub", lambda: hub):
                live._fanout(collab, "list", lid)
        finally:
            collab.close()
        # The line is gone, but the chat showing it is still found (by the list the card was posted from).
        assert ([ben], {"type": "chat_refs_changed", "conversation_id": cid}) in hub.sent
        assert self.lines(cid, "ben") == [{"id": hall, "gone": True}]

    def test_a_card_table_from_before_gains_its_list_column(self):
        import sqlite3

        from aird.plugins.collab.schema import ensure_planner_columns

        old = sqlite3.connect(":memory:")
        old.execute("CREATE TABLE collab_line_cards (conversation_id TEXT NOT NULL, item_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, item_id))")
        old.execute("CREATE TABLE list_items (id TEXT PRIMARY KEY, list_id TEXT)")
        ensure_planner_columns(old)
        assert "list_id" in {row[1] for row in old.execute("PRAGMA table_info(collab_line_cards)")}
        assert old.execute("SELECT name FROM sqlite_master WHERE name = 'idx_collab_line_cards_list'").fetchone() is not None
