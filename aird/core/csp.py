"""CSP connect-src extras for browser plugins that call third-party HTTPS APIs."""

from __future__ import annotations


def _e2ee_on() -> bool:
    """End-to-end encryption is switched on (the ``e2ee`` flag)."""
    try:
        from aird.next import keys

        return bool(keys.enabled())
    except Exception:
        return False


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
    # End-to-end: the page reads files it decrypted itself back from blob: URLs
    # (saving a chat file into Encrypted storage, docs/build-notes/e2ee-built-F.md).
    local = " blob:" if _e2ee_on() else ""
    if wide:
        return f"'self'{local} https: http://127.0.0.1:* http://localhost:*{livekit}"
    return f"'self'{local}{livekit}{gifs}"


def script_src(nonce: str) -> str:
    """Same-origin scripts, plus call effects that compile WebAssembly and a blob worklet.

    End-to-end encryption compiles WebAssembly too (Argon2id for passphrase
    unlock, docs/e2ee-format.md), in its worker or, when the worker can't load,
    in the page: WebAssembly only, no blob: scripts.
    """
    extra = ""
    try:
        from aird.plugins.calls import is_calls_enabled

        if is_calls_enabled():
            extra = " blob: 'wasm-unsafe-eval'"
    except Exception:
        pass
    if not extra and _e2ee_on():
        extra = " 'wasm-unsafe-eval'"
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
