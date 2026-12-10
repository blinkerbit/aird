"""HTTP for booking: the owner API, the public API and the guest page shell.

Owner API (signed in, plugin ``booking``), under ``/api/book/my/``::

    GET  POST          /api/book/my/pages
    GET  PATCH DELETE  /api/book/my/pages/<pageId>
    GET  PUT           /api/book/my/pages/<pageId>/availability
    POST               /api/book/my/pages/<pageId>/types
    PATCH DELETE       /api/book/my/types/<typeId>
    GET                /api/book/my/bookings[?from=&to=&state=]
    GET                /api/book/my/bookings/<bookingId>
    POST               /api/book/my/bookings/<bookingId>/cancel

Public API (no sign-in), under ``/api/book/``::

    GET   /api/book/pages/<page>
    GET   /api/book/pages/<page>/types/<type>
    GET   /api/book/pages/<page>/types/<type>/slots?from=&to=&tz=
    POST  /api/book/pages/<page>/types/<type>/bookings
    GET   /api/book/confirm/<token>          POST /api/book/confirm/<token>
    GET   /api/book/manage/<token>           GET  /api/book/manage/<token>/slots?from=&to=&tz=
    POST  /api/book/manage/<token>/reschedule
    POST  /api/book/manage/<token>/cancel
    GET   /api/book/manage/<token>/event.ics

Guest pages (HTML shell filled by the foundation's asset helper)::

    /book/<page>   /book/<page>/<type>   /book/manage/<token>   /book/confirm/<token>

Every write needs the ``X-XSRFToken`` header matching the ``_xsrf`` cookie (the
shell sets it), and public writes must come from this site (``Origin``,
``Sec-Fetch-Site``). Everything is off unless the ``booking`` flag is on.
"""

from __future__ import annotations

import html
import inspect
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from aird.handlers.base_handler import BaseHandler
from aird.next import flags
from aird.next.booking import db, service
from aird.next.booking.service import BookingError
from aird.next.core.http import ApiError, NextJsonHandler
from aird.plugins.access import PLUGIN_BOOKING

logger = logging.getLogger(__name__)

TOKEN = r"([A-Za-z0-9_-]{6,40}\.[A-Za-z0-9_-]{32})"
SLUG = r"([a-z0-9][a-z0-9-]{0,47})"
ID = r"([A-Za-z0-9_-]{3,40})"


class _BookingJson(NextJsonHandler):
    flag = flags.BOOKING
    max_body_bytes = 64 * 1024

    async def answer(self, work: Callable[[], Any | Awaitable[Any]], status: int = 200) -> None:
        try:
            result = work()
            if inspect.isawaitable(result):
                result = await result
        except BookingError as exc:
            raise ApiError(exc.status, exc.code, exc.detail, retry_after=exc.retry_after) from None
        if isinstance(result, tuple):
            status, result = result
        self.send_json(result, status)

    def query(self) -> dict[str, str]:
        return {key: self.get_query_argument(key) for key in self.request.query_arguments}


class _Owner(_BookingJson):
    plugin = PLUGIN_BOOKING


class _Public(_BookingJson):
    allow_anonymous = True

    def prepare(self) -> None:
        super().prepare()
        if self.request.method in ("POST", "PUT", "PATCH", "DELETE"):
            self._same_site_only()

    def _same_site_only(self) -> None:
        from aird.core.security import is_valid_websocket_origin

        site = (self.request.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if site and site not in ("same-origin", "none"):
            raise ApiError(403, "forbidden", "cross_site")
        origin = (self.request.headers.get("Origin") or "").strip()
        if origin and not is_valid_websocket_origin(self, origin):
            raise ApiError(403, "forbidden", "bad_origin")

    @property
    def client_ip(self) -> str:
        from aird.core.security import client_ip

        return client_ip(self.request.remote_ip, self.request.headers.get("X-Forwarded-For")) or "unknown"


# --- owner API -------------------------------------------------------------------


class MyPagesHandler(_Owner):
    async def get(self) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.list_pages(conn, self.username))

    async def post(self) -> None:
        body = self.json_body()
        with db.session() as conn:
            await self.answer(lambda: service.create_page(conn, self.username, body), 201)


class MyPageHandler(_Owner):
    async def get(self, page_id: str) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.get_page(conn, self.username, page_id))

    async def patch(self, page_id: str) -> None:
        body = self.json_body()
        with db.session() as conn:
            await self.answer(lambda: service.update_page(conn, self.username, page_id, body))

    async def delete(self, page_id: str) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.delete_page(conn, self.username, page_id))


