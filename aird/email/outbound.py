"""One invitation message through the local relay. The relay holds the Brevo key."""

from __future__ import annotations

import smtplib
from email.message import EmailMessage


class DeliveryError(RuntimeError):
    pass


def invite_url(public_base: str, slug: str, invite_pk: str) -> str:
    base = (public_base or "").rstrip("/")
    flow = (slug or "").strip().strip("/")
    token = (invite_pk or "").strip()
    if not base or not flow or not token:
        raise DeliveryError("Invite link is incomplete")
    # After sign-up Authentik signs the person in; send them into Aird.
    return f"{base}/if/flow/{flow}/?itoken={token}&next=%2Ffiles%2F"


def invite_body(link: str) -> str:
    return (
        "You have been invited to Aird.\n\n"
        "Open this link to choose a username, confirm this email address, "
        "and set a password. The link expires in 72 hours.\n\n"
        f"{link}\n\n"
        "This email cannot be changed after it is set. Ask an admin to change it. "
        "Changing it yourself is planned for a later version of Aird.\n"
    )


def submit_to_relay(
    relay: dict,
    sender: str,
    recipient: str,
    subject: str,
    body: str,
    *,
    html_body: str | None = None,
) -> None:
    message = EmailMessage()
    message["From"] = sender
    message["To"] = recipient
    message["Subject"] = subject
    message.set_content(body)
    if html_body:
        message.add_alternative(html_body, subtype="html")
    try:
        with smtplib.SMTP("127.0.0.1", int(relay["port"]), timeout=30) as smtp:
            smtp.ehlo("aird")
            smtp.login(relay["username"], relay["password"])
            smtp.send_message(message)
    except (OSError, smtplib.SMTPException) as exc:
        raise DeliveryError("The invitation email was not accepted") from exc
