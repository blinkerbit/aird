import base64
import functools
import hmac
import ipaddress
import json
import logging
import os
import secrets
from datetime import datetime
from typing import Any, Callable, Protocol

import tornado.escape
import tornado.web
import tornado.websocket

import aird.config as config_module
from aird.core.auth_secrets import verify_auth_secret
from aird.core.csp import connect_src, script_src, worker_src
import aird.constants as constants_module
from aird.db import get_user_attributes, get_user_by_username
from aird.domain.models import (
    AccessDecision,
    AccessRequest,
    EnvironmentContext,
    ResourceAttributes,
    SubjectAttributes,
)
from aird.constants.input_limits import SAFE_NEXT_URL_MAX_LEN
from aird.handlers.constants import DB_NOT_AVAILABLE_MSG, FILES_BASE_URL
from aird.utils.util import is_feature_enabled
from aird.core.share_root import (
    creator_folder_username_from_share_field,
    login_matches_share_creator_field,
)

logger = logging.getLogger(__name__)

DISPLAY_ADMIN_TOKEN = "Admin (Token)"  # nosec B105
DISPLAY_ACCESS_TOKEN = "Access (Token)"  # nosec B105


def json_encode_for_script(value: Any) -> str:
    """JSON-encode a value for embedding directly (via ``{% raw %}``) inside an
    inline ``<script>`` block.

    Templates must not run ``json_encode`` through the default ``{{ }}``
    interpolation — Tornado's autoescaping HTML-escapes the quotes (turning
    them into ``&quot;``) and produces invalid JavaScript. Using ``{% raw %}``
    with plain ``json.dumps`` avoids that, but risks a script-tag breakout if
    an embedded string (e.g. a user-defined tag name) contains ``</script>``.
    This encodes with ``json.dumps`` and escapes ``</`` so the JSON stays
    intact and cannot terminate the enclosing script tag early.
    """
    return json.dumps(value).replace("</", "<\\/")

_PARSE_JSON_MAX_UNSET = object()


def _is_corporate_ip(ip: str | None) -> bool:
    """Return True if *ip* falls within any configured CORPORATE_IP_CIDRS."""
    if not ip:
        return False
    cidrs = getattr(constants_module, "CORPORATE_IP_CIDRS", [])
    if not cidrs:
        return False
    try:
        addr = ipaddress.ip_address(ip)
        return any(addr in ipaddress.ip_network(cidr, strict=False) for cidr in cidrs)
    except ValueError:
        return False

# Usernames that represent anonymous/token-based access (no personal folder)
_TOKEN_ONLY_USERNAMES = {"token_user", "admin_token"}


def get_user_root(handler) -> str:
    """Return the browsable directory for the current user.

    In single-user mode this is ``ROOT_DIR``. In multi-user mode it is
    ``ROOT_DIR/{username}/data`` (account folder also holds ``.aird-shares``
    and ``.aird-chats`` beside ``data``).
    """
    from aird.core.user_storage import user_data_dir_for_username

    if not constants_module.MULTI_USER:
        return constants_module.ROOT_DIR

    user = handler.get_current_user() if hasattr(handler, "get_current_user") else None
    if not user:
        return constants_module.ROOT_DIR

    username = user.get("username", "") if isinstance(user, dict) else str(user)
    if not username or username in _TOKEN_ONLY_USERNAMES:
        return constants_module.ROOT_DIR

    return user_data_dir_for_username(
        username,
        root_dir=constants_module.ROOT_DIR,
        multi_user=True,
    )


def _handler_db_conn(handler):
    """DB handle for request handlers and websockets that are not BaseHandler."""
    if isinstance(getattr(type(handler), "db_conn", None), property):
        return handler.db_conn
    settings = getattr(handler, "settings", None)
    if not hasattr(settings, "get"):
        return None
    app_ctx = settings.get("app_context")
    if app_ctx is not None:
        return getattr(app_ctx, "db_conn", None)
    return settings.get("db_conn")


def _vault_paths_allowed(handler, norm: str, client_refused, shape) -> bool:
    """Whether *handler* may resolve Encrypted storage path *norm* (see resolve_handler_rel)."""
    if getattr(handler, "vault_paths", False) is not True or shape(norm) is None:
        return False
    request = getattr(handler, "request", None)
    headers = getattr(request, "headers", None)
    agent = headers.get("User-Agent") if headers is not None else None
    return not client_refused(agent)


def resolve_handler_rel(handler, rel: str) -> tuple[str | None, str | None]:
    """Resolve a browse-relative path for the current user (mounts + personal data).

    Paths may start with ``@owner/`` to browse another user's tree when a tag
    grants read or write access to that path.

    Encrypted storage (``.aird-vault/…``, flag ``e2ee``) holds only ciphertext,
    so it resolves only for handlers that work on the ciphertext as it is and
    say so with ``vault_paths = True`` (listing, download, mkdir, delete,
    rename, move), only for the paths it keeps (``vault_shape``), and never for
    aird-cli or the Android app before ``e2ee/1``. Everything else that reads a
    file through here (edit, thumbnails, mail attach, …) gets nothing back, as
    for a path that isn't there. Never through someone else's tags.
    """
    from aird.core.browse_paths import mounts_for_username, normalize_rel, resolve_for_user, resolve_rel, split_first
    from aird.core.user_storage import is_vault_rel, user_data_dir_for_username, vault_client_refused, vault_shape
    from aird.services.user_tag_access import ACCESS_NONE, file_tag_access

    from aird.core.security import collapse_rel

    if collapse_rel(rel) is None:
        return None, None
    username = get_username_string_for_db(handler) or ""
    conn = _handler_db_conn(handler)
    norm = normalize_rel(rel)
    if is_vault_rel(norm) and not _vault_paths_allowed(handler, norm, vault_client_refused, vault_shape):
        return None, None
    first, rest = split_first(norm) if norm else ("", "")
    if first.startswith("@") and len(first) > 1 and conn is not None:
        owner = first[1:].strip()
        if is_vault_rel(rest):
            return None, None
        if owner and file_tag_access(
            conn, viewer=username, owner_username=owner, rel_path=rest
        ) != ACCESS_NONE:
            data_root = user_data_dir_for_username(
                owner,
                root_dir=constants_module.ROOT_DIR,
                multi_user=constants_module.MULTI_USER,
            )
            return resolve_rel(data_root, rest, mounts_for_username(conn, owner))
    return resolve_for_user(username, rel, get_user_root(handler), conn)


