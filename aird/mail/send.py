"""System mail (backup codes and password resets) through Stalwart submission."""

from __future__ import annotations

import logging
import smtplib
from email.message import EmailMessage

from aird.mail.settings import smtp_settings

logger = logging.getLogger(__name__)


def send_system(
    recipient: str,
    subject: str,
    body: str,
    *,
    html_body: str | None = None,
    reply_to: str = "",
    calendar_ics: str | None = None,
) -> bool:
    cfg = smtp_settings()
    if not cfg:
        logger.warning("System mail is not configured")
        return False
    message = EmailMessage()
    message["From"] = cfg["sender"]
    message["To"] = recipient
    message["Subject"] = subject
    if reply_to:
        message["Reply-To"] = reply_to
    message.set_content(body)
    if html_body:
        message.add_alternative(html_body, subtype="html")
    if calendar_ics:
        message.add_attachment(
            calendar_ics,
            subtype="calendar",
            filename="invite.ics",
            params={"method": "REQUEST"},
        )
    try:
        if cfg["ssl"]:
            client = smtplib.SMTP_SSL(cfg["host"], cfg["port"], timeout=30)
        else:
            client = smtplib.SMTP(cfg["host"], cfg["port"], timeout=30)
        with client as smtp:
            smtp.ehlo("aird")
            if not cfg["ssl"]:
                smtp.starttls()
                smtp.ehlo("aird")
            smtp.login(cfg["user"], cfg["password"])
            smtp.send_message(message)
    except (OSError, smtplib.SMTPException):
        logger.warning("System mail to a backup address was not accepted", exc_info=True)
        return False
    return True


def send_from_mailbox(
    conn,
    username: str,
    recipient: str,
    subject: str,
    body: str,
    *,
    calendar_ics: str | None = None,
) -> bool:
    """Send as the person, from the mailbox they open. Not from noreply."""
    from aird.mail.identity import delivery_mailbox

    cfg = smtp_settings()
    row = delivery_mailbox(conn, username)
    sender = str((row or {}).get("address") or "")
    secret = str((row or {}).get("service_secret") or "")
    if not cfg or not sender or not secret:
        logger.warning("No mailbox to send as %s", username)
        return False
    message = EmailMessage()
    message["From"] = sender
    message["To"] = recipient
    message["Subject"] = subject
    message.set_content(body)
    if calendar_ics:
        message.add_attachment(
            calendar_ics,
            subtype="calendar",
            filename="invite.ics",
            params={"method": "REQUEST"},
        )
    try:
        if cfg["ssl"]:
            client = smtplib.SMTP_SSL(cfg["host"], cfg["port"], timeout=30)
        else:
            client = smtplib.SMTP(cfg["host"], cfg["port"], timeout=30)
        with client as smtp:
            smtp.ehlo("aird")
            if not cfg["ssl"]:
                smtp.starttls()
                smtp.ehlo("aird")
            smtp.login(sender, secret)
            smtp.send_message(message)
    except (OSError, smtplib.SMTPException):
        logger.warning("Invite from %s was not accepted", sender, exc_info=True)
        return False
    return True
