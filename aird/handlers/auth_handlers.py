import json

import tornado.web
import tornado.escape
import logging
import threading
import time
from aird.handlers.base_handler import BaseHandler, XSRFTokenMixin
from datetime import datetime
import secrets
from ldap3 import Connection

from aird.core.ldap_server import make_ldap_server
from ldap3.utils.dn import escape_rdn
from ldap3.utils.conv import escape_filter_chars
from aird.core.auth_secrets import verify_auth_secret
from aird.core.security import validate_password
from aird.core.events import UserAuthenticatedEvent, now_ts
from aird.domain.contracts import AuthRequest
import aird.config as config_module
import aird.constants as constants_module
from aird.constants.input_limits import (
    InputTooLongError,
    LOGIN_PASSWORD_MAX_LEN,
    LOGIN_USERNAME_MAX_LEN,
    SAFE_NEXT_URL_MAX_LEN,
)
from aird.handlers.constants import (
    TOO_MANY_LOGIN_ATTEMPTS_MSG,
    INVALID_INPUT_LENGTH_MSG,
    INVALID_CREDENTIALS_MSG,
    ADMIN_URL,
    ADMIN_LOGIN_TEMPLATE,
    PROFILE_TEMPLATE,
    MANDATORY_PASSWORD_TEMPLATE,
    FILES_BASE_URL,
    LOGIN_URL,
    LOGIN_HTML,
    DB_NOT_AVAILABLE_MSG,
)
from aird.db.shares import list_shares_accessible_to_user
from aird.db.sessions import (
    SESSION_COOKIE_NAME,
    create_session,
    list_sessions_for_user,
    revoke_session_by_id,
    revoke_session_for_user,
)

# IP -> (attempts, timestamp)
_LOGIN_ATTEMPTS = {}
_LOGIN_ATTEMPTS_LOCK = threading.Lock()


def _publish_user_authenticated(handler, username: str, role: str) -> None:
    if hasattr(handler, "publish_event"):
        handler.publish_event(
            UserAuthenticatedEvent(
                username=username,
                role=role,
                ip=getattr(handler.request, "remote_ip", "") or "",
                authenticated_at=now_ts(),
            )
        )


def cleanup_stale_rate_limits():
    """Remove expired entries from the rate-limit dict to prevent unbounded growth."""
    now = time.time()
    with _LOGIN_ATTEMPTS_LOCK:
        stale = [
            ip
            for ip, (_, ts) in _LOGIN_ATTEMPTS.items()
            if now - ts > constants_module.LOGIN_RATE_LIMIT_WINDOW
        ]
        for ip in stale:
            _LOGIN_ATTEMPTS.pop(ip, None)


def _limit_ip(handler) -> str:
    from aird.core.security import client_ip

    request = handler.request
    return client_ip(
        getattr(request, "remote_ip", "") or "",
        request.headers.get("X-Forwarded-For"),
    )


SSO_ONLY_MSG = "Password sign-in is off. Sign in with your Aird account."
SSO_ONLY_ADMIN_MSG = "The admin pages are only for admins."


def _local_login_allowed(handler) -> bool:
    """AIRD's own password, token, and passkey sign-in for this request.

    When Authentik is the only way in, only requests made on the server itself
    may use them (emergency admin access over SSH). Fails closed.
    """
    from aird.core.authentik_sso import local_login_allowed

    try:
        return local_login_allowed(handler.db_conn, handler.request)
    except Exception:
        logging.exception("Could not read the Authentik sign-in settings")
        return False


def _sso_only_namespace(handler, namespace: dict) -> dict:
    namespace["sso_only"] = not _local_login_allowed(handler)
    return namespace


def check_login_rate_limit(remote_ip):
    now = time.time()
    with _LOGIN_ATTEMPTS_LOCK:
        if len(_LOGIN_ATTEMPTS) > 500:
            stale = [
                ip
                for ip, (_, ts) in _LOGIN_ATTEMPTS.items()
                if now - ts > constants_module.LOGIN_RATE_LIMIT_WINDOW
            ]
            for ip in stale:
                _LOGIN_ATTEMPTS.pop(ip, None)
        attempts, timestamp = _LOGIN_ATTEMPTS.get(remote_ip, (0, now))

        if now - timestamp > constants_module.LOGIN_RATE_LIMIT_WINDOW:
            attempts = 0
            timestamp = now

        if attempts >= constants_module.LOGIN_RATE_LIMIT_ATTEMPTS:
            return False

        _LOGIN_ATTEMPTS[remote_ip] = (attempts + 1, timestamp)
        return True


# ---------------------------------------------------------------------------
# Helpers for LDAP login (reduce cognitive complexity)
# ---------------------------------------------------------------------------


def _ldap_authorized(conn, ldap_attribute_map):
    """Check LDAP attribute maps for authorization. Return True if authorized."""
    if not ldap_attribute_map:
        return True
    if not getattr(conn, "entries", None):
        return False
    for attribute_element in ldap_attribute_map:
        for key, value in attribute_element.items():
            try:
                if value in conn.entries[0][key]:
                    return True
            except (KeyError, IndexError, TypeError):
                continue
    return False