def tag_grant_file_access(handler, rel: str) -> str | None:
    """When *rel* is ``@owner/...``, return ``read`` or ``write`` for tag grant."""
    from aird.core.browse_paths import normalize_rel, split_first
    from aird.services.user_tag_access import ACCESS_NONE, file_tag_access

    norm = normalize_rel(rel)
    first, rest = split_first(norm) if norm else ("", "")
    if not first.startswith("@") or len(first) <= 1:
        return None
    owner = first[1:].strip()
    conn = _handler_db_conn(handler)
    username = get_username_string_for_db(handler) or ""
    if not conn or not owner:
        return None
    level = file_tag_access(conn, viewer=username, owner_username=owner, rel_path=rest)
    return None if level == ACCESS_NONE else level


# ---------------------------------------------------------------------------
# Decorators for common guard patterns
# ---------------------------------------------------------------------------


def require_db(method):
    """Decorator: ensures database connection is available via settings.

    If the connection is ``None`` the handler returns **500** with a JSON
    error body and the wrapped method is never called.
    """

    @functools.wraps(method)
    def wrapper(self, *args, **kwargs):
        if self.db_conn is None:
            self.set_status(500)
            self.write({"error": DB_NOT_AVAILABLE_MSG})
            return
        return method(self, *args, **kwargs)

    return wrapper


def _deny_request(handler, redirect_url, deny_status, deny_body):
    if redirect_url:
        handler.redirect(redirect_url)
    else:
        handler.set_status(deny_status)
        handler.write(deny_body)


def require_admin(
    deny_status=403,
    deny_body="Access denied",
    redirect_url=None,
):
    """Decorator factory: ensures the current user is an admin."""

    def decorator(method):
        @functools.wraps(method)
        def wrapper(self, *args, **kwargs):
            if not self.is_admin_user():
                _deny_request(self, redirect_url, deny_status, deny_body)
                return
            if is_feature_enabled("abac_engine", False):
                decision = self.check_access("admin.access")
                if decision is not None and decision.is_deny:
                    _deny_request(self, redirect_url, deny_status, deny_body)
                    return
            return method(self, *args, **kwargs)

        return wrapper

    return decorator


def _resolve_resource_path_from_args(resource_arg, args, kwargs):
    if resource_arg and resource_arg in kwargs:
        return kwargs.get(resource_arg)
    if resource_arg and args:
        return args[0] if isinstance(args[0], str) else None
    return None


def _check_and_deny_action(self, action, resource_path):
    """Return True (and write 403) if access is denied, else False."""
    if not is_feature_enabled("abac_engine", False):
        return False
    decision = self.check_access(action, resource_path=resource_path)
    if decision is not None and decision.is_deny:
        self.set_status(403)
        self.write({"error": "Access denied", "reason": decision.reason})
        return True
    return False


def require_action(action: str, resource_arg: str | None = None):
    """Decorator factory: enforces an ABAC action via the PDP.

    The decorator is a no-op when the ``abac_engine`` feature flag is
    disabled (callers fall back to the route's existing checks). When
    enabled, it builds an :class:`~aird.domain.models.AccessRequest`,
    asks the PDP, and short-circuits with HTTP 403 on deny.

    *resource_arg* names a path-like keyword argument on the wrapped
    handler method that should be treated as the resource identifier.
    Supports both sync and async handler methods.
    """
    import asyncio

    def decorator(method):
        if asyncio.iscoroutinefunction(method):
            @functools.wraps(method)
            async def async_wrapper(self, *args, **kwargs):
                resource_path = _resolve_resource_path_from_args(resource_arg, args, kwargs)
                if _check_and_deny_action(self, action, resource_path):
                    return None
                return await method(self, *args, **kwargs)

            return async_wrapper

        @functools.wraps(method)
        def sync_wrapper(self, *args, **kwargs):
            resource_path = _resolve_resource_path_from_args(resource_arg, args, kwargs)
            if _check_and_deny_action(self, action, resource_path):
                return None
            return method(self, *args, **kwargs)

        return sync_wrapper

    return decorator



def require_modify_access(
    deny_status=403,
    deny_body="Write access denied. Sign in with modify privileges.",
):
    """Decorator: ensure caller has modify/write privileges."""

    def decorator(method):
        @functools.wraps(method)
        def wrapper(self, *args, **kwargs):
            if hasattr(self, "has_modify_privileges") and self.has_modify_privileges():
                return method(self, *args, **kwargs)
            self.set_status(deny_status)
            self.write(deny_body)
            return None

        return wrapper

    return decorator


def require_feature_flag(feature_key: str, default: bool = True, *, status: int = 403, body=None):
    """Decorator: short-circuit when a feature flag is off.

    Place it closest to the handler so auth and ABAC decorators still run first.
    Async handlers stay async so ``await handler.method()`` still works.
    """
    import asyncio

    def decorator(method):
        if asyncio.iscoroutinefunction(method):

            @functools.wraps(method)
            async def async_wrapper(self, *args, **kwargs):
                if not self.require_feature(feature_key, default, status=status, body=body):
                    return None
                return await method(self, *args, **kwargs)

            return async_wrapper

        @functools.wraps(method)
        def wrapper(self, *args, **kwargs):
            if not self.require_feature(feature_key, default, status=status, body=body):
                return None
            return method(self, *args, **kwargs)

        return wrapper

    return decorator


# ---------------------------------------------------------------------------
# Mixin for WebSocket handlers using WebSocketConnectionManager
# ---------------------------------------------------------------------------


