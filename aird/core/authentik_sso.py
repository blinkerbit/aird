"""Authentik auto-login config and the login decision.

Auto-login proceeds when the setting is on and the username header is an
existing active AIRD user. A stored shared secret must still match. If none
is stored, the username header is enough. It never creates users.

With ``local_login`` off, Authentik is the only way in: AIRD's own password,
access-token and passkey sign-in only work for requests made on the server
itself (an emergency admin login over SSH).
"""

from __future__ import annotations

import logging
import re
import secrets
from urllib.parse import quote

from aird.db.config import load_json_server_config, save_json_server_config

logger = logging.getLogger(__name__)

CONFIG_KEY = "authentik_sso"
DEFAULT_USERNAME_HEADER = "X-authentik-username"
DEFAULT_NAME_HEADER = "X-authentik-name"
# End the Authentik user session, then the proxy cookie, then land on Aird login.
# Nested query values must be encoded or sign_out drops the final redirect.
_LOGOUT_LANDING = "/login?logged_out=1"
_OUTPOST_SIGN_OUT = "/outpost.goauthentik.io/sign_out?rd=" + quote(
    _LOGOUT_LANDING, safe=""
)
DEFAULT_LOGOUT_URL = (
    "/flows/-/default/invalidation/?next=" + quote(_OUTPOST_SIGN_OUT, safe="")
)
DEFAULT_PASSWORD_URL = "/if/flow/default-password-change/"
SECRET_HEADER = "X-Aird-Authentik-Secret"
ACTION_FORM = "form"
ACTION_FORBIDDEN = "forbidden"
ACTION_SESSION = "session"
_LOGOUT_URL_MAX_LEN = 512

ACCESS_DENIED_HTML = (
    "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\">"
    "<title>Access denied</title></head>"
    "<body><p>Access is not allowed.</p></body></html>"
)

_HEADER_RE = re.compile(r"^X-[A-Za-z0-9][A-Za-z0-9_-]{0,120}$")
_SECRET_MAX_LEN = 512


class AuthentikLoginDecision:
    def __init__(self, action: str, user: dict | None = None):
        self.action = action
        self.user = user


def validate_username_header(name: str) -> str:
    """Accept only an X-* header name. Cookie and Authorization are rejected."""
    cleaned = (name or "").strip()
    if cleaned[:1] in {"x", "X"}:
        cleaned = "X" + cleaned[1:]
    if not _HEADER_RE.fullmatch(cleaned):
        raise ValueError("Username header must be an X-* header name")
    if cleaned.lower() == SECRET_HEADER.lower():
        raise ValueError("Username header must be an X-* header name")
    return cleaned


def _accept_redirect_url(value, fallback: str, label: str) -> str:
    if value is None or (isinstance(value, str) and not value.strip()):
        return fallback
    if not isinstance(value, str):
        raise ValueError(f"{label} must be a string")
    cleaned = value.strip()
    if len(cleaned) > _LOGOUT_URL_MAX_LEN:
        raise ValueError(f"{label} is too long")
    if not (
        (cleaned.startswith("/") and not cleaned.startswith("//"))
        or cleaned.startswith("https://")
        or cleaned.startswith("http://")
    ):
        raise ValueError(f"{label} must be a path or http(s) URL")
    return cleaned


def _stored_password_url(cfg: dict | None) -> str:
    raw = (cfg or {}).get("password_url")
    try:
        return _accept_redirect_url(raw, DEFAULT_PASSWORD_URL, "Password URL")
    except ValueError:
        return DEFAULT_PASSWORD_URL


def _stored_logout_url(cfg: dict | None) -> str:
    raw = (cfg or {}).get("logout_url")
    try:
        return _accept_redirect_url(raw, DEFAULT_LOGOUT_URL, "Logout URL")
    except ValueError:
        return DEFAULT_LOGOUT_URL


def default_authentik_sso() -> dict:
    return {
        "enabled": False,
        "username_header": DEFAULT_USERNAME_HEADER,
        "name_header": DEFAULT_NAME_HEADER,
        "logout_url": DEFAULT_LOGOUT_URL,
        "password_url": DEFAULT_PASSWORD_URL,
        "secret": "",
        "local_login": True,
    }


def public_authentik_sso(config: dict | None) -> dict:
    """Admin view. Never includes the raw secret."""
    cfg = config or {}
    header = str(cfg.get("username_header") or DEFAULT_USERNAME_HEADER)
    try:
        header = validate_username_header(header)
    except ValueError:
        header = DEFAULT_USERNAME_HEADER
    return {
        "enabled": bool(cfg.get("enabled")),
        "username_header": header,
        "name_header": _stored_name_header(cfg),
        "logout_url": _stored_logout_url(cfg),
        "password_url": _stored_password_url(cfg),
        "secret_set": bool(cfg.get("secret")),
        "local_login": _stored_local_login(cfg),
    }


