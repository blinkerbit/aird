"""The Users page: everyone with an account, and creating, changing and removing them.

Same rules as the old pages (aird/handlers/admin_handlers.py), with these fixes:

* Edits are checked in full before anything is written, and the email change
  (which may call Authentik) runs before the rename, so a refusal leaves the
  account as it was.
* An admin can't remove, demote or switch off their own account, and nobody
  can remove, demote or switch off the last active admin.
* Resetting a password answers the new password once (the old page wrote it,
  then failed with a 500), and every change is in the audit log.
* The edit form shows the account's email (the old form always showed it blank).
"""

from __future__ import annotations

import logging
import re
import secrets
from typing import Any

from aird.next.admin.base import AdminJsonHandler
from aird.next.admin.common import TOKEN_USERNAMES, flag, ldap_on, stamp, text, user_service
from aird.next.admin.errors import refuse
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

PASSWORD_MAX = 32768
_USERNAME_RE = re.compile(r"^[a-zA-Z0-9_-]+$")
_AUTHENTIK_RE = re.compile(r"[A-Za-z0-9_@.+-]+")
_LIST_MAX = 100


def user_json(row: dict[str, Any]) -> dict[str, Any]:
    """One person as the Users page shows them (a row of aird.core.admin_people.people_rows)."""
    source = str(row.get("recovery_source") or "")
    return {
        "id": int(row["id"]),
        "username": str(row.get("username") or ""),
        "displayName": str(row.get("display_name") or ""),
        "role": "admin" if row.get("role") == "admin" else "user",
        "active": bool(row.get("active")),
        "createdAt": stamp(row.get("created_at")),
        "lastLogin": stamp(row.get("last_login")),
        "mustChangePassword": bool(row.get("must_change_password")),
        "authentikUsername": str(row.get("authentik_username") or ""),
        "mailbox": str(row.get("mailbox_address") or "") or None,
        "recoveryEmail": str(row.get("recovery_email") or "") or None,
        "recoverySource": source if source in ("aird", "invite") else None,
        "authentik": {
            "state": str(row.get("authentik_state") or "off"),
            "name": str(row.get("authentik_name") or ""),
            "email": str(row.get("authentik_email") or ""),
        },
        "recoveryDiffers": bool(row.get("recovery_differs")),
    }


_OFF = {"state": "off", "people": {}, "fetched_at": None}


def _row(handler: AdminJsonHandler, user_id: int) -> dict[str, Any]:
    users = user_service(handler).list_users(handler.conn)
    found = next((item for item in users if int(item["id"]) == int(user_id)), None)
    if found is None:
        raise ApiError(404, "not_found", "user")
    return found


def _detail(handler: AdminJsonHandler, user_id: int) -> dict[str, Any]:
    from aird.core.admin_people import people_rows
    from aird.db.invites import get_user_email

    row = _row(handler, user_id)
    out = user_json(people_rows(handler.conn, [row], _OFF)[0])
    out["email"] = get_user_email(handler.conn, out["username"]) or None
    return out


def _active_admins(conn: Any) -> int:
    row = conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin' AND active = 1").fetchone()
    return int(row[0] or 0) if row else 0


def _password(body: dict[str, Any], key: str = "password") -> str:
    value = body.get(key)
    if value is not None and not isinstance(value, str):
        raise ApiError(400, "bad_request", "password_invalid")
    if isinstance(value, str) and len(value) > PASSWORD_MAX:
        raise ApiError(400, "bad_request", "too_long")
    return text(value)


def _check_username(username: str) -> None:
    if not username:
        raise ApiError(400, "bad_request", "username_required")
    if len(username) < 3 or len(username) > 50:
        raise ApiError(400, "bad_request", "username_length")
    if not _USERNAME_RE.match(username):
        raise ApiError(400, "bad_request", "username_chars")


def _check_password(password: str) -> None:
    from aird.core.security import validate_password

    valid, message = validate_password(password)
    if not valid:
        raise refuse(message)