def _ldap_sync_user(db_conn, username, admin_users, user_service):
    """Create or update Aird user after LDAP auth. Return user_role for cookie."""
    is_admin = username in admin_users
    existing = user_service.get_user(db_conn, username)
    if not existing:
        try:
            role = "admin" if is_admin else "user"
            # Use a random unusable placeholder — never store the LDAP bind password.
            import secrets as _sec
            ldap_placeholder = "ldap:unset:" + _sec.token_hex(32)
            user_service.create_user(
                db_conn,
                username,
                ldap_placeholder,
                role=role,
            )
            logging.info(
                "LDAP: Created new user %r from LDAP with role %r", username, role
            )
        except Exception as e:
            logging.warning(
                "LDAP: Failed to create user %r in database: %s", username, e
            )
        return "admin" if is_admin else "user"
    try:
        user_service.update_user(
            db_conn,
            existing["id"],
            last_login=datetime.now().isoformat(),
        )
        logging.info("LDAP: Updated last login for user %r", username)
        if is_admin and existing["role"] != "admin":
            user_service.update_user(
                db_conn,
                existing["id"],
                role="admin",
            )
            logging.info("LDAP: Assigned admin privileges to user %r", username)
    except Exception as e:
        logging.warning("LDAP: Failed to update user %r: %s", username, e)
    role_row = user_service.get_user(db_conn, username)
    default_role = "admin" if is_admin else "user"
    return role_row["role"] if role_row else default_role


def establish_server_session(
    handler: BaseHandler,
    username: str,
    user_role: str,
    *,
    is_admin: bool = False,
    client: str | None = None,
) -> str | None:
    """Create a DB-backed session and set auth cookies."""
    handler.regenerate_session()
    session_id = None
    if handler.db_conn is not None:
        session_id = create_session(
            handler.db_conn,
            username=username,
            user_role=user_role,
            is_admin=is_admin,
            ip_address=handler.request.remote_ip,
            user_agent=handler.request.headers.get("User-Agent"),
            client=client,
        )
    opts = handler.session_cookie_opts()
    if session_id:
        handler.set_secure_cookie(SESSION_COOKIE_NAME, session_id, **opts)
    handler.set_secure_cookie("user", username, **opts)
    handler.set_secure_cookie("user_role", user_role, **opts)
    if is_admin:
        handler.set_secure_cookie("admin", "authenticated", **opts)
    return session_id


def clear_authentik_browser_cookies(handler: BaseHandler) -> None:
    """Drop Authentik proxy/session cookies on this host so SSO cannot bounce back in."""
    raw = handler.request.headers.get("Cookie") or ""
    names = {
        part.split("=", 1)[0].strip()
        for part in raw.split(";")
        if part.strip()
    }
    targets = [
        name
        for name in names
        if name == "authentik_session" or name.startswith("authentik_proxy")
    ]
    if not targets:
        return
    opts = {
        "path": "/",
        "httponly": True,
        "secure": bool(getattr(handler.request, "protocol", "") == "https"),
        "samesite": "Lax",
    }
    for name in targets:
        try:
            handler.clear_cookie(name, **opts)
        except Exception:
            logging.debug("authentik cookie clear failed for %s", name, exc_info=True)


def terminate_server_session(handler: BaseHandler) -> None:
    """Revoke the current server-side session/token and clear auth cookies."""
    from aird.handlers.base_handler import bearer_token

    ids: set[str] = set()
    cookie = handler.get_secure_cookie(SESSION_COOKIE_NAME)
    if cookie:
        ids.add(cookie.decode("utf-8") if isinstance(cookie, bytes) else str(cookie))
    user = handler.current_user if isinstance(getattr(handler, "current_user", None), dict) else {}
    session_id = user.get("_session_id") if isinstance(user, dict) else None
    if session_id:
        ids.add(str(session_id))
    token = bearer_token(handler)
    if token:
        ids.add(str(token))
    if handler.db_conn is not None:
        for sid in ids:
            revoke_session_by_id(handler.db_conn, sid)
    handler.clear_auth_cookies()
    clear_authentik_browser_cookies(handler)


def _apply_session_cookies(
    handler: BaseHandler,
    username: str,
    user_role: str,
    *,
    is_admin: bool = False,
) -> None:
    """Set auth cookies, publish event, audit login (without redirect)."""
    establish_server_session(handler, username, user_role, is_admin=is_admin)
    _publish_user_authenticated(handler, username=username, role=user_role)
    handler.get_service("audit_service").log(
        handler.db_conn, "login", username=username, ip=handler.request.remote_ip
    )


def _set_login_cookies(handler, username, user_role, redirect_url):
    """Set secure cookies and redirect."""
    _apply_session_cookies(handler, username, user_role)
    handler.redirect(redirect_url)


# ---------------------------------------------------------------------------
# Helpers for LoginHandler (username/password and token flows)
# ---------------------------------------------------------------------------


def _try_username_password_login(handler, username, password, next_url):
    """Attempt username/password login. Return True if response already sent."""
    db_conn = handler.db_conn
    if not db_conn or not username or not password:
        return False
    try:
        user = handler.get_service("user_service").authenticate(
            db_conn, username, password
        )
        auth_ok = user is not None
        if not auth_ok:
            handler.render(
                LOGIN_HTML,
                error=INVALID_CREDENTIALS_MSG,
                settings=handler.settings,
                next_url=next_url,
            )
            return True
        _apply_session_cookies(handler, username, user["role"])
        from aird.core.authentik_sso import password_change_url

        if user.get("must_change_password") and not password_change_url(db_conn):
            mq = tornado.escape.url_escape(next_url)
            handler.redirect(f"/auth/mandatory-password?next={mq}")
            return True
        handler.redirect(next_url)
        return True
    except Exception:
        logging.exception(
            "Exception during username/password authentication"
        )
        handler.render(
            LOGIN_HTML,
            error="Authentication failed. Please try again.",
            settings=handler.settings,
            next_url=next_url,
        )
        return True


