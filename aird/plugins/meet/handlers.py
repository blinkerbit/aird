"""Meet's HTTP API (docs/meetings-api.md)."""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone

import tornado.web

from aird.db.users import display_names_for_usernames
from aird.handlers.base_handler import BaseHandler, XSRFTokenMixin, require_db
from aird.plugins.access import PLUGIN_MEET, user_may_use_plugin
from aird.plugins.calls.config import livekit_api_key, livekit_api_secret, livekit_configured, livekit_client_url
from aird.plugins.calls.token import create_participant_token
from aird.plugins.chat import db as chat_db, is_chat_enabled
from aird.plugins.collab import meet_db
from aird.plugins.collab.chat_cards import share_card_to_conversation
from aird.plugins.collab.http import parse_json, require_username
from aird.plugins.collab.live import notify_changed, notify_event
from aird.plugins.collab.schema import collab_conn
from aird.plugins.meet import audit, is_meet_enabled
from aird.plugins.meet import e2ee as meet_e2ee

logger = logging.getLogger(__name__)


def attach_meet_chat(user_conn, collab, meet_id: str, actor: str) -> str:
    """Chat room for this meeting. Created once, then reused. Skipped when chat is off."""
    if user_conn is None or not meet_id or not is_chat_enabled():
        return ""
    detail = meet_db.meet_detail(collab, meet_id, actor) or meet_db.get_meet(collab, meet_id) or {}
    names = [detail.get("organizer") or actor, actor]
    names.extend(detail.get("participants") or [])
    try:
        return chat_db.ensure_meet_conversation(
            user_conn,
            meet_id=meet_id,
            title=meet_e2ee.chat_title(detail.get("title")) or "Meeting",
            usernames=names,
        )
    except Exception:
        return ""


def _require(handler: BaseHandler) -> bool:
    if not is_meet_enabled():
        handler.set_status(404)
        handler.write({"error": "Meet disabled"})
        return False
    name = require_username(handler)
    if not user_may_use_plugin(PLUGIN_MEET, name, handler.db_conn):
        handler.set_status(403)
        handler.write({"error": "Forbidden"})
        return False
    return True


def _open(handler: BaseHandler):
    conn = collab_conn()
    if conn is None:
        handler.set_status(503)
        handler.write({"error": "Database unavailable"})
    return conn


def _when(value) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        moment = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _join_url(slug: str) -> str:
    try:
        from aird.services.email_service import public_base_url

        base = public_base_url().rstrip("/")
    except Exception:
        base = ""
    return f"{base}/meet/{slug}"


def _names(raw) -> list[str]:
    return [str(item).strip() for item in raw if str(item).strip()] if isinstance(raw, list) else []


async def _blocking(fn, *args, **kwargs):
    from aird.plugins.meet.calendar_link import _blocking as run

    return await run(fn, *args, **kwargs)


def _apply_tags(handler: BaseHandler, meet: dict, name: str, body: dict) -> dict:
    from aird.db import user_tags as user_tags_db
    from aird.db.user_tag_collab import augment_detail_tag_ids, replace_artifact_tag_links

    main = handler.db_conn
    if main is not None and meet.get("id") and "tag_ids" in body:
        replace_artifact_tag_links(
            main,
            owner_username=name,
            kind=user_tags_db.KIND_MEET,
            resource_key=str(meet["id"]),
            tag_ids=body.get("tag_ids"),
        )
    return augment_detail_tag_ids(main, meet, viewer=name, kind=user_tags_db.KIND_MEET) or meet


class MeetSlugDetailHandler(BaseHandler):
    """GET /api/meet/by-slug/<slug>: what /api/meet/<id> answers, for /meet/<slug> links.

    A slug that is unknown answers 403 like a room the person may not see.
    Opening a link keeps the meeting in the person's list (and brings back a hidden one).
    """

    SUPPORTED_METHODS = ("GET",)

    @tornado.web.authenticated
    @require_db
    def get(self, slug: str):
        if not _require(self):
            return
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            room = meet_db.get_meet_by_slug(conn, slug)
            meet_id = str(room["id"]) if room else ""
            if _write_detail(self, conn, meet_id, name):
                meet_db.mark_seen(conn, meet_id, name, unhide=True)
        finally:
            conn.close()


class MeetListHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _require(self):
            return
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            agent = self.request.headers.get("User-Agent")
            self.write({"meets": [meet_e2ee.for_app(meet, agent) for meet in meet_db.list_meets_for_user(conn, name)]})
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    async def post(self):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        schedule = body.get("schedule") if isinstance(body.get("schedule"), dict) else None
        visibility = str(body.get("visibility") or ("private" if schedule else "public"))
        # End-to-end: the device sends no title; it seals it in the room's space and PATCHes it next.
        e2e = body.get("e2e") is True and meet_e2ee.on() and visibility == "private"
        title = "" if e2e else (str(body.get("title") or "").strip() or "Meeting")
        times = schedule or (body if body.get("for_calendar") else None)
        start = end = None
        if times is not None:
            start, end = _when(times.get("starts_at")), _when(times.get("ends_at"))
            if not start or not end or end <= start:
                self.set_status(400)
                self.write({"error": "Give a start and an end after it"})
                return
        conn = _open(self)
        if conn is None:
            return
        try:
            participants = _names(body.get("participants"))
            guests = _names((schedule or {}).get("guests"))
            participants += [g for g in guests if "@" not in g and g not in participants and g != name]
            meet = meet_db.create_meet(
                conn,
                organizer=name,
                title=title,
                visibility=visibility,
                participants=participants,
                slug=body.get("slug"),
                starts_at=start,
                ends_at=end,
                kind="scheduled" if times is not None else None,
                e2e=e2e,
            )
            if schedule and meet.get("id"):
                # The calendar copy (and the guests' email) never carries an end-to-end title.
                event_title = meet_e2ee.CALENDAR_TITLE if e2e else title
                meet = await self._make_event(conn, meet, name, event_title, start, end, schedule, guests)
                if meet is None:
                    return
                if not e2e:  # an end-to-end meeting's invites go out with its sealed title (PATCH)
                    _note_invites(meet, name, participants, start, str(schedule.get("time_zone") or ""))
            meet = _apply_tags(self, meet, name, body)
            audit.record(
                "meeting_schedule" if times is not None else "meeting_create",
                name,
                meet,
                ip=self.request.remote_ip,
                people=",".join(participants),
                outside_guests=sum("@" in guest for guest in guests) or None,
            )
            if meet.get("id"):
                meet["conversation_id"] = attach_meet_chat(self.db_conn, conn, str(meet["id"]), name)
                if e2e:
                    meet_e2ee.changed(conn, str(meet["id"]))  # tags were linked: the members may differ
                    meet["e2e_ready"] = meet_e2ee.ready(conn, str(meet["id"]))
            self.write(meet)
        finally:
            conn.close()

    async def _make_event(self, conn, meet, name, title, start, end, schedule, guests) -> dict | None:
        from aird.plugins.meet.calendar_link import CalendarLinkError, create_event

        try:
            uid = await _blocking(
                create_event,
                name,
                title=title,
                start=start,
                end=end,
                time_zone=str(schedule.get("time_zone") or ""),
                guests=guests,
                join_url=_join_url(str(meet.get("slug") or "")),
                notify=schedule.get("notify") is not False,
            )
        except CalendarLinkError as exc:
            logger.warning("Scheduling a meeting for %s: the calendar event failed (%s)", name, exc)
            meet_db.delete_meet(conn, str(meet["id"]), name)
            self.set_status(424)  # a 5xx can be swapped for a proxy's own page on the way out
            self.write({"error": "calendar_failed"})
            return None
        meet_db.set_window(conn, str(meet["id"]), starts_at=start, ends_at=end, calendar_uid=uid, seen=True)
        return meet_db.meet_detail(conn, str(meet["id"]), name) or meet


def _invite_when(start: str, zone: str) -> str:
    try:
        from datetime import datetime
        from zoneinfo import ZoneInfo

        moment = datetime.fromisoformat(str(start).replace("Z", "+00:00"))
        try:
            moment = moment.astimezone(ZoneInfo(zone)) if zone else moment
        except Exception:
            pass
        return moment.strftime("%a %d %b, %H:%M").replace(" 0", " ")
    except (TypeError, ValueError):
        return ""


