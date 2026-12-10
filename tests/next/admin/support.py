"""The account test app (tests/next/account/support.py) plus what admin tests share.

Saving settings changes this worker's copy of the flags and limits in
``aird.constants``; every test gets them back as they were.
"""

from __future__ import annotations

from typing import Any
from unittest import mock

import aird.constants as constants
from tests.next.account.support import AccountApiTest


class AdminApiTest(AccountApiTest):
    def setUp(self):
        super().setUp()
        for target in (constants.FEATURE_FLAGS, constants.UPLOAD_CONFIG, constants.WEBSOCKET_CONFIG):
            patcher = mock.patch.dict(target)
            patcher.start()
            self.addCleanup(patcher.stop)
        for name in ("UPLOAD_ALLOWED_EXTENSIONS", "TRANSFER_PROFILE", "TRANSFER_CONFIG_REVISION"):
            patcher = mock.patch.object(constants, name, getattr(constants, name))
            patcher.start()
            self.addCleanup(patcher.stop)
        # Runs last (cleanups are LIFO): recompute what derives from the restored limits.
        self.addCleanup(constants.refresh_upload_derived_constants)
        env = mock.patch.dict("os.environ", {"AIRD_TRANSFER_PROFILE": ""})
        env.start()
        self.addCleanup(env.stop)

    def admin(self, path: str, method: str = "GET", body: Any = None, **kwargs: Any):
        """Call as adam, the admin."""
        return self.call(path, method, body, user="adam", **kwargs)

    def audits(self, action: str) -> list[tuple[str, str]]:
        """(username, details) of each audit row for *action*, oldest first."""
        rows = self.conn.execute("SELECT username, details FROM audit_log WHERE action = ? ORDER BY id", (action,)).fetchall()
        return [(str(row[0] or ""), str(row[1] or "")) for row in rows]

    def user_id(self, username: str) -> int:
        row = self.conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
        assert row is not None, username
        return int(row[0])
