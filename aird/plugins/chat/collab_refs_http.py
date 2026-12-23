"""Pin polls, lists and meetings, and emails, events and files, onto a conversation without posting a bubble.

``GET`` answers ``{refs, pins}`` (and ``lines``, with the Planner): ``refs`` are the lists, polls and meetings
(as before; old apps read only these), each list and poll with its live
``counts`` (``{done, total}``, ``{total_votes, options}``: numbers only, so
also for end-to-end items), which chat cards show over the counts stored when
they were posted; ``pins`` the emails, events and files (by reference name,
as the viewer sees each). ``POST {kind, id|slug}`` links
a list, poll or meeting; ``POST {kind: mail|event|file, name}`` pins a
personal item (its owner shares it with the chat first, through
``POST /api/refs/shares``). ``DELETE {refs: [{kind, id}]}`` takes either off
(a personal pin's id is its name). ``lines``, while the Planner applies to the
reader, is the state now of the list line cards posted here
(:func:`aird.plugins.collab.line_cards.states`): those cards link nothing.
"""

from __future__ import annotations

import tornado.web

from aird.handlers.base_handler import BaseHandler, XSRFTokenMixin, require_db
from aird.plugins.chat import db as chat_db
from aird.plugins.chat.handlers import _require_chat, _username
from aird.plugins.collab import chat_access
from aird.plugins.collab.live import notify_changed
from aird.plugins.collab.refs import (
    PERSONAL,
    direct_shared,
    link_ref,
    list_pins,
    list_refs,
    pin_personal,
    suggest,
    unlink_refs,
    unpin_personal,
)
from aird.plugins.collab.schema import collab_conn

_KINDS = {"poll": "polls", "list": "lists", "meet": "meet"}


def _kind_enabled(kind: str) -> bool:
    if kind == "poll":
        from aird.plugins.polls import is_polls_enabled
        return is_polls_enabled()
    if kind == "list":
        from aird.plugins.lists import is_lists_enabled
        return is_lists_enabled()
    if kind == "meet":
        from aird.plugins.meet import is_meet_enabled
        return is_meet_enabled()
    return False


def _share_card(handler: BaseHandler, conn, *, kind: str, name: str, conversation_id: str, ref: dict) -> None:
    """Post the new list or poll into the chat so the other people see it at once."""
    from aird.plugins.collab.chat_cards import share_card_to_conversation
    from aird.plugins.chat.handlers import _uid

    artifact_id = str(ref.get("id") or "")
    if kind == "list":
        from aird.plugins.collab import lists_db

        title = str(ref.get("title") or "List")
        snapshot = lists_db.list_snapshot(conn, artifact_id, name)
    else:
        from aird.plugins.collab import polls_db

        title = str(ref.get("title") or "Poll")
        snapshot = polls_db.poll_snapshot(conn, artifact_id, name)
    share_card_to_conversation(
        handler.db_conn,
        username=name,
        user_id=_uid(handler),
        conversation_id=conversation_id,
        kind=kind,
        artifact_id=artifact_id,
        title=title,
        snapshot=snapshot,
        collab=conn,
    )


def _describe(conn, ref: dict, conversation_id: str, name: str, *, linked: bool = True) -> None:
    """Who this chat gives access to (lists and polls): access, follow, group, canChange."""
    kind = str(ref.get("kind") or "")
    if kind not in chat_access.KINDS or not ref.get("id"):
        return
    try:
        ref.update(chat_access.describe(conn, kind, str(ref["id"]), conversation_id, name, linked=linked))
    except Exception:
        import logging

        logging.getLogger(__name__).debug("could not describe access for %s %s", kind, ref.get("id"), exc_info=True)


def _counts(conn, ref: dict, name: str) -> None:
    """A list's or poll's live counts on its ref (numbers only: a card's ``snapshot`` is the moment it was posted)."""
    kind = str(ref.get("kind") or "")
    artifact_id = str(ref.get("id") or "")
    if kind not in ("list", "poll") or not artifact_id:
        return
    from aird.plugins.collab.chat_cards import counts_only

    try:
        if kind == "list":
            from aird.plugins.collab import lists_db

            snapshot = lists_db.list_snapshot(conn, artifact_id, name)
        else:
            from aird.plugins.collab import polls_db

            snapshot = polls_db.poll_snapshot(conn, artifact_id, name)
    except Exception:
        import logging

        logging.getLogger(__name__).debug("could not count %s %s", kind, artifact_id, exc_info=True)
        return
    if snapshot:
        ref["counts"] = counts_only(snapshot)


def _line_states(handler: BaseHandler, conn, conversation_id: str, name: str) -> list[dict] | None:
    """The chat's list line cards now (the Planner; aird.plugins.collab.line_cards), or None when the Planner isn't on for *name*."""
    from aird.next import planner
    from aird.plugins.lists import is_lists_enabled

    if not is_lists_enabled() or not planner.allows(handler.db_conn, name):
        return None
    from aird.plugins.collab import line_cards

    try:
        return line_cards.states(conn, conversation_id, name)
    except Exception:
        import logging

        logging.getLogger(__name__).debug("could not read line cards of %s", conversation_id, exc_info=True)
        return []


class ChatConversationRefsHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self, conversation_id: str):
        if not _require_chat(self):
            return
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            refs = list_refs(conn, conversation_id, name)
            linked = {(r["kind"], r["id"]) for r in refs}
            peers = [m.get("username") for m in chat_db.members_of(name, conversation_id) if m.get("username") != name]
            if len(peers) == 1 and peers[0]:
                have = {(r["kind"], r["id"]) for r in refs}
                refs += [r for r in direct_shared(conn, name, str(peers[0])) if (r["kind"], r["id"]) not in have]
            for ref in refs:
                _describe(conn, ref, conversation_id, name, linked=(ref.get("kind"), ref.get("id")) in linked)
                _counts(conn, ref, name)
            reply = {"refs": refs, "pins": list_pins(conn, conversation_id, name)}
            lines = _line_states(self, conn, conversation_id, name)
            if lines is not None:
                reply["lines"] = lines
            self.write(reply)
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def post(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        body = self.parse_json_body()
        kind = str(body.get("kind") or "").strip().lower()
        if kind in PERSONAL:
            self._pin(conversation_id, name, kind, str(body.get("name") or body.get("id") or ""))
            return
        if kind not in _KINDS or not _kind_enabled(kind):
            self.set_status(400)
            self.write({"error": "Unknown kind"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            conv = chat_access.conversation_of(name, conversation_id)
            if conv is not None:
                # Accepted members only: someone still deciding on a group invite gets nothing yet.
                members = list(conv["members"])
                group = conv["kind"] == "group"
            else:
                members = [m.get("username") for m in chat_db.members_of(name, conversation_id)]
                group = False
            ref = link_ref(
                conn,
                conversation_id=conversation_id,
                kind=kind,
                username=name,
                artifact_id=str(body.get("id") or ""),
                slug=str(body.get("slug") or ""),
                member_names=[m for m in members if m],
                group=group,
                follow=bool(body.get("follow")) and group,
            )
            if not ref:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            fresh = bool(ref.pop("_new", False))
            if fresh and kind in ("list", "poll"):
                _share_card(self, conn, kind=kind, name=name, conversation_id=conversation_id, ref=ref)
            notify_changed(conn, kind, str(ref.get("id") or ""))
            _describe(conn, ref, conversation_id, name)
            _counts(conn, ref, name)
            self.write({"ref": ref})
        finally:
            conn.close()

    def _pin(self, conversation_id: str, name: str, kind: str, ref_name: str) -> None:
        """Pin an email, event or file the writer can open (their own is shared with the chat first)."""
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            pin = pin_personal(
                conn,
                conversation_id=conversation_id,
                kind=kind,
                name=ref_name,
                username=name,
                chat_title=_chat_title(name, conversation_id),
            )
            if pin is None:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            fresh = bool(pin.pop("_new", False))
            if fresh:
                _shelf_changed(name, conversation_id)
            self.write({"pin": pin})
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def delete(self, conversation_id: str):
        if not _require_chat(self):
            return
        self.check_xsrf_cookie()
        name = _username(self)
        if not chat_db.user_in_conversation(name, conversation_id):
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        body = self.parse_json_body()
        raw = body.get("refs")
        if not isinstance(raw, list) or not raw:
            self.set_status(400)
            self.write({"error": "refs required"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            refs = []
            pins: list[tuple[str, str]] = []
            for row in raw:
                if not isinstance(row, dict):
                    continue
                kind = str(row.get("kind") or "").strip().lower()
                artifact_id = str(row.get("id") or row.get("name") or "").strip()
                if kind in PERSONAL and artifact_id:
                    pins.append((kind, artifact_id))
                elif kind in _KINDS and artifact_id and _kind_enabled(kind):
                    refs.append({"kind": kind, "id": artifact_id})
            if not refs and not pins:
                self.set_status(400)
                self.write({"error": "Unknown kind"})
                return
            removed = unlink_refs(conn, conversation_id, refs) if refs else 0
            for row in refs:
                notify_changed(conn, row["kind"], row["id"])
            if pins:
                unpinned = unpin_personal(conn, conversation_id, pins, name, _chat_title(name, conversation_id))
                if unpinned:
                    _shelf_changed(name, conversation_id)
                removed += unpinned
            self.write({"removed": removed})
        finally:
            conn.close()


def _chat_title(name: str, conversation_id: str) -> str:
    try:
        conv = chat_access.conversation_of(name, conversation_id)
    except Exception:
        conv = None
    return str(conv["title"]) if conv else ""


def _shelf_changed(name: str, conversation_id: str) -> None:
    """Tell the chat's open tabs to load the shelf again (the same frame a list or poll change sends)."""
    try:
        from aird.plugins.chat.service import get_chat_hub

        get_chat_hub().broadcast_user_ids(
            chat_db.member_user_ids(name, conversation_id),
            {"type": "chat_refs_changed", "conversation_id": conversation_id},
        )
    except Exception:
        import logging

        logging.getLogger(__name__).debug("shelf change frame failed", exc_info=True)


class ChatCollabSuggestHandler(BaseHandler):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require_chat(self):
            return
        name = _username(self)
        kind = str(self.get_argument("kind", "")).strip().lower()
        if kind not in _KINDS or not _kind_enabled(kind):
            self.write({"items": []})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            self.write({"items": suggest(conn, name, kind, self.get_argument("q", ""))})
        finally:
            conn.close()
