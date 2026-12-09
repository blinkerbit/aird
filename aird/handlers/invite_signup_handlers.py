"""Public invite link, OTP verification, and signup completion."""

from __future__ import annotations

import json
import logging
import re

import tornado.web

from aird.core.avatar import (
    ensure_generated_avatar,
    etag_matches,
    file_etag,
    portrait_file,
    process_and_save,
    versioned_avatar_url,
)
from aird.core.invite_signup import clean_gender, complete_signup, signup_field_error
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


RETIRED_INVITE_MSG = (
    "This invite link has been replaced. Ask the person who invited you to send a new invite."
)


def _retired_api(handler: BaseHandler) -> None:
    """Invites now go through Authentik; AIRD no longer takes sign-up passwords."""
    handler.set_status(410)
    handler.write({"error": RETIRED_INVITE_MSG})


class InviteSignupHandler(BaseHandler):
    """GET /invite/<token> — retired AIRD-hosted sign-up; explains what to do instead."""

    def get(self, token: str):
        self.set_status(410)
        self.render("invite_signup.html", error=RETIRED_INVITE_MSG, invite=None, token="")

    def _retired_wizard(self, token: str):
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
        _retired_api(self)

    def _retired_post(self):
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
        _retired_api(self)

    def _retired_post(self):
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
        _retired_api(self)

    def _retired_post(self):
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
        confirm = str(body.get("password_confirm") or "")
        first = str(body.get("first_name") or "").strip()
        last = str(body.get("last_name") or "").strip()
        gender = clean_gender(str(body.get("gender") or ""))
        field_error = signup_field_error(
            email=str(body.get("email") or ""),
            invite_email=str(invite.get("email") or ""),
            password=password,
            password_confirm=confirm,
            gender=str(body.get("gender") or ""),
        )
        if field_error:
            self.set_status(400)
            self.write({"error": field_error})
            return
        if gender is None:
            gender = ""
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
        saved_photo = False
        avatar_b64 = body.get("avatar_base64")
        if isinstance(avatar_b64, str) and avatar_b64.startswith("data:"):
            try:
                import base64

                header, _, payload = avatar_b64.partition(",")
                if "base64" in header and payload:
                    raw = base64.b64decode(payload, validate=True)
                    root = getattr(self.settings, "root_dir", None) or "."
                    if process_and_save(root, username, raw) is None:
                        saved_photo = True
                        _publish_portrait(self, {"username": username}, only_if_empty=False, root=root)
            except Exception:
                logger.warning("Invite signup avatar was not saved", exc_info=True)
        if not saved_photo:
            try:
                from aird.constants import ROOT_DIR

                svg, created = ensure_generated_avatar(ROOT_DIR, username)
                if created and svg is not None:
                    _publish_portrait(self, {"username": username}, only_if_empty=True, root=ROOT_DIR)
            except Exception:
                logger.warning("Invite signup portrait was not created", exc_info=True)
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
        from aird.core.invite_send import invite_by_email, resend_invite

        if action == "send":
            email = self.get_argument("invite_email", "").strip()
            estate = self.get_argument("invite_estate", "off") == "on"
            error = invite_by_email(conn, email, actor, estate=estate)
            if error:
                self.redirect(f"/admin/users?invite_error={tornado.escape.url_escape(error)}")
                return
            log_audit(conn, "invite_sent", username=actor, details=email)
            self.redirect("/admin/users?invite_notice=" + tornado.escape.url_escape(f"Invite sent to {email}"))
            return
        if action == "resend":
            try:
                invite_id = int(self.get_argument("invite_id", "0"))
            except ValueError:
                invite_id = 0
            error = resend_invite(conn, invite_id) if invite_id > 0 else "Invite not found"
            if error:
                self.redirect(f"/admin/users?invite_error={tornado.escape.url_escape(error)}")
                return
            log_audit(conn, "invite_resent", username=actor, details=f"id={invite_id}")
            self.redirect("/admin/users?invite_notice=Invite%20sent%20again")
            return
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


def _initials_avatar(handler, user: dict, *, root=None, rewrite: bool = False):
    """Write (or rewrite) this person's initials avatar. Returns (path, written)."""
    from aird.constants import ROOT_DIR
    from aird.core.avatar import (
        AVATAR_COLORS,
        color_index,
        ensure_generated_avatar,
        write_initials_avatar,
    )

    base = root or ROOT_DIR
    username = str(user.get("username") or "")
    name = str(user.get("display_name") or "") or username
    color = AVATAR_COLORS[color_index(handler.db_conn, username)]
    if rewrite:
        return write_initials_avatar(base, username, name=name, color=color), True
    return ensure_generated_avatar(base, username, name=name, color=color)


class AvatarHandler(BaseHandler):
    """GET /api/avatar/<username> — profile photo, or initials drawn here."""

    def get(self, username: str):
        from aird.constants import ROOT_DIR
        from aird.core.avatar import avatar_path, generated_avatar_path, is_initials_avatar
        from aird.db.users import get_user_by_username

        jpeg = avatar_path(ROOT_DIR, username)
        if jpeg.is_file():
            self._send_avatar(jpeg, "image/jpeg")
            return
        svg = generated_avatar_path(ROOT_DIR, username)
        if not is_initials_avatar(svg):
            # Missing, or a portrait from the old outside service: draw initials.
            user = get_user_by_username(self.db_conn, username) if self.db_conn is not None else None
            if not user:
                self.set_status(404)
                self.finish()
                return
            svg, created = _initials_avatar(self, user)
            if created and svg is not None:
                _publish_portrait(self, user, only_if_empty=False)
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


class ProfileAvatarStyleHandler(BaseHandler):
    """POST /api/profile/avatar/style: pick the initials colour, or remove the photo."""

    @tornado.web.authenticated
    def post(self):
        from aird.constants import ROOT_DIR
        from aird.core.avatar import AVATAR_COLORS, avatar_path, remove_photo, set_color_index

        conn = self.db_conn
        user = self.current_user if isinstance(self.current_user, dict) else None
        if not user or conn is None:
            self.set_status(401)
            self.write({"error": "Sign in required"})
            return
        username = str(user.get("username") or "")
        account = _account_for_avatar(conn, username) or {"username": username}
        action = self.get_argument("action", "")
        if action == "color":
            try:
                index = int(self.get_argument("color", ""))
            except ValueError:
                index = -1
            if not 0 <= index < len(AVATAR_COLORS):
                self.set_status(400)
                self.write({"error": "Pick one of the colours shown"})
                return
            set_color_index(conn, username, index)
            _initials_avatar(self, account, rewrite=True)
        elif action == "remove_photo":
            remove_photo(ROOT_DIR, username)
            _initials_avatar(self, account)
        else:
            self.set_status(400)
            self.write({"error": "Unknown request"})
            return
        if not avatar_path(ROOT_DIR, username).is_file():
            # The initials are what people see now; tell Authentik and mail.
            _publish_portrait(self, account, only_if_empty=False)
        portrait = _current_portrait(username)
        self.write(
            {
                "ok": True,
                "url": portrait[0] if portrait else "",
                "photo": avatar_path(ROOT_DIR, username).is_file(),
            }
        )


def _account_for_avatar(conn, username: str) -> dict | None:
    from aird.db.users import get_user_by_username

    try:
        return get_user_by_username(conn, username)
    except Exception:
        return None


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