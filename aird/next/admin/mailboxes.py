"""The Mailboxes page: shared mailboxes (support@ and the like) and who may use them.

Only Aird makes mailboxes. A person's own mailbox is made with their account
(aird.services.user_service, aird.mail.identity); shared ones are made here,
through aird.mail.shared, which checks the address is free in Aird, Authentik
and on the mail server first.
"""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import unquote

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import stamp, text
from aird.next.admin.errors import code_for, refuse
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

_MEMBERS_MAX = 200
_STATES = ("ok", "not-on-server", "no-mailbox", "unknown")


def _status(message: str) -> int:
    code = code_for(message)
    if code == "not_found":
        return 404
    if code in ("mail_off",):
        return 409
    if code in ("mail_down", "authentik_down", "not_saved"):
        return 503
    if code in ("address_exists", "address_person", "address_in_use", "address_reserved"):
        return 409
    return 400


def _overview(conn: Any) -> dict[str, Any]:
    from aird.mail.shared import overview

    data = overview(conn)
    return {
        "configured": bool(data.get("configured")),
        "domain": str(data.get("domain") or ""),
        "reachable": not data.get("error"),
        "people": [{"username": str(item["username"]), "address": str(item["address"])} for item in data.get("people") or []],
        "shared": [
            {
                "address": str(item["address"]),
                "name": str(item.get("name") or ""),
                "createdBy": str(item.get("created_by") or ""),
                "createdAt": stamp(item.get("created_at")),
                "usage": str(item.get("usage") or ""),
                "missing": bool(item.get("missing")),
                "members": [
                    {
                        "username": str(member["username"]),
                        "mailbox": str(member.get("mailbox") or "") or None,
                        "state": member.get("state") if member.get("state") in _STATES else "unknown",
                        "addedBy": str(member.get("added_by") or ""),
                        "addedAt": stamp(member.get("added_at")),
                    }
                    for member in item.get("members") or []
                ],
                "candidates": [{"username": str(person["username"]), "address": str(person["address"])} for person in item.get("candidates") or []],
            }
            for item in data.get("shared") or []
        ],
    }


def _address(raw: str) -> str:
    address = unquote(raw or "").strip().lower()
    if not address or len(address) > 320:
        raise ApiError(404, "not_found", "mailbox")
    return address


class MailboxesHandler(AdminJsonHandler):
    """GET /api/admin/mailboxes; POST {local, name, members}: make a shared mailbox."""

    def get(self) -> None:
        self.send_json(_overview(self.conn))

    def post(self) -> None:
        from aird.mail import shared

        body = self.json_body()
        local = text(body.get("local"), 320)
        name = text(body.get("name"), 200)
        members = body.get("members") or []
        if not isinstance(members, list) or len(members) > _MEMBERS_MAX or not all(isinstance(item, str) for item in members):
            raise ApiError(400, "bad_request", "members_invalid")
        if not local:
            raise ApiError(400, "bad_request", "address_invalid")
        try:
            result = shared.create_shared(self.conn, local, name, actor=self.username, members=[text(item, 128) for item in members])
        except shared.SharedMailboxError as exc:
            raise refuse(str(exc), _status(str(exc))) from None
        address = result["address"]
        failed = []
        for line in result.get("failed") or []:
            username, _sep, reason = str(line).partition(": ")
            failed.append({"username": username, "reason": code_for(reason)})
        self.audit("shared_mailbox_create", f"{address} members={','.join(members)}")
        self.send_json({"address": address, "failed": failed}, status=201)


class MailboxHandler(AdminJsonHandler):
    """DELETE /api/admin/mailboxes/<address>?confirm=<address>: delete it and all mail in it."""

    def delete(self, raw: str) -> None:
        from aird.mail import shared

        address = _address(raw)
        confirm = self.get_query_argument("confirm", "")
        try:
            shared.delete_shared(self.conn, address, confirm, actor=self.username)
        except shared.SharedMailboxError as exc:
            raise refuse(str(exc), _status(str(exc))) from None
        self.audit("shared_mailbox_delete", address)
        self.send_json({"deleted": True, "address": address})


class MembersHandler(AdminJsonHandler):
    """POST /api/admin/mailboxes/<address>/members {username}: give a person the mailbox."""

    def post(self, raw: str) -> None:
        from aird.mail import shared

        address = _address(raw)
        username = text(self.json_body().get("username"), 128)
        if not username:
            raise ApiError(400, "bad_request", "username_required")
        try:
            shared.add_member(self.conn, address, username, actor=self.username)
        except shared.SharedMailboxError as exc:
            raise refuse(str(exc), _status(str(exc))) from None
        self.audit("shared_mailbox_add_member", f"{address} {username}")
        self.send_json(_overview(self.conn))


class MemberHandler(AdminJsonHandler):
    """DELETE /api/admin/mailboxes/<address>/members/<username>: take it away again."""

    def delete(self, raw: str, raw_user: str) -> None:
        from aird.mail import shared

        address = _address(raw)
        username = unquote(raw_user or "").strip()
        try:
            shared.remove_member(self.conn, address, username, actor=self.username)
        except shared.SharedMailboxError as exc:
            raise refuse(str(exc), _status(str(exc))) from None
        self.audit("shared_mailbox_remove_member", f"{address} {username}")
        self.send_json(_overview(self.conn))


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/mailboxes", MailboxesHandler),
        (r"/api/admin/mailboxes/([^/]{1,400})", MailboxHandler),
        (r"/api/admin/mailboxes/([^/]{1,400})/members", MembersHandler),
        (r"/api/admin/mailboxes/([^/]{1,400})/members/([^/]{1,200})", MemberHandler),
    ]
