from __future__ import annotations

import tornado.web

from aird.handlers.base_handler import BaseHandler, XSRFTokenMixin, require_db
from aird.plugins.access import PLUGIN_LISTS, user_may_use_plugin
from aird.plugins.chat import db as chat_db, is_chat_enabled
from aird.plugins.collab import lists_db
from aird.plugins.collab.chat_cards import share_card_to_conversation
from aird.plugins.collab.http import parse_json, require_username
from aird.plugins.collab.live import notify_changed, notify_event
from aird.plugins.collab.schema import collab_conn
from aird.plugins.collab.reminders import is_reminders_enabled
from aird.plugins.lists import is_lists_enabled


def _canonical_users(conn, raw, *, skip: str = "") -> list[str]:
    """Keep real, active accounts. Usernames match ignoring case."""
    if not isinstance(raw, list):
        raise ValueError("Participants must be a list")
    found: list[str] = []
    seen: set[str] = set()
    skipped = (skip or "").strip().lower()
    for item in raw:
        name = str(item or "").strip()
        if not name or name.lower() == skipped or name.lower() in seen:
            continue
        row = conn.execute(
            "SELECT username, active FROM users WHERE username = ? COLLATE NOCASE",
            (name,),
        ).fetchone()
        if not row or not row[1]:
            raise ValueError(f"No user named {name}")
        seen.add(str(row[0]).lower())
        found.append(str(row[0]))
    return found


def _canonical_participants(conn, organizer: str, raw) -> list[str]:
    return _canonical_users(conn, raw, skip=organizer)


def _announce_to_new_people(handler: BaseHandler, conn, list_id: str, name: str, before: set[str]) -> None:
    """Post the list as a card in the direct chat with each person just added to it.

    Only people the author already has a direct chat with, and only people who were not on the list
    before, so adding someone never opens a conversation and editing a list never repeats a card.
    """
    if not is_chat_enabled():
        return
    try:
        added = sorted(lists_db._participants(conn, list_id) - before - {name})
        if not added:
            return
        detail = lists_db.list_detail(conn, list_id, name)
        if not detail:
            return
        snap = lists_db.list_snapshot(conn, list_id, name)
        uid = chat_db.resolve_user_id(handler.db_conn, name)
        for person in added:
            cid = chat_db.find_dm_conversation(name, person)
            if not cid:
                continue
            share_card_to_conversation(
                handler.db_conn,
                username=name,
                user_id=uid,
                conversation_id=cid,
                kind="list",
                artifact_id=list_id,
                title=detail["title"],
                snapshot=snap,
                collab=conn,
            )
    except Exception:
        import logging

        logging.getLogger(__name__).exception("Could not post list %s to its new people", list_id)


def _person_rows(handler: BaseHandler, names: list[str]) -> list[dict]:
    labels: dict[str, str] = {}
    if handler.db_conn is not None and names:
        from aird.db.users import display_names_for_usernames

        labels = display_names_for_usernames(handler.db_conn, names)
    return [
        {"username": name, "display_name": labels.get(name) or name}
        for name in names
    ]


def _decorate_cards(handler: BaseHandler, data: dict) -> dict:
    data["people"] = _person_rows(handler, data.get("people") or [])
    labels = {row["username"].lower(): row for row in data["people"]}
    extra: list[str] = []
    for card in data.get("cards") or []:
        for person in card.get("people") or []:
            key = str(person if isinstance(person, str) else person.get("username") or "")
            if key and key.lower() not in labels and key not in extra:
                extra.append(key)
    if extra:
        for row in _person_rows(handler, extra):
            labels[row["username"].lower()] = row
    for card in data.get("cards") or []:
        named = []
        for person in card.get("people") or []:
            key = str(person if isinstance(person, str) else person.get("username") or "")
            named.append(labels.get(key.lower()) or {"username": key, "display_name": key})
        card["people"] = named
    return data