class MyAvailabilityHandler(_Owner):
    async def get(self, page_id: str) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.get_availability(conn, self.username, page_id))

    async def put(self, page_id: str) -> None:
        body = self.json_body()
        with db.session() as conn:
            await self.answer(lambda: service.put_availability(conn, self.username, page_id, body))


class MyTypesHandler(_Owner):
    async def post(self, page_id: str) -> None:
        body = self.json_body()
        with db.session() as conn:
            await self.answer(lambda: service.create_type(conn, self.username, page_id, body), 201)


class MyTypeHandler(_Owner):
    async def patch(self, type_id: str) -> None:
        body = self.json_body()
        with db.session() as conn:
            await self.answer(lambda: service.update_type(conn, self.username, type_id, body))

    async def delete(self, type_id: str) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.delete_type(conn, self.username, type_id))


class MyBookingsHandler(_Owner):
    async def get(self) -> None:
        query = self.query()
        with db.session() as conn:
            await self.answer(lambda: service.list_bookings(conn, self.username, query))


class MyBookingHandler(_Owner):
    async def get(self, booking_id: str) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.get_booking(conn, self.username, booking_id))


class MyBookingCancelHandler(_Owner):
    async def post(self, booking_id: str) -> None:
        body = self.json_body()
        await self.answer(lambda: service.cancel_by_host(self.username, booking_id, body))


# --- public API --------------------------------------------------------------------


class PublicPageHandler(_Public):
    async def get(self, page: str) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.public_page(conn, page))


class PublicTypeHandler(_Public):
    async def get(self, page: str, mtype: str) -> None:
        with db.session() as conn:
            await self.answer(lambda: service.public_type(conn, page, mtype))


class PublicSlotsHandler(_Public):
    async def get(self, page: str, mtype: str) -> None:
        await self.answer(lambda: service.slots(page, mtype, self.query(), ip=self.client_ip))


class PublicBookHandler(_Public):
    async def post(self, page: str, mtype: str) -> None:
        body = self.json_body()
        await self.answer(lambda: service.book(page, mtype, body, ip=self.client_ip))


class ConfirmHandler(_Public):
    async def get(self, token: str) -> None:
        await self.answer(lambda: service.confirm_view(token))

    async def post(self, token: str) -> None:
        await self.answer(lambda: service.confirm(token, ip=self.client_ip))


class ManageHandler(_Public):
    async def get(self, token: str) -> None:
        await self.answer(lambda: service.manage_view(token))


class ManageSlotsHandler(_Public):
    async def get(self, token: str) -> None:
        await self.answer(lambda: service.manage_slots(token, self.query(), ip=self.client_ip))


class ManageRescheduleHandler(_Public):
    async def post(self, token: str) -> None:
        body = self.json_body()
        await self.answer(lambda: service.reschedule(token, body, ip=self.client_ip))


class ManageCancelHandler(_Public):
    async def post(self, token: str) -> None:
        body = self.json_body()
        await self.answer(lambda: service.cancel_by_guest(token, body, ip=self.client_ip))


class ManageIcsHandler(_Public):
    def get(self, token: str) -> None:
        try:
            text = service.manage_ics(token)
        except BookingError as exc:
            raise ApiError(exc.status, exc.code, exc.detail) from None
        self.set_header("Content-Type", "text/calendar; charset=utf-8")
        self.set_header("Content-Disposition", 'attachment; filename="meeting.ics"')
        self.finish(text)


# --- guest page shell ----------------------------------------------------------------


def shell_assets(handler: BaseHandler) -> str:
    """Script and style tags for the guest booking app, from the foundation's asset helper.

    Empty while the build has no guest entry, or if the helper fails; the page
    then shows its ``<noscript>`` text.
    """
    from aird.next.core.assets import public_entry_tags

    try:
        return str(public_entry_tags(handler, "booking"))
    except Exception:
        logger.exception("booking shell: asset helper failed")
        return ""


def shell_stylesheet() -> str:
    """The app's stylesheet alone, for a guest page shown without the app; empty if the helper fails."""
    from aird.next.core.assets import app_stylesheet_tag

    try:
        return str(app_stylesheet_tag())
    except Exception:
        logger.exception("booking shell: asset helper failed")
        return ""


