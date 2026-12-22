"""Create an AirD user only after Authentik confirms the invite finished."""

from __future__ import annotations

import logging
import secrets

from aird.core.authentik_directory import AuthentikError, password_is_set
from aird.db.invites import (
    claim_enrolled,
    invite_is_estate,
    normalize_email,
    revert_enrolled,
    sent_invite_for_email,
    set_user_email,
    username_taken,
    valid_username,
)
from aird.db.users import create_user, delete_user, set_authentik_username

logger = logging.getLogger(__name__)

ALREADY_LINKED = "That Authentik account is already linked to AirD"
INVITE_USED = "Invite was already used"
# These mean the work was done earlier, so Authentik may treat them as success.
DONE_ERRORS = frozenset({ALREADY_LINKED, INVITE_USED})

# Names a new person may not take: role mailboxes and system accounts.
RESERVED_USERNAMES = frozenset(
    {
        "abuse",
        "admin",
        "administrator",
        "aird",
        "akadmin",
        "api",
        "authentik",
        "billing",
        "contact",
        "help",
        "hostmaster",
        "info",
        "invites",
        "mail",
        "mailer-daemon",
        "no-reply",
        "nobody",
        "noreply",
        "postmaster",
        "root",
        "sales",
        "security",
        "support",
        "system",
        "webmaster",
        "www",
    }
)


def _reserved(name: str) -> bool:
    """A role or system name, or the site's own name (the mail domain's first label)."""
    from aird.mail.settings import site_label

    low = name.lower()
    return low in RESERVED_USERNAMES or low == site_label()


def username_available(conn, username: str) -> bool:
    """May a new person take this username in Authentik?

    No: when it breaks the username rules, is reserved, belongs to an AirD
    account (by AirD name or by Authentik link), or is an existing mailbox.
    Raises when the mail server cannot be asked, so callers can fail closed.
    """
    name = (username or "").strip()
    if not valid_username(name) or _reserved(name):
        return False
    if username_taken(conn, name) or _linked_elsewhere(conn, name):
        return False
    return not _mailbox_exists(name)


def _linked_elsewhere(conn, name: str) -> bool:
    import sqlite3

    try:
        row = conn.execute(
            "SELECT 1 FROM users WHERE authentik_username = ? COLLATE NOCASE", (name,)
        ).fetchone()
    except sqlite3.Error:
        return False
    return row is not None


def _mailbox_exists(name: str) -> bool:
    """True when name@domain is already a mailbox, shared mailbox, or alias."""
    from aird.mail.address import mailbox_address
    from aird.mail.settings import stalwart_configured
    from aird.mail.stalwart import StalwartError, client_from_env

    address = mailbox_address(name)
    if not address or not stalwart_configured():
        return False
    client = client_from_env()
    if client is None:
        raise StalwartError("mail server is not configured")
    return client.address_in_use(address)


def provision_enrolled(conn, client, username: str) -> str | None:
    """Link a finished enrollment. Return an error string, or None.

    The webhook body is only a username hint. The user record is read again
    from Authentik before any AirD account is created.
    """
    from aird.db.users import get_user_by_authentik_username

    name = (username or "").strip()
    if not valid_username(name):
        return "Username cannot be used for an AirD account"
    if get_user_by_authentik_username(conn, name) is not None:
        return ALREADY_LINKED
    if _reserved(name):
        return "That username is reserved"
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
        return INVITE_USED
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
    estate = invite_is_estate(conn, int(invite["id"]))
    if estate:
        _set_up_estate(conn, name)
    _welcome(name, str(remote.get("name") or ""), email, estate)
    return None


def _set_up_estate(conn, username: str) -> None:
    """Storage quota and a mailbox for the new account. Failures stay warnings.

    The person already has an Authentik account at this point, so a mail or
    quota problem must not undo it; an admin can fix it afterwards.
    """
    from aird.db.quota import set_user_quota
    from aird.email.invite_letters import ESTATE_QUOTA_BYTES

    try:
        set_user_quota(conn, username, ESTATE_QUOTA_BYTES)
    except Exception:
        logger.warning("Quota was not set for %s", username, exc_info=True)
    try:
        from aird.mail import provision

        # Never hand a new person a mailbox that already exists.
        if _mailbox_exists(username):
            logger.warning("Mailbox for %s already exists; not attached", username)
            return
        provision.ensure_oidc_mailbox(conn, username)
    except Exception:
        logger.warning("Mailbox was not created for %s", username, exc_info=True)


def _welcome(username: str, name: str, email: str, estate: bool) -> None:
    try:
        from aird.email.invite_letters import welcome_letter
        from aird.mail.send import send_system

        first = (name or "").strip().split(" ")[0] if name else ""
        subject, text, html = welcome_letter(
            first_name=first, username=username, estate=estate, email=email
        )
        send_system(email, subject, text, html_body=html)
    except Exception:
        logger.warning("Welcome letter was not sent to %s", username, exc_info=True)