def _password_url(conn: Any) -> str:
    from aird.core.authentik_sso import password_change_url

    try:
        return password_change_url(conn) or ""
    except Exception:
        logger.debug("password change url not read", exc_info=True)
        return ""


class UsersHandler(AdminJsonHandler):
    """GET /api/admin/users: everyone; POST: create an account."""

    async def get(self) -> None:
        from aird.core.admin_people import directory_people, people_rows
        from aird.core.authentik_directory import directory_enabled

        conn = self.conn
        users = user_service(self).list_users(conn)
        directory = dict(_OFF)
        if users:
            directory = await directory_people(conn)
        rows = people_rows(conn, users, directory)
        self.send_json(
            {
                "users": [user_json(row) for row in rows],
                "directory": {"state": str(directory.get("state") or "off"), "fetchedAt": stamp(directory.get("fetched_at"))},
                "passwordUrl": _password_url(conn) or None,
                "createMode": "directory" if directory_enabled(conn) else "local",
                "ldap": ldap_on(self),
                "me": self.username,
            }
        )

    def post(self) -> None:
        from aird.core.authentik_directory import directory_enabled

        body = self.json_body()
        conn = self.conn
        username = text(body.get("username"), 64)
        password = _password(body)
        role = text(body.get("role") or "user")
        if role not in ("user", "admin"):
            raise ApiError(400, "bad_request", "role_invalid")
        if directory_enabled(conn):
            user, token = self._create_in_directory(body, username, password, role)
        else:
            if not username or not password:
                raise ApiError(400, "bad_request", "fields_required")
            _check_username(username)
            _check_password(password)
            try:
                user = user_service(self).create_user(conn, username, password, role=role)
            except ValueError as exc:
                message = str(exc)
                raise refuse(message, 409 if "already exists" in message else 400) from None
            except Exception:
                logger.exception("user create failed for %s", username)
                raise ApiError(503, "unavailable", "create_failed") from None
            token = ""
            self.audit("admin_create_user", f"user={username} role={role}")
        self.send_json({"user": _detail(self, int(user["id"])), "serviceToken": token or None}, status=201)

    def _create_in_directory(self, body: dict[str, Any], username: str, password: str, role: str) -> tuple[dict, str]:
        from aird.core.authentik_directory import AuthentikError, client_from_conn
        from aird.handlers.invite_handlers import create_user_in_directory, linked_create_context

        conn = self.conn
        context = linked_create_context(conn)
        if context.get("authentik_error"):
            raise refuse(context["authentik_error"], 503)
        _check_password(password)
        groups = body.get("groups") or []
        roles = body.get("roles") or []
        if not isinstance(groups, list) or not isinstance(roles, list) or len(groups) > _LIST_MAX or len(roles) > _LIST_MAX:
            raise ApiError(400, "bad_request", "groups_invalid")
        attributes = body.get("attributes")
        if attributes is None or attributes == "":
            attributes = "{}"
        elif isinstance(attributes, dict):
            import json

            attributes = json.dumps(attributes)
        elif not isinstance(attributes, str):
            raise ApiError(400, "bad_request", "attributes_invalid")
        form = {
            "username": username,
            "password": password,
            "role": role,
            "ak_name": text(body.get("name"), 150),
            "ak_email": text(body.get("email"), 320),
            "ak_active": "on" if flag(body.get("active", True)) else "off",
            "ak_path": text(body.get("path"), 200) or "users",
            "ak_type": text(body.get("type")) or "internal",
            "groups": [str(item) for item in groups],
            "roles": [str(item) for item in roles],
            "ak_attributes": attributes,
            "confirm_superuser": "on" if flag(body.get("confirmSuperuser")) else "off",
            "actor": self.username,
        }
        try:
            client = client_from_conn(conn)
            return create_user_in_directory(conn, client, form, context["groups"], context["roles"])
        except (AuthentikError, ValueError) as exc:
            message = str(exc)
            raise refuse(message, 409 if message in ("Email already used",) else 400) from None
        except Exception:
            logger.exception("directory user create failed for %s", username)
            raise ApiError(503, "unavailable", "create_failed") from None