def _group_payload(handler: BaseHandler, conn, group_id: str, name: str) -> dict | None:
    data = lists_db.group_calendar(conn, group_id, name)
    if not data:
        return None
    from aird.db import user_tags as user_tags_db
    from aird.db.user_tag_collab import tag_ids_for_resource, tags_for_resource_display

    owner = str(data.get("owner") or "")
    data["tags"] = tags_for_resource_display(
        handler.db_conn, owner, user_tags_db.KIND_LIST_GROUP, group_id, name
    )
    data["tag_ids"] = tag_ids_for_resource(
        handler.db_conn, owner, user_tags_db.KIND_LIST_GROUP, group_id
    )
    data["participants"] = _person_rows(handler, data.get("participants") or [])
    return _decorate_cards(handler, data)


def _attach_shared(handler: BaseHandler, conn, detail: dict | None) -> dict | None:
    if not detail or not detail.get("id"):
        return detail
    names = lists_db.shared_with_usernames(conn, str(detail["id"]))
    detail["shared_with"] = _person_rows(handler, names)
    return detail


def _require(handler: BaseHandler) -> bool:
    if not is_lists_enabled():
        handler.set_status(404)
        handler.write({"error": "Lists disabled"})
        return False
    name = require_username(handler)
    if not user_may_use_plugin(PLUGIN_LISTS, name, handler.db_conn):
        handler.set_status(403)
        handler.write({"error": "Forbidden"})
        return False
    return True


class ListPreviewHandler(BaseHandler):
    """The list preview page: the new app's guest page, for anyone (aird/next/lists/preview.py).

    It reads the list through /api/next/lists/<id>/preview, which checks access.
    """

    @require_db
    def get(self, list_id: str):
        if not is_lists_enabled():
            self.set_status(404)
            self.write("Not found")
            return
        from aird.next.lists.preview import render_page

        render_page(self, list_id, self.get_argument("item", ""))


class ListListHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require(self):
            return
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            self.write(lists_db.list_index(conn, name, self.get_argument("q", "")))
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def post(self):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        title = str(body.get("title") or "").strip()
        if not title:
            self.set_status(400)
            self.write({"error": "Title required"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            lst = lists_db.create_list(
                conn,
                organizer=name,
                title=title,
                kind=str(body.get("kind") or "todo"),
                visibility=str(body.get("visibility") or "public"),
                items=body.get("items") or [],
                participants=body.get("participants"),
                slug=body.get("slug"),
                notes=str(body.get("notes") or ""),
            )
            if lst.get("id") and body.get("group_id"):
                lists_db.set_list_group(conn, str(lst["id"]), name, str(body.get("group_id")))
                lst = lists_db.list_detail(conn, str(lst["id"]), name) or lst
            from aird.db import user_tags as user_tags_db
            from aird.db.user_tag_collab import augment_detail_tag_ids, replace_artifact_tag_links

            main = self.db_conn
            if main is not None and lst.get("id") and "tag_ids" in body:
                replace_artifact_tag_links(
                    main,
                    owner_username=name,
                    kind=user_tags_db.KIND_LIST,
                    resource_key=str(lst["id"]),
                    tag_ids=body.get("tag_ids"),
                )
            lst = augment_detail_tag_ids(
                main, lst, viewer=name, kind=user_tags_db.KIND_LIST
            ) or lst
            if lst.get("id"):
                _announce_to_new_people(self, conn, str(lst["id"]), name, set())
            _attach_shared(self, conn, lst)
            self.write(lst)
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
        finally:
            conn.close()


class ListDetailHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self, list_id: str):
        if not _require(self):
            return
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            detail = lists_db.list_detail(conn, list_id, name)
            if not detail:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            from aird.db import user_tags as user_tags_db
            from aird.db.user_tag_collab import augment_detail_tag_ids

            detail = augment_detail_tag_ids(
                self.db_conn, detail, viewer=name, kind=user_tags_db.KIND_LIST
            )
            from aird.db.user_tag_collab import tags_for_resource_display

            detail["tags"] = tags_for_resource_display(
                self.db_conn,
                str(detail.get("organizer") or ""),
                user_tags_db.KIND_LIST,
                list_id,
                name,
            )
            _attach_shared(self, conn, detail)
            self.write(detail)
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def patch(self, list_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        participants = None
        if "participants" in body:
            try:
                participants = _canonical_participants(self.db_conn, name, body.get("participants"))
            except ValueError as err:
                self.set_status(400)
                self.write({"error": str(err)})
                return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            before = lists_db._participants(conn, list_id)
            detail = lists_db.update_list(
                conn,
                list_id,
                name,
                title=body.get("title") if "title" in body else None,
                kind=body.get("kind") if "kind" in body else None,
                visibility=body.get("visibility") if "visibility" in body else None,
                participants=participants,
                slug=body.get("slug") if "slug" in body else None,
                notes=body.get("notes") if "notes" in body else None,
                allow_forward=bool(body.get("allow_forward")) if "allow_forward" in body else None,
                read_only=bool(body.get("read_only")) if "read_only" in body else None,
            )
            if not detail:
                self.set_status(400)
                self.write({"error": "Could not update list"})
                return
            from aird.db import user_tags as user_tags_db
            from aird.db.user_tag_collab import augment_detail_tag_ids, replace_artifact_tag_links

            main = self.db_conn
            if main is not None and "tag_ids" in body:
                replace_artifact_tag_links(
                    main,
                    owner_username=name,
                    kind=user_tags_db.KIND_LIST,
                    resource_key=list_id,
                    tag_ids=body.get("tag_ids"),
                )
            detail = augment_detail_tag_ids(
                main, detail, viewer=name, kind=user_tags_db.KIND_LIST
            )
            if participants is not None:
                _announce_to_new_people(self, conn, list_id, name, before)
            _attach_shared(self, conn, detail)
            notify_changed(conn, "list", list_id)
            notify_event(conn, kind="list", artifact_id=list_id, actor=name, preview="Updated the list")
            self.write(detail)
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def delete(self, list_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            notify_changed(conn, "list", list_id)
            if lists_db.delete_list(conn, list_id, name):
                self.write({"ok": True, "deleted": True})
                return
            if lists_db.leave_shared_list(conn, list_id, name):
                self.write({"ok": True, "left": True})
                return
            self.set_status(403)
            self.write({"error": "Forbidden"})
        finally:
            conn.close()


class ListItemsHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, list_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        labels = body.get("labels") or []
        if isinstance(labels, str):
            labels = [p.strip() for p in labels.split(",") if p.strip()]
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            detail = lists_db.add_item(
                conn,
                list_id,
                name,
                str(body.get("text") or body.get("content") or ""),
                labels,
                notes=str(body.get("notes") or ""),
                due_at=body.get("due_at"),
                remind_at=body.get("remind_at") if is_reminders_enabled() else None,
                kind=body.get("type") if "type" in body else (body.get("kind") if "kind" in body else None),
            )
            if not detail:
                self.set_status(400)
                self.write({"error": "Could not add item"})
                return
            notify_changed(conn, "list", list_id)
            notify_event(conn, kind="list", artifact_id=list_id, actor=name, preview="Added an item")
            self.write(detail)
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
        finally:
            conn.close()


class ListItemHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def patch(self, list_id: str, item_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        done = body.get("done") if "done" in body else (body.get("isChecked") if "isChecked" in body else None)
        text = body.get("text") if "text" in body else (body.get("content") if "content" in body else None)
        labels = body.get("labels") if "labels" in body else (body.get("tags") if "tags" in body else None)
        if isinstance(labels, str):
            labels = [p.strip() for p in labels.split(",") if p.strip()]
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            detail = lists_db.patch_item(
                conn,
                list_id,
                item_id,
                name,
                done=done,
                text=text,
                labels=labels,
                notes=body.get("notes") if "notes" in body else None,
                due_at=body.get("due_at") if "due_at" in body else None,
                remind_at=(
                    body.get("remind_at")
                    if is_reminders_enabled() and "remind_at" in body
                    else None
                ),
                due_set="due_at" in body,
                remind_set=is_reminders_enabled() and "remind_at" in body,
                sort_order=body.get("sort_order") if "sort_order" in body else None,
                kind=body.get("type") if "type" in body else (body.get("kind") if "kind" in body else None),
            )
            if not detail:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            notify_changed(conn, "list", list_id)
            if "done" in body and "text" not in body and "labels" not in body:
                preview = "Checked an item" if body.get("done") else "Unchecked an item"
            else:
                preview = "Updated an item"
            notify_event(conn, kind="list", artifact_id=list_id, actor=name, preview=preview)
            self.write(detail)
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def delete(self, list_id: str, item_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            detail = lists_db.delete_item(conn, list_id, item_id, name)
            if not detail:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            notify_changed(conn, "list", list_id)
            notify_event(conn, kind="list", artifact_id=list_id, actor=name, preview="Removed an item")
            self.write(detail)
        finally:
            conn.close()


class ListItemMembersHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def patch(self, list_id: str, item_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        try:
            members = _canonical_participants(self.db_conn, name, body.get("participants"))
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            detail = lists_db.set_item_members(conn, list_id, item_id, name, members)
            if not detail:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            _attach_shared(self, conn, detail)
            notify_changed(conn, "list", list_id)
            self.write(detail)
        finally:
            conn.close()


class ListCalendarHandler(BaseHandler):
    @tornado.web.authenticated
    @require_db
    def get(self, list_id: str):
        if not _require(self):
            return
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            data = lists_db.list_calendar(conn, list_id, name)
            if not data:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            self.write(_decorate_cards(self, data))
        finally:
            conn.close()


class ListEventsHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, list_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            event = lists_db.schedule_event(
                conn,
                list_id,
                name,
                title=str(body.get("title") or ""),
                starts_at=str(body.get("starts_at") or ""),
                ends_at=str(body.get("ends_at") or ""),
                item_id=str(body.get("item_id") or "") or None,
                meet=bool(body.get("meet")),
                repeat=body.get("repeat") if isinstance(body.get("repeat"), dict) else None,
            )
            if not event:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            event["invite"] = lists_db.send_event_invites(conn, list_id, str(event.get("id") or ""), name) or {}
            meet_id = str(event.get("meet_id") or "")
            if meet_id and not str(event.get("group_id") or ""):
                from aird.plugins.meet.handlers import attach_meet_chat

                event["conversation_id"] = attach_meet_chat(self.db_conn, conn, meet_id, name)
            notify_changed(conn, "list", list_id)
            self.write(event)
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
        finally:
            conn.close()


class ListEventInviteHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, list_id: str, event_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            result = lists_db.send_event_invites(conn, list_id, event_id, name)
            if result is None:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            self.write(result)
        finally:
            conn.close()


class ListEventHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def delete(self, list_id: str, event_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            if not lists_db.cancel_event(conn, list_id, event_id, name):
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            notify_changed(conn, "list", list_id)
            self.write({"ok": True})
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def patch(self, list_id: str, event_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        try:
            participants = _canonical_users(self.db_conn, body.get("participants"))
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            event = lists_db.set_event_attendees(conn, list_id, event_id, name, participants)
            if not event:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            notify_changed(conn, "list", list_id)
            self.write(event)
        finally:
            conn.close()


class ListSyncHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, list_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            from aird.plugins.collab import list_sync

            row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (list_id,)).fetchone()
            if not row or not lists_db._user_may_view(conn, row, name):
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            can_edit = lists_db._user_may_edit_items(conn, row, name)
            ops = body.get("ops") or [] if can_edit else []
            if not isinstance(ops, list):
                ops = []
            result = list_sync.sync_list(
                conn,
                list_id,
                actor_id=str(body.get("actor_id") or body.get("actorId") or name),
                since_hlc=str(body.get("since_hlc") or body.get("sinceHlc") or ""),
                ops=ops,
            )
            detail = lists_db.list_detail(conn, list_id, name)
            if ops:
                notify_changed(conn, "list", list_id)
            self.write({**result, "list": detail})
        finally:
            conn.close()


class ListShareHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, list_id: str):
        if not _require(self):
            return
        if not is_chat_enabled():
            self.set_status(503)
            self.write({"error": "Chat disabled"})
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        uid = chat_db.resolve_user_id(self.db_conn, name)
        body = parse_json(self)
        cid = str(body.get("conversation_id") or "").strip()
        if not cid or not chat_db.user_in_conversation(name, cid):
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            detail = lists_db.list_detail(conn, list_id, name)
            if not detail or not lists_db.user_may_share(conn, list_id, name):
                self.set_status(403)
                self.write({"error": "Only the author can share this list"})
                return
            snap = lists_db.list_snapshot(conn, list_id, name)
            msg = share_card_to_conversation(
                self.db_conn,
                username=name,
                user_id=uid,
                conversation_id=cid,
                kind="list",
                artifact_id=list_id,
                title=detail["title"],
                snapshot=snap,
                collab=conn,
            )
            self.write({"message": msg})
        finally:
            conn.close()


class ListGroupListHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            group = lists_db.create_group(conn, name, str(body.get("name") or ""))
            if not group:
                self.set_status(400)
                self.write({"error": "Name required"})
                return
            self.write(group)
        finally:
            conn.close()


class ListGroupHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self, group_id: str):
        if not _require(self):
            return
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            data = _group_payload(self, conn, group_id, name)
            if not data:
                self.set_status(404)
                self.write({"error": "Not found"})
                return
            self.write(data)
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def patch(self, group_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            if "name" in body or "sort_order" in body:
                group = lists_db.update_group(
                    conn,
                    name,
                    group_id,
                    name=body.get("name") if "name" in body else None,
                    sort_order=body.get("sort_order") if "sort_order" in body else None,
                )
                if not group:
                    self.set_status(404)
                    self.write({"error": "Not found"})
                    return
            if "participants" in body:
                try:
                    guests = _canonical_users(self.db_conn, body.get("participants"), skip=name)
                except ValueError as err:
                    self.set_status(400)
                    self.write({"error": str(err)})
                    return
                if lists_db.set_group_participants(conn, group_id, name, guests) is None:
                    self.set_status(404)
                    self.write({"error": "Not found"})
                    return
            if "tag_ids" in body and self.db_conn is not None:
                from aird.db import user_tags as user_tags_db
                from aird.db.user_tag_collab import replace_artifact_tag_links

                replace_artifact_tag_links(
                    self.db_conn,
                    owner_username=name,
                    kind=user_tags_db.KIND_LIST_GROUP,
                    resource_key=group_id,
                    tag_ids=body.get("tag_ids"),
                )
            data = _group_payload(self, conn, group_id, name)
            if not data:
                self.set_status(404)
                self.write({"error": "Not found"})
                return
            self.write(data)
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def delete(self, group_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            if not lists_db.delete_group(conn, name, group_id):
                self.set_status(404)
                self.write({"error": "Not found"})
                return
            self.write({"ok": True})
        finally:
            conn.close()


class ListGroupEventsHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, group_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            event = lists_db.schedule_group_event(
                conn,
                group_id,
                name,
                title=str(body.get("title") or ""),
                starts_at=str(body.get("starts_at") or ""),
                ends_at=str(body.get("ends_at") or ""),
                meet=bool(body.get("meet")),
                repeat=body.get("repeat") if isinstance(body.get("repeat"), dict) else None,
            )
            if not event:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            event["invite"] = lists_db.send_event_invites(conn, "", str(event.get("id") or ""), name) or {}
            self.write(event)
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
        finally:
            conn.close()


class ListGroupEventHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def delete(self, group_id: str, event_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            if not lists_db.cancel_event(conn, "", event_id, name):
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            self.write({"ok": True})
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def patch(self, group_id: str, event_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        try:
            participants = _canonical_users(self.db_conn, body.get("participants"))
        except ValueError as err:
            self.set_status(400)
            self.write({"error": str(err)})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            event = lists_db.set_event_attendees(conn, "", event_id, name, participants)
            if not event:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            self.write(event)
        finally:
            conn.close()


class ListGroupEventInviteHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, group_id: str, event_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            result = lists_db.send_event_invites(conn, "", event_id, name)
            if result is None:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            self.write(result)
        finally:
            conn.close()


class ListPlaceHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, list_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            if not lists_db.set_list_group(conn, list_id, name, str(body.get("group_id") or "")):
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            self.write({"ok": True, "group_id": str(body.get("group_id") or "")})
        finally:
            conn.close()


class ListOrderHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, list_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        ids = body.get("ids") or []
        if not isinstance(ids, list):
            self.set_status(400)
            self.write({"error": "ids required"})
            return
        conn = collab_conn()
        if conn is None:
            self.set_status(503)
            self.write({"error": "Database unavailable"})
            return
        try:
            detail = lists_db.reorder_items(conn, list_id, name, [str(item) for item in ids])
            if not detail:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            notify_changed(conn, "list", list_id)
            self.write(detail)
        finally:
            conn.close()
