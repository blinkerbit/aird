"""CSP connect-src extras for browser plugins that call third-party HTTPS APIs."""

from __future__ import annotations


def connect_src() -> str:
    wide = False
    try:
        from aird.plugins.gitlab import is_gitlab_enabled

        wide = wide or is_gitlab_enabled()
    except Exception:
        pass
    try:
        from aird.plugins.onedrive_browser import is_onedrive_browser_enabled

        wide = wide or is_onedrive_browser_enabled()
    except Exception:
        pass
    livekit = ""
    try:
        from aird.plugins.calls import is_calls_enabled
        from aird.plugins.calls.config import livekit_ws_origin

        if is_calls_enabled():
            origin = livekit_ws_origin()
            if origin:
                livekit = f" {origin}"
            # Krisp model files. Blur and virtual backgrounds stay on this origin.
            livekit += " https://integrations.livekit.io"
    except Exception:
        pass
    gifs = ""
    try:
        from aird.plugins.chat.klipy import MEDIA_ORIGINS, api_key

        if api_key():
            # The page reads a GIF's frame times and stills. No other third party is added.
            gifs = f" {MEDIA_ORIGINS}"
    except Exception:
        pass
    if wide:
        return f"'self' https: http://127.0.0.1:* http://localhost:*{livekit}"
    return f"'self'{livekit}{gifs}"


def script_src(nonce: str) -> str:
    """Same-origin scripts, plus call effects that compile WebAssembly and a blob worklet."""
    extra = ""
    try:
        from aird.plugins.calls import is_calls_enabled

        if is_calls_enabled():
            extra = " blob: 'wasm-unsafe-eval'"
    except Exception:
        pass
    return f"'self' 'nonce-{nonce}'{extra}"


def worker_src() -> str:
    """Krisp starts its noise-filter worker from a blob URL."""
    try:
        from aird.plugins.calls import is_calls_enabled

        if is_calls_enabled():
            return "'self' blob:"
    except Exception:
        pass
    return "'self'"
