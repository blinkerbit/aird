"""The LDAP page: directory servers people sign in through (only when LDAP sign-in is on).

Same rules as the old pages. Not here: "Sync users". The old button only said
"sync started" and did nothing; the sync in aird.database.ldap would remove
every account that is not in LDAP except "admin", so it stays unwired (see the
cutover ledger).
"""

from __future__ import annotations

import logging
from typing import Any

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import flag, ldap_on, stamp, text
from aird.next.admin.errors import code_for
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

_FIELDS = {
    "name": ("name", 50),
    "server": ("server", 512),
    "baseDn": ("ldap_base_dn", 1024),
    "memberAttribute": ("ldap_member_attributes", 200),
    "userTemplate": ("user_template", 1024),
}


def config_json(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "name": str(row.get("name") or ""),
        "server": str(row.get("server") or ""),
        "baseDn": str(row.get("ldap_base_dn") or ""),
        "memberAttribute": str(row.get("ldap_member_attributes") or "member"),
        "userTemplate": str(row.get("user_template") or ""),
        "active": bool(row.get("active")),
        "createdAt": stamp(row.get("created_at")),
    }


def sync_json(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "config": str(row.get("config_name") or ""),
        "kind": str(row.get("sync_type") or ""),
        "found": int(row.get("users_found") or 0),
        "created": int(row.get("users_created") or 0),
        "removed": int(row.get("users_removed") or 0),
        "at": stamp(row.get("sync_time")),
        "status": str(row.get("status") or ""),
        "error": str(row.get("error_message") or "") or None,
    }


def _values(body: dict[str, Any], current: dict[str, Any] | None = None) -> dict[str, str]:
    out: dict[str, str] = {}
    for field, (stored, limit) in _FIELDS.items():
        raw = body.get(field) if field in body else (current or {}).get(stored, "")
        out[stored] = text(raw if isinstance(raw, str) else "", limit)
    if not out["ldap_member_attributes"]:
        out["ldap_member_attributes"] = "member"
    if not all(out[key] for key in ("name", "server", "ldap_base_dn", "user_template")):
        raise ApiError(400, "bad_request", "fields_required")
    if len(out["name"]) < 3:
        raise ApiError(400, "bad_request", "name_length")
    return out


def _name_taken(conn: Any, name: str, except_id: int | None = None) -> bool:
    row = conn.execute("SELECT id FROM ldap_configs WHERE name = ?", (name,)).fetchone()
    return row is not None and int(row[0]) != (except_id or -1)


class LdapBase(AdminJsonHandler):
    def prepare(self) -> None:
        super().prepare()
        if self._finished:
            return
        if not ldap_on(self):
            raise ApiError(404, "not_found", "ldap_off")


class LdapHandler(LdapBase):
    """GET /api/admin/ldap: the servers and the last syncs; POST adds a server."""

    def get(self) -> None:
        from aird.database.ldap import get_all_ldap_configs, get_ldap_sync_logs

        conn = self.conn
        self.send_json(
            {
                "configs": [config_json(row) for row in get_all_ldap_configs(conn)],
                "syncs": [sync_json(row) for row in get_ldap_sync_logs(conn, limit=20)],
            }
        )

    def post(self) -> None:
        from aird.database.ldap import create_ldap_config, get_ldap_config_by_id

        values = _values(self.json_body())
        conn = self.conn
        if _name_taken(conn, values["name"]):
            raise ApiError(409, "conflict", "name_taken")
        try:
            made = create_ldap_config(
                conn,
                values["name"],
                values["server"],
                values["ldap_base_dn"],
                values["ldap_member_attributes"],
                values["user_template"],
            )
        except ValueError as exc:
            raise ApiError(409, "conflict", code_for(str(exc))) from None
        self.audit("ldap_config_create", f"name={values['name']} server={values['server']}")
        self.send_json(config_json(get_ldap_config_by_id(conn, int(made["id"])) or made), status=201)


class LdapConfigHandler(LdapBase):
    """PATCH /api/admin/ldap/<id>: change a server (or switch it off); DELETE removes it."""

    def patch(self, config_id_text: str) -> None:
        from aird.database.ldap import get_ldap_config_by_id, update_ldap_config

        conn = self.conn
        config_id = int(config_id_text)
        current = get_ldap_config_by_id(conn, config_id)
        if not current:
            raise ApiError(404, "not_found", "ldap_config")
        body = self.json_body()
        values = _values(body, current)
        active = bool(body["active"]) if isinstance(body.get("active"), bool) else bool(current.get("active"))
        if "active" in body and not isinstance(body.get("active"), bool):
            active = flag(body.get("active"))
        if _name_taken(conn, values["name"], config_id):
            raise ApiError(409, "conflict", "name_taken")
        if not update_ldap_config(conn, config_id, active=active, **values):
            raise ApiError(503, "unavailable", "not_saved")
        self.audit("ldap_config_update", f"id={config_id} name={values['name']} {'active' if active else 'inactive'}")
        self.send_json(config_json(get_ldap_config_by_id(conn, config_id) or current))

    def delete(self, config_id_text: str) -> None:
        from aird.database.ldap import delete_ldap_config, get_ldap_config_by_id

        conn = self.conn
        config_id = int(config_id_text)
        current = get_ldap_config_by_id(conn, config_id)
        if not current:
            raise ApiError(404, "not_found", "ldap_config")
        if not delete_ldap_config(conn, config_id):
            raise ApiError(503, "unavailable", "not_saved")
        self.audit("ldap_config_delete", f"id={config_id} name={current.get('name') or ''}")
        self.send_json({"deleted": True, "id": config_id})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/ldap", LdapHandler),
        (r"/api/admin/ldap/([0-9]{1,12})", LdapConfigHandler),
    ]
