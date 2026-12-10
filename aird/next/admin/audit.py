"""The Audit page: the audit log a page at a time, and the access-policy decisions.

The CSV export stays on the old address (``/admin/audit?format=csv``), which
the new app never serves. New here: paging with a total, filters by person
and action, times every browser can read, and each decision's policy name
(the old refresh left that column blank).
"""

from __future__ import annotations

import logging
from typing import Any

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import query_int, stamp
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

PAGE_MAX = 500
_FILTER_MAX = 200


def _filter(handler: AdminJsonHandler, name: str) -> str:
    value = handler.get_query_argument(name, "").strip()
    if len(value) > _FILTER_MAX:
        raise ApiError(400, "bad_request", "too_long")
    return value


class AuditHandler(AdminJsonHandler):
    """GET /api/admin/audit?limit&offset&user&action: newest first."""

    def get(self) -> None:
        conn = self.conn
        limit = query_int(self, "limit", 100, low=1, high=PAGE_MAX)
        offset = query_int(self, "offset", 0, low=0, high=10**9)
        user = _filter(self, "user")
        action = _filter(self, "action")
        clauses: list[str] = []
        params: list[Any] = []
        if user:
            clauses.append("username = ?")
            params.append(user)
        if action:
            clauses.append("action = ?")
            params.append(action)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        total = int(conn.execute("SELECT COUNT(*) FROM audit_log" + where, params).fetchone()[0])
        rows = conn.execute(
            "SELECT id, created_at, username, action, details, ip FROM audit_log" + where + " ORDER BY id DESC LIMIT ? OFFSET ?",
            (*params, limit, offset),
        ).fetchall()
        actions = [str(row[0]) for row in conn.execute("SELECT DISTINCT action FROM audit_log ORDER BY action LIMIT 500").fetchall() if row[0]]
        self.send_json(
            {
                "entries": [
                    {
                        "id": int(row[0]),
                        "at": stamp(row[1]),
                        "username": str(row[2] or ""),
                        "action": str(row[3] or ""),
                        "details": str(row[4] or ""),
                        "ip": str(row[5] or ""),
                    }
                    for row in rows
                ],
                "total": total,
                "limit": limit,
                "offset": offset,
                "actions": actions,
            }
        )


class DecisionsHandler(AdminJsonHandler):
    """GET /api/admin/decisions?limit&offset&user&decision: access-policy decisions, newest first."""

    def get(self) -> None:
        from aird.db.policies import list_policies
        from aird.db.policy_decisions import get_policy_decisions
        from aird.utils.util import is_feature_enabled

        conn = self.conn
        limit = query_int(self, "limit", 100, low=1, high=PAGE_MAX)
        offset = query_int(self, "offset", 0, low=0, high=10**9)
        user = _filter(self, "user")
        decision = _filter(self, "decision")
        if decision and decision not in ("permit", "deny"):
            raise ApiError(400, "bad_request", "decision_invalid")
        rows = get_policy_decisions(conn, limit=limit, offset=offset, username=user or None, decision=decision or None)
        try:
            names = {int(policy["id"]): str(policy.get("name") or "") for policy in list_policies(conn)}
        except Exception:
            logger.debug("policy names not read", exc_info=True)
            names = {}
        out = []
        for row in rows:
            policy_id = row.get("policy_id")
            out.append(
                {
                    "id": int(row["id"]),
                    "at": stamp(row.get("created_at")),
                    "username": str(row.get("username") or ""),
                    "action": str(row.get("action") or ""),
                    "resource": str(row.get("resource") or ""),
                    "decision": "permit" if row.get("decision") == "permit" else "deny",
                    "reason": str(row.get("reason") or ""),
                    "policyId": int(policy_id) if isinstance(policy_id, int) else None,
                    "policyName": names.get(policy_id) if isinstance(policy_id, int) else None,
                    "ip": str(row.get("ip") or ""),
                }
            )
        self.send_json(
            {
                "decisions": out,
                "limit": limit,
                "offset": offset,
                "engine": bool(is_feature_enabled("abac_engine", False)),
                "storing": bool(is_feature_enabled("abac_audit_decisions", True)),
            }
        )


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/audit", AuditHandler),
        (r"/api/admin/decisions", DecisionsHandler),
    ]