class ManagedWebSocketMixin:
    """Mixin that centralises add/remove connection-manager boiler-plate.

    Subclasses must define a class-level ``connection_manager`` attribute
    (a :class:`~aird.utils.util.WebSocketConnectionManager` instance).

    Call ``self.register_connection()`` from ``open()``; it sends the
    "connection limit exceeded" message and closes when the limit is
    reached, returning ``False`` so the caller can bail out.

    ``on_close`` is automatically handled — it calls
    ``remove_connection`` for you.  Override ``on_close`` if you need
    extra cleanup, but remember to call ``super().on_close()``.
    """

    def register_connection(self) -> bool:
        """Try to register this connection. Returns True on success."""
        if not self.connection_manager.add_connection(self):
            self.write_message(
                json.dumps(
                    {
                        "type": "error",
                        "message": "Connection limit exceeded. Please try again later.",
                    }
                )
            )
            self.close(code=1013, reason="Connection limit exceeded")
            return False
        return True

    def on_close(self):
        self.connection_manager.remove_connection(self)

    def reject_oversized_ws_message(self, message) -> bool:
        """Return True and send error if *message* exceeds WS_JSON_MESSAGE_MAX_BYTES."""
        limit = constants_module.WS_JSON_MESSAGE_MAX_BYTES
        if isinstance(message, bytes):
            nbytes = len(message)
        else:
            nbytes = len(str(message).encode("utf-8", errors="replace"))
        if nbytes > limit:
            self.write_message(
                json.dumps({"type": "error", "message": "Message too large"})
            )
            return True
        return False

    def get_current_user(self):
        # WebSocket handler doesn't have a default auth mechanism, so we explicitly call authenticate_handler
        return authenticate_handler(self)


class XSRFTokenMixin:
    """Mixin for handlers that need X-XSRFToken header support for JSON requests."""

    def check_xsrf_cookie(self):
        """Validate XSRF token from header or form field (Tornado v2 mask-safe)."""
        if bearer_authenticates(self):
            return
        provided_token = self.request.headers.get("X-XSRFToken")
        if not provided_token:
            provided_token = self.get_argument("_xsrf", None)
        if not provided_token:
            raise tornado.web.HTTPError(403, "'_xsrf' argument missing from POST")

        _, token, _ = self._decode_xsrf_token(provided_token)
        _, expected_token, _ = self._get_raw_xsrf_token()
        if not token or not expected_token:
            raise tornado.web.HTTPError(403, "'_xsrf' argument has invalid format")
        if not hmac.compare_digest(
            tornado.escape.utf8(token),
            tornado.escape.utf8(expected_token),
        ):
            raise tornado.web.HTTPError(403, "XSRF cookie does not match POST argument")


def _parse_username_from_cookie(user_json):
    """Parse username from cookie value (JSON or raw string/bytes). Returns (username, True if parsed from JSON)."""
    try:
        user_data = json.loads(user_json)
        if isinstance(user_data, dict):
            return (user_data.get("username", ""), True)
        if isinstance(user_data, str):
            return (user_data, True)
        return ("", True)
    except (json.JSONDecodeError, TypeError):
        raw = (
            user_json.decode("utf-8")
            if isinstance(user_json, bytes)
            else str(user_json)
        )
        return (raw, False)


class AuthStrategy(Protocol):
    """Authentication strategy contract."""

    def authenticate(self, handler: Any) -> dict[str, Any] | None: ...


def _handler_db_conn(handler: Any):
    """Resolve DB connection from app context or settings (HTTP and WebSocket)."""
    settings = getattr(handler, "settings", None)
    if not isinstance(settings, dict):
        return None
    ctx = settings.get("app_context")
    if ctx is not None and getattr(ctx, "db_conn", None) is not None:
        return ctx.db_conn
    return settings.get("db_conn")


class CookieAuthStrategy:
    """Authenticate a user from a server-side session referenced by cookie."""

    @staticmethod
    def _token_user_from_username(handler: Any, username: str) -> dict[str, Any] | None:
        if username == "token_authenticated":
            return {"username": "token_user", "role": "user"}
        if username == "admin_token_authenticated":
            if handler.get_secure_cookie("admin"):
                return {"username": "admin_token", "role": "admin"}
            return None
        return None

    def authenticate(self, handler: Any) -> dict[str, Any] | None:
        from aird.db.sessions import SESSION_COOKIE_NAME, get_session, touch_session

        db_conn = _handler_db_conn(handler)
        session_cookie = handler.get_secure_cookie(SESSION_COOKIE_NAME)
        if not session_cookie or db_conn is None:
            return None
        session_id = (
            session_cookie.decode("utf-8")
            if isinstance(session_cookie, bytes)
            else str(session_cookie)
        )
        stored = get_session(db_conn, session_id)
        if stored is None:
            return None
        _remember_session_ip(handler, db_conn, session_id)
        _keep_android_login(handler, db_conn, stored, session_id)
        touch_session(db_conn, session_id)
        return _user_from_stored_session(handler, stored, session_id)


def _remember_session_ip(handler: Any, db_conn: Any, session_id: str) -> None:
    from aird.core.security import client_ip_of
    from aird.db.sessions import remember_client_ip

    request = getattr(handler, "request", None)
    if request is None:
        return
    remember_client_ip(db_conn, session_id, client_ip_of(request))


