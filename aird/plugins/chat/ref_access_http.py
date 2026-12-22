"""Who a chat gives access to a shared list or poll: the "Include people who join later" switch.

GET   /api/chat/conversations/<cid>/refs/<kind>/<id>/access
PATCH /api/chat/conversations/<cid>/refs/<kind>/<id>/access   {follow?: bool, chatOnly?: true}

See docs/chat-list-access-api.md.
"""

from __future__ import annotations

import re

import tornado.web

from aird.handlers.base_handler import BaseHandler, XSRFTokenMixin, require_db
from aird.plugins.chat import db as chat_db
from aird.plugins.chat.handlers import _require_chat, _username
from aird.plugins.collab import chat_access
from aird.plugins.collab.live import notify_changed
from aird.plugins.collab.schema import collab_conn

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _kind_on(kind: str) -> bool:
    if kind == "list":
        from aird.plugins.lists import is_lists_enabled

        return is_lists_enabled()
    if kind == "poll":
        from aird.plugins.polls import is_polls_enabled

        return is_polls_enabled()
    return False


class ChatRefAccessHandler(BaseHandler, XSRFTokenMixin):
    def _start(self, conversation_id: str, kind: str, item_id: str) -> str | None:
        if not _require_chat(self):
            return None
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return None
        if kind not in chat_access.KINDS or not _kind_on(kind) or not _ID_RE.match(item_id or ""):
            self.set_status(404)
            self.write({"error": "Not found"})
            return None
        return name

    @tornado.web.authenticated
    @require_db
    def get(self, conversation_id: str, kind: str, item_id: str):
        name = self._start(conversation_id, kind, item_id)
        if name is None:
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            linked = conn.execute(
                "SELECT 1 FROM collab_conv_refs WHERE conversation_id = ? AND kind = ? AND artifact_id = ?",
                (conversation_id, kind, item_id),
            ).fetchone()
            if not linked:
                self.set_status(404)
                self.write({"error": "Not shared in this chat"})
                return
            self.write(chat_access.access_view(conn, kind, item_id, conversation_id, name))
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def patch(self, conversation_id: str, kind: str, item_id: str):
        self.check_xsrf_cookie()
        name = self._start(conversation_id, kind, item_id)
        if name is None:
            return
        body = self.parse_json_body()
        if not isinstance(body, dict):
            body = {}
        follow = body.get("follow")
        chat_only = body.get("chatOnly")
        if (follow is not None and not isinstance(follow, bool)) or (chat_only is not None and chat_only is not True):
            self.set_status(400)
            self.write({"error": "follow must be true or false; chatOnly must be true"})
            return
        if follow is None and not chat_only:
            self.set_status(400)
            self.write({"error": "Nothing to change"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            try:
                chat_access.change(
                    conn,
                    kind=kind,
                    item_id=item_id,
                    conversation_id=conversation_id,
                    viewer=name,
                    follow=follow,
                    chat_only=bool(chat_only),
                )
            except chat_access.AccessError as err:
                conn.rollback()
                self.set_status(err.status)
                self.write({"error": str(err)})
                return
            notify_changed(conn, kind, item_id)
            self.write(chat_access.access_view(conn, kind, item_id, conversation_id, name))
        finally:
            conn.close()
