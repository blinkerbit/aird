"""Turn the old admin forms' English messages into stable codes for the web app.

The admin endpoints call the same functions in ``aird/core``, ``aird/db`` and
``aird/mail`` the old pages did, and those answer with a sentence. Known
sentences become a code (``username_taken``) the app says in the admin's
language. Some messages come from Authentik or the mail server and can't be
listed here; those travel as ``message:<the text>`` so the admin still reads
the reason, as the old pages showed it. Account's table
(:mod:`aird.next.account.errors`) is tried before falling back.
"""

from __future__ import annotations

import logging
import re

from aird.next.account import errors as account_errors
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

#: Exact messages -> code.
EXACT: dict[str, str] = {
    # aird.handlers.admin_handlers / aird.constants.admin (users)
    "Username and password are required": "fields_required",
    "Username is required": "username_required",
    "Username must be between 3 and 50 characters": "username_length",
    "Invalid role": "role_invalid",
    "Username can only contain letters, numbers, underscores, and hyphens": "username_chars",
    "Authentik username is too long": "authentik_name_long",
    "Authentik username has invalid characters": "authentik_name_chars",
    "That Authentik username is already linked to another AIRD user": "authentik_name_taken",
    "Display name is too long": "display_name_long",
    "Display name has invalid characters": "display_name_chars",
    # aird.db.rename_user
    "That name cannot be used as a username": "username_reserved",
    "User not found": "not_found",
    "That account cannot be renamed": "rename_locked",
    "That username is already in use": "username_taken",
    "A folder for that name already exists": "folder_exists",
    # aird.core.directory_users / authentik_directory
    "Authentik user was not found": "authentik_user_missing",
    "Choose a user type": "user_type_invalid",
    "Confirm adding a superuser group": "superuser_confirm",
    "Authentik did not create the user": "authentik_create_failed",
    "AirD account was not created": "create_failed",
    "Attributes are too long": "attributes_long",
    "Attributes must be a JSON object": "attributes_invalid",
    "Path cannot start or end with a slash": "path_slash",
    "Path cannot contain an empty segment": "path_empty_segment",
    "Path is too long": "path_long",
    "Authentik is not configured": "directory_off",
    "Authentik could not be reached": "authentik_down",
    "Authentik URL must be an http(s) address": "url_invalid",
    "Invalid Authentik settings": "settings_invalid",
    "Token is too long": "token_long",
    "Authentik URL and token are required": "directory_incomplete",
    "Authentik enrollment flow was not found": "flow_not_found",
    # invites (aird.core.invite_send, aird.handlers.invite_handlers, aird.core.invite_provision)
    "Configure Authentik before sending invites": "directory_off",
    "That invite cannot be sent again": "not_resendable",
    "That nomination is no longer pending": "not_pending",
    "Invite not found": "not_found",
    "Set the enrollment flow id before sending invites": "flow_missing",
    "Daily email limit reached. Contact an admin.": "email_budget",
    "Username cannot be used for an AirD account": "username_reserved",
    "That username is reserved": "username_reserved",
    "Enrollment is not finished": "enrollment_unfinished",
    "No open invite for that email": "no_open_invite",
    "Email is not verified": "email_unverified",
    "That username already has an AirD account": "username_taken",
    "That Authentik account is already linked to AirD": "already_linked",
    "Invite was already used": "invite_used",
    # aird.mail.shared
    "The mail server is not set up": "mail_off",
    "Authentik could not be checked. Try again": "authentik_down",
    "The mail server could not be checked. Try again": "mail_down",
    "The mail server did not create it": "mail_down",
    "It was not saved, so it was removed again": "not_saved",
    "That shared mailbox was not found": "not_found",
    "The mail server did not add them": "mail_down",
    "The mail server did not remove them": "mail_down",
    "The mail server did not delete it": "mail_down",
    "Use 1 to 64 lowercase letters, digits, dots, dashes or underscores, starting and ending with a letter or digit": "address_invalid",
    # aird.core.authentik_sso
    "Username header must be an X-* header name": "header_invalid",
    "Secret must be a string": "secret_invalid",
    "Secret is too long": "secret_long",
    # aird.core.upload_extensions
    "Invalid file extension": "extension_invalid",
    # plugins
    "Invalid plugin access scope": "scope_invalid",
    "GitLab token is required": "token_invalid",
    "OneDrive token is required": "token_invalid",
    "No device login in progress": "no_device_login",
}

#: Messages with a variable part -> (pattern, code).
PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^Username '.+' already exists$"), "username_taken"),
    (re.compile(r"^LDAP configuration '.+' already exists$"), "name_taken"),
    (re.compile(r"^Use an address at .+$"), "address_domain"),
    (re.compile(r"^.+ is kept for the system$"), "address_reserved"),
    (re.compile(r"^.+ already exists$"), "address_exists"),
    (re.compile(r"^.+ is a person's username( in Authentik)?$"), "address_person"),
    (re.compile(r"^.+ is already in use on the mail server$"), "address_in_use"),
    (re.compile(r"^.+ has no mailbox of their own yet$"), "member_no_mailbox"),
    (re.compile(r"^Type .+ to confirm$"), "confirm_mismatch"),
    (re.compile(r"^(Logout|Password) URL must be a path or http\(s\) URL$"), "url_invalid"),
    (re.compile(r"^(Logout|Password) URL is too long$"), "url_long"),
    (re.compile(r"^(Logout|Password) URL must be a string$"), "url_invalid"),
)

_STATUS_ERROR = {403: "forbidden", 404: "not_found", 409: "conflict", 429: "rate_limited", 503: "unavailable"}
_MESSAGE_MAX = 300


def code_for(message: str | None) -> str:
    """The stable code for *message*, or ``message:<text>`` when there is none."""
    text = " ".join((message or "").split())
    if not text:
        return "failed"
    if text in EXACT:
        return EXACT[text]
    for pattern, code in PATTERNS:
        if pattern.match(text):
            return code
    if text in account_errors.EXACT:
        return account_errors.EXACT[text]
    for pattern, code in account_errors.PATTERNS:
        found = pattern.match(text)
        if found:
            return f"{code}:{found.group(1)}" if found.groups() else code
    logger.info("admin: no code for %r; sending it as text", text[:120])
    return "message:" + text[:_MESSAGE_MAX]


def refuse(message: str | None, status: int = 400) -> ApiError:
    """An ApiError for an old function's error *message* (raise it)."""
    return ApiError(status, _STATUS_ERROR.get(status, "bad_request"), code_for(message))