def _keep_android_login(handler: Any, db_conn: Any, stored: dict, session_id: str) -> None:
    """The phone's cookie and row stay signed in, the way a browser session does."""
    from datetime import datetime, timezone

    from aird.constants import (
        SESSION_ANDROID_COOKIE_DAYS,
        SESSION_CLIENT_ANDROID,
        SESSION_TOUCH_INTERVAL_SECONDS,
    )
    from aird.db.sessions import (
        SESSION_COOKIE_NAME,
        _parse_iso,
        promote_android_session,
        user_agent_is_android_app,
    )

    headers = getattr(getattr(handler, "request", None), "headers", None)
    user_agent = headers.get("User-Agent") if headers is not None else ""
    if not user_agent_is_android_app(user_agent):
        return
    promoted = stored.get("client") != SESSION_CLIENT_ANDROID
    if promoted:
        promote_android_session(db_conn, session_id)
        stored["client"] = SESSION_CLIENT_ANDROID
    last_active = _parse_iso(stored.get("last_active_at"))
    stale = last_active is None or (
        datetime.now(timezone.utc) - last_active
    ).total_seconds() >= SESSION_TOUCH_INTERVAL_SECONDS
    if not promoted and not stale:
        return
    if not hasattr(handler, "set_secure_cookie") or not hasattr(handler, "session_cookie_opts"):
        return
    opts = handler.session_cookie_opts(expires_days=SESSION_ANDROID_COOKIE_DAYS)
    handler.set_secure_cookie(SESSION_COOKIE_NAME, session_id, **opts)
    username = str(stored.get("username") or "")
    role = str(stored.get("user_role") or "user")
    if username:
        handler.set_secure_cookie("user", username, **opts)
    handler.set_secure_cookie("user_role", role, **opts)
    if stored.get("is_admin"):
        handler.set_secure_cookie("admin", "authenticated", **opts)


def _token_access_allowed(handler: Any) -> bool:
    """The server access token, and sessions it created, work here.

    When Authentik is the only way in, only requests made on the server itself
    may use them. Fails closed.
    """
    from aird.core.authentik_sso import local_login_allowed

    try:
        return local_login_allowed(_handler_db_conn(handler), getattr(handler, "request", None))
    except Exception:
        logger.warning("Could not read the Authentik sign-in settings", exc_info=True)
        return False


def _user_from_stored_session(handler: Any, stored: dict[str, Any], session_id: str) -> dict[str, Any] | None:
    """Map a session row to the same user dict cookie auth returns."""
    username = stored["username"]
    token_user = CookieAuthStrategy._token_user_from_username(handler, username)
    if token_user is not None:
        if not _token_access_allowed(handler):
            return None
        token_user = dict(token_user)
        token_user["_session_id"] = session_id
        return token_user
    try:
        user = get_user_by_username(_handler_db_conn(handler), username)
        if user and user.get("active"):
            user.pop("password_hash", None)
            user["_session_id"] = session_id
            return user
    except Exception:
        logger.debug("session user lookup failed", exc_info=True)
    return None


def bearer_token(handler: Any) -> str | None:
    """Return the raw bearer credential, if the header is present."""
    auth_header = handler.request.headers.get("Authorization")
    if not isinstance(auth_header, str) or not auth_header.startswith("Bearer "):
        return None
    token = auth_header[7:].strip()
    return token or None


class BearerAuthStrategy:
    """Authenticate a user from Bearer token.

    The server access token maps to ``token_user``. A session id from
    ``POST /api/auth/login`` maps to that user.
    """

    def authenticate(self, handler: Any) -> dict[str, Any] | None:
        token = bearer_token(handler)
        if not token:
            return None
        current_access_token = config_module.ACCESS_TOKEN
        if isinstance(current_access_token, str) and current_access_token:
            if verify_auth_secret(token, current_access_token):
                if not _token_access_allowed(handler):
                    return None
                return {"username": "token_user", "role": "user"}
        from aird.db.sessions import get_session, touch_session

        db_conn = _handler_db_conn(handler)
        if db_conn is None:
            return None
        stored = get_session(db_conn, token)
        if stored is None:
            return None
        _remember_session_ip(handler, db_conn, token)
        touch_session(db_conn, token)
        return _user_from_stored_session(handler, stored, token)


def client_wants_json(handler: Any) -> bool:
    """True when the client asked for a JSON body."""
    accept = handler.request.headers.get("Accept") or ""
    for part in accept.split(","):
        if part.split(";", 1)[0].strip().lower() == "application/json":
            return True
    return False


def bearer_authenticates(handler: Any) -> bool:
    """True when Authorization Bearer is a valid access token or session id.

    A present but invalid bearer does not count, so a browser session cannot
    skip CSRF by sending a junk Authorization header.
    """
    return BearerAuthStrategy().authenticate(handler) is not None


class ChainedAuthStrategy:
    """Run auth strategies in order until one succeeds."""

    def __init__(self, strategies: list[AuthStrategy]):
        self._strategies = strategies

    def authenticate(self, handler: Any) -> dict[str, Any] | None:
        for strategy in self._strategies:
            user = strategy.authenticate(handler)
            if user is not None:
                return user
        return None


_COOKIE_AUTH_STRATEGY = CookieAuthStrategy()
_BEARER_AUTH_STRATEGY = BearerAuthStrategy()
_DEFAULT_AUTH_STRATEGY = ChainedAuthStrategy(
    [_COOKIE_AUTH_STRATEGY, _BEARER_AUTH_STRATEGY]
)


def _try_cookie_auth(handler):
    """Attempt auth via secure cookie. Returns user dict or None."""
    return _COOKIE_AUTH_STRATEGY.authenticate(handler)


def _try_bearer_auth(handler):
    """Attempt auth via Authorization Bearer token. Returns user dict or None."""
    return _BEARER_AUTH_STRATEGY.authenticate(handler)


def authenticate_handler(handler):
    """Shared authentication logic for both HTTP and WebSocket handlers.

    Checks secure cookie and Bearer token auth. Returns a user dict or None.
    The *handler* must support get_secure_cookie() and request.headers.
    """
    return _DEFAULT_AUTH_STRATEGY.authenticate(handler)


def get_username_string_for_db(handler) -> str | None:
    """Return the login username string for SQLite (e.g. favorites), not the whole user dict.

    ``get_current_user()`` / ``current_user`` may be a dict from ``authenticate_handler``;
    DB helpers expect a plain ``str`` username.
    """
    if not hasattr(handler, "get_current_user"):
        return None
    user = handler.get_current_user()
    if user is None:
        return None
    if isinstance(user, dict):
        name = user.get("username")
        if isinstance(name, str) and name.strip():
            return name.strip()
        return None
    if isinstance(user, bytes):
        return user.decode("utf-8", errors="replace")
    return str(user)