def load_authentik_sso(conn) -> dict:
    raw = load_json_server_config(conn, CONFIG_KEY) if conn is not None else {}
    header = str(raw.get("username_header") or DEFAULT_USERNAME_HEADER).strip()
    try:
        header = validate_username_header(header)
    except ValueError:
        header = DEFAULT_USERNAME_HEADER
    secret = raw.get("secret")
    if not isinstance(secret, str):
        secret = ""
    return {
        "enabled": bool(raw.get("enabled")),
        "username_header": header,
        "name_header": _stored_name_header(raw),
        "logout_url": _stored_logout_url(raw),
        "password_url": _stored_password_url(raw),
        "secret": secret,
        "local_login": _stored_local_login(raw),
    }


def authentik_only(conn) -> bool:
    """True when Authentik is the only way in for requests from the network."""
    cfg = load_authentik_sso(conn)
    return bool(cfg.get("enabled")) and not cfg.get("local_login", True)


def local_login_allowed(conn, request) -> bool:
    """May this request use AIRD's own password, access token, or passkey?"""
    if not authentik_only(conn):
        return True
    from aird.core.security import is_server_local_request

    return is_server_local_request(request)


def find_sso_user(conn, username: str, get_user=None) -> dict | None:
    """The AIRD account an Authentik username signs in to.

    The account linked to that Authentik username always wins. Without a
    link, an account with the same AIRD username is used only if no other
    Authentik account owns it, and never when Authentik is the only way in.
    Otherwise a new Authentik user could pick the name of someone else's
    AIRD account and be signed in as them.
    """
    from aird.db.users import get_user_by_authentik_username, get_user_by_username

    name = (username or "").strip()
    if conn is None or not name:
        return None
    linked = get_user_by_authentik_username(conn, name)
    if linked is not None:
        return linked
    if authentik_only(conn):
        logger.warning("Authentik sign-in refused: %s is not linked to an AIRD account", name)
        return None
    local = get_user_by_username(conn, name)
    if local is None or str(local.get("authentik_username") or "").strip():
        return None
    if get_user is not None:
        return get_user(name)
    return local


def post_logout_redirect_url(conn) -> str:
    """Where to send the browser after clearing the Aird session.

    When Authentik auto-login is on, end the Authentik session too so the
    next page load does not immediately re-establish an Aird session.
    """
    cfg = load_authentik_sso(conn)
    if cfg.get("enabled"):
        return _stored_logout_url(cfg)
    return "/login?logged_out=1"


def password_change_url(conn) -> str:
    """Authentik password-change flow, or empty when auto-login is off."""
    cfg = load_authentik_sso(conn)
    if not cfg.get("enabled"):
        return ""
    return _stored_password_url(cfg)


def merge_authentik_sso(current: dict, payload: dict) -> dict:
    """Merge an admin save onto the stored config. Raises ValueError to reject."""
    current = current or default_authentik_sso()
    if not isinstance(payload, dict):
        raise ValueError("Invalid Authentik settings")

    if "enabled" in payload:
        enabled = _as_bool(payload.get("enabled"))
    else:
        enabled = bool(current.get("enabled"))

    if "username_header" in payload and str(payload.get("username_header") or "").strip():
        header = validate_username_header(str(payload.get("username_header")))
    else:
        header = validate_username_header(
            str(current.get("username_header") or DEFAULT_USERNAME_HEADER)
        )

    if "name_header" in payload and str(payload.get("name_header") or "").strip():
        name_header = validate_username_header(str(payload.get("name_header")))
    else:
        name_header = _stored_name_header(current)

    secret = str(current.get("secret") or "")
    if "secret" in payload and payload.get("secret") is not None:
        submitted = payload.get("secret")
        if not isinstance(submitted, str):
            raise ValueError("Secret must be a string")
        if len(submitted) > _SECRET_MAX_LEN:
            raise ValueError("Secret is too long")
        stripped = submitted.strip()
        if stripped:
            secret = stripped

    if "logout_url" in payload:
        logout_url = _accept_redirect_url(
            payload.get("logout_url"), DEFAULT_LOGOUT_URL, "Logout URL"
        )
    else:
        logout_url = _stored_logout_url(current)

    if "password_url" in payload:
        password_url = _accept_redirect_url(
            payload.get("password_url"), DEFAULT_PASSWORD_URL, "Password URL"
        )
    else:
        password_url = _stored_password_url(current)

    if "local_login" in payload:
        local_login = _as_bool(payload.get("local_login"))
    else:
        local_login = _stored_local_login(current)

    return {
        "enabled": enabled,
        "username_header": header,
        "name_header": name_header,
        "logout_url": logout_url,
        "password_url": password_url,
        "secret": secret,
        "local_login": local_login,
    }


