"""Remote content in mail: the image proxy, one-click unsubscribe and link checks.

All outside fetches go through :mod:`aird.net.safe_fetch` (public addresses
only, re-checked on every redirect, size and time caps, no cookies).

**Image proxy** (flag ``image_proxy``). The web app, when it shows remote images,
sends the image URLs of a message to ``POST /api/mail/img/sign``
(``{"urls": [...]}`` → ``{"urls": {original: signedPath | null}}``) and puts the
signed paths in ``src``. ``GET /api/mail/img/<token>`` checks the signature
(bound to the signed-in person, valid about a week, stable for a day so the
browser cache works), fetches the image and answers only raster formats
recognised by their first bytes (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO; never
SVG), with ``nosniff`` and a sandbox CSP. The sender sees Aird's address, not the
reader's.

**Unsubscribe** (flag ``mail_gateway``). ``POST /api/mail/unsubscribe``
(``{"accountId", "emailId"}``) reads the message's headers as the person. When
it offers RFC 8058 one-click (an https ``List-Unsubscribe`` plus
``List-Unsubscribe-Post: List-Unsubscribe=One-Click``) and a DKIM signature that
passed at our own server covers both headers, Aird sends the POST itself:
``{"done": true, "method": "oneClick", "status": 200}``. Otherwise it answers
what the person can do by hand: ``{"done": false, "method": "manual", "url":
…, "mailto": …, "reason": …}``.

**Link check** (flag ``mail_gateway``). ``POST /api/mail/links/check``
(``{"url"}``) follows redirects one hop at a time with HEAD (GET when HEAD is
refused) and answers ``{"url", "final", "status", "hops": [{"url", "status"} |
{"url", "error"}]}``, so the app can show where a link really goes.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
from collections import Counter
from typing import Any
from urllib.parse import urljoin

from aird.net import safe_fetch
from aird.next import flags
from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.mail import creds, policy, upstream
from aird.next.mail import db as mail_db

MAIL = "urn:ietf:params:jmap:mail"
IMG_MAX_BYTES = 10 * 1024 * 1024
IMG_TIMEOUT_S = 15.0
IMG_TTL_DAYS = 7
IMG_MAX_URLS = 200
IMG_MAX_ACTIVE = 8
MAX_URL = 4096
LINK_MAX_HOPS = 10
LINK_TIMEOUT_S = 10.0
LINK_GET_BYTES = 256 * 1024
UNSUBSCRIBE_TIMEOUT_S = 15.0
IMG_ACCEPT = "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.5"

image_limiter = policy.RateLimiter(1200, burst=300)
tool_limiter = policy.RateLimiter(60, burst=20)
_active_images: Counter[str] = Counter()
_fetcher: safe_fetch.SafeFetcher | None = None


def fetcher() -> safe_fetch.SafeFetcher:
    return _fetcher or safe_fetch.default_fetcher()


def set_fetcher(found: safe_fetch.SafeFetcher | None) -> None:
    """Use *found* for outside fetches (tests)."""
    global _fetcher
    _fetcher = found


# -- signing ------------------------------------------------------------------------


def _key() -> bytes | None:
    from aird.mail.settings import mail_secret

    secret = mail_secret()
    if len(secret) < 16:
        return None
    return hashlib.sha256(b"aird-mail-image-proxy\0" + secret.encode()).digest()


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _mac(key: bytes, username: str, body: str) -> str:
    return _b64(hmac.new(key, f"{username}\0{body}".encode(), hashlib.sha256).digest()[:24])


def sign_image(username: str, url: str, *, now: float | None = None) -> str | None:
    """The proxy path for *url*, or None when it cannot be proxied."""
    key = _key()
    if key is None or not isinstance(url, str) or len(url) > MAX_URL:
        return None
    try:
        fetcher().check_url(url)
    except safe_fetch.FetchError:
        return None
    day = int((now or time.time()) // 86400)
    body = _b64(json.dumps({"u": url, "x": (day + IMG_TTL_DAYS + 1) * 86400}, separators=(",", ":")).encode())
    return f"/api/mail/img/{body}.{_mac(key, username, body)}"


def read_image_token(username: str, body: str, mac: str, *, now: float | None = None) -> str:
    key = _key()
    if key is None:
        raise ApiError(503, "unavailable", "no_signing_key")
    if not hmac.compare_digest(mac, _mac(key, username, body)):
        raise ApiError(403, "forbidden", "bad_signature")
    try:
        claims = json.loads(_unb64(body))
    except (ValueError, UnicodeDecodeError):
        raise ApiError(403, "forbidden", "bad_signature") from None
    if not isinstance(claims, dict) or not isinstance(claims.get("u"), str):
        raise ApiError(403, "forbidden", "bad_signature")
    if float(claims.get("x") or 0) < (now or time.time()):
        raise ApiError(403, "forbidden", "expired")
    return claims["u"]


def sniff_image(data: bytes) -> str | None:
    """The raster type *data* starts like, or None (SVG and everything else)."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[4:8] == b"ftyp" and data[8:12] in (b"avif", b"avis"):
        return "image/avif"
    if data[:2] == b"BM" and len(data) > 26:
        return "image/bmp"
    if data[:4] == b"\x00\x00\x01\x00":
        return "image/x-icon"
    return None


