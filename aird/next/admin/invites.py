"""The Invites page: who was invited, nominations waiting for an admin, and the Authentik settings.

The old Users page ("Send invite link") and Invites page (the queue) worked on
the same ``invites`` table through two forms; here they are one list. Sending
calls the same functions (aird.core.invite_send, aird.db.invites), so the
letter, the email budget and the Authentik invitation are unchanged. New:

* An invite that was sent can be withdrawn: its Authentik invitation is
  deleted and the address is free again.
* The webhook bearer token and the relay password are not in the page; an
  admin asks for them (``GET /api/admin/invites/secrets``), which is audited.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import flag, stamp, text
from aird.next.admin.errors import code_for, refuse
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

#: Statuses an admin may withdraw: sent and not used yet.
WITHDRAWABLE = ("sent", "expired", "opened", "otp_ok")
_ORDER = {"pending": 0, "sending": 1, "sent": 2}
_EMAIL_MAX = 320


def invite_json(row: dict[str, Any]) -> dict[str, Any]:
    status = str(row.get("status") or "")
    return {
        "id": int(row["id"]),
        "email": str(row.get("email") or ""),
        "status": status,
        "nominatedBy": str(row.get("nominated_by") or ""),
        "authentikUsername": str(row.get("authentik_username") or ""),
        "fullAccount": bool(row.get("estate")),
        "expiresAt": stamp(row.get("expires_at")),
        "createdAt": stamp(row.get("created_at")),
        "updatedAt": stamp(row.get("updated_at")),
        "canResend": status in WITHDRAWABLE,
        "canWithdraw": status in WITHDRAWABLE,
    }


def directory_json(conn: Any) -> dict[str, Any]:
    from aird.core.authentik_directory import directory_enabled, public_directory

    info = public_directory(conn)
    return {
        "enabled": bool(info["enabled"]),
        "ready": bool(directory_enabled(conn)),
        "baseUrl": str(info["base_url"] or ""),
        "flowId": str(info["flow_id"] or ""),
        "fromAddress": str(info["from_address"] or ""),
        "publicBase": str(info["public_base"] or ""),
        "tokenSet": bool(info["token_set"]),
        "webhookTokenSet": bool(info["webhook_token"]),
        "relayUsername": str(info["relay_username"] or ""),
        "relayPasswordSet": bool(info["relay_password"]),
        "relayPort": int(info["relay_port"] or 2525),
    }


def _all(conn: Any) -> list[dict[str, Any]]:
    from aird.db.invites import expire_old
    from aird.db.invites_aird import list_aird_invites

    expire_old(conn)
    rows = list_aird_invites(conn)
    rows.sort(key=lambda row: (_ORDER.get(str(row.get("status")), 3), -int(row["id"])))
    return rows


def _one(conn: Any, invite_id: int) -> dict[str, Any]:
    from aird.db.invites_aird import list_aird_invites

    for row in list_aird_invites(conn):
        if int(row["id"]) == invite_id:
            return row
    from aird.db.invites import get_invite

    found = get_invite(conn, invite_id)
    if found is None:
        raise ApiError(404, "not_found", "invite")
    return found


def _sent(handler: AdminJsonHandler, invite: dict[str, Any], action: str) -> None:
    """Send *invite* (already 'sending') through Authentik, as the old queue's _dispatch."""
    from aird.core.authentik_directory import AuthentikError, client_from_conn, directory_enabled
    from aird.core.invite_send import dispatch_invite
    from aird.db.invites import mark_pending

    conn = handler.conn
    if not directory_enabled(conn):
        mark_pending(conn, int(invite["id"]))
        raise ApiError(409, "conflict", "directory_off")
    try:
        client = client_from_conn(conn)
    except AuthentikError as exc:
        mark_pending(conn, int(invite["id"]))
        raise refuse(str(exc), 503) from None
    error = dispatch_invite(conn, client, invite)
    if error:
        raise refuse(error, 429 if code_for(error) == "email_budget" else 503 if "reach" in error else 400)
    handler.audit(action, f"email={invite['email']}")


class InvitesHandler(AdminJsonHandler):
    """GET /api/admin/invites: the list and the Authentik settings; POST {email, fullAccount}: send one."""

    def get(self) -> None:
        conn = self.conn
        self.send_json({"invites": [invite_json(row) for row in _all(conn)], "directory": directory_json(conn)})

    def post(self) -> None:
        from aird.core.invite_send import invite_by_email

        body = self.json_body()
        from aird.db.invites import normalize_email
        from aird.email.resolve import looks_like_email

        email = normalize_email(text(body.get("email"), _EMAIL_MAX))
        if not email or not looks_like_email(email):
            # invite_by_email answers "already invited" for a bad address too.
            raise ApiError(400, "bad_request", "email_invalid")
        full = flag(body.get("fullAccount", True))
        conn = self.conn
        error = invite_by_email(conn, email, self.username, estate=full)
        if error:
            code = code_for(error)
            status = 409 if code in ("email_taken", "directory_off") else 429 if code == "email_budget" else 400
            raise refuse(error, status)
        self.audit("invite_sent", f"email={email}")
        row = next((item for item in _all(conn) if item["email"] == email and item["status"] in ("sent", "sending")), None)
        self.send_json({"invite": invite_json(row) if row else None}, status=201)


