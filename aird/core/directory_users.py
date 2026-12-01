"""Admin creation of an Authentik user and the matching AirD user."""

from __future__ import annotations

import logging

from aird.core.authentik_directory import (
    AuthentikError,
    parse_attributes,
    valid_path,
)
from aird.db.invites import email_on_user, normalize_email, set_user_email, valid_username
from aird.db.users import create_user, delete_user, set_authentik_username
from aird.email.resolve import looks_like_email

logger = logging.getLogger(__name__)

USER_TYPES = ("internal", "external", "service_account")


def create_linked_user(
    conn,
    client,
    *,
    username: str,
    password: str,
    role: str,
    name: str,
    email: str,
    is_active: bool,
    path: str,
    user_type: str,
    groups: list[str],
    roles: list[str],
    attributes_raw: str,
    confirm_superuser: bool,
    known_groups: list[dict],
    known_roles: list[dict],
) -> tuple[dict, str]:
    """Create Authentik first. Return the AirD user and a one-time token.

    The token is empty except for a service account. On any later failure the
    Authentik user is deleted.
    """
    if user_type not in USER_TYPES:
        raise ValueError("Choose a user type")
    if not valid_username(username):
        raise ValueError("Username can only contain letters, numbers, underscores, and hyphens")
    display = (name or "").strip() or username
    if len(display) > 150:
        raise ValueError("Display name is too long")
    address = normalize_email(email)
    if user_type != "service_account":
        if not looks_like_email(address):
            raise ValueError("Enter one valid email address")
    elif address and not looks_like_email(address):
        raise ValueError("Enter one valid email address")
    if address and email_on_user(conn, address):
        raise ValueError("Email already used")
    folder = valid_path(path)
    attributes = parse_attributes(attributes_raw)
    allowed_groups = {str(item.get("pk")): item for item in known_groups}
    allowed_roles = {str(item.get("pk")) for item in known_roles}
    chosen_groups = [item for item in groups if item in allowed_groups]
    chosen_roles = [item for item in roles if item in allowed_roles]
    super_ids = {
        pk for pk, item in allowed_groups.items() if item.get("is_superuser")
    }
    if set(chosen_groups) & super_ids and not confirm_superuser:
        raise ValueError("Confirm adding a superuser group")

    created_pk = None
    token = ""
    try:
        if user_type == "service_account":
            service = client.create_service_account(username)
            created_pk = int(service["user_pk"])
            token = str(service.get("token") or "")
            patch = {
                "name": display,
                "is_active": is_active,
                "path": folder,
                "groups": chosen_groups,
                "attributes": attributes,
            }
            if address:
                patch["email"] = address
            if chosen_roles:
                patch["roles"] = chosen_roles
            client.update_user(created_pk, patch)
        else:
            body = {
                "username": username,
                "name": display,
                "is_active": is_active,
                "email": address,
                "path": folder,
                "type": user_type,
                "groups": chosen_groups,
                "roles": chosen_roles,
                "attributes": attributes,
            }
            created = client.create_user(body)
            created_pk = int(created["pk"])
            if user_type == "internal":
                client.set_password(created_pk, password)
    except (AuthentikError, ValueError, TypeError, KeyError) as exc:
        if created_pk is not None:
            _delete_quiet(client, created_pk)
        if isinstance(exc, AuthentikError):
            raise
        raise ValueError("Authentik did not create the user") from exc

    aird_user = None
    try:
        aird_user = create_user(conn, username, password, role=role)
        set_authentik_username(conn, int(aird_user["id"]), username)
        if address:
            set_user_email(conn, int(aird_user["id"]), address)
    except Exception as exc:
        if aird_user and aird_user.get("id"):
            delete_user(conn, int(aird_user["id"]))
        _delete_quiet(client, created_pk)
        if isinstance(exc, ValueError):
            raise
        raise ValueError("AirD account was not created") from exc
    return aird_user, token


def change_account_email(conn, client, user: dict, email: str) -> None:
    address = normalize_email(email)
    if not looks_like_email(address):
        raise ValueError("Enter one valid email address")
    authentik_name = str(user.get("authentik_username") or "").strip()
    if client is not None and authentik_name:
        remote = client.get_user(authentik_name)
        if not isinstance(remote, dict) or remote.get("pk") is None:
            raise ValueError("Authentik user was not found")
        client.update_user(int(remote["pk"]), {"email": address})
    set_user_email(conn, int(user["id"]), address)


def _delete_quiet(client, user_pk: int | None) -> None:
    if user_pk is None:
        return
    try:
        client.delete_user(int(user_pk))
    except AuthentikError:
        logger.warning("Authentik user %s was not deleted after a failed create", user_pk)
