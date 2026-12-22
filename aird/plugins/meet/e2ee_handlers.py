"""Moving an organiser's meeting titles to end-to-end (docs/e2ee-format.md §11, docs/build-notes/e2ee-built-G.md).

``GET /api/meet/e2ee/plain?after=<id>``
    The caller's own meetings whose title is still plain and could become
    end-to-end (private, not made by a booking page), 50 at a time in id order:
    ``{items: [{id, title, kind}], next: <id> | null}``.
``POST /api/meet/e2ee/seal`` ``{items: [{id, title, base}]}`` (at most 50)
    Store each sealed ``title`` in place of the plain ``base`` the device read
    (``base`` is the If-Match: a title changed meanwhile is ``stale``). Only for
    the organiser, only a sealed title, only where the space is end-to-end
    (``not_e2e`` otherwise). Answers ``{sealed: [ids], stale: [ids], skipped:
    [{id, reason}]}``. A sealed meeting with a calendar event has that event
    renamed "Aird meeting" in the background, without telling its guests.
    Counts against ``keys.check_migration_rate`` (429 ``rate_limited``).

Both answer ``404 {"error": "disabled"}`` while the ``e2ee`` flag is off.
"""

from __future__ import annotations

import logging

import tornado.web

from aird.handlers.base_handler import BaseHandler, XSRFTokenMixin, require_db
from aird.plugins.collab.http import parse_json, require_username
from aird.plugins.collab.live import notify_changed
from aird.plugins.meet import e2ee as meet_e2ee
from aird.plugins.meet import handlers as meet_handlers

logger = logging.getLogger(__name__)

PAGE = 50


def _ready(handler: BaseHandler) -> bool:
    if not meet_e2ee.on():
        handler.set_status(404)
        handler.write({"error": "disabled"})
        return False
    return meet_handlers._require(handler)


class MeetPlainTitlesHandler(BaseHandler):
    SUPPORTED_METHODS = ("GET",)

    @tornado.web.authenticated
    @require_db
    def get(self):
        if not _ready(self):
            return
        name = require_username(self)
        after = str(self.get_query_argument("after", "") or "")
        conn = meet_handlers._open(self)
        if conn is None:
            return
        try:
            from aird.plugins.collab import meet_db

            meet_db.ensure_meet_columns(conn)
            fetch = PAGE * 4
            rows = conn.execute(
                "SELECT id, title, kind FROM meets WHERE organizer = ? AND visibility = 'private' "
                "AND COALESCE(kind, 'now') != 'booking' AND title != '' AND id > ? ORDER BY id LIMIT ?",
                (name, after, fetch),
            ).fetchall()
            items: list[dict[str, str]] = []
            last = ""
            for row in rows:
                if len(items) == PAGE:
                    break
                last = str(row["id"])
                if not meet_e2ee.sealed(row["title"]):
                    items.append({"id": last, "title": str(row["title"]), "kind": str(row["kind"] or "now")})
            more = len(items) == PAGE or len(rows) == fetch
            self.write({"items": items, "next": last if more and last else None})
        finally:
            conn.close()


class MeetSealTitlesHandler(BaseHandler, XSRFTokenMixin):
    @tornado.web.authenticated
    @require_db
    def post(self):
        if not _ready(self):
            return
        self.check_xsrf_cookie()
        name = require_username(self)
        from aird.next import keys

        try:
            keys.check_migration_rate(name)
        except keys.KeysError as limited:
            self.set_status(limited.status_code)
            if limited.retry_after:
                self.set_header("Retry-After", str(int(limited.retry_after + 0.999)))
            self.write({"error": limited.code, "detail": limited.detail})
            return
        body = parse_json(self)
        items = body.get("items")
        if not isinstance(items, list) or len(items) > PAGE:
            self.set_status(400)
            self.write({"error": "bad_request", "detail": "items"})
            return
        conn = meet_handlers._open(self)
        if conn is None:
            return
        sealed: list[str] = []
        stale: list[str] = []
        skipped: list[dict[str, str]] = []
        try:
            for item in items:
                meet_id, reason = self._seal_one(conn, name, item)
                if reason == "":
                    sealed.append(meet_id)
                elif reason == "stale":
                    stale.append(meet_id)
                else:
                    skipped.append({"id": meet_id, "reason": reason})
        finally:
            conn.close()
        self.write({"sealed": sealed, "stale": stale, "skipped": skipped})

    def _seal_one(self, conn, name: str, item) -> tuple[str, str]:
        """(id, '' when sealed, or why not)."""
        if not isinstance(item, dict):
            return "", "bad_item"
        meet_id = str(item.get("id") or "")
        title = item.get("title")
        base = item.get("base")
        row = conn.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone() if meet_id else None
        if row is None or row["organizer"] != name:
            return meet_id, "not_found"
        if not meet_e2ee.sealed(title):
            return meet_id, "not_sealed"
        if meet_e2ee.sealed(row["title"]):
            return meet_id, "already"
        if not isinstance(base, str) or base != row["title"]:
            return meet_id, "stale"
        if not meet_e2ee.is_e2e(conn, meet_id):
            return meet_id, "not_e2e"
        done = conn.execute("UPDATE meets SET title = ? WHERE id = ? AND title = ?", (title, meet_id, base)).rowcount
        conn.commit()
        if not done:
            return meet_id, "stale"
        try:
            notify_changed(conn, "meet", meet_id)
        except Exception:
            logger.debug("meet change notice failed", exc_info=True)
        uid = str(row["calendar_uid"] or "") if "calendar_uid" in row.keys() else ""
        if uid:
            meet_e2ee.retitle_calendar_later(name, uid)
        return meet_id, ""