def _try_token_login(handler, token, next_url):
    """Attempt token login. Return True if response already sent."""
    if not token:
        return False
    if len(token) > 512:
        logging.warning("Token authentication failed.")
        handler.render(
            LOGIN_HTML,
            error="Invalid token.",
            settings=handler.settings,
            next_url=next_url,
        )
        return True
    current = config_module.ACCESS_TOKEN
    if not current:
        handler.render(
            LOGIN_HTML,
            error="Token authentication is not configured.",
            settings=handler.settings,
            next_url=next_url,
        )
        return True
    if verify_auth_secret(token, current):
        handler.get_service("audit_service").log(
            handler.db_conn,
            "login",
            username="token_authenticated",
            ip=handler.request.remote_ip,
        )
        establish_server_session(handler, "token_authenticated", "user")
        _publish_user_authenticated(
            handler, username="token_authenticated", role="user"
        )
        handler.redirect(next_url)
        return True
    logging.warning("Token authentication failed. Token mismatch.")
    handler.render(
        LOGIN_HTML,
        error="Invalid credentials. Try again.",
        settings=handler.settings,
        next_url=next_url,
    )
    return True


# ---------------------------------------------------------------------------
# Helpers for AdminLoginHandler
# ---------------------------------------------------------------------------


def _try_admin_username_password_login(handler, username, password):
    """Attempt admin username/password login. Return True if response sent."""
    db_conn = handler.db_conn
    if not db_conn or not username or not password:
        return False
    try:
        user = handler.get_service("user_service").authenticate(
            db_conn, username, password
        )
        if user and user["role"] == "admin":
            handler.get_service("audit_service").log(
                db_conn,
                "admin_login",
                username=username,
                ip=handler.request.remote_ip,
            )
            establish_server_session(handler, username, user["role"], is_admin=True)
            _publish_user_authenticated(handler, username=username, role=user["role"])
            from aird.core.authentik_sso import password_change_url

            if user.get("must_change_password") and not password_change_url(db_conn):
                n = tornado.escape.url_escape(ADMIN_URL)
                handler.redirect(f"/auth/mandatory-password?next={n}")
                return True
            handler.redirect(ADMIN_URL)
            return True
        handler.render(ADMIN_LOGIN_TEMPLATE, error=INVALID_CREDENTIALS_MSG)
        return True
    except Exception:
        handler.render(
            ADMIN_LOGIN_TEMPLATE,
            error="Authentication failed. Please try again.",
        )
        return True


def _try_admin_token_login(handler, token):
    """Attempt admin token login. Return True if response sent."""
    if not token:
        return False
    if len(token) > 512:
        handler.render(ADMIN_LOGIN_TEMPLATE, error="Invalid token.")
        return True
    current = config_module.ADMIN_TOKEN
    if not current:
        handler.render(
            ADMIN_LOGIN_TEMPLATE,
            error="Admin token authentication is not configured.",
        )
        return True
    if verify_auth_secret(token, current):
        handler.get_service("audit_service").log(
            handler.db_conn,
            "admin_login",
            username="admin_token",
            ip=handler.request.remote_ip,
        )
        establish_server_session(
            handler, "admin_token_authenticated", "admin", is_admin=True
        )
        _publish_user_authenticated(
            handler, username="admin_token_authenticated", role="admin"
        )
        handler.redirect(ADMIN_URL)
        return True
    handler.render(ADMIN_LOGIN_TEMPLATE, error="Invalid admin token.")
    return True


# ---------------------------------------------------------------------------
# Helpers for ProfileHandler
# ---------------------------------------------------------------------------

_TOKEN_ONLY_PROFILE_USERNAMES = frozenset({"token_user", "admin_token"})


def _profile_username(user) -> str:
    if isinstance(user, dict):
        return user.get("username", "")
    return str(user) if user else ""


def _profile_quota(handler, user):
    if not user or not handler.db_conn:
        return {"quota_bytes": None, "used_bytes": 0}
    return handler.get_service("user_service").get_user_quota(
        handler.db_conn, _profile_username(user)
    )


def _profile_passkeys(handler, user, passkeys):
    if passkeys is not None:
        return passkeys
    if not user or not handler.db_conn:
        return []
    from aird.utils.util import is_feature_enabled
    from aird.db import webauthn as webauthn_db

    username = _profile_username(user)
    if is_feature_enabled("webauthn", False) and username not in (
        "token_user",
        "admin_token",
        "token_authenticated",
        "admin_token_authenticated",
    ):
        return webauthn_db.list_credentials(handler.db_conn, username)
    return []


def _profile_shared_with_me(handler, user):
    if not user or not handler.db_conn:
        return []
    return list_shares_accessible_to_user(handler.db_conn, _profile_username(user))


def _profile_display_user(user):
    """Hide token-only sessions from profile UI (no created_at / quota metadata)."""
    if isinstance(user, dict) and user.get("username", "") in _TOKEN_ONLY_PROFILE_USERNAMES:
        return None
    return user


def _profile_authentik_password_url(handler) -> str:
    from aird.core.authentik_sso import password_change_url

    conn = getattr(handler, "db_conn", None)
    if conn is None:
        return ""
    try:
        return password_change_url(conn)
    except Exception:
        return ""


def _profile_account_email(handler, user) -> str:
    from aird.db.invites import get_user_email

    username = _profile_username(user) if user else ""
    if not username or handler.db_conn is None:
        return ""
    try:
        return get_user_email(handler.db_conn, username)
    except Exception:
        return ""