def _display_username_from_dict(user):
    """Return display string for dict user (from get_current_user)."""
    username = user.get("username", "")
    label = str(user.get("display_name") or "").strip() or username
    role = user.get("role", "")
    if username == "admin_token" and role == "admin":
        return DISPLAY_ADMIN_TOKEN
    if username == "token_user" and role == "user":
        return DISPLAY_ACCESS_TOKEN
    if role == "admin":
        return f"{label} (Admin)"
    if role:
        return f"{label} (User)"
    return label or "Guest"


def _display_username_from_legacy(user, handler):
    """Return display string for bytes/str user (legacy support)."""
    user_str = (
        user.decode("utf-8", errors="ignore") if isinstance(user, bytes) else str(user)
    )
    if user_str == "token_authenticated":
        role_cookie = handler.get_secure_cookie("user_role")
        if isinstance(role_cookie, bytes):
            role = role_cookie.decode("utf-8", errors="ignore")
        elif role_cookie:
            role = str(role_cookie)
        else:
            role = ""
        return DISPLAY_ACCESS_TOKEN if role != "admin" else DISPLAY_ADMIN_TOKEN
    if user_str == "admin_token_authenticated":
        return DISPLAY_ADMIN_TOKEN
    role_cookie = handler.get_secure_cookie("user_role")
    if not role_cookie:
        return user_str
    role = (
        role_cookie.decode("utf-8", errors="ignore")
        if isinstance(role_cookie, bytes)
        else str(role_cookie)
    )
    if role == "admin":
        return f"{user_str} (Admin)"
    if role:
        return f"{user_str} (User)"
    return user_str