def _note_invites(meet: dict, organizer: str, participants: list[str], start: str, zone: str) -> None:
    """Aird people in a scheduled meeting get it in Notifications (with a push)."""
    try:
        from aird.next.notifications import store as feed

        meet_id = str(meet.get("id") or "")
        slug = str(meet.get("slug") or "")
        when = _invite_when(start, zone)
        title = str(meet.get("title") or "Meeting")
        for person in dict.fromkeys(participants or []):
            if not person or person == organizer or "@" in person:
                continue
            feed.put_new(
                person,
                kind="meet.invite",
                group=f"meet:{meet_id}:invite",
                title=title,
                body=f"{organizer} invited you" + (f" · {when}" if when else ""),
                url=f"/meet/{slug}" if slug else "/meet",
                actors=[organizer],
                push=True,
            )
    except Exception:
        logger.debug("meeting invite notifications failed", exc_info=True)


def _write_detail(handler: BaseHandler, conn, meet_id: str, name: str) -> bool:
    """A room's details for *name*, or 403 when it is missing or not theirs to see."""
    detail = meet_db.meet_detail(conn, meet_id, name) if meet_id else None
    if not detail:
        handler.set_status(403)
        handler.write({"error": "Forbidden"})
        return False
    from aird.db import user_tags as user_tags_db
    from aird.db.user_tag_collab import augment_detail_tag_ids

    detail = augment_detail_tag_ids(handler.db_conn, detail, viewer=name, kind=user_tags_db.KIND_MEET)
    detail["conversation_id"] = attach_meet_chat(handler.db_conn, conn, meet_id, name)
    handler.write(meet_e2ee.for_app(detail, handler.request.headers.get("User-Agent")))
    return True


async def _end_call(meet_id: str, room: str, reason: str) -> None:
    """Close the call in *room* and tell the people in it why."""
    from aird.plugins.calls.limits import close_room, send_frames

    people = await _blocking(close_room, room, reason) if livekit_configured() else []
    conn = collab_conn()
    if conn is not None:
        try:
            meet_db.note_call_stopped(conn, meet_id)
            notify_changed(conn, "meet", meet_id)
        finally:
            conn.close()
    send_frames([(people, {"type": "call_closed", "room": room, "reason": reason})])


class MeetDetailHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def get(self, meet_id: str):
        if not _require(self):
            return
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            if _write_detail(self, conn, meet_id, name):
                meet_db.mark_seen(conn, meet_id, name)
        finally:
            conn.close()

    @tornado.web.authenticated
    @require_db
    def patch(self, meet_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            before = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
            title = body.get("title") if "title" in body else None
            if before is not None and before["organizer"] == name and not self._e2e_allows(conn, meet_id, before, body, title):
                return
            detail = meet_db.update_meet(
                conn,
                meet_id,
                name,
                title=title,
                visibility=body.get("visibility") if "visibility" in body else None,
                participants=body.get("participants") if "participants" in body else None,
                slug=body.get("slug") if "slug" in body else None,
            )
            if not detail:
                self.set_status(400)
                self.write({"error": "Could not update meeting"})
                return
            detail = _apply_tags(self, detail, name, body)
            if "tag_ids" in body:
                meet_e2ee.changed(conn, meet_id)
            notify_changed(conn, "meet", meet_id)
            self._after_title(before, detail, name, title, body)
            self.write(detail)
        finally:
            conn.close()

    def _e2e_allows(self, conn, meet_id: str, row, body: dict, title) -> bool:
        """End-to-end rules for an edit: a sealed title where the space is end-to-end, never public."""
        if not meet_e2ee.on():
            return True
        from aird.next import keys

        if title is not None:
            try:
                meet_e2ee.require_title(conn, meet_id, title)
            except keys.PlainRejected as refused:
                self.set_status(422)
                self.write({"error": "plain_rejected", "fields": list(refused.fields), "space": refused.space})
                return False
        sealed_now = meet_e2ee.sealed(row["title"]) or meet_e2ee.sealed(title) or meet_e2ee.is_e2e(conn, meet_id)
        if sealed_now and "visibility" in body and str(body.get("visibility") or "").strip().lower() != "private":
            self.set_status(409)
            self.write({"error": "e2e_public"})
            return False
        return True

    def _after_title(self, before, detail: dict, name: str, title, body: dict) -> None:
        """A title that arrived for an end-to-end draft sends its invites; a newly sealed one renames the event."""
        if before is None or title is None:
            return
        meet_id = str(before["id"])
        was_draft = bool(meet_db._cell(before, "e2e_draft"))
        if was_draft and meet_db.is_scheduled(before):
            people = [p for p in detail.get("participants") or [] if p != name]
            if meet_e2ee.sealed(title):
                meet_e2ee.note_invites(detail, name, people, push=meet_e2ee.push_for(meet_id, body.get("push")))
            else:
                _note_invites(detail, name, people, str(before["starts_at"] or ""), "")
        uid = str(meet_db._cell(before, "calendar_uid") or "")
        if uid and not was_draft and meet_e2ee.sealed(title) and not meet_e2ee.sealed(before["title"]):
            meet_e2ee.retitle_calendar_later(name, uid)

    @tornado.web.authenticated
    @require_db
    async def delete(self, meet_id: str):
        """End the call for everyone (organiser). The link keeps working by its rules."""
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
        finally:
            conn.close()
        if not row or row["organizer"] != name:
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        await _end_call(meet_id, str(row["livekit_room"]), "ended")
        audit.record("meeting_end_call", name, row, ip=self.request.remote_ip)
        self.write({"ok": True})


class MeetRemoveHandler(BaseHandler, XSRFTokenMixin):
    """DELETE /api/meet/<id>/remove?notify=1: delete the meeting (and an upcoming one's calendar event)."""

    @tornado.web.authenticated
    @require_db
    async def delete(self, meet_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()
            uid = str(meet_db._cell(row, "calendar_uid") or "") if row else ""
            past = row is not None and meet_db.meet_state(row) == "past"
        finally:
            conn.close()
        if not row or row["organizer"] != name:
            self.set_status(403)
            self.write({"error": "Forbidden"})
            return
        calendar = "none"
        if uid and not past:
            calendar = await self._delete_event(name, uid, self.get_query_argument("notify", "1") != "0")
        from aird.plugins.meet.calendar_link import delete_meeting_now

        await delete_meeting_now(meet_id, name, reason="deleted", ip=self.request.remote_ip, calendar=calendar)
        self.write({"ok": True, "calendar": calendar})

    async def _delete_event(self, name: str, uid: str, notify: bool) -> str:
        from aird.plugins.meet.calendar_link import CalendarLinkError, delete_event

        try:
            return await _blocking(delete_event, name, uid, notify=notify)
        except CalendarLinkError as exc:
            logger.warning("Deleting a meeting for %s: the calendar event was not deleted (%s)", name, exc)
            return "failed"


class MeetHideHandler(BaseHandler, XSRFTokenMixin):
    """POST /api/meet/<id>/hide: take it out of my list (opening its link brings it back)."""

    @tornado.web.authenticated
    @require_db
    def post(self, meet_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            if not meet_db.hide_meet(conn, meet_id, name):
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            self.write({"ok": True})
        finally:
            conn.close()


class MeetClearPastHandler(BaseHandler, XSRFTokenMixin):
    """POST /api/meet/clear-past: delete my past meetings, hide other people's."""

    @tornado.web.authenticated
    @require_db
    async def post(self):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            mine, others = meet_db.past_for_clearing(conn, name)
            for meet_id in others:
                meet_db.hide_meet(conn, meet_id, name)
        finally:
            conn.close()
        from aird.plugins.meet.calendar_link import delete_meeting_now

        deleted = 0
        for meet_id in mine:
            if await delete_meeting_now(meet_id, name, reason="deleted", ip=self.request.remote_ip, by="clearing past meetings"):
                deleted += 1
        if deleted or others:
            audit.record("meeting_clear_past", name, ip=self.request.remote_ip, deleted=deleted, hidden=len(others))
        self.write({"ok": True, "deleted": deleted, "hidden": len(others)})


class MeetSyncHandler(BaseHandler, XSRFTokenMixin):
    """POST /api/meet/sync {slug, uid?}: line a meeting up with its calendar event now (organiser)."""

    @tornado.web.authenticated
    @require_db
    async def post(self):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        body = parse_json(self)
        slug = str(body.get("slug") or "").strip()
        uid = str(body.get("uid") or "").strip()
        conn = _open(self)
        if conn is None:
            return
        try:
            row = conn.execute("SELECT * FROM meets WHERE slug = ?", (slug,)).fetchone() if slug else None
            if not row or row["organizer"] != name or meet_db._kind(row) == "booking":
                self.write({"ok": True, "meeting": None})
                return
            if uid:
                meet_db.link_calendar(conn, str(row["id"]), uid)
            meet = meet_db.get_meet(conn, str(row["id"])) or {}
            meet["calendar_uid"] = meet_db.calendar_state(conn, str(row["id"]))[0]
        finally:
            conn.close()
        from aird.plugins.meet.calendar_link import reconcile

        outcome = await reconcile(meet) if meet.get("calendar_uid") else "unknown"
        if outcome == "deleted":
            self.write({"ok": True, "meeting": None})
            return
        conn = _open(self)
        if conn is None:
            return
        try:
            self.write({"ok": True, "meeting": meet_db.meet_detail(conn, str(meet["id"]), name)})
        finally:
            conn.close()


class MeetTokenHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, meet_id: str):
        if not _require(self):
            return
        self.check_xsrf_cookie()
        if not livekit_configured():
            self.set_status(503)
            self.write({"error": "LiveKit not configured"})
            return
        name = require_username(self)
        conn = _open(self)
        if conn is None:
            return
        try:
            ok, reason = meet_db.meet_join_allowed(conn, meet_id, name)
            if not ok:
                self.set_status(403 if reason in ("Forbidden", "Not found", "Write access required to join") else 410)
                self.write({"error": reason})
                return
            # End-to-end meeting (flag on): only a client that encrypts the call goes on (docs/build-notes/e2ee-built-H.md).
            from aird.plugins.calls import e2ee as calls_e2ee

            try:
                e2ee = calls_e2ee.handler_call_e2ee(self, conn, calls_e2ee.meet_space(meet_id))
            except calls_e2ee.CallRefused as refused:
                calls_e2ee.write_refusal(self, refused)
                return
            started = meet_db.claim_session_start(conn, meet_id, name)
            meet_db.mark_seen(conn, meet_id, name, unhide=True)
            if started:
                notify_changed(conn, "meet", meet_id)
                titled = conn.execute("SELECT title FROM meets WHERE id = ?", (meet_id,)).fetchone()
                if titled is not None and meet_e2ee.sealed(titled[0]):
                    # Never words made from a sealed title: the device's sealed push, general words beside it.
                    meet_e2ee.note_started(conn, meet_id, name, meet_e2ee.push_for(meet_id, parse_json(self).get("push")))
                else:
                    notify_event(
                        conn,
                        kind="meet",
                        artifact_id=meet_id,
                        actor=name,
                        preview="Meeting started",
                    )
            row = conn.execute(
                "SELECT livekit_room FROM meets WHERE id = ?", (meet_id,)
            ).fetchone()
            room = str(row[0]) if row else f"aird-meet-{meet_id}"
            chat_id = attach_meet_chat(self.db_conn, conn, meet_id, name)
        finally:
            conn.close()
        token = create_participant_token(
            api_key=livekit_api_key(),
            api_secret=livekit_api_secret(),
            room=room,
            identity=f"{name}:{uuid.uuid4().hex[:8]}",
            name=display_names_for_usernames(self.db_conn, [name]).get(name, name),
        )
        from aird.plugins.calls.limits import limits_payload

        self.write({
            "url": livekit_client_url(self.request.host),
            "token": token,
            "room": room,
            "conversation_id": chat_id,
            "limits": limits_payload(),
            **({"e2ee": e2ee} if e2ee else {}),
        })


class MeetShareHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self, meet_id: str):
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
        conn = _open(self)
        if conn is None:
            return
        try:
            detail = meet_db.meet_detail(conn, meet_id, name)
            if not detail:
                self.set_status(403)
                self.write({"error": "Forbidden"})
                return
            snap = meet_db.meet_snapshot(conn, meet_id, name)
            msg = share_card_to_conversation(
                self.db_conn,
                username=name,
                user_id=uid,
                conversation_id=cid,
                kind="meet",
                artifact_id=meet_id,
                title=detail["title"],
                snapshot=snap,
                collab=conn,
            )
            self.write({"message": msg})
        finally:
            conn.close()