def _profile_mail(handler, user) -> dict:
    from aird.mail.profile import profile_context

    username = _profile_username(user) if user else ""
    try:
        return profile_context(handler.db_conn, username)
    except Exception:
        return profile_context(None, username)


def _profile_avatar(handler, user) -> dict:
    from aird.constants import ROOT_DIR
    from aird.core.avatar import AVATAR_COLORS, avatar_path, color_index

    username = _profile_username(user) if user else ""
    try:
        has_photo = bool(username) and avatar_path(ROOT_DIR, username).is_file()
        index = color_index(handler.db_conn, username)
    except Exception:
        has_photo, index = False, 0
    return {"colors": AVATAR_COLORS, "index": index, "has_photo": has_photo}


def _profile_recovery(handler, user) -> dict:
    from aird.core.recovery_email import pending_change
    from aird.mail.settings import mail_domain

    username = _profile_username(user) if user else ""
    try:
        pending = pending_change(handler.db_conn, username)
    except Exception:
        pending = ""
    return {"pending": pending, "domain": mail_domain()}


def _profile_render(
    handler,
    user,
    error=None,
    success=None,
    ldap_enabled=None,
    passkeys=None,
    app_password_plain=None,
    app_password_label="",
):
    """Render profile template with common kwargs."""
    if ldap_enabled is None:
        ldap_enabled = handler.settings.get("ldap_server") is not None
    from aird.plugins.access import user_facing_plugins

    uname = _profile_username(user) if user else None
    handler.render(
        PROFILE_TEMPLATE,
        user=user,
        error=error,
        success=success,
        ldap_enabled=ldap_enabled,
        quota=_profile_quota(handler, user),
        passkeys=_profile_passkeys(handler, user, passkeys),
        shared_with_me=_profile_shared_with_me(handler, user),
        user_plugins=user_facing_plugins(uname, handler.db_conn) if user else [],
        authentik_password_url=_profile_authentik_password_url(handler),
        account_email=_profile_account_email(handler, user),
        mail=_profile_mail(handler, user),
        recovery=_profile_recovery(handler, user),
        avatar=_profile_avatar(handler, user),
        app_password_plain=app_password_plain,
        app_password_label=app_password_label,
    )


def _do_profile_password_update(
    db_conn, user, new_password, confirm_password, user_service
):
    """Validate and perform password update. Return (success_msg, None) or (None, error_msg)."""
    if not new_password:
        return (None, None)
    if new_password != confirm_password:
        return (None, "Passwords do not match")
    is_valid, error_msg = validate_password(new_password)
    if not is_valid:
        return (None, error_msg)
    try:
        user_service.update_user(
            db_conn,
            user["id"],
            password=new_password,
            must_change_password=False,
        )
        return ("Password updated successfully", None)
    except Exception:
        logging.exception(
            "Error updating password for user %s", user.get("username")
        )
        return (None, "Error updating password. Please try again.")


class LDAPLoginHandler(BaseHandler):
    def get_template_namespace(self):
        return _sso_only_namespace(self, super().get_template_namespace())

    def get(self):
        cu = self.current_user
        if cu:
            if isinstance(cu, dict) and cu.get("must_change_password"):
                mq = tornado.escape.url_escape(FILES_BASE_URL)
                self.redirect(f"/auth/mandatory-password?next={mq}")
                return
            self.redirect(FILES_BASE_URL)
            return
        self.render(LOGIN_HTML, error=None, settings=self.settings)

    def post(self):
        if not _local_login_allowed(self):
            self.set_status(403)
            self.render(LOGIN_HTML, error=SSO_ONLY_MSG, settings=self.settings)
            return
        if not check_login_rate_limit(_limit_ip(self)):
            self.set_status(429)
            self.render(
                LOGIN_HTML,
                error=TOO_MANY_LOGIN_ATTEMPTS_MSG,
                settings=self.settings,
            )
            return

        username = self.get_argument("username", "").strip()
        password = self.get_argument("password", "")

        if not username or not password:
            self.render(
                LOGIN_HTML,
                error="Username and password are required.",
                settings=self.settings,
            )
            return
        if len(username) > LOGIN_USERNAME_MAX_LEN or len(password) > LOGIN_PASSWORD_MAX_LEN:
            self.render(
                LOGIN_HTML, error=INVALID_INPUT_LENGTH_MSG, settings=self.settings
            )
            return

        import re

        if not re.match(r"^[a-zA-Z0-9_.\-@]+$", username):
            self.render(
                LOGIN_HTML,
                error="Invalid username format.",
                settings=self.settings,
            )
            return

        try:
            server = make_ldap_server(self.settings["ldap_server"])
            username_dn_escaped = escape_rdn(username)
            db_conn = self.db_conn
            if db_conn:
                existing = self.get_service("user_service").get_user(db_conn, username)
                if existing and existing.get("active") in (0, False):
                    self.render(
                        LOGIN_HTML,
                        error="Authentication failed. Please check your credentials.",
                        settings=self.settings,
                    )
                    return
            conn = Connection(
                server,
                user=self.settings["ldap_user_template"].format(
                    username=username_dn_escaped
                ),
                password=password,
                auto_bind=False,
            )
            if str(self.settings["ldap_server"] or "").lower().startswith("ldap://"):
                if not conn.start_tls():
                    raise OSError("LDAP STARTTLS failed")
            if not conn.bind():
                raise OSError("LDAP bind failed")
            username_escaped = escape_filter_chars(username)
            conn.search(
                search_base=self.settings["ldap_base_dn"],
                search_filter=self.settings["ldap_filter_template"].format(
                    username=username_escaped
                ),
                attributes=self.settings["ldap_attributes"],
            )

            if not _ldap_authorized(conn, self.settings.get("ldap_attribute_map", [])):
                self.render(
                    LOGIN_HTML,
                    error="Access denied. You do not have permission to access this system.",
                    settings=self.settings,
                )
                return

            user_role = "user"
            db_conn = self.db_conn
            if db_conn:
                admin_users = self.settings.get("admin_users", [])
                user_role = _ldap_sync_user(
                    db_conn,
                    username,
                    admin_users,
                    user_service=self.get_service("user_service"),
                )

            _apply_session_cookies(self, username, user_role)
            u_after = (
                self.get_service("user_service").get_user(db_conn, username)
                if db_conn
                else None
            )
            if u_after and u_after.get("must_change_password"):
                from aird.core.authentik_sso import password_change_url

                if not password_change_url(db_conn):
                    mq = tornado.escape.url_escape(FILES_BASE_URL)
                    self.redirect(f"/auth/mandatory-password?next={mq}")
                    return
            self.redirect(FILES_BASE_URL)
        except Exception:
            self.render(
                LOGIN_HTML,
                error="Authentication failed. Please check your credentials.",
                settings=self.settings,
            )


