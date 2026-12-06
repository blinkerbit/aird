from __future__ import annotations

from aird.utils.util import is_feature_enabled

PLUGIN_FLAG = "lists"


def is_lists_enabled() -> bool:
    return is_feature_enabled(PLUGIN_FLAG, False)


def register_lists(routes: list) -> None:
    from aird.plugins.lists.handlers import (
        ListCalendarHandler,
        ListDetailHandler,
        ListEventHandler,
        ListEventInviteHandler,
        ListEventsHandler,
        ListGroupEventHandler,
        ListGroupEventInviteHandler,
        ListGroupEventsHandler,
        ListGroupHandler,
        ListGroupListHandler,
        ListItemHandler,
        ListItemMembersHandler,
        ListItemsHandler,
        ListListHandler,
        ListOrderHandler,
        ListPageHandler,
        ListPreviewHandler,
        ListPlaceHandler,
        ListShareHandler,
        ListSyncHandler,
    )

    lid = r"([^/]+)"
    iid = r"([^/]+)"
    routes.extend(
        [
            (r"/lists", ListPageHandler),
            (r"/lists/([^/]+)/preview", ListPreviewHandler),
            (r"/api/list-groups", ListGroupListHandler),
            (rf"/api/list-groups/{lid}/events/{iid}/invite", ListGroupEventInviteHandler),
            (rf"/api/list-groups/{lid}/events/{iid}", ListGroupEventHandler),
            (rf"/api/list-groups/{lid}/events", ListGroupEventsHandler),
            (rf"/api/list-groups/{lid}", ListGroupHandler),
            (r"/api/lists", ListListHandler),
            (rf"/api/lists/{lid}/group", ListPlaceHandler),
            (rf"/api/lists/{lid}/order", ListOrderHandler),
            (rf"/api/lists/{lid}/sync", ListSyncHandler),
            (rf"/api/lists/{lid}/items/{iid}/members", ListItemMembersHandler),
            (rf"/api/lists/{lid}/items/{iid}", ListItemHandler),
            (rf"/api/lists/{lid}/items", ListItemsHandler),
            (rf"/api/lists/{lid}/calendar", ListCalendarHandler),
            (rf"/api/lists/{lid}/events/{iid}/invite", ListEventInviteHandler),
            (rf"/api/lists/{lid}/events/{iid}", ListEventHandler),
            (rf"/api/lists/{lid}/events", ListEventsHandler),
            (rf"/api/lists/{lid}", ListDetailHandler),
            (rf"/api/lists/{lid}/share", ListShareHandler),
        ]
    )