# -- DKIM coverage for one-click unsubscribe ------------------------------------------

_TAG = re.compile(r"\s*([A-Za-z]+)\s*=\s*([^;]*)")


def _dkim_tags(raw: str) -> dict[str, str]:
    text = re.sub(r"\r?\n[ \t]+", " ", raw or "")
    _, _, text = text.partition(":") if re.match(r"^\s*dkim-signature\s*:", text, re.I) else ("", "", text)
    tags = {}
    for part in text.split(";"):
        found = _TAG.match(part)
        if found:
            tags[found.group(1).lower()] = re.sub(r"\s+", "", found.group(2))
    return tags


def _dkim_pass_domains(result: str) -> set[str]:
    domains = set()
    for clause in (result or "").split(";")[1:]:
        clause = clause.strip()
        if not re.match(r"^dkim\s*=\s*pass\b", clause, re.I):
            continue
        found = re.search(r"header\.d\s*=\s*([^\s;]+)", clause, re.I)
        if found:
            domains.add(found.group(1).strip().lower().strip('"'))
            continue
        found = re.search(r"header\.i\s*=\s*([^\s;]+)", clause, re.I)
        if found:
            domains.add(found.group(1).strip().lower().lstrip("@").split("@")[-1])
    return domains


def dkim_covers(signatures: Any, results: Any, headers: tuple[str, ...] = ("list-unsubscribe",
                                                                            "list-unsubscribe-post")) -> bool:
    """Whether a DKIM signature that passed covers *headers*.

    Only the topmost ``Authentication-Results`` counts: our own server adds it on
    arrival; any further down came with the message and could be forged.
    """
    if not isinstance(results, list) or not results or not isinstance(signatures, list):
        return False
    passing = _dkim_pass_domains(str(results[0]))
    if not passing:
        return False
    for raw in signatures:
        tags = _dkim_tags(str(raw))
        signed = {h.strip().lower() for h in tags.get("h", "").split(":")}
        if tags.get("d", "").lower() in passing and all(h in signed for h in headers):
            return True
    return False


# -- handlers -----------------------------------------------------------------------


