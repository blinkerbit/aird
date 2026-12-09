"""Async access to Stalwart as one person, on Tornado's HTTP client.

``aird.mail.stalwart.Stalwart.jmap_user`` blocks on ``requests``; nothing here
does. Every call:

* passes the staging guard (:func:`aird.next.core.staging.stalwart_allowed`);
* goes to fixed paths under the configured ``AIRD_STALWART_URL`` (never to URLs
  taken from Stalwart's session, which name its public host);
* signs in with the person's service password (:mod:`aird.next.mail.creds`);
* turns a 401 into :class:`Unauthorized`, so the caller can flag the credential.
"""

from __future__ import annotations

import json
import logging
import re
import time
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import quote

from tornado.httpclient import HTTPClientError, HTTPRequest, HTTPResponse
from tornado.simple_httpclient import HTTPTimeoutError, SimpleAsyncHTTPClient

from aird.next.mail.creds import Credential

logger = logging.getLogger(__name__)

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,255}$")
CORE = "urn:ietf:params:jmap:core"
SESSION_TTL_S = 300.0

_client: SimpleAsyncHTTPClient | None = None


class UpstreamError(Exception):
    """``code``: not_configured, staging_guard, unavailable, timeout, bad_response."""

    def __init__(self, code: str, detail: str = "", status: int = 0) -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail or code
        self.status = status


class Unauthorized(UpstreamError):
    def __init__(self, cred: Credential) -> None:
        super().__init__("credential_rejected", "the mail server refused the service password", 401)
        self.cred = cred


def base_url() -> str:
    from aird.mail.settings import stalwart_url

    return stalwart_url().rstrip("/")


def checked_base() -> str:
    from aird.next.core import staging

    base = base_url()
    if not base:
        raise UpstreamError("not_configured", "AIRD_STALWART_URL is not set")
    if not staging.stalwart_allowed(base):
        raise UpstreamError("staging_guard", "this staging Aird may not use that mail server")
    return base


def verify_tls(base: str) -> bool:
    return not (base.startswith("https://127.0.0.1") or base.startswith("https://localhost"))


def http_client() -> SimpleAsyncHTTPClient:
    """One client per process for short calls (the live bridge opens its own streams)."""
    global _client
    if _client is None:
        _client = SimpleAsyncHTTPClient(force_instance=True, max_clients=64, max_body_size=1 << 40)
    return _client


def set_http_client(client: SimpleAsyncHTTPClient | None) -> None:
    global _client
    _client = client


def path_id(value: str, what: str) -> str:
    if not isinstance(value, str) or not ID_RE.match(value):
        raise ValueError(f"bad {what}")
    return value


async def fetch(
    cred: Credential,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    body_producer: Callable[[Callable[[bytes], Awaitable[None]]], Awaitable[None]] | None = None,
    streaming_callback: Callable[[bytes], None] | None = None,
    header_callback: Callable[[str], None] | None = None,
    request_timeout: float = 60.0,
    connect_timeout: float = 10.0,
) -> HTTPResponse:
    """One request to Stalwart as *cred*. Raises :class:`UpstreamError` / :class:`Unauthorized`."""
    base = checked_base()
    send = {"Authorization": cred.authorization(), "User-Agent": "Aird-mail-gateway/1"}
    send.update(headers or {})
    request = HTTPRequest(
        base + path,
        method=method,
        headers=send,
        body=body,
        body_producer=body_producer,
        follow_redirects=False,
        request_timeout=request_timeout,
        connect_timeout=connect_timeout,
        streaming_callback=streaming_callback,
        header_callback=header_callback,
        validate_cert=verify_tls(base),
        decompress_response=True,
        allow_nonstandard_methods=body is None and body_producer is None and method == "POST",
    )
    try:
        response = await http_client().fetch(request, raise_error=False)
    except HTTPTimeoutError:
        raise UpstreamError("timeout", "the mail server did not answer in time") from None
    except HTTPClientError as exc:
        raise UpstreamError("unavailable", f"mail server error {exc.code}") from None
    except OSError as exc:
        raise UpstreamError("unavailable", f"mail server unreachable: {exc.strerror or exc}") from None
    except Exception as exc:
        raise UpstreamError("unavailable", (str(exc) or type(exc).__name__)[:200]) from None
    if response.code == 401:
        raise Unauthorized(cred)
    return response


