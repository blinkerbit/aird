"""User/account-oriented service facade."""

from __future__ import annotations

import logging
from typing import Any

from aird.db.users import (
    authenticate_user,
    assign_admin_privileges,
    create_user,
    delete_user,
    get_all_users,
    get_user_by_username,
    search_users,
    update_user,
)
from aird.db.quota import get_user_quota

logger = logging.getLogger(__name__)


def _username_for_id(conn: Any, user_id: int) -> str:
    try:
        row = conn.execute(
            "SELECT username FROM users WHERE id = ?", (user_id,)
        ).fetchone()
    except Exception:
        return ""
    if not row:
        return ""
    try:
        value = row["username"]
    except Exception:
        try:
            value = row[0]
        except Exception:
            return ""
    return value if isinstance(value, str) else ""


def _provision_mailbox(conn: Any, user: Any, password: str) -> None:
    if not isinstance(user, dict):
        return
    try:
        from aird.mail.provision import provision_user

        provision_user(conn, str(user.get("username") or ""), password)
    except Exception:
        logger.exception("mailbox was not created")


def _sync_mailbox_password(conn: Any, username: str, password: str) -> None:
    try:
        from aird.mail.provision import sync_password

        sync_password(conn, username, password)
    except Exception:
        logger.exception("mailbox password was not updated")


def _remove_mailbox(conn: Any, username: str) -> None:
    try:
        from aird.mail.provision import deprovision_user

        deprovision_user(conn, username)
    except Exception:
        logger.exception("mailbox was not removed")


class UserService:
    def search_users(self, conn: Any, query: str) -> list[dict[str, Any]]:
        return search_users(conn, query)

    def get_user(self, conn: Any, username: str) -> dict[str, Any] | None:
        return get_user_by_username(conn, username)

    def list_users(self, conn: Any) -> list[dict[str, Any]]:
        return get_all_users(conn)

    def get_user_quota(self, conn: Any, username: str) -> dict[str, Any]:
        return get_user_quota(conn, username)

    def authenticate(
        self, conn: Any, username: str, password: str
    ) -> dict[str, Any] | None:
        user = authenticate_user(conn, username, password)
        if user and password:
            try:
                from aird.mail import store
                from aird.mail.settings import stalwart_configured

                if stalwart_configured() and not store.mailbox_row(conn, username):
                    _provision_mailbox(conn, user, password)
            except Exception:
                logger.debug("lazy mailbox provision skipped", exc_info=True)
        return user

    def create_user(
        self, conn: Any, username: str, password: str, role: str = "user"
    ) -> Any:
        user = create_user(conn, username, password, role=role)
        _provision_mailbox(conn, user, password)
        return user

    def update_user(self, conn: Any, user_id: int, **kwargs: Any) -> bool:
        username = _username_for_id(conn, user_id) if kwargs.get("password") else ""
        ok = update_user(conn, user_id, **kwargs)
        if ok and username and kwargs.get("password"):
            _sync_mailbox_password(conn, username, kwargs["password"])
        return ok

    def delete_user(self, conn: Any, user_id: int) -> bool:
        username = _username_for_id(conn, user_id)
        ok = delete_user(conn, user_id)
        if ok and username:
            _remove_mailbox(conn, username)
        return ok

    def assign_admin_privileges(self, conn: Any, admin_users: list[str]) -> None:
        assign_admin_privileges(conn, admin_users)
