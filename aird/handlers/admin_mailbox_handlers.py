"""Admin page for extra mailboxes, such as support@, and who can use them."""

from __future__ import annotations

import logging
from urllib.parse import urlencode

import tornado.web

from aird.constants.admin import URL_ADMIN_LOGIN
from aird.handlers.base_handler import BaseHandler, require_admin

logger = logging.getLogger(__name__)

URL_ADMIN_MAILBOXES = "/admin/mailboxes"


def _anchor(address: str) -> str:
    local = (address or "").split("@", 1)[0]
    return "mb-" + "".join(ch if ch.isalnum() else "-" for ch in local) if local else ""


class AdminMailboxesHandler(BaseHandler):
    def _actor(self) -> str:
        user = self.get_current_user()
        if isinstance(user, dict):
            return str(user.get("username") or "")
        return str(user or "")

    def _audit(self, action: str, details: str) -> None:
        try:
            self.audit(action, details)
        except Exception:
            logger.warning("Audit entry %s was not written", action, exc_info=True)

    @tornado.web.authenticated
    @require_admin(redirect_url=URL_ADMIN_LOGIN)
    def get(self):
        from aird.mail.shared import overview

        conn = self.db_conn
        if conn is None:
            data = {"shared": [], "people": [], "error": "Database not available", "configured": False, "domain": ""}
        else:
            data = overview(conn)
        self.render(
            "admin_mailboxes.html",
            shared=data["shared"],
            people=data["people"],
            configured=data["configured"],
            domain=data["domain"],
            status_error=data["error"],
            notice=self.get_argument("notice", "").strip()[:500],
            error=self.get_argument("error", "").strip()[:500],
            focus=self.get_argument("focus", "").strip()[:80],
            form_local=self.get_argument("local", "").strip()[:64],
            form_name=self.get_argument("name", "").strip()[:80],
            anchor=_anchor,
        )

    @tornado.web.authenticated
    @require_admin(deny_status=403, deny_body="Access denied")
    def post(self):
        from aird.mail import shared

        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            self.write("Database not available")
            return
        action = self.get_argument("action", "")
        address = self.get_argument("address", "").strip().lower()
        username = self.get_argument("username", "").strip()
        actor = self._actor()
        notice = ""
        error = ""
        try:
            if action == "create":
                result = shared.create_shared(
                    conn,
                    self.get_argument("local", ""),
                    self.get_argument("name", ""),
                    actor=actor,
                    members=self.get_arguments("member"),
                )
                address = result["address"]
                self._audit("shared_mailbox_create", f"{address} members={','.join(self.get_arguments('member'))}")
                notice = f"Created {address}."
                if result["failed"]:
                    error = "Not given access: " + "; ".join(result["failed"])
            elif action == "add_member":
                shared.add_member(conn, address, username, actor=actor)
                self._audit("shared_mailbox_add_member", f"{address} {username}")
                notice = f"{username} can now use {address}."
            elif action == "remove_member":
                shared.remove_member(conn, address, username, actor=actor)
                self._audit("shared_mailbox_remove_member", f"{address} {username}")
                notice = f"{username} can no longer use {address}."
            elif action == "delete":
                shared.delete_shared(conn, address, self.get_argument("confirm", ""), actor=actor)
                self._audit("shared_mailbox_delete", address)
                notice = f"Deleted {address} and all mail in it."
                address = ""
            else:
                error = "Unknown action"
        except shared.SharedMailboxError as exc:
            error = str(exc)
        except Exception:
            logger.exception("Shared mailbox action %s failed", action)
            error = "That did not work. Reload the page to see what changed."
        pairs = [("notice", notice), ("error", error), ("focus", address)]
        if action == "create" and error and not notice:
            # Keep what the admin typed so they can correct it.
            pairs += [("local", self.get_argument("local", "")[:64]), ("name", self.get_argument("name", "")[:80])]
        query = {key: value for key, value in pairs if value}
        target = URL_ADMIN_MAILBOXES + ("?" + urlencode(query) if query else "")
        fragment = _anchor(address)
        self.redirect(target + ("#" + fragment if fragment else ""))
