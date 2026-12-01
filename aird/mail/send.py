"""System mail (backup codes and password resets) through Stalwart submission."""

from __future__ import annotations

import logging
import smtplib
from email.message import EmailMessage

from aird.mail.settings import smtp_settings

logger = logging.getLogger(__name__)


def send_system(recipient: str, subject: str, body: str) -> bool:
    cfg = smtp_settings()
    if not cfg:
        logger.warning("System mail is not configured")
        return False
    message = EmailMessage()
    message["From"] = cfg["sender"]
    message["To"] = recipient
    message["Subject"] = subject
    message.set_content(body)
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