class BaseHandler(tornado.web.RequestHandler):
    _TOKEN_ONLY_USERNAMES = {"token_user", "admin_token"}

    @property
    def app_context(self):
        return self.settings.get("app_context")

    @property
    def db_conn(self):
        if self.app_context is not None:
            return self.app_context.db_conn
        return self.settings.get("db_conn")

    @property
    def feature_flags(self):
        if self.app_context is not None:
            return self.app_context.feature_flags
        return self.settings.get("feature_flags", {})

    @property
    def cloud_manager(self):
        if self.app_context is not None:
            return self.app_context.cloud_manager
        return self.settings.get("cloud_manager")

    @property
    def network_share_manager(self):
        if self.app_context is not None:
            return self.app_context.network_share_manager
        return self.settings.get("network_share_manager")

    @property
    def room_manager(self):
        if self.app_context is not None:
            return self.app_context.room_manager
        return self.settings.get("room_manager")

    @property
    def event_bus(self):
        if self.app_context is not None:
            return self.app_context.event_bus
        return self.settings.get("event_bus")

    @property
    def event_metrics(self):
        if self.app_context is not None:
            return self.app_context.event_metrics
        return self.settings.get("event_metrics")

    def get_service(self, name: str, default=None):
        services = self.settings.get("services", {})
        if self.app_context is not None:
            return self.app_context.get_service(name, default)
        return services.get(name, default)

    def sync_upload_config_from_db(self) -> None:
        """Apply upload/profile limits from DB so all workers see admin changes."""
        config_service = self.get_service("config_service")
        if config_service is not None and self.db_conn is not None:
            config_service.sync_upload_config_from_db(self.db_conn)
            config_service.sync_transfer_profile_from_db(self.db_conn)

    def publish_event(self, event: Any) -> None:
        bus = self.event_bus
        if bus is not None:
            bus.publish(event)

    def get_signed_in_user(self) -> dict[str, Any] | None:
        """Return non-token authenticated user object when available."""
        user = self.get_current_user()
        if not isinstance(user, dict):
            return None
        username = user.get("username")
        if not isinstance(username, str) or not username.strip():
            return None
        if username in self._TOKEN_ONLY_USERNAMES:
            return None
        return user

    def has_modify_privileges(self) -> bool:
        user = self.get_current_user()
        if not isinstance(user, dict):
            return False
        username = user.get("username")
        if not isinstance(username, str) or not username.strip():
            return False
        return str(user.get("role", "user")).lower() in {"admin", "user"}

    # ------------------------------------------------------------------
    # ABAC PEP helpers
    # ------------------------------------------------------------------

    def _resolve_subject_identity(self, user) -> tuple[str, str]:
        """Return (username, role) from the current user cookie/dict."""
        if isinstance(user, dict):
            return user.get("username", "anonymous"), user.get("role", "user")
        if isinstance(user, (bytes, str)):
            username = user.decode("utf-8", "ignore") if isinstance(user, bytes) else user
            role = "admin" if self.is_admin_user() else "user"
            return username, role
        return "anonymous", "anonymous"

    def _resolve_user_attributes(self, db_conn, username: str) -> tuple[str, bool, list]:
        """Return (clearance, is_managed_device, extra_attrs) from DB."""
        clearance = "internal"
        is_managed_device = False
        extra_attrs: list[tuple[str, str]] = []
        try:
            if db_conn is not None and username and username != "anonymous":
                attrs = get_user_attributes(db_conn, username)
                if attrs.get("clearance"):
                    clearance = attrs["clearance"]
                if attrs.get("managed_device", "").lower() in ("1", "true", "yes"):
                    is_managed_device = True
                for key, value in attrs.items():
                    if key in ("clearance", "managed_device"):
                        continue
                    extra_attrs.append((key, value))
        except Exception:
            logger.debug("user_attributes lookup failed", exc_info=True)
        return clearance, is_managed_device, extra_attrs

    def _build_access_request(
        self,
        action: str,
        resource_path: str | None = None,
        resource_size: int | None = None,
    ) -> AccessRequest:
        user = self.get_current_user()
        username, role = self._resolve_subject_identity(user)

        clearance_default = "admin" if role == "admin" else "internal"
        raw_clearance, is_managed_device, extra_attrs = self._resolve_user_attributes(
            self.db_conn, username
        )
        clearance = raw_clearance if raw_clearance != "internal" else clearance_default

        groups: tuple[str, ...] = ()
        for key, value in extra_attrs:
            if key == "groups" and value:
                groups = tuple(g.strip() for g in value.split(",") if g.strip())
                break

        subject = SubjectAttributes(
            username=username,
            role=role,
            clearance=clearance,
            groups=groups,
            extra=tuple(extra_attrs),
        )

        ext = None
        if resource_path and "." in resource_path:
            ext = resource_path.rsplit(".", 1)[-1].lower()
        resource = ResourceAttributes(path=resource_path, extension=ext, size=resource_size)

        client_ip = getattr(self.request, "remote_ip", None)
        is_corporate_ip = _is_corporate_ip(client_ip)

        environment = EnvironmentContext(
            timestamp=datetime.now(),
            ip=client_ip,
            is_managed_device=is_managed_device,
            is_corporate_ip=is_corporate_ip,
        )
        return AccessRequest(
            subject=subject,
            action=action,
            resource=resource,
            environment=environment,
        )

    def check_access(
        self,
        action: str,
        resource_path: str | None = None,
        *,
        resource_size: int | None = None,
        raise_on_deny: bool = False,
    ) -> AccessDecision | None:
        """Evaluate *action* against the PDP.

        Returns the :class:`AccessDecision`, or ``None`` when the engine is
        disabled or unavailable. If *raise_on_deny* is true, deny decisions
        raise ``tornado.web.HTTPError(403)``.
        """
        if not is_feature_enabled("abac_engine", False):
            return None
        policy_service = self.get_service("policy_service")
        if policy_service is None:
            return None
        try:
            request = self._build_access_request(action, resource_path, resource_size)
            audit = is_feature_enabled("abac_audit_decisions", True)
            decision = policy_service.evaluate(
                self.db_conn, request, audit=audit
            )
        except Exception:
            logger.warning("PDP evaluation failed; denying access", exc_info=True)
            return AccessDecision(
                effect="deny",
                reason="Policy engine unavailable",
            )
        if decision.is_deny and raise_on_deny:
            raise tornado.web.HTTPError(403, decision.reason)
        return decision

    def check_xsrf_cookie(self):
        """Cookie sessions keep CSRF. A valid bearer credential does not need it."""
        if bearer_authenticates(self):
            return
        super().check_xsrf_cookie()

    def write(self, chunk):
        """Plain-text errors become ``{"error": ...}`` when the client wants JSON."""
        status = self.get_status()
        if status >= 400 and client_wants_json(self) and isinstance(chunk, (str, bytes)):
            text = chunk.decode("utf-8", errors="replace") if isinstance(chunk, bytes) else chunk
            stripped = text.lstrip()
            if stripped and not stripped.startswith("<") and not stripped.startswith("{"):
                self.set_header("Content-Type", "application/json; charset=utf-8")
                chunk = {"error": text}
        return super().write(chunk)

    def write_json_error(self, status: int, message: str) -> None:
        self.set_status(status)
        self.write({"error": message})

    def require_db_connection(self, message: str = DB_NOT_AVAILABLE_MSG):
        db_conn = self.db_conn
        if db_conn is None:
            self.write_json_error(500, message)
            return None
        return db_conn

    def run_json_action(
        self,
        action: Callable[[], dict[str, Any] | None],
        *,
        on_error_message: str,
        on_error_status: int = 500,
    ) -> dict[str, Any] | None:
        """Template-style execution flow for JSON endpoints."""
        try:
            payload = action()
            if payload is not None:
                self.write(payload)
            return payload
        except tornado.web.HTTPError as exc:
            reason = exc.log_message or exc.reason or "Request failed"
            self.write_json_error(exc.status_code, reason)
            return None
        except Exception as exc:
            logger.exception("JSON action failed: %s", exc)
            self.write_json_error(on_error_status, on_error_message)
            return None

    def require_feature(
        self, feature_key: str, default=True, *, status=403, body=None
    ) -> bool:
        """Check feature flag. If disabled, set status, write body, and return False. Else return True."""
        if is_feature_enabled(feature_key, default):
            return True
        self.set_status(status)
        self.write(body if body is not None else "Feature disabled.")
        return False

    def audit(self, action: str, details: str | None = None) -> None:
        self.get_service("audit_service").log(
            self.db_conn,
            action,
            username=self.get_display_username(),
            details=details,
            ip=self.request.remote_ip,
        )

    def respond_mutation(self, location: str, payload: dict | None = None) -> None:
        """JSON body when Accept is application/json, otherwise redirect."""
        if client_wants_json(self):
            self.set_header("Content-Type", "application/json")
            self.write({"ok": True} if payload is None else payload)
            return
        self.redirect(location)

    def handle_cloud_error(self, exc: Exception, log_msg: str, client_err_msg: str) -> None:
        """Helper to unify exception handling for cloud routes."""
        from aird.cloud import CloudProviderError
        if isinstance(exc, CloudProviderError):
            self.set_status(400)
            self.write({"error": str(exc)})
        else:
            logging.exception(log_msg)
            self.set_status(500)
            self.write({"error": client_err_msg})

    def auth_cookie_clear_opts(self) -> dict:
        """Kwargs for clear_cookie that match session_cookie_opts (path/samesite/secure)."""
        opts = self.session_cookie_opts()
        return {
            "path": "/",
            "httponly": bool(opts.get("httponly", True)),
            "secure": bool(opts.get("secure", False)),
            "samesite": str(opts.get("samesite") or "Strict"),
        }

    def clear_auth_cookies(self) -> None:
        """Remove authentication cookies from the response."""
        from aird.db.sessions import SESSION_COOKIE_NAME

        clear_opts = self.auth_cookie_clear_opts()
        for name in (SESSION_COOKIE_NAME, "user", "user_role", "admin"):
            self.clear_cookie(name, **clear_opts)

    def regenerate_session(self) -> None:
        """Invalidate prior session state before establishing an authenticated session."""
        self.clear_auth_cookies()
        self.clear_cookie("_xsrf", **self.auth_cookie_clear_opts())
        for attr in ("_xsrf_token", "_raw_xsrf_token"):
            if hasattr(self, attr):
                delattr(self, attr)
        if self.settings.get("xsrf_cookies"):
            _ = self.xsrf_token

    def get_session_id(self) -> str | None:
        """Return the current server-side session id, if any."""
        from aird.db.sessions import SESSION_COOKIE_NAME

        user = self.current_user if hasattr(self, "current_user") else None
        if isinstance(user, dict) and user.get("_session_id"):
            return str(user["_session_id"])
        cookie = self.get_secure_cookie(SESSION_COOKIE_NAME)
        if not cookie:
            return None
        return cookie.decode("utf-8") if isinstance(cookie, bytes) else str(cookie)

    def session_cookie_opts(self, expires_days=1) -> dict:
        """Return common kwargs for secure session cookies (httponly, secure, samesite, expires_days)."""
        return {
            "httponly": True,
            "secure": self.request.protocol == "https",
            "samesite": "Strict",
            "expires_days": expires_days,
        }

    def parse_json_body(self, default=None, *, max_bytes: int | None | object = _PARSE_JSON_MAX_UNSET):
        """Parse request body as JSON.

        By default enforces ``DEFAULT_JSON_BODY_MAX_BYTES``.

        Pass ``max_bytes=None`` to disable the size check (caller must validate).
        """
        from aird.constants.input_limits import DEFAULT_JSON_BODY_MAX_BYTES

        if default is None:
            default = {}
        if max_bytes is _PARSE_JSON_MAX_UNSET:
            limit: int | None = DEFAULT_JSON_BODY_MAX_BYTES
        else:
            limit = max_bytes  # type: ignore[assignment]
        raw = self.request.body or b"{}"
        if limit is not None and isinstance(raw, bytes) and len(raw) > limit:
            raise tornado.web.HTTPError(413, reason="JSON request body too large")
        try:
            text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else raw
            return json.loads(text)
        except json.JSONDecodeError:
            return default

    def enforce_content_length_max(self, max_bytes: int) -> None:
        """Reject POST/PUT/PATCH when Content-Length exceeds *max_bytes*."""
        if self.request.method not in ("POST", "PUT", "PATCH"):
            return
        cl = self.request.headers.get("Content-Length")
        if not cl:
            return
        try:
            n = int(cl)
        except ValueError:
            return
        if n > max_bytes:
            raise tornado.web.HTTPError(413, reason="Request body too large")

    def _maybe_redirect_mandatory_password(self):
        if self.request.method == "OPTIONS":
            return
        path = self.request.path
        if path.startswith("/auth/mandatory-password"):
            return
        if path in ("/logout", "/login", "/admin/login", "/health"):
            return
        if path.startswith("/static/"):
            return

        user = getattr(self, "current_user", None)
        if not isinstance(user, dict) or not user.get("must_change_password"):
            return
        from aird.core.authentik_sso import password_change_url

        if password_change_url(getattr(self, "db_conn", None)):
            return
        if user.get("username") in BaseHandler._TOKEN_ONLY_USERNAMES:
            return

        dest = path
        if self.request.query:
            dest += "?" + self.request.query
        next_dest = FILES_BASE_URL
        if (
            len(dest) <= SAFE_NEXT_URL_MAX_LEN
            and dest.startswith("/")
            and not dest.startswith("//")
            and ":" not in dest.split("/")[0]
        ):
            next_dest = dest
        self.redirect(
            "/auth/mandatory-password?next=" + tornado.escape.url_escape(next_dest)
        )

    def prepare(self):
        """Generate a unique nonce for this request for CSP."""
        # Generate a cryptographically secure random nonce (16 bytes = 128 bits)
        self._csp_nonce = base64.b64encode(secrets.token_bytes(16)).decode("utf-8")

        from aird.constants.input_limits import (
            ADMIN_HTML_FORM_MAX_BYTES,
            LOGIN_FORM_MAX_BYTES,
            PROFILE_FORM_MAX_BYTES,
        )

        if self.request.method in ("POST", "PUT", "PATCH"):
            p = self.request.path
            if p in ("/login", "/admin/login"):
                self.enforce_content_length_max(LOGIN_FORM_MAX_BYTES)
            elif p in ("/profile", "/auth/mandatory-password"):
                self.enforce_content_length_max(PROFILE_FORM_MAX_BYTES)
            elif p.startswith("/admin/") and "/api/" not in p:
                self.enforce_content_length_max(ADMIN_HTML_FORM_MAX_BYTES)

        self._maybe_redirect_mandatory_password()
        if self.request.method == "GET" and not self._finished:
            # A page load of a section's URL gets the web app's page.
            from aird.next.shell import maybe_serve

            maybe_serve(self)

    def shell_eligible(self) -> bool:
        """Whether this GET may be answered with the web app's page (aird/next/shell.py).

        Only asked for browser page loads of URLs a section answers. Handlers
        whose URL also serves files or data override this.
        """
        return True

    def get_csp_nonce(self):
        """Return the CSP nonce for this request."""
        if not hasattr(self, "_csp_nonce"):
            self._csp_nonce = base64.b64encode(secrets.token_bytes(16)).decode("utf-8")
        return self._csp_nonce

    def _permissions_policy(self) -> str:
        """Allow mic/camera on this origin when voice and video calls are on.

        With end-to-end encryption on, the camera alone is allowed too: approving
        a device and reading a printed recovery kit scan a QR code.
        """
        try:
            from aird.plugins.calls import is_calls_enabled

            if is_calls_enabled():
                return "camera=(self), microphone=(self), geolocation=(), payment=()"
        except Exception:
            pass
        try:
            from aird.next import keys

            if keys.enabled():
                return "camera=(self), microphone=(), geolocation=(), payment=()"
        except Exception:
            pass
        return "camera=(), microphone=(), geolocation=(), payment=()"

    def set_default_headers(self):
        # Security headers
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("X-Frame-Options", "DENY")
        self.set_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.set_header("Permissions-Policy", self._permissions_policy())
        # SharedArrayBuffer / Wasm workers (cross-origin isolated context)
        self.set_header("Cross-Origin-Opener-Policy", "same-origin")
        self.set_header("Cross-Origin-Embedder-Policy", "credentialless")
        self.set_header("Cross-Origin-Resource-Policy", "same-origin")
        if getattr(self.request, "protocol", None) == "https":
            self.set_header(
                "Strict-Transport-Security",
                "max-age=31536000; includeSubDomains",
            )
        # Note: CSP with nonce is set in render() after nonce generation

    def _set_csp_header(self):
        """Set CSP header with the request-specific nonce."""
        nonce = self.get_csp_nonce()
        # Use nonce for scripts, keep unsafe-inline for styles (inline style attributes are common)
        connect = connect_src()
        csp = (
            f"default-src 'self'; "
            f"script-src {script_src(nonce)}; "
            f"style-src 'self' 'unsafe-inline'; "
            f"font-src 'self' data:; "
            f"img-src 'self' data: blob: https:; "
            # Sounds and clips the page makes itself: the call ring (a blob: WAV),
            # the audio unlock (a data: WAV), voice notes and decrypted attachments.
            f"media-src 'self' data: blob:; "
            f"connect-src {connect}; "
            f"worker-src {worker_src()}; "
            f"frame-src 'self' blob:; "
            f"object-src 'self' blob:; "
            f"frame-ancestors 'none'; "
        )
        self.set_header("Content-Security-Policy", csp)

    def render(self, template_name, **kwargs):
        """Override render to set CSP header before rendering."""
        self.set_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.set_header("Pragma", "no-cache")
        self._set_csp_header()
        super().render(template_name, **kwargs)

    def get_template_namespace(self):
        """Add CSP nonce to template namespace so templates can use it."""
        namespace = super().get_template_namespace()
        from aird.assets import template_assets

        namespace.update(template_assets())
        namespace["csp_nonce"] = self.get_csp_nonce()
        namespace["is_feature_enabled"] = is_feature_enabled
        namespace["json_encode_for_script"] = json_encode_for_script
        # login.html and admin_login.html; their handlers pass it when it is on.
        namespace.setdefault("sso_only", False)
        return namespace

    def get_current_user(self):
        return authenticate_handler(self)

    def write_error(self, status_code, **kwargs):
        # Custom error page rendering
        try:
            self.render(
                "error.html",
                status_code=status_code,
                error_message=self._reason,
            )
        except Exception:
            # Fallback if template rendering fails
            safe = tornado.escape.xhtml_escape(str(self._reason or ""))
            self.write(
                f"<html><body><h1>Error {status_code}</h1><p>{safe}</p></body></html>"
            )

    def on_finish(self):
        # Ensure cleanup logic is robust
        try:
            super().on_finish()
        except Exception:
            logger.debug("BaseHandler.on_finish cleanup failed", exc_info=True)

    def is_admin_user(self) -> bool:
        """Return True if the current user's DB role is admin."""
        try:
            if hasattr(self, "get_current_admin"):
                try:
                    if self.get_current_admin():
                        return True
                except Exception:
                    logger.debug("get_current_admin check failed", exc_info=True)
            user = self.get_current_user()
            if isinstance(user, dict) and user.get("role") == "admin":
                return True
        except (AttributeError, TypeError, KeyError):
            logger.debug("is_admin_user role check failed", exc_info=True)
        return False

    def get_display_username(self) -> str:
        """Get username for display purposes"""
        user = self.get_current_user()
        if not user:
            return "Guest"
        if isinstance(user, dict):
            return _display_username_from_dict(user)
        return _display_username_from_legacy(user, self)

    def is_share_owner(self, share: dict) -> bool:
        """True if the current user created the share (or is admin for legacy rows)."""
        if self.is_admin_user():
            return True
        u = get_username_string_for_db(self)
        if not u:
            return False
        creator = (share.get("created_by") or "").strip()
        if not creator:
            return False
        return login_matches_share_creator_field(creator, u)

    def can_edit_share_paths(self, share: dict) -> bool:
        """True if the user may add/remove files on an existing share."""
        if self.is_share_owner(share):
            return True
        u = get_username_string_for_db(self)
        if not u:
            return False
        return u in (share.get("modify_users") or [])

    def can_manage_share_secrets(self, share: dict) -> bool:
        """True for share owners: tokens, ACL, revoke, and full settings."""
        return self.is_share_owner(share)