class ApiLoginHandler(BaseHandler):
    """POST /api/auth/login — JSON session for a native client."""

    def check_xsrf_cookie(self):
        return

    def post(self):
        if not _local_login_allowed(self):
            self.write_json_error(403, SSO_ONLY_MSG)
            return
        if not check_login_rate_limit(_limit_ip(self)):
            self.write_json_error(429, TOO_MANY_LOGIN_ATTEMPTS_MSG)
            return
        try:
            body = json.loads(self.request.body or b"{}")
        except json.JSONDecodeError:
            self.write_json_error(400, "Invalid JSON")
            return
        if not isinstance(body, dict):
            self.write_json_error(400, "Invalid JSON")
            return
        username = str(body.get("username") or "").strip()
        password = str(body.get("password") or "")
        if (
            not username
            or not password
            or len(username) > LOGIN_USERNAME_MAX_LEN
            or len(password) > LOGIN_PASSWORD_MAX_LEN
        ):
            self.write_json_error(401, INVALID_CREDENTIALS_MSG)
            return
        if self.db_conn is None:
            self.write_json_error(500, "Database unavailable")
            return
        try:
            user = self.get_service("user_service").authenticate(
                self.db_conn, username, password
            )
        except Exception:
            logging.exception("API login failed")
            self.write_json_error(500, "Error processing login request. Please try again.")
            return
        if user is None:
            self.write_json_error(401, INVALID_CREDENTIALS_MSG)
            return
        role = user["role"]
        from aird.constants import SESSION_CLIENT_ANDROID
        from aird.db.sessions import revoke_other_client_sessions

        session_id = establish_server_session(
            self,
            username,
            role,
            is_admin=role == "admin",
            client=SESSION_CLIENT_ANDROID,
        )
        if not session_id:
            self.write_json_error(500, "Session store unavailable")
            return
        # One Android device at a time; web sessions stay intact.
        revoke_other_client_sessions(
            self.db_conn,
            username,
            client=SESSION_CLIENT_ANDROID,
            keep_session_id=session_id,
        )
        _publish_user_authenticated(self, username=username, role=role)
        self.get_service("audit_service").log(
            self.db_conn, "login", username=username, ip=self.request.remote_ip
        )
        self.write(
            {
                "token": session_id,
                "username": username,
                "role": role,
                "must_change_password": bool(user.get("must_change_password")),
                "client": SESSION_CLIENT_ANDROID,
            }
        )


class ApiLogoutHandler(BaseHandler):
    """POST /api/auth/logout — revoke the bearer session or the cookie session."""

    @tornado.web.authenticated
    def post(self):
        from aird.core.authentik_sso import post_logout_redirect_url

        terminate_server_session(self)
        redirect = post_logout_redirect_url(self.db_conn)
        self.write({"ok": True, "redirect": redirect})


def _try_authentik_auto_login(handler: BaseHandler) -> bool:
    """Sign in from the Authentik username header. Return True if a response was sent."""
    from aird.core.authentik_sso import (
        ACCESS_DENIED_HTML,
        decide_authentik_login,
        display_name_from_headers,
        find_sso_user,
        load_authentik_sso,
        stable_username_from_headers,
    )

    conn = handler.db_conn
    config = load_authentik_sso(conn)

    def lookup(username: str):
        service = handler.get_service("user_service")
        get_user = None
        if service is not None:
            get_user = lambda name: service.get_user(conn, name)  # noqa: E731
        return find_sso_user(conn, username, get_user)

    decision = decide_authentik_login(config, handler.request.headers, lookup)
    if decision.action == "form":
        return False
    if decision.action == "forbidden":
        handler.set_status(403)
        handler.set_header("Content-Type", "text/html; charset=UTF-8")
        handler.finish(ACCESS_DENIED_HTML)
        return True
    user = decision.user or {}
    username = str(user.get("username") or "")
    if not username:
        return False
    user_id = user.get("id")
    if user_id is not None and conn is not None:
        from aird.db.rename_user import sync_authentik_display_name

        stable = str(user.get("authentik_username") or "") or stable_username_from_headers(
            config, handler.request.headers
        )
        display = display_name_from_headers(config, handler.request.headers)
        try:
            renamed = sync_authentik_display_name(conn, int(user_id), stable, display)
        except Exception:
            logging.warning("Authentik display name was not applied", exc_info=True)
            renamed = username
        if renamed:
            username = renamed
    if user_id is not None and conn is not None:
        stamp = datetime.now().isoformat()
        try:
            handler.get_service("user_service").update_user(conn, user_id, last_login=stamp)
        except Exception:
            logging.warning("Authentik auto-login could not update last_login")
    role = str(user.get("role") or "user")
    _apply_session_cookies(handler, username, role)
    next_url = handler._get_safe_next_url()
    handler.redirect(next_url)
    return True


