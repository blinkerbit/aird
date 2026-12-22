from __future__ import annotations

from aird.utils.util import is_feature_enabled

PLUGIN_FLAG = "meet"


def is_meet_enabled() -> bool:
    return is_feature_enabled(PLUGIN_FLAG, False)


def register_meet(routes: list) -> None:
    from aird.plugins.meet.handlers import (
        MeetClearPastHandler,
        MeetDetailHandler,
        MeetHideHandler,
        MeetListHandler,
        MeetRemoveHandler,
        MeetShareHandler,
        MeetSlugDetailHandler,
        MeetSyncHandler,
        MeetTokenHandler,
    )
    from aird.plugins.meet.e2ee_handlers import MeetPlainTitlesHandler, MeetSealTitlesHandler

    mid = r"([^/]+)"
    slug = r"([^/]+)"
    routes.extend(
        [
            (r"/api/meet", MeetListHandler),
            # End-to-end titles (aird.plugins.meet.e2ee_handlers; 404 while the e2ee flag is off).
            (r"/api/meet/e2ee/plain", MeetPlainTitlesHandler),
            (r"/api/meet/e2ee/seal", MeetSealTitlesHandler),
            # Before the {mid} routes, which would take "by-slug" for an id.
            (rf"/api/meet/by-slug/{slug}", MeetSlugDetailHandler),
            (r"/api/meet/clear-past", MeetClearPastHandler),
            (r"/api/meet/sync", MeetSyncHandler),
            (rf"/api/meet/{mid}/remove", MeetRemoveHandler),
            (rf"/api/meet/{mid}", MeetDetailHandler),
            (rf"/api/meet/{mid}/token", MeetTokenHandler),
            (rf"/api/meet/{mid}/share", MeetShareHandler),
            (rf"/api/meet/{mid}/hide", MeetHideHandler),
        ]
    )
