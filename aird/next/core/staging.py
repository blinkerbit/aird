"""Keep a staging Aird away from the live mail server.

A staging Aird runs from a worktree with ``AIRD_STAGING=1``. Anything that talks
to Stalwart (the gateway, the live bridge, mail timers) must call
:func:`stalwart_allowed` first: in staging it only allows a Stalwart on the
loopback address with a port from 28000 to 28999, where the throwaway staging
container listens. Outside staging it allows whatever is configured.
"""

from __future__ import annotations

import logging
import os
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

STAGING_PORTS = range(28000, 29000)
_LOOPBACK = frozenset({"127.0.0.1", "::1"})
_warned: set[str] = set()


def is_staging() -> bool:
    return os.environ.get("AIRD_STAGING", "").strip() == "1"


def stalwart_allowed(url: str | None = None) -> bool:
    """False when this is a staging Aird and *url* is not the staging Stalwart.

    *url* defaults to the configured Stalwart URL. An empty URL is never allowed
    in staging (nothing to talk to) and is left to the caller outside it.
    """
    if not is_staging():
        return True
    if url is None:
        from aird.mail.settings import stalwart_url

        url = stalwart_url()
    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port
    except ValueError:
        host, port = None, None
    allowed = host in _LOOPBACK and port is not None and port in STAGING_PORTS
    if not allowed and url not in _warned:
        _warned.add(url)
        logger.warning(
            "AIRD_STAGING=1: refusing to use Stalwart at %r (only 127.0.0.1 or ::1, ports 28000-28999)",
            url,
        )
    return allowed