class _MailTool(NextJsonHandler):
    plugin = "mail"
    flag = flags.MAIL_GATEWAY
    max_body_bytes = 64 * 1024
    limiter = tool_limiter

    def take_rate(self) -> None:
        wait = self.limiter.take(self.username)
        if wait > 0:
            raise ApiError(429, "rate_limited", retry_after=round(wait, 1))

    async def credential(self) -> creds.Credential:
        try:
            return await creds.get(self.db_conn, self.username)
        except creds.CredentialError as exc:
            if exc.code == "no_mailbox":
                raise ApiError(404, "not_found", "no_mailbox") from None
            raise ApiError(503, "unavailable", exc.code, retry_after=60) from None

    async def jmap(self, cred: creds.Credential, calls: list) -> list:
        try:
            return await upstream.call(cred, [MAIL], calls)
        except upstream.Unauthorized as exc:
            creds.reject(self.db_conn, exc.cred, source="mail_tools")
            upstream.sessions.drop(exc.cred.username)
            raise ApiError(503, "unavailable", "credential_rejected") from None
        except upstream.UpstreamError as exc:
            mail_db.record_event(self.db_conn, "mail_tools", f"upstream_{exc.code}", username=self.username,
                                 detail=exc.detail)
            raise ApiError(503, "unavailable", "mail_server", retry_after=5) from None


class ImageSignHandler(_MailTool):
    flag = flags.IMAGE_PROXY
    limiter = image_limiter

    def post(self) -> None:
        data = self.json_body()
        urls = data.get("urls")
        if not isinstance(urls, list) or len(urls) > IMG_MAX_URLS:
            raise ApiError(400, "bad_request", f"urls must be a list of at most {IMG_MAX_URLS}")
        if _key() is None:
            raise ApiError(503, "unavailable", "no_signing_key")
        self.take_rate()
        out: dict[str, str | None] = {}
        for url in urls:
            if isinstance(url, str) and url not in out:
                out[url] = sign_image(self.username, url)
        self.send_json({"urls": out})


class ImageHandler(_MailTool):
    flag = flags.IMAGE_PROXY
    limiter = image_limiter

    async def get(self, body: str, mac: str) -> None:
        url = read_image_token(self.username, body, mac)
        self.take_rate()
        user = self.username
        if _active_images[user] >= IMG_MAX_ACTIVE:
            raise ApiError(429, "rate_limited", "too_many_images", retry_after=1)
        _active_images[user] += 1
        try:
            result = await fetcher().fetch(url, headers={"Accept": IMG_ACCEPT}, max_bytes=IMG_MAX_BYTES,
                                           timeout_s=IMG_TIMEOUT_S)
        except safe_fetch.TooLarge:
            raise ApiError(413, "too_large") from None
        except (safe_fetch.BlockedAddress, safe_fetch.BadUrl):
            raise ApiError(403, "forbidden", "blocked_address") from None
        except safe_fetch.FetchError as exc:
            raise ApiError(502, "unavailable", exc.code) from None
        finally:
            _active_images[user] -= 1
            if _active_images[user] <= 0:
                _active_images.pop(user, None)
        if result.status != 200:
            raise ApiError(404, "not_found", f"upstream_{result.status}")
        kind = sniff_image(result.body)
        if kind is None:
            raise ApiError(415 if result.body else 404, "bad_request", "not_a_raster_image")
        self.set_status(200)
        self.set_header("Content-Type", kind)
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self.set_header("Cross-Origin-Resource-Policy", "same-origin")
        self.set_header("Cache-Control", "private, max-age=86400")
        self.set_header("Referrer-Policy", "no-referrer")
        self.finish(result.body)


