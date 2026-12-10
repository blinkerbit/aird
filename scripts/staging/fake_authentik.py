"""A stand-in for Authentik's proxy outpost, for one staging Aird (stdlib only).

The staging Caddy calls ``/outpost.goauthentik.io/auth/caddy`` through
``forward_auth`` on every Aird request that the live edge also authenticates,
exactly like the live edge calls Authentik. This server answers the way the
outpost does:

* signed in and in the ``aird`` group: 200 with the ``X-authentik-*`` headers
  (username, name, email, groups, uid, ...), which Caddy copies onto the request
  to Aird;
* otherwise, on an unauthenticated path (the provider's regexps, matched against
  the decoded path): 200 without user headers, so Aird sees a guest. That
  includes people outside ``aird``: Authentik never gives them a session for
  the application;
* signed in but not in ``aird``: 403 (Authentik's "permission denied");
* not signed in: 302 to ``/outpost.goauthentik.io/start?rd=<original URL>``
  (401 for XMLHttpRequest, as the outpost does).

Signing in is a page listing the seeded people (``/if/flow/default-authentication-flow/``)
or, for tests, ``/__staging/login?user=ana&rd=/files/``. Both set the two cookies
Authentik sets: ``authentik_session`` (Authentik's own session) and
``authentik_proxy_<id>`` (the outpost's). Aird's sign-out chain
(``/flows/-/default/invalidation/`` then ``/outpost.goauthentik.io/sign_out``)
clears them like the real ones. Nothing here is a real credential; the cookies
are HMAC-signed with a per-checkout key so other local processes cannot forge them.

    python fake_authentik.py <state-dir>/fakeauth.json
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import re
import sys
import time
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlsplit

SESSION_COOKIE = "authentik_session"
SESSION_MAX_AGE = 7 * 24 * 3600
OUTPOST = "/outpost.goauthentik.io"
FLOW = "/if/flow/default-authentication-flow/"
VERSION = "2026.11.0-staging-fake"


class Config:
    def __init__(self, path: str):
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
        self.host, self.port = raw["listen"]
        self.origin = raw["edge_origin"].rstrip("/")
        # Every origin the edge answers on (plain HTTP, TLS, localhost); the first is the main one.
        self.origins = [o.rstrip("/") for o in raw.get("edge_origins") or [self.origin]]
        self.key = raw["cookie_key"].encode()
        self.proxy_cookie = raw["proxy_cookie"]
        self.users: dict[str, dict] = raw["users"]
        self.open_paths = [re.compile(p) for p in raw.get("unauthenticated_paths", [])]
        self.required_group = raw.get("required_group", "aird")
        self.info = raw.get("info", {})


CFG: Config


def _sign(username: str) -> str:
    payload = base64.urlsafe_b64encode(json.dumps({"u": username, "t": int(time.time())}).encode()).decode().rstrip("=")
    mac = hmac.new(CFG.key, payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{mac}"


def _verify(value: str | None) -> str | None:
    if not value or "." not in value:
        return None
    payload, mac = value.rsplit(".", 1)
    good = hmac.new(CFG.key, payload.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(mac, good):
        return None
    try:
        data = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except ValueError:
        return None
    if time.time() - int(data.get("t", 0)) > SESSION_MAX_AGE:
        return None
    user = str(data.get("u") or "")
    return user if user in CFG.users else None


def _safe_target(value: str | None, fallback: str = "/") -> str:
    """Only same-origin targets: a path, or an absolute URL on the edge origin."""
    target = (value or "").strip()
    if not target:
        return fallback
    if target.startswith("/") and not target.startswith("//") and "\\" not in target:
        return target
    parts = urlsplit(target)
    if f"{parts.scheme}://{parts.netloc}" in CFG.origins:
        return target
    return fallback


def _groups(user: dict) -> list[str]:
    return [str(g) for g in user.get("groups", [])]


def _user_headers(username: str) -> dict[str, str]:
    user = CFG.users[username]
    uid = hashlib.sha256(f"staging:{username}".encode()).hexdigest()
    return {
        "X-authentik-username": username,
        "X-authentik-groups": "|".join(_groups(user)),
        "X-authentik-entitlements": "",
        "X-authentik-email": user.get("email", ""),
        "X-authentik-name": user.get("name", username),
        "X-authentik-uid": uid,
        "X-authentik-jwt": "",
        "X-authentik-meta-jwks": f"{CFG.origin}/application/o/aird-myaird/jwks/",
        "X-authentik-meta-outpost": "staging-fake-outpost",
        "X-authentik-meta-provider": "aird-myaird",
        "X-authentik-meta-app": "aird",
        "X-authentik-meta-version": VERSION,
    }


def _cookie_header(name: str, value: str, *, clear: bool = False) -> str:
    morsel = cookies.SimpleCookie()
    morsel[name] = "" if clear else value
    item = morsel[name]
    item["path"] = "/"
    item["httponly"] = True
    item["samesite"] = "Lax"
    if clear:
        item["max-age"] = 0
        item["expires"] = "Thu, 01 Jan 1970 00:00:00 GMT"
    return item.OutputString()


class Handler(BaseHTTPRequestHandler):
    server_version = "fake-authentik/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # no cookies or query strings in the log
        path = self.path.split("?", 1)[0]
        sys.stderr.write(f"{self.log_date_time_string()} {self.command} {path} -> {args[1] if len(args) > 1 else ''}\n")

    # ---- helpers -----------------------------------------------------------------
    def _cookies(self) -> cookies.SimpleCookie:
        jar = cookies.SimpleCookie()
        try:
            jar.load(self.headers.get("Cookie") or "")
        except cookies.CookieError:
            pass
        return jar

    def _cookie(self, name: str) -> str | None:
        jar = self._cookies()
        return jar[name].value if name in jar else None

    def _query(self) -> dict[str, str]:
        return {k: v[0] for k, v in parse_qs(urlsplit(self.path).query, keep_blank_values=True).items()}

    def _send(self, status: int, body: bytes = b"", *, ctype: str = "text/plain; charset=utf-8",
              headers: dict[str, str] | None = None, set_cookies: list[str] | None = None) -> None:
        self.send_response(status)
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        for cookie in set_cookies or []:
            self.send_header("Set-Cookie", cookie)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _redirect(self, location: str, set_cookies: list[str] | None = None) -> None:
        self._send(302, b"", headers={"Location": location}, set_cookies=set_cookies)

    def _signed_in_cookies(self, username: str) -> list[str]:
        token = _sign(username)
        return [_cookie_header(SESSION_COOKIE, token), _cookie_header(CFG.proxy_cookie, token)]

    # ---- routes ------------------------------------------------------------------
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == f"{OUTPOST}/auth/caddy":
            return self._auth()
        if path == f"{OUTPOST}/start":
            return self._start()
        if path == f"{OUTPOST}/callback":
            return self._callback()
        if path == f"{OUTPOST}/sign_out":
            return self._sign_out()
        if path == FLOW:
            return self._flow_page()
        if path == "/flows/-/default/invalidation/":
            return self._invalidate()
        if path.startswith("/if/flow/default-password-change"):
            return self._page("Password change", "<p>Changing passwords is not part of the staging kit.</p>")
        if path == "/__staging/info":
            return self._send(200, json.dumps(CFG.info, indent=1).encode(), ctype="application/json")
        if path == "/__staging/health":
            return self._send(200, b"ok")
        if path == "/__staging/login":
            return self._test_login()
        if path == "/__staging/logout":
            return self._redirect(
                _safe_target(self._query().get("rd")),
                [_cookie_header(SESSION_COOKIE, "", clear=True), _cookie_header(CFG.proxy_cookie, "", clear=True)],
            )
        return self._send(404, b"not part of the staging fake Authentik\n")

    def do_POST(self):
        path = urlsplit(self.path).path
        if path != FLOW:
            return self._send(405, b"method not allowed\n")
        length = min(int(self.headers.get("Content-Length") or 0), 4096)
        form = {k: v[0] for k, v in parse_qs(self.rfile.read(length).decode("utf-8", "replace")).items()}
        username = form.get("username", "")
        target = _safe_target(form.get("next"))
        if username not in CFG.users:
            return self._flow_page(error="Pick one of the seeded people.")
        # Authentik's own session only; the outpost cookie is set by its callback.
        return self._redirect(target, [_cookie_header(SESSION_COOKIE, _sign(username))])

    def _auth(self):
        username = _verify(self._cookie(CFG.proxy_cookie))
        uri = self.headers.get("X-Forwarded-Uri") or "/"
        if username and CFG.required_group in _groups(CFG.users[username]):
            return self._send(200, b"", headers=_user_headers(username))
        # Authentik matches the path as Go's url.Parse gives it: percent-decoded.
        request_path = unquote(urlsplit(uri).path)
        if any(p.search(request_path) for p in CFG.open_paths):
            return self._send(200, b"")
        if username:
            return self._page("Permission denied", f"<p>{html.escape(username)} may not open Aird.</p>", status=403)
        if (self.headers.get("X-Requested-With") or "").lower() == "xmlhttprequest":
            return self._send(401, b"")
        proto = self.headers.get("X-Forwarded-Proto") or "http"
        host = self.headers.get("X-Forwarded-Host") or urlsplit(CFG.origin).netloc
        edge = f"{proto}://{host}"
        if edge not in CFG.origins:
            edge = CFG.origin
        original = f"{edge}{uri}"
        return self._redirect(f"{edge}{OUTPOST}/start?rd={quote(original, safe='')}")

    def _start(self):
        target = _safe_target(self._query().get("rd"))
        username = _verify(self._cookie(SESSION_COOKIE))
        if username:
            # Already signed in to Authentik: the outpost gets its session at once.
            return self._redirect(target, [_cookie_header(CFG.proxy_cookie, _sign(username))])
        callback = f"{OUTPOST}/callback?rd={quote(target, safe='')}"
        return self._redirect(f"{FLOW}?next={quote(callback, safe='')}")

    def _callback(self):
        target = _safe_target(self._query().get("rd"))
        username = _verify(self._cookie(SESSION_COOKIE))
        if not username:
            return self._redirect(f"{FLOW}?next={quote(self.path, safe='')}")
        return self._redirect(target, [_cookie_header(CFG.proxy_cookie, _sign(username))])

    def _sign_out(self):
        target = _safe_target(self._query().get("rd"))
        return self._redirect(target, [_cookie_header(CFG.proxy_cookie, "", clear=True)])

    def _invalidate(self):
        target = _safe_target(self._query().get("next"))
        return self._redirect(target, [_cookie_header(SESSION_COOKIE, "", clear=True)])

    def _test_login(self):
        query = self._query()
        username = query.get("user", "")
        if username not in CFG.users:
            return self._send(404, f"unknown staging user {username!r}\n".encode())
        return self._redirect(_safe_target(query.get("rd")), self._signed_in_cookies(username))

    def _flow_page(self, error: str = ""):
        target = _safe_target(self._query().get("next"))
        username = self._query().get("username", "")
        if username in CFG.users:
            return self._redirect(target, [_cookie_header(SESSION_COOKIE, _sign(username))])
        rows = []
        for name, user in CFG.users.items():
            groups = ", ".join(_groups(user))
            rows.append(
                "<li><form method='post'>"
                f"<input type='hidden' name='next' value='{html.escape(target, quote=True)}'>"
                f"<button name='username' value='{html.escape(name, quote=True)}' data-user='{html.escape(name, quote=True)}'>"
                f"Sign in as {html.escape(user.get('name', name))} ({html.escape(name)})</button>"
                f" <small>{html.escape(groups)}</small></form></li>"
            )
        note = f"<p role='alert'>{html.escape(error)}</p>" if error else ""
        body = (
            "<p>This is the staging kit's stand-in for Authentik. All people here are fake.</p>"
            f"{note}<ul>{''.join(rows)}</ul>"
        )
        return self._page("Sign in", body)

    def _page(self, title: str, body: str, status: int = 200):
        doc = (
            "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            f"<title>{html.escape(title)} - fake Authentik (staging)</title></head>"
            f"<body><h1>{html.escape(title)}</h1>{body}</body></html>"
        )
        return self._send(status, doc.encode(), ctype="text/html; charset=utf-8")


def main() -> None:
    global CFG
    if len(sys.argv) != 2:
        sys.exit("usage: fake_authentik.py <fakeauth.json>")
    CFG = Config(sys.argv[1])
    if CFG.host not in ("127.0.0.1", "::1") or not 28000 <= int(CFG.port) <= 28999:
        sys.exit("fake_authentik: staging listens only on loopback ports 28000-28999")
    server = ThreadingHTTPServer((CFG.host, int(CFG.port)), Handler)
    server.daemon_threads = True
    sys.stderr.write(f"fake Authentik listening on {CFG.host}:{CFG.port} for {CFG.origin}\n")
    sys.stderr.flush()
    server.serve_forever()


if __name__ == "__main__":
    main()
