"""LiveKit connection settings (env only — not stored in the browser)."""

from __future__ import annotations

import os
from urllib.parse import urlparse


def livekit_url() -> str:
    return (os.environ.get("LIVEKIT_URL") or "").strip().rstrip("/")


def livekit_client_url(request_host: str = "") -> str:
    """The signaling URL for a browser on *request_host*: LIVEKIT_URL, on the page's own site.

    A page's cross-origin policy can refuse a socket to another host, so when
    LIVEKIT_URL and the page differ only by a leading ``www.`` (example.com and
    www.example.com), the page's host is used. A LiveKit on a host of its own
    (livekit.example.com) is left as it is.
    """
    configured = livekit_url()
    host = (request_host or "").split(":")[0].strip().lower()
    parsed = urlparse(configured)
    target = (parsed.hostname or "").lower()
    if host and target and host != target and host.removeprefix("www.") == target.removeprefix("www."):
        netloc = host if parsed.port is None else f"{host}:{parsed.port}"
        return parsed._replace(netloc=netloc).geturl()
    return configured


def livekit_api_key() -> str:
    return (os.environ.get("LIVEKIT_API_KEY") or "").strip()


def livekit_api_secret() -> str:
    return (os.environ.get("LIVEKIT_API_SECRET") or "").strip()


def livekit_configured() -> bool:
    return bool(livekit_url() and livekit_api_key() and livekit_api_secret())


def room_name(conversation_id: str) -> str:
    safe = "".join(c if c.isalnum() or c in "-_" else "-" for c in conversation_id)
    return f"aird-{safe}"


def call_room_name(call_id: str) -> str:
    safe = "".join(c if c.isalnum() or c in "-_" else "-" for c in call_id)
    return f"aird-call-{safe}"


def livekit_ws_origin() -> str:
    """Origin for CSP connect-src (wss/ws host)."""
    raw = livekit_url()
    if not raw:
        return ""
    parsed = urlparse(raw if "://" in raw else f"https://{raw}")
    if not parsed.scheme or not parsed.netloc:
        return ""
    return f"{parsed.scheme}://{parsed.netloc}"
