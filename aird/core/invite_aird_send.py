"""Send an AirD-hosted invite email through Stalwart."""

from __future__ import annotations

import logging

from aird.db.invites_aird import insert_aird_invite
from aird.email.budget import LIMIT_MESSAGE, BudgetError, release, reserve
from aird.email.invite_letters import invite_letter
from aird.mail.send import send_system
from aird.services.email_service import public_base_url

logger = logging.getLogger(__name__)


def send_aird_invite(conn, email: str, admin: str, *, estate: bool) -> str | None:
    try:
        if not reserve(conn, email, 2):
            return LIMIT_MESSAGE
    except BudgetError:
        return LIMIT_MESSAGE
    invite = insert_aird_invite(conn, email, admin, estate=estate)
    if invite is None:
        release(conn, email, 2)
        return "That email is already invited or already has an account"
    token = str(invite.pop("_plain_token", "") or "")
    if not token:
        release(conn, email, 2)
        return "Invite was not created"
    link = f"{public_base_url().rstrip('/')}/invite/{token}"
    subject, text, html = invite_letter(link=link, estate=estate)
    if not send_system(email, subject, text, html_body=html):
        release(conn, email, 2)
        return "The invitation email was not accepted"
    return None