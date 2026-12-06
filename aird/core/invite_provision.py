"""Create an AirD user only after Authentik confirms the invite finished."""

from __future__ import annotations

import logging
import secrets

from aird.core.authentik_directory import AuthentikError, password_is_set
from aird.db.invites import (
    claim_enrolled,
    normalize_email,
    revert_enrolled,
    sent_invite_for_email,
    set_user_email,
    username_taken,
    valid_username,
)
from aird.db.users import create_user, delete_user, set_authentik_username

logger = logging.getLogger(__name__)


def provision_enrolled(conn, client, username: str) -> str | None:
    """Link a finished enrollment. Return an error string, or None.

    The webhook body is only a username hint. The user record is read again
    from Authentik before any AirD account is created.
    """
    name = (username or "").strip()
    if not valid_username(name):
        return "Username cannot be used for an AirD account"
    try:
        remote = client.get_user(name)
    except AuthentikError as exc:
        return str(exc)
    if not isinstance(remote, dict):
        return "Authentik user was not found"
    if not password_is_set(remote):
        return "Enrollment is not finished"
    email = normalize_email(str(remote.get("email") or ""))
    invite = sent_invite_for_email(conn, email)
    if invite is None:
        return "No open invite for that email"
    try:
        pk = int(remote.get("pk"))
    except (TypeError, ValueError):
        return "Authentik user was not found"
    try:
        confirmed = client.email_confirmed(pk, email)
    except AuthentikError as exc:
        return str(exc)
    if not confirmed:
        return "Email is not verified"
    if username_taken(conn, name):
        return "That username already has an AirD account"
    if not claim_enrolled(conn, int(invite["id"]), name):
        return "Invite was already used"
    created = None
    try:
        created = create_user(conn, name, secrets.token_urlsafe(32), role="user")
        set_authentik_username(conn, int(created["id"]), name)
        set_user_email(conn, int(created["id"]), email)
    except Exception:
        logger.warning("AirD user was not created for invite %s", invite["id"])
        if created and created.get("id"):
            delete_user(conn, int(created["id"]))
        revert_enrolled(conn, int(invite["id"]), name)
        return "AirD account was not created"
    invite_pk = str(invite.get("authentik_invite_id") or "")
    if invite_pk:
        try:
            client.delete_invitation(invite_pk)
        except AuthentikError:
            logger.warning("Authentik invitation %s was not deleted", invite_pk)
    return None