def save_authentik_sso(conn, payload: dict) -> dict:
    current = load_authentik_sso(conn)
    updated = merge_authentik_sso(current, payload)
    save_json_server_config(
        conn,
        CONFIG_KEY,
        {
            "enabled": updated["enabled"],
            "username_header": updated["username_header"],
            "name_header": updated["name_header"],
            "logout_url": updated["logout_url"],
            "password_url": updated["password_url"],
            "secret": updated["secret"],
            "local_login": updated["local_login"],
        },
    )
    return updated


def decide_authentik_login(config: dict, headers, lookup_user) -> AuthentikLoginDecision:
    """Return form, forbidden, or session. Does not set cookies or create users."""
    cfg = config or default_authentik_sso()
    if not cfg.get("enabled"):
        return AuthentikLoginDecision(ACTION_FORM)

    stored = cfg.get("secret") if isinstance(cfg.get("secret"), str) else ""
    if stored:
        provided = _header_value(headers, SECRET_HEADER)
        if not _secrets_match(provided, stored):
            logger.warning("Authentik auto-login rejected: shared secret missing or mismatch")
            return AuthentikLoginDecision(ACTION_FORM)

    try:
        header_name = validate_username_header(
            str(cfg.get("username_header") or DEFAULT_USERNAME_HEADER)
        )
    except ValueError:
        logger.warning("Authentik auto-login skipped: username header is not an X-* name")
        return AuthentikLoginDecision(ACTION_FORM)

    username = _header_value(headers, header_name)
    if not username:
        return AuthentikLoginDecision(ACTION_FORM)

    try:
        user = lookup_user(username) if lookup_user is not None else None
    except Exception:
        logger.warning("Authentik auto-login user lookup failed", exc_info=True)
        return AuthentikLoginDecision(ACTION_FORM)

    if not isinstance(user, dict) or not user.get("active") or not user.get("username"):
        logger.warning("Authentik auto-login denied: user missing or inactive")
        return AuthentikLoginDecision(ACTION_FORBIDDEN)

    return AuthentikLoginDecision(
        ACTION_SESSION,
        {
            "id": user.get("id"),
            "username": user.get("username"),
            "role": user.get("role") or "user",
            "active": True,
            "must_change_password": bool(user.get("must_change_password")),
        },
    )


def _stored_local_login(raw: dict | None) -> bool:
    """Missing means on, so existing installs keep their login form."""
    value = (raw or {}).get("local_login")
    if value is None:
        return True
    return _as_bool(value)


def _stored_name_header(raw: dict | None) -> str:
    raw = raw or {}
    header = str(raw.get("name_header") or DEFAULT_NAME_HEADER).strip()
    try:
        return validate_username_header(header)
    except ValueError:
        return DEFAULT_NAME_HEADER


def display_name_from_headers(config: dict, headers) -> str:
    """Authentik display name from the configured X-* header."""
    return _header_value(headers, _stored_name_header(config))


def stable_username_from_headers(config: dict, headers) -> str:
    """Authentik username, which stays put when the display name changes."""
    try:
        header_name = validate_username_header(
            str((config or {}).get("username_header") or DEFAULT_USERNAME_HEADER)
        )
    except ValueError:
        return ""
    return _header_value(headers, header_name)


def _as_bool(value) -> bool:
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "on", "yes"}
    return bool(value)


def _secrets_match(provided: str, stored: str) -> bool:
    if not provided or not stored:
        return False
    try:
        return secrets.compare_digest(provided.encode("utf-8"), stored.encode("utf-8"))
    except Exception:
        return False


def _header_value(headers, name: str) -> str:
    if not headers or not name:
        return ""
    found = None
    seen = False
    try:
        pairs = list(headers.items())
    except Exception:
        pairs = []
    target = name.lower()
    for key, item in pairs:
        if str(key).lower() == target:
            found = item
            seen = True
            break
    if not seen:
        getter = getattr(headers, "get", None)
        if getter is None:
            return ""
        found = getter(name)
        if found is None:
            return ""
    if isinstance(found, (list, tuple)):
        found = found[0] if found else ""
    if isinstance(found, (bytes, bytearray)):
        found = found.decode("utf-8", "replace")
    return str(found).strip()
