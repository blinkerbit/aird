"""WebAuthn relying-party configuration."""

from __future__ import annotations

import os
from urllib.parse import urlparse

from aird.core.security import effective_request_endpoint


def _origin_host(origin: str) -> str:
    return (urlparse(origin).hostname or "").lower()


def resolve_webauthn_config(handler) -> tuple[str, str, list[str]]:
    """Return (rp_id, rp_name, allowed_origins)."""
    host, port, protocol = effective_request_endpoint(handler)
    rp_name = os.environ.get("AIRD_WEBAUTHN_RP_NAME", "").strip() or "Aird"
    origin_env = os.environ.get("AIRD_WEBAUTHN_ORIGIN", "").strip()
    if origin_env:
        origins = [part.strip() for part in origin_env.split(",") if part.strip()]
    else:
        if port in (80, 443):
            origins = [f"{protocol}://{host}"]
        else:
            origins = [f"{protocol}://{host}:{port}"]
    allowed = {_origin_host(origin) for origin in origins}
    configured = os.environ.get("AIRD_WEBAUTHN_RP_ID", "").strip()
    # Each public name keeps its own passkeys. One RP id cannot cover both.
    if len(allowed) > 1 and host.lower() in allowed:
        rp_id = host
    else:
        rp_id = configured or host
    return rp_id, rp_name, origins
