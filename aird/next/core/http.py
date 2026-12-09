"""Base class for the new web app's JSON endpoints.

Subclass :class:`NextJsonHandler`, set ``flag`` (and ``plugin`` when a plugin
assignment gates the endpoint), and write ``get``/``post``/… with
:meth:`~NextJsonHandler.json_body` and :meth:`~NextJsonHandler.send_json`.
What it guarantees, matching ``ApiError`` in ``aird/next/contracts/wire.schema.json``:

* Signed out: ``401 {"error": "auth_required"}``, never a redirect to the login page.
* Flag off: ``404 {"error": "disabled"}``, before anything else is looked at.
* Plugin not assigned to this person: ``403 {"error": "forbidden"}``.
* Forced password change pending: ``403 {"error": "forbidden", "detail": "password_change_required"}``.
* Missing or stale XSRF token on a write: ``403 {"error": "xsrf_stale"}``. Send the
  token in the ``X-XSRFToken`` header.
* Body over ``max_body_bytes``: ``413 {"error": "too_large"}``.
* Every error, including unexpected exceptions, is a JSON ``ApiError`` body, and
  responses are never cached.
"""

from __future__ import annotations

import json
import math
from typing import Any, ClassVar

import tornado.web

from aird.handlers.base_handler import BaseHandler, get_username_string_for_db
from aird.next import flags

_STATUS_CODES = {
    400: "bad_request",
    401: "auth_required",
    403: "forbidden",
    404: "not_found",
    405: "bad_request",
    409: "conflict",
    413: "too_large",
    429: "rate_limited",
    503: "unavailable",
}


class ApiError(tornado.web.HTTPError):
    """Raise to answer with an ``ApiError`` body.

    ``extra`` adds fields beside ``error`` (for example ``current`` in a
    ``SettingConflict``). ``retry_after`` (seconds) also sets ``Retry-After``.
    """

    def __init__(
        self,
        status: int,
        code: str,
        detail: str = "",
        *,
        retry_after: float | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(status, log_message=f"{code}: {detail}" if detail else code)
        self.code = code
        self.detail = detail
        self.retry_after = retry_after
        self.extra = dict(extra or {})


class NextJsonHandler(BaseHandler):
    """JSON endpoint of the new web app. See the module docstring."""

    #: Feature flag that must be on (see aird.next.flags); None for always on.
    flag: ClassVar[str | None] = None
    #: Plugin id (aird.plugins.access) the person must be allowed; None for any signed-in person.
    plugin: ClassVar[str | None] = None
    #: Public endpoints (booking pages) set this; everything else needs a session.
    allow_anonymous: ClassVar[bool] = False
    #: Largest request body accepted.
    max_body_bytes: ClassVar[int] = 256 * 1024

    _in_password_check = False

    def set_default_headers(self) -> None:
        super().set_default_headers()
        self.set_header("Content-Type", "application/json; charset=utf-8")
        self.set_header("Cache-Control", "no-store")

    def prepare(self) -> None:
        if self.flag and not flags.enabled(self.flag):
            raise ApiError(404, "disabled")
        if not self.allow_anonymous:
            if not self.current_user:
                raise ApiError(401, "auth_required")
            if self.plugin and not self._plugin_allowed(self.plugin):
                raise ApiError(403, "forbidden", "plugin_not_allowed")
        if self.request.method in ("POST", "PUT", "PATCH", "DELETE"):
            length = (self.request.headers.get("Content-Length") or "").strip()
            if length.isdigit() and int(length) > self.max_body_bytes:
                raise ApiError(413, "too_large")
        super().prepare()

    # BaseHandler redirects people with a forced password change; JSON callers
    # get a 403 they can act on instead.
    def _maybe_redirect_mandatory_password(self) -> None:
        self._in_password_check = True
        try:
            super()._maybe_redirect_mandatory_password()
        finally:
            self._in_password_check = False

    def redirect(self, url: str, permanent: bool = False, status: int | None = None) -> None:
        if self._in_password_check:
            raise ApiError(403, "forbidden", "password_change_required")
        super().redirect(url, permanent, status)

    def _plugin_allowed(self, plugin_id: str) -> bool:
        from aird.plugins.access import user_may_use_plugin

        return user_may_use_plugin(plugin_id, get_username_string_for_db(self), self.db_conn)

    @property
    def username(self) -> str:
        """The signed-in person's username (the key used in Aird's tables)."""
        name = get_username_string_for_db(self)
        if not name:
            raise ApiError(401, "auth_required")
        return name

    def json_body(self) -> dict[str, Any]:
        """The request body as a JSON object, or a 400/413 ApiError."""
        raw = self.request.body or b""
        if len(raw) > self.max_body_bytes:
            raise ApiError(413, "too_large")
        try:
            data = json.loads(raw or b"{}")
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "bad_request", "invalid_json") from None
        if not isinstance(data, dict):
            raise ApiError(400, "bad_request", "expected_object")
        return data

    def send_json(self, data: Any, status: int = 200) -> None:
        self.set_status(status)
        self.set_header("Content-Type", "application/json; charset=utf-8")
        self.finish(json.dumps(data, separators=(",", ":"), ensure_ascii=False))

    def write_error(self, status_code: int, **kwargs: Any) -> None:
        exc = (kwargs.get("exc_info") or (None, None, None))[1]
        body: dict[str, Any]
        if isinstance(exc, ApiError):
            body = {**exc.extra, "error": exc.code}
            if exc.detail:
                body["detail"] = exc.detail
            if exc.retry_after is not None:
                body["retryAfter"] = exc.retry_after
                self.set_header("Retry-After", str(max(0, math.ceil(exc.retry_after))))
        else:
            code = _STATUS_CODES.get(status_code, "internal" if status_code >= 500 else "bad_request")
            message = exc.log_message if isinstance(exc, tornado.web.HTTPError) else ""
            if status_code == 403 and "xsrf" in (message or "").lower():
                code = "xsrf_stale"
            body = {"error": code}
        self.clear_header("Content-Disposition")
        self.set_header("Content-Type", "application/json; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        self.finish(json.dumps(body, separators=(",", ":")))