class LoginHandler(BaseHandler):
    def get_template_namespace(self):
        return _sso_only_namespace(self, super().get_template_namespace())

    def _is_safe_redirect_url(self, url: str) -> bool:
        """Validate that a redirect URL is safe (relative path only, no external redirects)."""
        if not url:
            return False
        # Must start with / and not with // (protocol-relative URL)
        if "\\" in url or "%5c" in url.lower():
            return False
        if not url.startswith("/") or url.startswith("//") or url.startswith("/\\"):
            return False
        # Block URLs with protocol schemes
        if ":" in url.split("/")[0]:
            return False
        return True

    def _get_safe_next_url(self) -> str:
        """Get a validated next URL, defaulting to /files/ if invalid."""
        next_url = self.get_argument("next", FILES_BASE_URL)
        if len(next_url) > SAFE_NEXT_URL_MAX_LEN:
            return FILES_BASE_URL
        if self._is_safe_redirect_url(next_url):
            return next_url
        return FILES_BASE_URL

    def get(self):
        logged_out = self.get_argument("logged_out", "") == "1"
        user = self.current_user
        if user and not logged_out:
            from aird.core.authentik_sso import password_change_url

            if (
                isinstance(user, dict)
                and user.get("must_change_password")
                and not password_change_url(self.db_conn)
            ):
                next_url = self._get_safe_next_url()
                mq = tornado.escape.url_escape(next_url)
                self.redirect(f"/auth/mandatory-password?next={mq}")
                return
            # Already logged in, redirect to intended destination or files page
            next_url = self._get_safe_next_url()
            logging.info("User already authenticated, redirecting to safe URL")
            self.redirect(next_url)
            return
        # After an explicit logout, skip SSO auto-login so the login form shows.
        # When Authentik is the only way in, the logout also ended the
        # Authentik session, so a request that gets here signed in again.
        from aird.core.authentik_sso import authentik_only

        if (not logged_out or authentik_only(self.db_conn)) and _try_authentik_auto_login(self):
            return
        # Not logged in, show login form with next URL preserved
        next_url = self._get_safe_next_url()
        logging.debug("Showing login form")
        self.render(LOGIN_HTML, error=None, settings=self.settings, next_url=next_url)

    def post(self):
        if not _local_login_allowed(self):
            self.set_status(403)
            self.render(
                LOGIN_HTML,
                error=SSO_ONLY_MSG,
                settings=self.settings,
                next_url=self._get_safe_next_url(),
            )
            return
        if not check_login_rate_limit(_limit_ip(self)):
            self.set_status(429)
            self.render(
                LOGIN_HTML,
                error=TOO_MANY_LOGIN_ATTEMPTS_MSG,
                settings=self.settings,
                next_url=self._get_safe_next_url(),
            )
            return

        try:
            auth_req = AuthRequest.from_handler(self)
            username = auth_req.username
            password = auth_req.password
            token = auth_req.token
            next_url = self._get_safe_next_url()
        except InputTooLongError:
            self.render(
                LOGIN_HTML,
                error="Input is too long. Please shorten username, password, or token.",
                settings=self.settings,
                next_url=self._get_safe_next_url(),
            )
            return
        except Exception:
            logging.exception("Error parsing login form data")
            self.render(
                LOGIN_HTML,
                error="Error processing login request. Please try again.",
                settings=self.settings,
                next_url=FILES_BASE_URL,
            )
            return

        # Token takes priority: if a token is submitted, never fall through to
        # username/password (prevents autofill from shadowing an explicit token).
        if token and _try_token_login(self, token, next_url):
            return
        if (
            username
            and password
            and _try_username_password_login(self, username, password, next_url)
        ):
            return
        if username or password:
            self.render(
                LOGIN_HTML,
                error=INVALID_CREDENTIALS_MSG,
                settings=self.settings,
                next_url=next_url,
            )
        else:
            self.render(
                LOGIN_HTML,
                error="Username/password or token is required.",
                settings=self.settings,
                next_url=next_url,
            )


