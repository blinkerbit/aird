"""Mail settings for the single-node myaird.com deployment."""

from __future__ import annotations

import logging
import os
from pathlib import Path

logger = logging.getLogger(__name__)

_MAIL_ENV_LOADED = False

#: The production server's mail settings, with live secrets (the Stalwart admin token).
PRODUCTION_MAIL_ENV = "/opt/aird-home/mail.env"

MAIL_DOMAIN_DEFAULT = "myaird.com"
PUBLIC_HOST_DEFAULT = "mail.myaird.com"
SERVER_HOST_DEFAULT = "mail.pothukuchi.com"
MAIL_QUOTA_BYTES = 2 * 1024 * 1024 * 1024
OUTBOUND_PER_DAY = 10
SUPPORT_LOCAL = "admin"
SYSTEM_LOCAL = "noreply"


def in_linked_worktree(start: Path | None = None) -> bool:
    """Whether this code runs from a linked git worktree, that is a development copy.

    A linked worktree's top folder holds a ``.git`` file that points at the main
    repository. The production checkout holds a ``.git`` folder, and an installed
    package has neither.
    """
    here = (start or Path(__file__)).resolve()
    for folder in (here, *here.parents):
        marker = folder / ".git"
        if marker.exists():
            return marker.is_file()
    return False


def may_read_production_env() -> bool:
    """Whether this process may read the production server's mail.env on its own.

    Never in staging (``AIRD_STAGING=1``) or from a development copy, so a script
    run there can't pick up the live admin token by accident. An explicit
    ``AIRD_MAIL_ENV`` still applies everywhere.
    """
    if os.environ.get("AIRD_STAGING", "").strip() == "1":
        return False
    return not in_linked_worktree()


def _is_production_env(path: str) -> bool:
    return os.path.realpath(path) == os.path.realpath(PRODUCTION_MAIL_ENV)


def load_mail_env() -> None:
    """Read mail.env next to the data root. Existing environment variables stay."""
    global _MAIL_ENV_LOADED
    if _MAIL_ENV_LOADED:
        return
    _MAIL_ENV_LOADED = True
    paths: list[str] = []
    explicit = os.environ.get("AIRD_MAIL_ENV", "").strip()
    if explicit:
        paths.append(explicit)
    try:
        from aird import constants

        root = str(getattr(constants, "ROOT_DIR", "") or "")
        if root:
            paths.append(os.path.join(root, "mail.env"))
    except Exception:
        pass
    paths.append(PRODUCTION_MAIL_ENV)
    allowed = may_read_production_env()
    seen: set[str] = set()
    for path in paths:
        if not path or path in seen or not os.path.isfile(path):
            continue
        seen.add(path)
        if path != explicit and not allowed and _is_production_env(path):
            logger.info("Not reading %s here (staging or a development copy); set AIRD_MAIL_ENV to choose a mail.env.", path)
            continue
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                if key and key not in os.environ:
                    os.environ[key] = value.strip()
        return


def mail_domain() -> str:
    load_mail_env()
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
    load_mail_env()
    return (os.environ.get("AIRD_STALWART_URL") or "").strip().rstrip("/")


def stalwart_token() -> str:
    load_mail_env()
    return (os.environ.get("AIRD_STALWART_TOKEN") or "").strip()


def stalwart_configured() -> bool:
    return bool(stalwart_url() and stalwart_token())


def mail_secret() -> str:
    load_mail_env()
    return (os.environ.get("AIRD_MAIL_SECRET") or os.environ.get("AIRD_JWT_SECRET") or "").strip()


def smtp_settings() -> dict | None:
    load_mail_env()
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