class InviteActionHandler(AdminJsonHandler):
    """POST /api/admin/invites/<id>/<approve|reject|resend|withdraw>."""

    def post(self, invite_id_text: str, action: str) -> None:
        conn = self.conn
        invite_id = int(invite_id_text)
        _one(conn, invite_id)
        if action == "approve":
            from aird.db.invites import claim_pending

            full = flag(self.json_body().get("fullAccount", True))
            invite = claim_pending(conn, invite_id, estate=full)
            if invite is None:
                raise ApiError(409, "conflict", "not_pending")
            _sent(self, invite, "invite_sent")
        elif action == "reject":
            from aird.db.invites import reject_pending

            if not reject_pending(conn, invite_id):
                raise ApiError(409, "conflict", "not_pending")
            self.audit("invite_rejected", f"id={invite_id}")
        elif action == "resend":
            from aird.core.invite_send import resend_invite

            error = resend_invite(conn, invite_id)
            if error:
                code = code_for(error)
                raise refuse(error, 409 if code == "not_resendable" else 429 if code == "email_budget" else 400)
            self.audit("invite_resent", f"id={invite_id}")
        elif action == "withdraw":
            self._withdraw(invite_id)
        else:
            raise ApiError(404, "not_found", "action")
        self.send_json({"invite": invite_json(_one(conn, invite_id))})

    def _withdraw(self, invite_id: int) -> None:
        from aird.core.authentik_directory import AuthentikError, client_from_conn, directory_enabled
        from aird.db.invites import get_invite

        conn = self.conn
        invite = get_invite(conn, invite_id) or {}
        stamp_now = datetime.now(timezone.utc).isoformat()
        with conn:
            cursor = conn.execute(
                "UPDATE invites SET status = 'withdrawn', updated_at = ? WHERE id = ? AND status IN "
                "(" + ", ".join("?" for _ in WITHDRAWABLE) + ")",
                (stamp_now, invite_id, *WITHDRAWABLE),
            )
        if cursor.rowcount != 1:
            raise ApiError(409, "conflict", "not_withdrawable")
        kept = ""
        pk = str(invite.get("authentik_invite_id") or "")
        if pk and directory_enabled(conn):
            try:
                client_from_conn(conn).delete_invitation(pk)
            except AuthentikError:
                # Its link may still open Authentik, but enrollment finds no open
                # invite for the address, so no Aird account is made from it.
                logger.warning("Authentik invitation %s of withdrawn invite %s was not deleted", pk, invite_id)
                kept = " (Authentik invitation kept)"
        self.audit("invite_withdrawn", f"id={invite_id} email={invite.get('email') or ''}{kept}")


class LinkHandler(AdminJsonHandler):
    """POST /api/admin/invites/link {username}: finish an enrollment whose webhook did not run."""

    def post(self) -> None:
        from aird.core.authentik_directory import AuthentikError, client_from_conn
        from aird.core.invite_provision import provision_enrolled

        username = text(self.json_body().get("username"), 150)
        if not username:
            raise ApiError(400, "bad_request", "username_required")
        conn = self.conn
        try:
            client = client_from_conn(conn)
        except AuthentikError as exc:
            raise refuse(str(exc), 409) from None
        error = provision_enrolled(conn, client, username)
        if error:
            code = code_for(error)
            raise refuse(error, 409 if code in ("already_linked", "invite_used", "username_taken") else 400)
        self.audit("invite_enrolled", f"user={username} linked by admin")
        self.send_json({"username": username})


class DirectorySettingsHandler(AdminJsonHandler):
    """PUT /api/admin/invites/settings: the Authentik API, enrollment flow and mail relay."""

    def put(self) -> None:
        from aird.core.authentik_directory import save_directory

        body = self.json_body()
        names = {
            "enabled": "enabled",
            "baseUrl": "base_url",
            "token": "token",
            "flowId": "flow_id",
            "fromAddress": "from_address",
            "publicBase": "public_base",
            "relayPort": "relay_port",
        }
        payload: dict[str, Any] = {}
        for field, stored in names.items():
            if field not in body:
                continue
            value = body[field]
            if field == "enabled":
                payload[stored] = flag(value)
            elif field == "relayPort":
                if isinstance(value, bool) or not isinstance(value, (int, str)) or not str(value).strip().isdigit():
                    raise ApiError(400, "bad_request", "number_invalid:relayPort")
                payload[stored] = int(value)
            else:
                payload[stored] = text(value, 4096)
        conn = self.conn
        try:
            save_directory(conn, payload)
        except ValueError as exc:
            raise refuse(str(exc)) from None
        view = directory_json(conn)
        self.audit(
            "authentik_directory",
            f"enabled={'on' if view['enabled'] else 'off'}" + (" token=changed" if payload.get("token") else ""),
        )
        self.send_json(view)


class DirectorySecretsHandler(AdminJsonHandler):
    """GET /api/admin/invites/secrets: the webhook bearer token and the relay password, for Authentik's setup."""

    def get(self) -> None:
        from aird.core.authentik_directory import load_directory, load_relay

        conn = self.conn
        webhook = str(load_directory(conn).get("webhook_token") or "")
        relay = load_relay(conn)
        self.audit("authentik_secrets_shown", "webhook token and relay password")
        self.send_json({"webhookToken": webhook or None, "relayPassword": str(relay.get("password") or "") or None})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/invites", InvitesHandler),
        (r"/api/admin/invites/link", LinkHandler),
        (r"/api/admin/invites/settings", DirectorySettingsHandler),
        (r"/api/admin/invites/secrets", DirectorySecretsHandler),
        (r"/api/admin/invites/([0-9]{1,12})/(approve|reject|resend|withdraw)", InviteActionHandler),
    ]