class UnsubscribeHandler(_MailTool):
    async def post(self) -> None:
        data = self.json_body()
        account_id, email_id = data.get("accountId"), data.get("emailId")
        if not all(isinstance(v, str) and upstream.ID_RE.match(v) for v in (account_id, email_id)):
            raise ApiError(400, "bad_request", "accountId and emailId are required")
        self.take_rate()
        cred = await self.credential()
        answer = await self.jmap(cred, [["Email/get", {
            "accountId": account_id, "ids": [email_id],
            "properties": ["id", "header:List-Unsubscribe:asURLs", "header:List-Unsubscribe-Post:asText",
                           "header:DKIM-Signature:asRaw:all", "header:Authentication-Results:asText:all"],
        }, "e"]])
        try:
            found = upstream.result(answer, "e").get("list") or []
        except upstream.UpstreamError:
            found = []
        if not found:
            raise ApiError(404, "not_found")
        email = found[0]
        urls = [u for u in (email.get("header:List-Unsubscribe:asURLs") or []) if isinstance(u, str)]
        https = [u for u in urls if u.lower().startswith("https://")]
        mailto = next((u for u in urls if u.lower().startswith("mailto:")), None)
        post = re.sub(r"\s+", "", str(email.get("header:List-Unsubscribe-Post:asText") or "")).lower()
        manual: dict[str, Any] = {"done": False, "method": "manual"}
        if https or urls:
            manual["url"] = (https or [u for u in urls if u.lower().startswith("http://")] or [None])[0]
        if mailto:
            manual["mailto"] = mailto
        manual = {k: v for k, v in manual.items() if v is not None}
        if not urls:
            return self.send_json({**manual, "reason": "no_unsubscribe_header"})
        if not https or post != "list-unsubscribe=one-click":
            return self.send_json({**manual, "reason": "no_one_click"})
        if not dkim_covers(email.get("header:DKIM-Signature:asRaw:all"),
                           email.get("header:Authentication-Results:asText:all")):
            return self.send_json({**manual, "reason": "not_signed"})
        try:
            result = await fetcher().fetch(
                https[0], method="POST", body=b"List-Unsubscribe=One-Click",
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                follow_redirects=False, max_bytes=64 * 1024, timeout_s=UNSUBSCRIBE_TIMEOUT_S,
            )
        except safe_fetch.TooLarge:
            return self.send_json({"done": True, "method": "oneClick", "status": 200})
        except safe_fetch.FetchError as exc:
            return self.send_json({**manual, "reason": f"one_click_failed: {exc.code}"})
        if result.status >= 400:
            return self.send_json({**manual, "reason": f"one_click_failed: HTTP {result.status}"})
        self.send_json({"done": True, "method": "oneClick", "status": result.status})


class LinkCheckHandler(_MailTool):
    async def post(self) -> None:
        data = self.json_body()
        url = data.get("url")
        if not isinstance(url, str) or not url or len(url) > MAX_URL:
            raise ApiError(400, "bad_request", "url is required")
        self.take_rate()
        hops: list[dict[str, Any]] = []
        current = url
        for _ in range(LINK_MAX_HOPS + 1):
            hop, location = await self._hop(current)
            hops.append(hop)
            if not location:
                break
            current = urljoin(hop["url"], location)
        else:
            hops.append({"url": current, "error": "too_many_redirects"})
        last = hops[-1]
        out: dict[str, Any] = {"url": url, "final": last["url"], "hops": hops}
        if "status" in last:
            out["status"] = last["status"]
        self.send_json(out)

    async def _hop(self, url: str) -> tuple[dict[str, Any], str | None]:
        try:
            result = await fetcher().fetch(url, method="HEAD", follow_redirects=False, max_bytes=0,
                                           timeout_s=LINK_TIMEOUT_S)
            if result.status in (400, 403, 405, 501):
                result = await fetcher().fetch(url, method="GET", follow_redirects=False, max_bytes=LINK_GET_BYTES,
                                               timeout_s=LINK_TIMEOUT_S)
        except safe_fetch.TooLarge:
            return {"url": url, "status": 200}, None
        except safe_fetch.FetchError as exc:
            return {"url": url, "error": exc.code}, None
        location = result.headers.get("Location") if result.status in safe_fetch.REDIRECT_CODES else None
        return {"url": result.url, "status": result.status}, (location.strip() if location else None)


def routes() -> list:
    return [
        (r"/api/mail/img/sign", ImageSignHandler),
        (r"/api/mail/img/([A-Za-z0-9_-]{8,6000})\.([A-Za-z0-9_-]{16,64})", ImageHandler),
        (r"/api/mail/unsubscribe", UnsubscribeHandler),
        (r"/api/mail/links/check", LinkCheckHandler),
    ]
