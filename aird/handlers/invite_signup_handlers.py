"""Public invite link, OTP verification, and signup completion."""

from __future__ import annotations

import json
import logging
import re

import tornado.web

from aird.core.avatar import (
    etag_matches,
    file_etag,
    portrait_file,
    process_and_save,
    versioned_avatar_url,
)
from aird.core.invite_aird_send import send_aird_invite
from aird.core.invite_signup import complete_signup
from aird.core.security import validate_password
from aird.db.audit import log_audit
from aird.db.invites import valid_username
from aird.db.invites_aird import (
    bump_otp_attempt,
    get_invite_by_token,
    mark_opened,
    mark_otp_verified,
    otp_context,
    otp_resend_allowed,
    store_otp,
)
from aird.email.invite_letters import otp_letter
from aird.handlers.base_handler import BaseHandler, require_admin
from aird.mail.otp import MAX_ATTEMPTS, codes_match, expired, new_code
from aird.mail.send import send_system
from aird.services.email_service import public_base_url

logger = logging.getLogger(__name__)

TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{20,128}$")


class InviteSignupHandler(BaseHandler):
    """GET /invite/<token> — signup wizard shell."""

    def get(self, token: str):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            self.write("Service unavailable")
            return
        if not TOKEN_RE.fullmatch(token or ""):
            self.render("invite_signup.html", error="Invite not found", invite=None, token="")
            return
        invite = get_invite_by_token(conn, token)
        if invite is None:
            self.render("invite_signup.html", error="This invite has expired or was already used", invite=None, token="")
            return
        if invite["status"] == "sent":
            mark_opened(conn, int(invite["id"]))
            invite = get_invite_by_token(conn, token) or invite
        default_user = invite["email"].split("@", 1)[0]
        default_user = re.sub(r"[^a-zA-Z0-9_-]", "", default_user)[:50]
        self.render(
            "invite_signup.html",
            error=None,
            invite=invite,
            token=token,
            default_username=default_user,
            estate=bool(invite.get("estate")),
        )


class InviteOtpSendHandler(BaseHandler):
    def check_xsrf_cookie(self):
        return

    def post(self):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            self.write({"error": "Service unavailable"})
            return
        try:
            body = json.loads(self.request.body.decode("utf-8") or "{}")
        except (UnicodeError, ValueError):
            body = {}
        token = str(body.get("token") or "")
        invite = get_invite_by_token(conn, token) if TOKEN_RE.fullmatch(token) else None
        if invite is None:
            self.set_status(404)
            self.write({"error": "Invite not found"})
            return
        err = otp_resend_allowed(invite)
        if err:
            self.set_status(429)
            self.write({"error": err})
            return
        code = new_code()
        store_otp(conn, int(invite["id"]), code)
        subject, text, html = otp_letter(code)
        if not send_system(invite["email"], subject, text, html_body=html):
            self.set_status(503)
            self.write({"error": "Code email was not sent"})
            return
        self.write({"ok": True})


class InviteOtpVerifyHandler(BaseHandler):
    def check_xsrf_cookie(self):
        return

    def post(self):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            self.write({"error": "Service unavailable"})
            return
        try:
            body = json.loads(self.request.body.decode("utf-8") or "{}")
        except (UnicodeError, ValueError):
            body = {}
        token = str(body.get("token") or "")
        code = str(body.get("code") or "").strip()
        invite = get_invite_by_token(conn, token) if TOKEN_RE.fullmatch(token) else None
        if invite is None:
            self.set_status(404)
            self.write({"error": "Invite not found"})
            return
        if expired(str(invite.get("otp_expires") or "")):
            self.set_status(400)
            self.write({"error": "Code expired"})
            return
        key = otp_context(invite)
        if not codes_match(key, code, str(invite.get("otp_hash") or "")):
            attempts = bump_otp_attempt(conn, int(invite["id"]))
            if attempts >= MAX_ATTEMPTS:
                self.set_status(403)
                self.write({"error": "Too many attempts"})
                return
            self.set_status(400)
            self.write({"error": "Incorrect code"})
            return
        if not mark_otp_verified(conn, int(invite["id"])):
            self.set_status(409)
            self.write({"error": "Invite state changed"})
            return
        self.write({"ok": True})


