"""The Audit page: the log a page at a time, and access-policy decisions."""

from __future__ import annotations

from tests.next.admin.support import AdminApiTest


class AuditTest(AdminApiTest):
    def setUp(self):
        super().setUp()
        from aird.db.audit import log_audit

        for number in range(7):
            log_audit(self.conn, "login" if number % 2 else "file_delete", username="ana" if number < 4 else "adam", details=f"n={number}", ip="10.0.0.1")

    def test_pages(self):
        code, data = self.admin("/api/admin/audit?limit=3")
        self.assertEqual(code, 200)
        self.check("AdminAudit", data)
        self.assertEqual((data["total"], data["limit"], data["offset"]), (7, 3, 0))
        self.assertEqual([entry["details"] for entry in data["entries"]], ["n=6", "n=5", "n=4"])
        self.assertEqual(data["actions"], ["file_delete", "login"])
        self.assertTrue(data["entries"][0]["at"].endswith("+00:00"), data["entries"][0]["at"])
        code, data = self.admin("/api/admin/audit?limit=3&offset=6")
        self.assertEqual([entry["details"] for entry in data["entries"]], ["n=0"])

    def test_filters(self):
        code, data = self.admin("/api/admin/audit?user=ana&action=login")
        self.assertEqual((code, data["total"]), (200, 2))
        self.assertEqual({(entry["username"], entry["action"]) for entry in data["entries"]}, {("ana", "login")})

    def test_bad_numbers(self):
        code, data = self.admin("/api/admin/audit?limit=many")
        self.assertEqual((code, data["detail"]), (400, "number_invalid:limit"))
        code, data = self.admin("/api/admin/audit?limit=100000")
        self.assertEqual((code, data["limit"]), (200, 500))
        code, data = self.admin("/api/admin/audit?user=" + "x" * 201)
        self.assertEqual((code, data["detail"]), (400, "too_long"))

    def test_decisions(self):
        from aird.db.policies import insert_policy
        from aird.db.policy_decisions import log_policy_decision

        policy_id = insert_policy(self.conn, name="No deletes", effect="deny", target_actions=["file.delete"], condition={"op": "literal", "value": True}, priority=10)
        self.assertIsNotNone(policy_id)
        log_policy_decision(self.conn, username="ana", action="file.delete", decision="deny", resource="/a.txt", reason="policy", policy_id=policy_id, ip="10.0.0.2")
        log_policy_decision(self.conn, username="adam", action="file.read", decision="permit", resource="/b.txt", reason="default")
        code, data = self.admin("/api/admin/decisions")
        self.assertEqual(code, 200)
        self.check("AdminDecisions", data)
        self.assertEqual((data["engine"], data["storing"]), (False, True))
        deny = next(row for row in data["decisions"] if row["decision"] == "deny")
        self.assertEqual((deny["policyName"], deny["resource"]), ("No deletes", "/a.txt"))
        self.assertTrue(deny["at"].endswith("+00:00"))
        code, data = self.admin("/api/admin/decisions?decision=permit")
        self.assertEqual([row["username"] for row in data["decisions"]], ["adam"])
        code, data = self.admin("/api/admin/decisions?decision=maybe")
        self.assertEqual((code, data["detail"]), (400, "decision_invalid"))