class CreateOptionsHandler(AdminJsonHandler):
    """GET /api/admin/users/create-options: how accounts are made, and Authentik's groups and roles."""

    def get(self) -> None:
        from aird.core.authentik_directory import directory_enabled
        from aird.handlers.invite_handlers import linked_create_context
        from aird.next.admin.errors import code_for

        conn = self.conn
        if not directory_enabled(conn):
            self.send_json({"mode": "local", "groups": [], "roles": [], "error": None})
            return
        context = linked_create_context(conn)
        error = context.get("authentik_error")
        self.send_json(
            {
                "mode": "directory",
                "groups": [
                    {"id": str(item.get("pk") or ""), "name": str(item.get("name") or ""), "superuser": bool(item.get("is_superuser"))}
                    for item in context.get("groups") or []
                ],
                "roles": [{"id": str(item.get("pk") or ""), "name": str(item.get("name") or "")} for item in context.get("roles") or []],
                "error": code_for(error) if error else None,
            }
        )


class UserHandler(AdminJsonHandler):
    """GET /api/admin/users/<id>; PATCH changes it; DELETE removes it."""

    def get(self, user_id: str) -> None:
        self.send_json(_detail(self, int(user_id)))

    def patch(self, user_id_text: str) -> None:
        conn = self.conn
        user_id = int(user_id_text)
        row = _row(self, user_id)
        body = self.json_body()
        old_name = str(row.get("username") or "")
        username = text(body.get("username", old_name), 64)
        password = _password(body)
        role = text(body.get("role", row.get("role") or "user"))
        active = bool(body["active"]) if isinstance(body.get("active"), bool) else bool(row.get("active"))
        authentik_username = text(body.get("authentikUsername", row.get("authentik_username") or ""), 200)
        display_name = text(body.get("displayName", row.get("display_name") or ""), 200)
        email = text(body.get("email"), 320) if "email" in body else ""

        if password and _password_url(conn):
            raise ApiError(409, "conflict", "managed_by_authentik")
        if username != old_name:
            _check_username(username)
        if password:
            _check_password(password)
        if role not in ("user", "admin"):
            raise ApiError(400, "bad_request", "role_invalid")
        if password and ldap_on(self):
            raise ApiError(409, "conflict", "ldap_password")
        if old_name == self.username and (role != "admin" or not active):
            raise ApiError(409, "conflict", "self_change")
        losing_admin = row.get("role") == "admin" and bool(row.get("active")) and (role != "admin" or not active)
        if losing_admin and _active_admins(conn) <= 1:
            raise ApiError(409, "conflict", "last_admin")
        self._check_authentik_username(user_id, authentik_username)
        if len(display_name) > 80:
            raise ApiError(400, "bad_request", "display_name_long")
        if "\x00" in display_name:
            raise ApiError(400, "bad_request", "display_name_chars")

        changes: list[str] = []
        from aird.db.invites import email_in_use, get_user_email, normalize_email
        from aird.email.resolve import looks_like_email

        current_email = get_user_email(conn, old_name)
        if email and normalize_email(email) != normalize_email(current_email):
            if not looks_like_email(normalize_email(email)):
                raise ApiError(400, "bad_request", "email_invalid")
            if email_in_use(conn, email, except_user_id=user_id):
                raise ApiError(409, "conflict", "email_taken")
            self._change_email(row, email)
            changes.append(f"email={normalize_email(email)}")

        if username != old_name:
            from aird.db.rename_user import RenameError, rename_user

            try:
                rename_user(conn, user_id, username)
            except RenameError as exc:
                message = str(exc)
                raise refuse(message, 409 if "already in use" in message or "already exists" in message else 400) from None
            changes.append(f"renamed from {old_name}")

        update: dict[str, Any] = {
            "role": role,
            "active": active,
            "authentik_username": authentik_username,
            "display_name": display_name,
        }
        if password:
            update["password"] = password
            update["must_change_password"] = False
        if not user_service(self).update_user(conn, user_id, **update):
            raise ApiError(503, "unavailable", "not_saved")
        if role != row.get("role"):
            changes.append(f"role={role}")
        if active != bool(row.get("active")):
            changes.append("active" if active else "inactive")
        if display_name != (row.get("display_name") or ""):
            changes.append("display name")
        if authentik_username != (row.get("authentik_username") or ""):
            changes.append(f"authentik={authentik_username or '-'}")
        if password:
            from aird.db.sessions import revoke_all_sessions

            revoke_all_sessions(conn, username)
            changes.append("password set")
        if not active and bool(row.get("active")):
            from aird.db.sessions import revoke_all_sessions

            revoke_all_sessions(conn, username)
        self.audit("admin_update_user", f"user={username} " + (", ".join(changes) or "no change"))
        self.send_json(_detail(self, user_id))

    def delete(self, user_id_text: str) -> None:
        conn = self.conn
        user_id = int(user_id_text)
        row = _row(self, user_id)
        username = str(row.get("username") or "")
        if username == self.username:
            raise ApiError(409, "conflict", "self_delete")
        if row.get("role") == "admin" and bool(row.get("active")) and _active_admins(conn) <= 1:
            raise ApiError(409, "conflict", "last_admin")
        if not user_service(self).delete_user(conn, user_id):
            raise ApiError(404, "not_found", "user")
        try:
            from aird.db.sessions import revoke_all_sessions

            revoke_all_sessions(conn, username)
        except Exception:
            logger.warning("sessions of deleted user %s were not removed", username, exc_info=True)
        self.audit("admin_delete_user", f"user={username}")
        self.send_json({"deleted": True, "username": username})

    def _check_authentik_username(self, user_id: int, name: str) -> None:
        if not name:
            return
        if len(name) > 128:
            raise ApiError(400, "bad_request", "authentik_name_long")
        if not _AUTHENTIK_RE.fullmatch(name):
            raise ApiError(400, "bad_request", "authentik_name_chars")
        from aird.db.users import get_user_by_authentik_username

        linked = get_user_by_authentik_username(self.conn, name)
        if linked is not None and int(linked["id"]) != int(user_id):
            raise ApiError(409, "conflict", "authentik_name_taken")

    def _change_email(self, row: dict[str, Any], email: str) -> None:
        from aird.core.authentik_directory import AuthentikError, client_from_conn, directory_enabled
        from aird.core.directory_users import change_account_email

        conn = self.conn
        try:
            client = None
            if directory_enabled(conn) and row.get("authentik_username"):
                client = client_from_conn(conn)
            change_account_email(conn, client, row, email)
        except (ValueError, AuthentikError) as exc:
            message = str(exc)
            raise refuse(message, 409 if message == "Email already used" else 400) from None


