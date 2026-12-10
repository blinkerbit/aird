"""The calendar server's HTTP API (JSON, plugin ``calendar``).

``GET /api/calendar/freebusy?people=&from=&to=`` → FreeBusy (flag ``calendar_freebusy``;
see :mod:`aird.next.calendar.freebusy`)
``GET /api/calendar/principals?q=…`` or ``?ids=a,b`` → ``{"principals": [CalendarPrincipal…]}`` (flag
``calendar``; see :mod:`aird.next.calendar.principals`)
``GET /api/calendar/holidays?country=IN&region=&year=`` → CalendarHolidayList (flag ``calendar``; see
:mod:`aird.next.calendar.holidays`)

ICS feeds (flag ``calendar_feeds``):

``GET  /api/calendar/subscriptions`` → ``{"subscriptions": [CalendarSubscription…]}``
``POST /api/calendar/subscriptions`` ``{url, name?, calendarId?, refreshMinutes?, color?}`` → 201 CalendarSubscription
``GET|PATCH|DELETE /api/calendar/subscriptions/<id>`` (PATCH ``{name?, refreshMinutes?, color?}``;
DELETE ``?keepEvents=0|1``, 204)
``POST /api/calendar/subscriptions/<id>/refresh`` → 202 CalendarSubscription (once a minute)
``POST /api/calendar/import-url`` ``{url, account?}`` → ``{blobId, type, size}``

See :mod:`aird.next.calendar.feeds`. Errors are ``ApiError`` bodies.
"""

from __future__ import annotations

from typing import Any

from aird.next import flags
from aird.next.calendar import feeds, freebusy, holidays, principals
from aird.next.core.http import ApiError, NextJsonHandler

ID = r"([A-Za-z0-9_-]{1,64})"


class FreeBusyHandler(NextJsonHandler):
    flag = flags.CALENDAR_FREEBUSY
    plugin = freebusy.PLUGIN

    async def get(self) -> None:
        query = self.get_query_argument
        self.send_json(await freebusy.answer(self.username, self.get_query_arguments("people"), query("from", None), query("to", None)))


class PrincipalsHandler(NextJsonHandler):
    flag = flags.CALENDAR
    plugin = principals.PLUGIN

    async def get(self) -> None:
        query = self.get_query_argument
        self.send_json(await feeds.in_thread(lambda: principals.find(q=query("q", None), ids=query("ids", None))))


class HolidaysHandler(NextJsonHandler):
    flag = flags.CALENDAR
    plugin = holidays.PLUGIN

    async def get(self) -> None:
        query = self.get_query_argument
        self.send_json(await feeds.in_thread(holidays.answer, query("country", None), query("region", None), query("year", None)))


class _FeedsHandler(NextJsonHandler):
    flag = feeds.FLAG
    plugin = feeds.PLUGIN
    max_body_bytes = 16 * 1024


class SubscriptionsHandler(_FeedsHandler):
    async def get(self) -> None:
        items = await feeds.in_thread(feeds.list_subscriptions, self.username)
        self.send_json({"subscriptions": items})

    async def post(self) -> None:
        body = self.json_body()
        created = await feeds.in_thread(feeds.create_subscription, self.username, body)
        self.send_json(created, status=201)


class SubscriptionHandler(_FeedsHandler):
    async def get(self, subscription_id: str) -> None:
        self.send_json(await feeds.in_thread(feeds.get_subscription, self.username, subscription_id))

    async def patch(self, subscription_id: str) -> None:
        body = self.json_body()
        self.send_json(await feeds.in_thread(feeds.update_subscription, self.username, subscription_id, body))

    async def delete(self, subscription_id: str) -> None:
        keep = self.get_query_argument("keepEvents", "0")
        if keep not in ("0", "1"):
            raise ApiError(400, "bad_request", "bad_keep_events")
        await feeds.in_thread(feeds.delete_subscription, self.username, subscription_id, keep_events=keep == "1")
        self.set_status(204)
        self.finish()


class SubscriptionRefreshHandler(_FeedsHandler):
    async def post(self, subscription_id: str) -> None:
        self.send_json(await feeds.in_thread(feeds.request_refresh, self.username, subscription_id), status=202)


class ImportUrlHandler(_FeedsHandler):
    async def post(self) -> None:
        self.send_json(await feeds.import_url(self.username, self.json_body()))


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/calendar/freebusy", FreeBusyHandler),
        (r"/api/calendar/principals", PrincipalsHandler),
        (r"/api/calendar/holidays", HolidaysHandler),
        (r"/api/calendar/subscriptions", SubscriptionsHandler),
        (rf"/api/calendar/subscriptions/{ID}", SubscriptionHandler),
        (rf"/api/calendar/subscriptions/{ID}/refresh", SubscriptionRefreshHandler),
        (r"/api/calendar/import-url", ImportUrlHandler),
    ]


__all__: list[Any] = ["routes"]