class InviteCompleteHandler(BaseHandler):
    def check_xsrf_cookie(self):
        return

    def post(self):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            self.write({"error": "Service unavailable"})
            return
        try:
            body = json.loads(self.request.body.decode("utf-8") or "{}")
        except (UnicodeError, ValueError):
            body = {}
        token = str(body.get("token") or "")
        invite = get_invite_by_token(conn, token) if TOKEN_RE.fullmatch(token) else None
        if invite is None or invite["status"] != "otp_ok":
            self.set_status(400)
            self.write({"error": "Finish email verification first"})
            return
        username = str(body.get("username") or "").strip()
        password = str(body.get("password") or "")
        first = str(body.get("first_name") or "").strip()
        last = str(body.get("last_name") or "").strip()
        if not first or not last:
            self.set_status(400)
            self.write({"error": "Enter your first and last name"})
            return
        if not valid_username(username):
            self.set_status(400)
            self.write({"error": "Choose a valid username"})
            return
        ok, pw_err = validate_password(password)
        if not ok:
            self.set_status(400)
            self.write({"error": pw_err or "Password is too weak"})
            return
        error = complete_signup(
            conn,
            int(invite["id"]),
            username=username,
            password=password,
            first_name=first,
            last_name=last,
        )
        if error:
            self.set_status(400)
            self.write({"error": error})
            return
        avatar_b64 = body.get("avatar_base64")
        if isinstance(avatar_b64, str) and avatar_b64.startswith("data:"):
            try:
                import base64

                header, _, payload = avatar_b64.partition(",")
                if "base64" in header and payload:
                    raw = base64.b64decode(payload, validate=True)
                    root = getattr(self.settings, "root_dir", None) or "."
                    process_and_save(root, username, raw)
                    _publish_portrait(self, {"username": username}, only_if_empty=False, root=root)
            except Exception:
                logger.warning("Invite signup avatar was not saved", exc_info=True)
        self.write({"ok": True, "username": username})


class AdminAirdInviteHandler(BaseHandler):
    @tornado.web.authenticated
    @require_admin(deny_status=403, deny_body="Access denied")
    def post(self):
        conn = self.db_conn
        if conn is None:
            self.set_status(503)
            self.write("Database not available")
            return
        action = self.get_argument("invite_action", "")
        actor = str((self.current_user or {}).get("username") or "")
        if action == "send":
            email = self.get_argument("invite_email", "").strip()
            estate = self.get_argument("invite_estate", "off") == "on"
            error = send_aird_invite(conn, email, actor, estate=estate)
            if error:
                self.redirect(f"/admin/users?invite_error={tornado.escape.url_escape(error)}")
                return
            log_audit(conn, "aird_invite_sent", username=actor, details=email)
        elif action == "resend":
            from aird.db.invites_aird import get_aird_invite, rotate_token
            from aird.email.invite_letters import invite_letter
            from aird.email.budget import reserve, release

            try:
                invite_id = int(self.get_argument("invite_id", "0"))
            except ValueError:
                self.redirect("/admin/users?invite_error=Invite%20not%20found")
                return
            invite = get_aird_invite(conn, invite_id)
            if invite is None:
                self.redirect("/admin/users?invite_error=Invite%20not%20found")
                return
            email = invite["email"]
            if not reserve(conn, email, 1):
                self.redirect("/admin/users?invite_error=Daily%20email%20limit%20reached")
                return
            token = rotate_token(conn, invite_id)
            if not token:
                release(conn, email, 1)
                self.redirect("/admin/users?invite_error=Could%20not%20resend")
                return
            link = f"{public_base_url().rstrip('/')}/invite/{token}"
            subject, text, html = invite_letter(link=link, estate=bool(invite.get("estate")))
            if not send_system(email, subject, text, html_body=html):
                release(conn, email, 1)
                self.redirect("/admin/users?invite_error=Email%20was%20not%20sent")
                return
            log_audit(conn, "aird_invite_resent", username=actor, details=email)
        self.redirect("/admin/users")


def _current_portrait(username: str, root=None) -> tuple[str, str] | None:
    from aird.constants import ROOT_DIR

    found = portrait_file(root or ROOT_DIR, username)
    if found is None:
        return None
    path, media = found
    url = versioned_avatar_url(public_base_url(), username, path.stat().st_mtime_ns)
    return url, media