class ResetPasswordHandler(AdminJsonHandler):
    """POST /api/admin/users/<id>/reset-password: a one-time password, shown once.

    The person must choose a new one when they next sign in, and every session
    they had is signed out.
    """

    def post(self, user_id_text: str) -> None:
        conn = self.conn
        user_id = int(user_id_text)
        row = _row(self, user_id)
        username = str(row.get("username") or "")
        if _password_url(conn):
            raise ApiError(409, "conflict", "managed_by_authentik")
        if username in TOKEN_USERNAMES:
            raise ApiError(409, "conflict", "token_account")
        temporary = secrets.token_urlsafe(32)
        if not user_service(self).update_user(conn, user_id, password=temporary, must_change_password=True):
            raise ApiError(503, "unavailable", "not_saved")
        from aird.db.sessions import revoke_all_sessions

        signed_out = revoke_all_sessions(conn, username)
        self.audit("admin_password_reset", f"user={username} signed out {signed_out} session(s)")
        self.send_json({"username": username, "password": temporary})


def routes() -> list[tuple[str, type]]:
    return [
        (r"/api/admin/users", UsersHandler),
        (r"/api/admin/users/create-options", CreateOptionsHandler),
        (r"/api/admin/users/([0-9]{1,12})", UserHandler),
        (r"/api/admin/users/([0-9]{1,12})/reset-password", ResetPasswordHandler),
    ]
