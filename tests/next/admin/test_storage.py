"""Network shares and user paths."""

from __future__ import annotations

import os
import tempfile
from unittest import mock

from tests.next.admin.support import AdminApiTest

READY = {"smb": True, "webdav": True, "smbInstalled": True, "webdavInstalled": True}


class FakeManager:
    def __init__(self):
        self.running: set[str] = set()

    def start_share(self, share):
        assert share["password"] == "share-pass-1", "the manager gets the real share"
        self.running.add(share["id"])
        return True

    def stop_share(self, share_id):
        self.running.discard(share_id)
        return True

    def is_running(self, share_id):
        return share_id in self.running


class NetworkSharesTest(AdminApiTest):
    def setUp(self):
        super().setUp()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        self.manager = FakeManager()
        self._app.settings["network_share_manager"] = self.manager
        patcher = mock.patch("aird.next.admin.storage._protocols", return_value=dict(READY))
        patcher.start()
        self.addCleanup(patcher.stop)

    def body(self, **changes):
        return {"name": "Team", "folderPath": self.folder, "protocol": "webdav", "port": 8443, "username": "team", "password": "share-pass-1", **changes}

    def test_create_list_toggle_delete(self):
        code, data = self.admin("/api/admin/network-shares", "POST", self.body())
        self.assertEqual(code, 201, data)
        self.check("AdminShareSaved", data)
        share = data["share"]
        self.assertEqual((share["name"], share["protocol"], share["running"], data["started"]), ("Team", "webdav", True, True))
        code, data = self.admin("/api/admin/network-shares")
        self.assertEqual(code, 200)
        self.check("AdminShares", data)
        self.assertNotIn("share-pass-1", str(data))
        self.assertNotIn("password", data["shares"][0])
        code, data = self.admin(f"/api/admin/network-shares/{share['id']}", "PATCH", {"enabled": False})
        self.assertEqual((code, data["share"]["enabled"], data["share"]["running"]), (200, False, False))
        code, data = self.admin(f"/api/admin/network-shares/{share['id']}", "PATCH", {"enabled": True})
        self.assertEqual((code, data["started"]), (200, True))
        code, data = self.admin(f"/api/admin/network-shares/{share['id']}", "DELETE")
        self.assertEqual((code, data), (200, {"deleted": True, "id": share["id"]}))
        self.check("AdminDeleted", data)
        self.assertEqual(self.manager.running, set())
        self.assertEqual([row[0] for row in self.audits("network_share_toggle")], ["adam", "adam"])
        self.assertEqual(len(self.audits("network_share_create")), 1)
        self.assertEqual(len(self.audits("network_share_delete")), 1)

    def test_create_checks(self):
        self.admin("/api/admin/network-shares", "POST", self.body())
        cases = (
            (self.body(name=""), 400, "fields_required"),
            (self.body(password=""), 400, "fields_required"),
            (self.body(protocol="ftp"), 400, "protocol_invalid"),
            (self.body(port=70000), 400, "number_range:port"),
            (self.body(folderPath=os.path.join(self.folder, "missing")), 400, "folder_missing"),
            (self.body(name="team", port=9000), 409, "name_taken"),
            (self.body(name="Other"), 409, "port_taken"),
        )
        for body, status, detail in cases:
            code, data = self.admin("/api/admin/network-shares", "POST", body)
            self.assertEqual((code, data["detail"]), (status, detail), body)
        with mock.patch("aird.next.admin.storage._protocols", return_value={**READY, "smb": False}):
            code, data = self.admin("/api/admin/network-shares", "POST", self.body(name="Smb", protocol="smb", port=4455))
        self.assertEqual((code, data["detail"]), (409, "smb_unavailable"))

    def test_unknown_share(self):
        code, data = self.admin("/api/admin/network-shares/nope", "PATCH", {"enabled": True})
        self.assertEqual((code, data["detail"]), (404, "share"))
        code, data = self.admin("/api/admin/network-shares/nope", "DELETE")
        self.assertEqual(code, 404)


class PathsTest(AdminApiTest):
    def setUp(self):
        super().setUp()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def test_assign_to_everyone_and_remove(self):
        code, data = self.admin("/api/admin/paths", "POST", {"hostPath": self.folder, "mountName": "Shared", "everyone": True, "writable": False})
        self.assertEqual((code, data), (201, {"created": 1, "mountName": "Shared"}))
        self.check("AdminPathsCreated", data)
        code, data = self.admin("/api/admin/paths")
        self.assertEqual(code, 200)
        self.check("AdminPaths", data)
        [path] = data["paths"]
        self.assertEqual((path["everyone"], path["username"], path["writable"], path["createdBy"]), (True, None, False, "adam"))
        self.assertEqual(data["users"], ["adam", "ana"])
        code, data = self.admin(f"/api/admin/paths/{path['id']}", "DELETE")
        self.assertEqual((code, data), (200, {"deleted": True, "id": path["id"]}))
        code, data = self.admin(f"/api/admin/paths/{path['id']}", "DELETE")
        self.assertEqual(code, 404)
        self.assertEqual(len(self.audits("user_path_mount_create")), 1)
        self.assertEqual(len(self.audits("user_path_mount_delete")), 1)

    def test_assign_to_people_is_all_or_nothing(self):
        code, data = self.admin("/api/admin/paths", "POST", {"hostPath": self.folder, "mountName": "Work", "usernames": ["ana"]})
        self.assertEqual(code, 201)
        code, data = self.admin("/api/admin/paths", "POST", {"hostPath": self.folder, "mountName": "Work", "usernames": ["adam", "ana"]})
        self.assertEqual((code, data["detail"]), (409, "name_taken"))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM user_path_mounts").fetchone()[0], 1)
        code, data = self.admin("/api/admin/paths", "POST", {"hostPath": self.folder, "mountName": "Work", "usernames": ["zed"]})
        self.assertEqual((code, data["detail"]), (400, "unknown_users"))

    def test_checks(self):
        cases = (
            ({"hostPath": "relative/path", "mountName": "x", "everyone": True}, "path_not_absolute"),
            ({"hostPath": os.path.join(self.folder, "nope"), "mountName": "x", "everyone": True}, "folder_missing"),
            ({"hostPath": self.folder, "mountName": "///", "everyone": True}, "folder_name_invalid"),
            ({"hostPath": self.folder, "mountName": "x", "usernames": []}, "usernames_missing"),
        )
        for body, detail in cases:
            code, data = self.admin("/api/admin/paths", "POST", body)
            self.assertEqual((code, data["detail"]), (400, detail), body)