def _publish_portrait(handler: BaseHandler, user: dict, *, only_if_empty: bool, root=None) -> None:
    """Point Authentik and Bulwark at the current portrait. Mail failures stay warnings."""
    conn = handler.db_conn
    username = str(user.get("username") or "")
    portrait = _current_portrait(username, root)
    if conn is None or portrait is None:
        return
    url, media = portrait
    try:
        from aird.core.authentik_directory import client_from_conn, directory_enabled

        if directory_enabled(conn):
            client = client_from_conn(conn)
            ak = str(user.get("authentik_username") or username)
            remote = client.get_user(ak)
            if isinstance(remote, dict) and remote.get("pk"):
                attrs = remote.get("attributes") or {}
                if not isinstance(attrs, dict):
                    attrs = {}
                current = str(attrs.get("avatar") or "").strip()
                if not (only_if_empty and current) and current != url:
                    attrs["avatar"] = url
                    client.update_user(int(remote["pk"]), {"attributes": attrs})
    except Exception:
        logger.warning("Authentik avatar attribute was not updated", exc_info=True)
    try:
        from aird.mail.avatar_contact import sync_avatar_contacts

        sync_avatar_contacts(conn, username, url, media)
    except Exception:
        logger.warning("Stalwart avatar contact was not updated", exc_info=True)


class AvatarHandler(BaseHandler):
    """GET /api/avatar/<username> — public profile photo."""

    def get(self, username: str):
        from aird.constants import ROOT_DIR
        from aird.core.avatar import avatar_path, ensure_generated_avatar, generated_avatar_path
        from aird.db.users import get_user_by_username

        jpeg = avatar_path(ROOT_DIR, username)
        if jpeg.is_file():
            self._send_avatar(jpeg, "image/jpeg")
            return
        svg = generated_avatar_path(ROOT_DIR, username)
        created = False
        if not svg.is_file():
            user = get_user_by_username(self.db_conn, username) if self.db_conn is not None else None
            if not user:
                self.set_status(404)
                self.finish()
                return
            svg, created = ensure_generated_avatar(ROOT_DIR, str(user.get("username") or username))
            if created and svg is not None:
                _publish_portrait(self, user, only_if_empty=True)
        if svg is None or not svg.is_file():
            self.set_status(404)
            self.finish()
            return
        self._send_avatar(svg, "image/svg+xml")

    def _send_avatar(self, path, content_type: str) -> None:
        etag = file_etag(path)
        self.set_header("ETag", etag)
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("Cross-Origin-Resource-Policy", "cross-origin")
        if content_type == "image/jpeg":
            self.set_header("Cache-Control", "private, max-age=0, must-revalidate")
        else:
            self.set_header("Cache-Control", "public, max-age=300")
        if etag_matches(self.request.headers.get("If-None-Match", ""), etag):
            self.set_status(304)
            self.finish()
            return
        self.set_header("Content-Type", content_type)
        self.write(path.read_bytes())


def _avatar_crop(handler) -> tuple[float, float, float, float] | None:
    raw = [handler.get_argument(key, "") for key in ("crop_x", "crop_y", "crop_w", "crop_h")]
    if not any(str(item).strip() for item in raw):
        return None
    try:
        x, y, w, h = (float(item) for item in raw)
    except (TypeError, ValueError):
        return ()
    return (x, y, w, h)


class ProfileAvatarHandler(BaseHandler):
    @tornado.web.authenticated
    def post(self):
        conn = self.db_conn
        user = self.current_user
        if not user or conn is None:
            self.set_status(401)
            self.write({"error": "Sign in required"})
            return
        file_obj = self.request.files.get("avatar")
        if not file_obj:
            self.set_status(400)
            self.write({"error": "No file uploaded"})
            return
        body = file_obj[0].body
        username = str(user.get("username") or "")
        from aird.constants import ROOT_DIR

        crop = _avatar_crop(self)
        if crop == ():
            self.set_status(400)
            self.write({"error": "Crop could not be read"})
            return
        err = process_and_save(ROOT_DIR, username, body, crop=crop)
        if err:
            self.set_status(400)
            self.write({"error": err})
            return
        _publish_portrait(self, user, only_if_empty=False)
        portrait = _current_portrait(username)
        self.write({"ok": True, "url": portrait[0] if portrait else ""})