NOSCRIPT = "This booking page needs JavaScript. Turn it on, or ask the host for another way to meet."
#: A link that doesn't work, in plain markup and the guest app's own words (its "missing" view).
MISSING = (
    '<main class="bk-guest"><div class="bk-card bk-center">'
    "<h1 class=\"bk-title\">This booking link doesn't work</h1>"
    "<p class=\"text-fg-muted\">The page may have moved, or it isn't taking bookings right now. "
    "Ask the person who sent it for a new link.</p>"
    "</div></main>"
)


class GuestShellHandler(BaseHandler):
    """``/book/...``: a minimal HTML page that the guest booking app takes over; a link that doesn't work says so itself."""

    def initialize(self, view: str) -> None:
        self.view = view

    def _page(self, status: int, title: str, attrs: dict[str, str]) -> None:
        self.set_status(status)
        self.set_header("Content-Type", "text/html; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        # Manage and confirm links carry a capability; never leak it in a Referer.
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("X-Robots-Tag", "noindex, nofollow")
        self._set_csp_header()
        self.xsrf_token  # sets the _xsrf cookie the guest app sends back as X-XSRFToken
        data = "".join(f' data-{key}="{html.escape(value, quote=True)}"' for key, value in attrs.items())
        if status == 200:
            head, inside, after = shell_assets(self), "", f"<noscript>{html.escape(NOSCRIPT)}</noscript>"
        else:
            # No app for a link that doesn't work: the page says so itself, with or without JavaScript.
            head, inside, after = shell_stylesheet(), MISSING, ""
        self.finish(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">'
            f"<title>{html.escape(title)}</title>{head}</head>"
            f'<body><div id="app" data-section="booking"{data}>{inside}</div>{after}</body></html>'
        )

    def get(self, *args: str) -> None:
        if not flags.enabled(flags.BOOKING):
            self._page(404, "Not found - Aird", {"view": "missing"})
            return
        if self.view in ("manage", "confirm"):
            self._page(200, "Your booking - Aird", {"view": self.view})
            return
        page, mtype = (args + ("",))[:2]
        try:
            with db.session() as conn:
                found = service.public_page(conn, page)
        except BookingError:
            self._page(404, "Not found - Aird", {"view": "missing"})
            return
        attrs = {"view": "type" if mtype else "page", "page": found["slug"]}
        if mtype:
            attrs["type"] = mtype
        self._page(200, f"{found['title']} - Aird", attrs)


def routes() -> list[tuple[str, type, dict[str, Any]] | tuple[str, type]]:
    return [
        (r"/api/book/my/pages", MyPagesHandler),
        (rf"/api/book/my/pages/{ID}", MyPageHandler),
        (rf"/api/book/my/pages/{ID}/availability", MyAvailabilityHandler),
        (rf"/api/book/my/pages/{ID}/types", MyTypesHandler),
        (rf"/api/book/my/types/{ID}", MyTypeHandler),
        (r"/api/book/my/bookings", MyBookingsHandler),
        (rf"/api/book/my/bookings/{ID}", MyBookingHandler),
        (rf"/api/book/my/bookings/{ID}/cancel", MyBookingCancelHandler),
        (rf"/api/book/pages/{SLUG}", PublicPageHandler),
        (rf"/api/book/pages/{SLUG}/types/{SLUG}", PublicTypeHandler),
        (rf"/api/book/pages/{SLUG}/types/{SLUG}/slots", PublicSlotsHandler),
        (rf"/api/book/pages/{SLUG}/types/{SLUG}/bookings", PublicBookHandler),
        (rf"/api/book/confirm/{TOKEN}", ConfirmHandler),
        (rf"/api/book/manage/{TOKEN}", ManageHandler),
        (rf"/api/book/manage/{TOKEN}/slots", ManageSlotsHandler),
        (rf"/api/book/manage/{TOKEN}/reschedule", ManageRescheduleHandler),
        (rf"/api/book/manage/{TOKEN}/cancel", ManageCancelHandler),
        (rf"/api/book/manage/{TOKEN}/event\.ics", ManageIcsHandler),
        (rf"/book/manage/{TOKEN}", GuestShellHandler, {"view": "manage"}),
        (rf"/book/confirm/{TOKEN}", GuestShellHandler, {"view": "confirm"}),
        (rf"/book/{SLUG}", GuestShellHandler, {"view": "page"}),
        (rf"/book/{SLUG}/{SLUG}", GuestShellHandler, {"view": "type"}),
    ]
