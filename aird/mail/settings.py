"""Mail settings for the single-node myaird.com deployment."""

from __future__ import annotations

import os

MAIL_DOMAIN_DEFAULT = "myaird.com"
PUBLIC_HOST_DEFAULT = "mail.myaird.com"
SERVER_HOST_DEFAULT = "mail.pothukuchi.com"
MAIL_QUOTA_BYTES = 2 * 1024 * 1024 * 1024
OUTBOUND_PER_DAY = 10
SUPPORT_LOCAL = "admin"
SYSTEM_LOCAL = "noreply"


def mail_domain() -> str:
    return (os.environ.get("AIRD_MAIL_DOMAIN") or MAIL_DOMAIN_DEFAULT).strip().lower()


def public_host() -> str:
    return (os.environ.get("AIRD_MAIL_PUBLIC_HOST") or PUBLIC_HOST_DEFAULT).strip().lower()


def server_host() -> str:
    return (os.environ.get("AIRD_MAIL_SERVER_HOST") or SERVER_HOST_DEFAULT).strip().lower()


def support_address() -> str:
    return f"{SUPPORT_LOCAL}@{mail_domain()}"


def system_address() -> str:
    return f"{SYSTEM_LOCAL}@{mail_domain()}"


def stalwart_url() -> str:
    return (os.environ.get("AIRD_STALWART_URL") or "").strip().rstrip("/")


def stalwart_token() -> str:
    return (os.environ.get("AIRD_STALWART_TOKEN") or "").strip()


def stalwart_configured() -> bool:
    return bool(stalwart_url() and stalwart_token())


def mail_secret() -> str:
    return (os.environ.get("AIRD_MAIL_SECRET") or os.environ.get("AIRD_JWT_SECRET") or "").strip()


def smtp_settings() -> dict | None:
    host = (os.environ.get("AIRD_MAIL_SMTP_HOST") or "").strip()
    user = (os.environ.get("AIRD_MAIL_SMTP_USER") or "").strip()
    password = os.environ.get("AIRD_MAIL_SMTP_PASSWORD") or ""
    if not host or not user or not password:
        return None
    port = int(os.environ.get("AIRD_MAIL_SMTP_PORT") or "465")
    sender = (os.environ.get("AIRD_MAIL_SMTP_FROM") or system_address()).strip()
    return {
        "host": host,
        "port": port,
        "user": user,
        "password": password,
        "sender": sender,
        "ssl": port == 465,
    }
