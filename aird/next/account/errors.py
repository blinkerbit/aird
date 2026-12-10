"""Turn the old forms' English error messages into stable codes for the web app.

The profile and admin forms call functions in ``aird/core`` and ``aird/mail``
that answer with a sentence ("Enter a valid email address."). The JSON
endpoints answer ``400 {"error": "bad_request", "detail": <code>}`` instead, so
the app can say it in the person's language. A code may carry one number after
a colon (``code_wrong:2``, two tries left). Messages this table doesn't know
become ``failed`` and are logged, so a reworded message shows up in the logs
rather than as English text in a translated page.
"""

from __future__ import annotations

import logging
import re

from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

#: Exact messages -> code.
EXACT: dict[str, str] = {
    # aird.core.recovery_email
    "Enter a valid email address.": "email_invalid",
    "That is already your recovery email.": "email_same",
    "That email belongs to another account.": "email_taken",
    "Wait a minute before sending another code.": "wait_a_minute",
    "The code could not be sent. Check the address and try again.": "send_failed",
    "Send a code first.": "no_code_sent",
    "Too many wrong codes. Send a new code.": "too_many_codes",
    "That code has expired. Send a new one.": "code_expired",
    "Account not found.": "not_found",
    "Your account is not linked to a sign-in account yet. Ask an admin.": "not_linked",
    "Could not update your sign-in account. Try again in a minute.": "authentik_down",
    # aird.mail.app_passwords
    "You don't have an Aird mailbox yet.": "no_mailbox",
    "The mail server did not answer. Try again in a minute.": "mail_down",
    "That app password was not found.": "not_found",
    # aird.db.invites (nominations) and set_user_email
    "Enter one valid email address": "email_invalid",
    "That email is already invited or already has an account": "email_taken",
    "You already have several nominations waiting for an admin": "too_many_pending",
    "Email already used": "email_taken",
    # aird.mail.actions (calendar copies)
    "Enter an https calendar address.": "url_invalid",
    "Enter the username and password for that calendar.": "login_missing",
    "The server is not ready to store calendar passwords.": "not_ready",
    # aird.core.security.validate_password
    "Password must be at least 12 characters long.": "password_short",
    "Password must contain at least one uppercase letter.": "password_upper",
    "Password must contain at least one lowercase letter.": "password_lower",
    "Password must contain at least one number.": "password_digit",
    "Password must contain at least one special character.": "password_special",
}

#: Messages with a variable part -> (pattern, code); the first group, if any, is the number.
PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^Use an address outside .+, so it still works if Aird mail does not\.$"), "email_own_domain"),
    (re.compile(r"^That code is not right\. (\d+) tries? left\.$"), "code_wrong"),
)


def code_for(message: str | None) -> str:
    """The stable code for an old form's error *message*."""
    text = (message or "").strip()
    if not text:
        return "failed"
    if text in EXACT:
        return EXACT[text]
    for pattern, code in PATTERNS:
        found = pattern.match(text)
        if found:
            return f"{code}:{found.group(1)}" if found.groups() else code
    logger.info("no code for form message %r; answering 'failed'", text)
    return "failed"


def refuse(message: str | None, status: int = 400) -> ApiError:
    """An ApiError for an old form's error *message* (raise it)."""
    error = {403: "forbidden", 404: "not_found", 409: "conflict", 429: "rate_limited", 503: "unavailable"}.get(status, "bad_request")
    return ApiError(status, error, code_for(message))