class AdminLoginHandler(BaseHandler):
    def shell_eligible(self) -> bool:
        """The admin sign-in form stays this page."""
        return False

    def get_template_namespace(self):
        return _sso_only_namespace(self, super().get_template_namespace())

    def get(self):
        cu = self.current_user
        from aird.core.authentik_sso import password_change_url

        if (
            cu
            and isinstance(cu, dict)
            and cu.get("must_change_password")
            and not password_change_url(self.db_conn)
        ):
            n = tornado.escape.url_escape(ADMIN_URL)
            self.redirect(f"/auth/mandatory-password?next={n}")
            return
        if self.is_admin_user():
            self.redirect(ADMIN_URL)
            return
        if not _local_login_allowed(self):
            if cu:
                self.set_status(403)
                self.render(ADMIN_LOGIN_TEMPLATE, error=SSO_ONLY_ADMIN_MSG)
                return
            self.redirect("/login?next=" + tornado.escape.url_escape(ADMIN_URL))
            return
        self.render(ADMIN_LOGIN_TEMPLATE, error=None)

    def post(self):
        if not _local_login_allowed(self):
            self.set_status(403)
            self.render(ADMIN_LOGIN_TEMPLATE, error=SSO_ONLY_MSG)
            return
        if not check_login_rate_limit(_limit_ip(self)):
            self.set_status(429)
            self.render(
                ADMIN_LOGIN_TEMPLATE,
                error=TOO_MANY_LOGIN_ATTEMPTS_MSG,
            )
            return

        try:
            auth_req = AuthRequest.from_handler(self)
        except InputTooLongError:
            self.render(
                ADMIN_LOGIN_TEMPLATE,
                error="Input is too long. Please shorten username, password, or token.",
            )
            return
        username = auth_req.username
        password = auth_req.password
        token = auth_req.token

        # Token takes priority: if a token is submitted, never fall through to
        # username/password (prevents autofill from shadowing an explicit token).
        if token and _try_admin_token_login(self, token):
            return
        if (
            username
            and password
            and _try_admin_username_password_login(self, username, password)
        ):
            return
        if username or password or token:
            self.render(ADMIN_LOGIN_TEMPLATE, error=INVALID_CREDENTIALS_MSG)
        else:
            self.render(
                ADMIN_LOGIN_TEMPLATE,
                error="Username/password or token is required.",
            )


def _mandatory_password_safe_next(next_arg: str) -> str:
    if not next_arg or len(next_arg) > SAFE_NEXT_URL_MAX_LEN:
        return FILES_BASE_URL
    if not next_arg.startswith("/") or next_arg.startswith("//"):
        return FILES_BASE_URL
    if ":" in next_arg.split("/")[0]:
        return FILES_BASE_URL
    return next_arg


class MandatoryPasswordHandler(BaseHandler):
    @tornado.web.authenticated
    def get(self):
        cu = self.current_user
        if not isinstance(cu, dict):
            self.redirect(FILES_BASE_URL)
            return
        row = self.get_service("user_service").get_user(self.db_conn, cu["username"])
        if not row or not row.get("must_change_password"):
            self.redirect(
                _mandatory_password_safe_next(self.get_argument("next", ""))
            )
            return
        from aird.core.authentik_sso import password_change_url

        authentik_url = password_change_url(self.db_conn)
        if authentik_url:
            self.redirect(authentik_url)
            return
        if cu.get("username") in self._TOKEN_ONLY_USERNAMES:
            self.redirect(FILES_BASE_URL)
            return
        next_url = _mandatory_password_safe_next(self.get_argument("next", ""))
        self.render(
            MANDATORY_PASSWORD_TEMPLATE,
            error=None,
            next_url=next_url,
            username=cu.get("username", ""),
        )

    @tornado.web.authenticated
    def post(self):
        db_conn = self.db_conn
        cu = self.current_user
        if not db_conn or not isinstance(cu, dict):
            self.redirect(LOGIN_URL)
            return
        row = self.get_service("user_service").get_user(db_conn, cu["username"])
        if not row or not row.get("must_change_password"):
            self.redirect(FILES_BASE_URL)
            return
        from aird.core.authentik_sso import password_change_url

        authentik_url = password_change_url(db_conn)
        if authentik_url:
            self.redirect(authentik_url)
            return
        if cu.get("username") in self._TOKEN_ONLY_USERNAMES:
            self.redirect(FILES_BASE_URL)
            return

        from aird.db.users import verify_password

        current_password = self.get_argument("current_password", "")
        new_password = self.get_argument("new_password", "")
        confirm_password = self.get_argument("confirm_password", "")
        next_url = _mandatory_password_safe_next(self.get_argument("next", ""))
        if (
            len(new_password) > LOGIN_PASSWORD_MAX_LEN
            or len(confirm_password) > LOGIN_PASSWORD_MAX_LEN
        ):
            self.render(
                MANDATORY_PASSWORD_TEMPLATE,
                error="Password fields are too long.",
                next_url=next_url,
                username=cu.get("username", ""),
            )
            return

        if not new_password:
            self.render(
                MANDATORY_PASSWORD_TEMPLATE,
                error="Enter a new password.",
                next_url=next_url,
                username=cu.get("username", ""),
            )
            return
        if not verify_password(current_password, row.get("password_hash") or ""):
            self.render(
                MANDATORY_PASSWORD_TEMPLATE,
                error="Current password is incorrect.",
                next_url=next_url,
                username=cu.get("username", ""),
            )
            return

        is_valid, err = validate_password(new_password)
        if not is_valid:
            self.render(
                MANDATORY_PASSWORD_TEMPLATE,
                error=err,
                next_url=next_url,
                username=cu.get("username", ""),
            )
            return
        if new_password != confirm_password:
            self.render(
                MANDATORY_PASSWORD_TEMPLATE,
                error="Passwords do not match.",
                next_url=next_url,
                username=cu.get("username", ""),
            )
            return

        ok = self.get_service("user_service").update_user(
            db_conn,
            row["id"],
            password=new_password,
            must_change_password=False,
        )
        if not ok:
            self.render(
                MANDATORY_PASSWORD_TEMPLATE,
                error="Could not update password. Try again.",
                next_url=next_url,
                username=cu.get("username", ""),
            )
            return
        from aird.db.sessions import revoke_other_sessions

        keep = str(cu.get("_session_id") or "")
        revoke_other_sessions(db_conn, cu["username"], keep)
        self.redirect(next_url)