def _json(response: HTTPResponse) -> Any:
    try:
        return json.loads(response.body or b"null")
    except (ValueError, UnicodeDecodeError):
        raise UpstreamError("bad_response", "the mail server sent something that is not JSON",
                            response.code) from None


async def session(cred: Credential) -> dict[str, Any]:
    """The person's JMAP session object, as Stalwart sends it."""
    response = await fetch(cred, "GET", "/jmap/session", request_timeout=20.0)
    if response.code != 200:
        raise UpstreamError("unavailable", f"session answered {response.code}", response.code)
    data = _json(response)
    if not isinstance(data, dict) or not isinstance(data.get("accounts"), dict):
        raise UpstreamError("bad_response", "the session has no accounts", response.code)
    return data


async def call(
    cred: Credential,
    using: list[str],
    calls: list[list[Any]] | list[tuple[str, dict, str]],
    *,
    request_timeout: float = 60.0,
) -> list[list[Any]]:
    """Run method calls as *cred* and return ``methodResponses`` (JMAP errors stay inside)."""
    payload = {
        "using": [CORE, *[u for u in using if u != CORE]],
        "methodCalls": [list(c) for c in calls],
    }
    response = await fetch(
        cred,
        "POST",
        "/jmap/",
        headers={"Content-Type": "application/json"},
        body=json.dumps(payload, separators=(",", ":")).encode(),
        request_timeout=request_timeout,
    )
    data = _json(response)
    if response.code != 200 or not isinstance(data, dict):
        detail = data.get("type") if isinstance(data, dict) else ""
        raise UpstreamError("unavailable", f"JMAP answered {response.code} {detail}".strip(), response.code)
    out = data.get("methodResponses")
    if not isinstance(out, list):
        raise UpstreamError("bad_response", "no methodResponses", response.code)
    return out


def result(responses: list[list[Any]], call_id: str) -> dict[str, Any]:
    """The arguments answered for *call_id*; raises on a JMAP method error."""
    for item in responses:
        if len(item) == 3 and item[2] == call_id:
            name, args, _ = item
            if name == "error":
                raise UpstreamError("method_error", str((args or {}).get("type") or "error"))
            return args if isinstance(args, dict) else {}
    raise UpstreamError("bad_response", f"no answer for {call_id}")


class SessionCache:
    """Each person's last session, per worker, for guards and limits."""

    def __init__(self, ttl_s: float = SESSION_TTL_S) -> None:
        self.ttl_s = ttl_s
        self._items: dict[str, tuple[str, float, dict[str, Any]]] = {}

    def put(self, cred: Credential, data: dict[str, Any]) -> None:
        self._items[cred.username] = (cred.fingerprint, time.monotonic(), data)

    def peek(self, cred: Credential) -> dict[str, Any] | None:
        item = self._items.get(cred.username)
        if not item or item[0] != cred.fingerprint or time.monotonic() - item[1] > self.ttl_s:
            return None
        return item[2]

    def drop(self, username: str) -> None:
        self._items.pop(username, None)

    async def get(self, cred: Credential) -> dict[str, Any]:
        found = self.peek(cred)
        if found is not None:
            return found
        data = await session(cred)
        self.put(cred, data)
        return data


sessions = SessionCache()


def upload_path(account_id: str) -> str:
    return f"/jmap/upload/{path_id(account_id, 'account id')}/"


def download_path(account_id: str, blob_id: str, name: str) -> str:
    safe_name = quote((name or "download")[:255], safe="")
    return (
        f"/jmap/download/{path_id(account_id, 'account id')}/{path_id(blob_id, 'blob id')}/{safe_name}"
        "?accept=application%2Foctet-stream"
    )