class _WebSocketPEP(BaseHandler):
    """BaseHandler.check_access for a WebSocket handler's user."""

    def __init__(self, ws_handler):
        super().__init__(ws_handler.application, ws_handler.request)
        self._ws_handler = ws_handler

    def get_current_user(self):
        return self._ws_handler.get_current_user()


def ws_access_denied(handler, action: str, resource_path: str | None = None) -> bool:
    """Whether the access policy denies *action* on *resource_path* to a WebSocket
    handler's user. A failing check counts as allowed, as for HTTP handlers."""
    try:
        decision = _WebSocketPEP(handler).check_access(action, resource_path=resource_path)
        return decision is not None and decision.is_deny
    except Exception:
        logger.debug("WS ABAC check failed", exc_info=True)
        return False


def ws_access_checker(handler):
    """A ``denied(action, resource_path)`` check for many paths on one socket (a
    search walking a folder tree), or None while the access policy engine is off
    and there is nothing to check. Like :func:`ws_access_denied`, a check that
    fails counts as allowed."""
    if not is_feature_enabled("abac_engine", False):
        return None
    try:
        pep = _WebSocketPEP(handler)
    except Exception:
        logger.debug("WS ABAC checker unavailable", exc_info=True)
        return None

    def denied(action: str, resource_path: str | None = None) -> bool:
        try:
            decision = pep.check_access(action, resource_path=resource_path)
            return decision is not None and decision.is_deny
        except Exception:
            logger.debug("WS ABAC check failed", exc_info=True)
            return False

    return denied