class LogoutHandler(XSRFTokenMixin, BaseHandler):
    def _finish_logout(self):
        from aird.core.authentik_sso import post_logout_redirect_url

        terminate_server_session(self)
        self.redirect(post_logout_redirect_url(self.db_conn))

    def post(self):
        self._finish_logout()

    def get(self):
        logging.warning(
            "Deprecated GET /logout from %s; use POST with XSRF",
            getattr(self.request, "remote_ip", ""),
        )
        # Still clear the session: a bare redirect to /login leaves cookies
        # intact and LoginHandler immediately bounces the user back in.
        self._finish_logout()


def _session_public_view(session: dict, current_session_id: str | None) -> dict:
    return {
        "id": session["id"],
        "created_at": session["created_at"],
        "last_active_at": session["last_active_at"],
        "expires_at": session["expires_at"],
        "ip_address": session.get("ip_address") or "",
        "user_agent": session.get("user_agent") or "",
        "client": session.get("client") or "web",
        "current": session["id"] == current_session_id,
    }


def _session_list_views(sessions: list, current_session_id: str | None) -> list:
    views = [_session_public_view(session, current_session_id) for session in sessions]
    views.sort(key=lambda row: not row["current"])
    return views


class SessionListAPIHandler(BaseHandler):
    @tornado.web.authenticated
    def get(self):
        username = _profile_username(self.current_user)
        if username in _TOKEN_ONLY_PROFILE_USERNAMES:
            self.set_status(403)
            self.write({"error": "Sessions are not available for token logins."})
            return
        if self.db_conn is None:
            self.set_status(500)
            self.write({"error": DB_NOT_AVAILABLE_MSG})
            return
        sessions = list_sessions_for_user(self.db_conn, username)
        current_id = self.get_session_id()
        self.set_header("Content-Type", "application/json")
        self.write(
            {"sessions": _session_list_views(sessions, current_id)}
        )


class SessionRevokeAPIHandler(BaseHandler):
    @tornado.web.authenticated
    def post(self, session_id: str):
        username = _profile_username(self.current_user)
        if username in _TOKEN_ONLY_PROFILE_USERNAMES:
            self.set_status(403)
            self.write({"error": "Sessions are not available for token logins."})
            return
        if self.db_conn is None:
            self.set_status(500)
            self.write({"error": DB_NOT_AVAILABLE_MSG})
            return
        current_id = self.get_session_id()
        revoked = revoke_session_for_user(self.db_conn, session_id, username)
        if not revoked:
            self.set_status(404)
            self.write({"error": "Session not found"})
            return
        logged_out = session_id == current_id
        if logged_out:
            terminate_server_session(self)
        self.set_header("Content-Type", "application/json")
        self.write({"revoked": True, "logged_out": logged_out})


class ProfileHandler(BaseHandler):
    @tornado.web.authenticated
    def get(self):
        ldap_enabled = self.settings.get("ldap_server") is not None
        _profile_render(
            self,
            _profile_display_user(self.current_user),
            ldap_enabled=ldap_enabled,
        )

    @tornado.web.authenticated
    def post(self):
        ldap_enabled = self.settings.get("ldap_server") is not None
        nominated = self.get_argument("nominate_email", "").strip()
        if nominated and not self.get_argument("new_password", ""):
            current = _profile_display_user(self.current_user)
            if current is None or self.db_conn is None:
                _profile_render(self, current, error="Sign in before nominating an email", ldap_enabled=ldap_enabled)
                return
            from aird.handlers.invite_handlers import nominate_email

            error = nominate_email(
                self.db_conn, nominated, str(current.get("username") or "")
            )
            _profile_render(
                self,
                current,
                error=error,
                success=None if error else "Nomination sent to an admin",
                ldap_enabled=ldap_enabled,
            )
            return
        # Token-authenticated users cannot change their password via this form.
        current_user = self.current_user
        if _profile_display_user(current_user) is None:
            _profile_render(
                self,
                None,
                error="Profile management is not available for token-authenticated sessions.",
                ldap_enabled=ldap_enabled,
            )
            return

        db_conn = self.db_conn
        if not db_conn:
            _profile_render(
                self,
                current_user,
                error=DB_NOT_AVAILABLE_MSG,
                ldap_enabled=ldap_enabled,
            )
            return

        if _profile_authentik_password_url(self):
            _profile_render(
                self,
                current_user,
                error="Change your password in Authentik.",
                ldap_enabled=ldap_enabled,
            )
            return

        user_service = self.get_service("user_service")
        user = user_service.get_user(db_conn, current_user["username"])
        if not user:
            _profile_render(
                self,
                current_user,
                error="User not found",
                ldap_enabled=ldap_enabled,
            )
            return

        current_password = self.get_argument("current_password", "")
        new_password = self.get_argument("new_password", "")
        confirm_password = self.get_argument("confirm_password", "")

        if new_password:
            authenticated = user_service.authenticate(db_conn, current_user["username"], current_password)
            if not authenticated:
                _profile_render(
                    self,
                    current_user,
                    error="Current password is incorrect.",
                    ldap_enabled=ldap_enabled,
                )
                return

        if (
            len(new_password) > LOGIN_PASSWORD_MAX_LEN
            or len(confirm_password) > LOGIN_PASSWORD_MAX_LEN
        ):
            _profile_render(
                self,
                self.current_user,
                error="Password fields are too long.",
                ldap_enabled=ldap_enabled,
            )
            return

        success_msg, error_msg = _do_profile_password_update(
            db_conn,
            user,
            new_password,
            confirm_password,
            user_service=user_service,
        )
        _profile_render(
            self,
            current_user,
            success=success_msg,
            error=error_msg,
            ldap_enabled=ldap_enabled,
        )
