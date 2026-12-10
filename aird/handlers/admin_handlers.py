"""Admin endpoints that outlive the old admin pages: socket stats and the audit CSV."""

import csv
import io
import json
import time

import tornado.web

from aird.constants.admin import CONTENT_TYPE_CSV, CONTENT_TYPE_JSON, HTTP_FORBIDDEN, URL_ADMIN_LOGIN
from aird.handlers.api_handlers import (
    FeatureFlagSocketHandler,
    FileStreamHandler,
    SuperSearchWebSocketHandler,
)
from aird.handlers.base_handler import BaseHandler, require_admin
from aird.next import shell


class WebSocketStatsHandler(BaseHandler):
    def shell_eligible(self) -> bool:
        """JSON: never the new web app's page."""
        return False

    @tornado.web.authenticated
    @require_admin(deny_status=HTTP_FORBIDDEN, deny_body="Forbidden")
    def get(self):
        """Return WebSocket connection statistics"""

        stats = {
            "feature_flags": FeatureFlagSocketHandler.connection_manager.get_stats(),
            "file_streaming": FileStreamHandler.connection_manager.get_stats(),
            "super_search": SuperSearchWebSocketHandler.connection_manager.get_stats(),
            "timestamp": time.time(),
        }

        self.set_header("Content-Type", CONTENT_TYPE_JSON)
        self.write(json.dumps(stats, indent=2))


class AdminAuditHandler(BaseHandler):
    def shell_eligible(self) -> bool:
        """The audit page may be the new web app's; its CSV export never."""
        return self.get_query_argument("format", "") != "csv"

    @tornado.web.authenticated
    @require_admin(redirect_url=URL_ADMIN_LOGIN)
    def get(self):
        """The audit log as CSV with ?format=csv (admin only); otherwise the web app's page."""
        db_conn = self.db_conn
        if self.get_argument("format", "") == "csv":
            self.set_header("Content-Type", CONTENT_TYPE_CSV)
            self.set_header("Content-Disposition", "attachment; filename=audit_log.csv")
            rows = self.get_service("audit_service").get_logs(
                db_conn, limit=10000, offset=0
            )
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(["id", "created_at", "username", "action", "details", "ip"])
            for r in rows:
                w.writerow(
                    [
                        r.get("id"),
                        r.get("created_at"),
                        r.get("username") or "",
                        r.get("action") or "",
                        r.get("details") or "",
                        r.get("ip") or "",
                    ]
                )
            self.write(buf.getvalue())
            return
        # The audit page is the web app's (page loads get it from prepare).
        shell.serve_page(self)
