"""Send one Authentik invitation and count both the invite and the OTP."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from aird.core.authentik_directory import (
    AuthentikError,
    client_from_conn,
    directory_enabled,
    load_directory,
    load_relay,
)
from aird.db.invites import (
    INVITE_HOURS,
    insert_direct,
    invite_is_estate,
    mark_pending,
    mark_sent,
    prepare_resend,
)
from aird.email.budget import LIMIT_MESSAGE, BudgetError, release, reserve
from aird.email.invite_letters import invite_letter
from aird.email.outbound import DeliveryError, invite_url, submit_to_relay

logger = logging.getLogger(__name__)


def dispatch_invite(conn, client, invite: dict) -> str | None:
    """Send the invite. Return an error string, or None.

    The row must already be in ``sending``. Failure puts it back to pending
    and releases the reserved slots.
    """
    cfg = load_directory(conn)
    flow_id = cfg.get("flow_id") or ""
    if not flow_id:
        mark_pending(conn, int(invite["id"]))
        return "Set the enrollment flow id before sending invites"
    email = invite["email"]
    invite_pk = ""
    try:
        if not reserve(conn, email, 2):
            mark_pending(conn, int(invite["id"]))
            return LIMIT_MESSAGE
    except BudgetError:
        mark_pending(conn, int(invite["id"]))
        return LIMIT_MESSAGE
    expires = (datetime.now(timezone.utc) + timedelta(hours=INVITE_HOURS)).isoformat()
    try:
        old = str(invite.get("authentik_invite_id") or "")
        if old:
            try:
                client.delete_invitation(old)
            except AuthentikError:
                logger.warning("Previous invitation could not be revoked")
        invite_pk = client.create_invitation(
            name=f"aird-{invite['id']}",
            email=email,
            flow_id=flow_id,
            expires=expires,
        )
        flow = client.get_flow(flow_id)
        estate = invite_is_estate(conn, int(invite["id"]))
        _deliver(conn, cfg, str(flow.get("slug") or ""), invite_pk, email, estate=estate)
    except (AuthentikError, DeliveryError) as exc:
        _give_back(conn, email)
        if invite_pk:
            try:
                client.delete_invitation(invite_pk)
            except AuthentikError:
                logger.warning("Unsent invitation was not deleted")
        mark_pending(conn, int(invite["id"]))
        return str(exc)
    mark_sent(conn, int(invite["id"]), invite_pk)
    return None


def _deliver(conn, cfg: dict, slug: str, invite_pk: str, email: str, *, estate: bool) -> None:
    sender = cfg.get("from_address") or ""
    relay = load_relay(conn)
    if not sender or not relay.get("password"):
        raise DeliveryError("Set the From address and save the relay password first")
    link = invite_url(cfg.get("public_base") or "", slug, invite_pk)
    subject, text, html = invite_letter(link=link, estate=estate)
    submit_to_relay(relay, sender, email, subject, text, html_body=html)


def _client_or_pending(conn, invite: dict):
    """Authentik client, or (None, error) after putting the row back to pending."""
    if not directory_enabled(conn):
        mark_pending(conn, int(invite["id"]))
        return None, "Configure Authentik before sending invites"
    try:
        return client_from_conn(conn), None
    except AuthentikError as exc:
        mark_pending(conn, int(invite["id"]))
        return None, str(exc)


def invite_by_email(conn, email: str, admin: str, *, estate: bool = True) -> str | None:
    """An admin invites someone: one Authentik invitation by email. Error or None.

    The person picks a username and password in Authentik and confirms this
    address, which becomes their recovery email.
    """
    if not directory_enabled(conn):
        return "Configure Authentik before sending invites"
    invite = insert_direct(conn, email, admin, estate=estate)
    if invite is None:
        return "That email is already invited or already has an account"
    client, error = _client_or_pending(conn, invite)
    if error:
        return error
    return dispatch_invite(conn, client, invite)


def resend_invite(conn, invite_id: int) -> str | None:
    """Send a new Authentik invitation for an open or expired invite."""
    from aird.db.invites import get_invite

    current = get_invite(conn, invite_id)
    invite = prepare_resend(conn, invite_id)
    if invite is None:
        return "That invite cannot be sent again"
    if current and current.get("authentik_invite_id"):
        invite["authentik_invite_id"] = current["authentik_invite_id"]
    client, error = _client_or_pending(conn, invite)
    if error:
        return error
    return dispatch_invite(conn, client, invite)


def _give_back(conn, email: str) -> None:
    try:
        release(conn, email, 2)
    except BudgetError:
        logger.warning("Reserved email slots were not released")
