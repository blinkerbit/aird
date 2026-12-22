"""The JMAP gateway: ``/api/mail/jmap`` (GET session, POST calls), upload, download.

The browser talks JMAP to Aird; Aird talks to Stalwart as the signed-in person
with their hidden service password (:mod:`aird.next.mail.creds`), which never
reaches the browser. Only allowlisted methods pass, with their argument guards
and the limits in ``GatewayLimits`` (:mod:`aird.next.mail.policy`). Stalwart's
own permissions decide which accounts are reachable, so shared folders and
shared mailboxes keep working.

Errors: session problems keep the usual ``ApiError`` bodies (401
``auth_required``, 403 ``xsrf_stale`` …); everything the gateway itself refuses
is a ``GatewayError`` body (``application/problem+json``), including
``urn:aird:gateway:disabled`` when the flag is off. JMAP method errors stay
inside ``methodResponses``, and Stalwart's own request-level JMAP errors pass
through unchanged.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import Counter
from typing import Any

import tornado.web
from tornado import httputil

from aird.next import flags
from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.mail import accounts, autotags, creds, policy, rawhttp, upstream
from aird.next.mail import db as mail_db
from aird.next.mail.policy import GatewayRefusal

logger = logging.getLogger(__name__)

PLUGIN = "mail"


def _creates_submission(body: dict[str, Any]) -> bool:
    """The request sends (or schedules) mail, rather than reading or cancelling what is scheduled."""
    return any(
        name == "EmailSubmission/set" and bool(args.get("create") or args.get("#create"))
        for name, args, _call in body.get("methodCalls", [])
    )


limiter = policy.RateLimiter(policy.OUR_LIMITS["requestsPerMinute"])
_uploads_active: Counter[str] = Counter()
DOWNLOAD_IDLE_S = 60.0


class Stats:
    """Per-worker counters for the admin health view."""

    def __init__(self) -> None:
        self.started = time.time()
        self.requests: Counter[str] = Counter()
        self.refusals: Counter[str] = Counter()
        self.upstream_errors: Counter[str] = Counter()
        self.last_error: dict[str, Any] | None = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "since": self.started,
            "requests": dict(self.requests),
            "refusals": dict(self.refusals),
            "upstreamErrors": dict(self.upstream_errors),
            "lastError": self.last_error,
        }


stats = Stats()


def _refusal_for_credential(exc: creds.CredentialError) -> GatewayRefusal:
    if exc.code == "no_mailbox":
        return GatewayRefusal("urn:aird:gateway:noMailbox", 404, "you do not have a mailbox yet")
    if exc.code == "credential_rejected":
        return GatewayRefusal(
            "urn:aird:gateway:credentialRejected", 503,
            "the mail server refused Aird's sign-in for you; an administrator has been told",
            retry_after=3600,
        )
    return GatewayRefusal("urn:aird:gateway:credentialMissing", 503, "your mail sign-in is not ready yet",
                          retry_after=60)


def _refusal_for_upstream(exc: upstream.UpstreamError) -> GatewayRefusal:
    return GatewayRefusal("urn:aird:gateway:upstreamUnavailable", 502, f"mail server: {exc.detail}"[:300],
                          retry_after=5)


class GatewayHandler(NextJsonHandler):
    """Shared behaviour of the gateway routes."""

    flag = flags.MAIL_GATEWAY
    plugin = PLUGIN
    max_body_bytes = policy.OUR_LIMITS["maxSizeRequest"]
    source = "gateway"

    def send_refusal(self, refusal: GatewayRefusal) -> None:
        stats.refusals[refusal.type.rsplit(":", 1)[-1]] += 1
        if refusal.type.endswith(("upstreamUnavailable", "credentialRejected", "credentialMissing")):
            stats.last_error = {"at": time.time(), "type": refusal.type, "detail": refusal.detail}
        if self._finished:
            return
        self.clear_header("Content-Disposition")
        self.clear_header("Content-Security-Policy")
        self.set_status(refusal.status)
        if refusal.retry_after is not None:
            self.set_header("Retry-After", str(max(1, int(refusal.retry_after + 0.999))))
        self.set_header("Content-Type", "application/problem+json")
        self.set_header("Cache-Control", "no-store")
        self.finish(json.dumps(refusal.body(), separators=(",", ":")))

    def write_error(self, status_code: int, **kwargs: Any) -> None:
        exc = (kwargs.get("exc_info") or (None, None, None))[1]
        if isinstance(exc, ApiError) and exc.code == "disabled":
            return self.send_refusal(GatewayRefusal("urn:aird:gateway:disabled", 404, "the mail gateway is off"))
        if isinstance(exc, ApiError) and exc.code == "too_large":
            return self.send_refusal(policy.too_large("the request is larger than maxSizeRequest"))
        return super().write_error(status_code, **kwargs)

    def take_rate(self) -> None:
        wait = limiter.take(self.username)
        if wait > 0:
            raise GatewayRefusal("urn:aird:gateway:rateLimited", 429, "too many mail requests; slow down",
                                 retry_after=wait)

    async def credential(self) -> creds.Credential:
        try:
            return await creds.get(self.db_conn, self.username)
        except creds.CredentialError as exc:
            if exc.code == "credential_missing":
                mail_db.record_event(self.db_conn, self.source, "credential_missing", username=self.username,
                                     detail=exc.detail)
            raise _refusal_for_credential(exc) from None

    def rejected(self, exc: upstream.Unauthorized) -> GatewayRefusal:
        creds.reject(self.db_conn, exc.cred, source=self.source)
        upstream.sessions.drop(exc.cred.username)
        return _refusal_for_credential(creds.CredentialError("credential_rejected"))

    def upstream_failed(self, exc: upstream.UpstreamError) -> GatewayRefusal:
        stats.upstream_errors[exc.code] += 1
        mail_db.record_event(self.db_conn, self.source, f"upstream_{exc.code}", username=self.username,
                             detail=exc.detail)
        return _refusal_for_upstream(exc)

    async def session_for(self, cred: creds.Credential, *, fresh: bool = False) -> dict[str, Any]:
        if fresh:
            upstream.sessions.drop(cred.username)
        try:
            raw = await upstream.sessions.get(cred)
        except upstream.Unauthorized as exc:
            raise self.rejected(exc) from None
        except upstream.UpstreamError as exc:
            raise self.upstream_failed(exc) from None
        if fresh:
            accounts.remember(self.db_conn, self.username, raw)
        return raw

    def limits_for(self, raw_session: dict[str, Any]) -> dict[str, int]:
        return policy.compute_limits((raw_session.get("capabilities") or {}).get(policy.CORE))

    def _flush_quietly(self) -> "asyncio.Future[None]":
        future = self.flush()
        future.add_done_callback(lambda f: f.cancelled() or f.exception())
        return future


class JmapHandler(GatewayHandler):
    """``GET`` the rewritten session; ``POST`` a JMAP request."""

    async def get(self) -> None:
        stats.requests["session"] += 1
        try:
            self.take_rate()
            cred = await self.credential()
            raw = await self.session_for(cred, fresh=True)
        except GatewayRefusal as refusal:
            return self.send_refusal(refusal)
        self.send_json(policy.rewrite_session(raw, self.limits_for(raw)))

    async def post(self) -> None:
        stats.requests["api"] += 1
        try:
            self.take_rate()
            cred = await self.credential()
            raw = await self.session_for(cred)
            limits = self.limits_for(raw)
            body = self.request.body or b""
            if len(body) > limits["maxSizeRequest"]:
                raise policy.too_large(f"requests are limited to {limits['maxSizeRequest']} bytes (maxSizeRequest)")
            try:
                data = json.loads(body)
            except (ValueError, UnicodeDecodeError):
                raise ApiError(400, "bad_request", "invalid_json") from None
            try:
                checked = policy.check_request(
                    data,
                    limits=limits,
                    owns_blob=lambda blob_id: accounts.owns_blob(self.db_conn, self.username, blob_id),
                    session_accounts=(raw.get("accounts") or {}).keys(),
                )
            except ValueError as exc:
                raise ApiError(400, "bad_request", f"not_jmap_request: {exc}") from None
            # Reading what is scheduled, and cancelling it, stay allowed.
            if _creates_submission(checked.body):
                from aird.next.admin.features import allows

                if not allows(self.db_conn, self.username, "mailSend"):
                    raise GatewayRefusal("urn:aird:gateway:sendOff", 403, "sending mail is turned off for you")
            payload = json.dumps(checked.body, separators=(",", ":"), ensure_ascii=False).encode()
            if checked.blob_uploads:
                await self._forward_buffered(cred, payload, checked)
            else:
                await self._forward_streamed(cred, payload)
            if _creates_submission(checked.body):
                # Files from Files that went out get their automatic tag (checked against the server, later).
                autotags.after_send_soon(cred, checked.body)
        except GatewayRefusal as refusal:
            return self.send_refusal(refusal)

    async def _forward_streamed(self, cred: creds.Credential, payload: bytes) -> None:
        state: dict[str, Any] = {"code": 0, "started": False}
        error_body = bytearray()

        def on_header(line: str) -> None:
            if line.startswith("HTTP/"):
                try:
                    state["code"] = httputil.parse_response_start_line(line.strip()).code
                except httputil.HTTPInputError:
                    state["code"] = 0

        def on_chunk(chunk: bytes) -> None:
            if state["code"] == 200:
                if not state["started"]:
                    state["started"] = True
                    self.set_status(200)
                    self.set_header("Content-Type", "application/json; charset=utf-8")
                if not self.request.connection.stream.closed():  # type: ignore[union-attr]
                    self.write(chunk)
                    self._flush_quietly()
            elif len(error_body) < 65536:
                error_body.extend(chunk[: 65536 - len(error_body)])

        try:
            response = await upstream.fetch(
                cred, "POST", "/jmap/",
                headers={"Content-Type": "application/json"},
                body=payload,
                streaming_callback=on_chunk,
                header_callback=on_header,
            )
        except upstream.Unauthorized as exc:
            raise self.rejected(exc) from None
        except upstream.UpstreamError as exc:
            if state["started"]:
                self._abort_stream()
                return
            raise self.upstream_failed(exc) from None
        if state["started"]:
            self.finish()
            return
        self._pass_through(response.code, bytes(error_body), response.headers)

    async def _forward_buffered(self, cred: creds.Credential, payload: bytes, checked: policy.CheckedRequest) -> None:
        try:
            response = await upstream.fetch(
                cred, "POST", "/jmap/", headers={"Content-Type": "application/json"}, body=payload
            )
        except upstream.Unauthorized as exc:
            raise self.rejected(exc) from None
        except upstream.UpstreamError as exc:
            raise self.upstream_failed(exc) from None
        body = response.body or b""
        if response.code == 200:
            try:
                data = json.loads(body)
            except ValueError:
                data = {}
            for item in data.get("methodResponses") or []:
                if (isinstance(item, list) and len(item) == 3 and item[0] == "Blob/upload"
                        and item[2] in checked.blob_uploads and isinstance(item[1], dict)):
                    created = item[1].get("created") or {}
                    accounts.record_blobs(
                        self.db_conn, self.username, str(item[1].get("accountId") or ""),
                        [str((row or {}).get("id") or "") for row in created.values() if isinstance(row, dict)],
                    )
            self.set_status(200)
            self.set_header("Content-Type", "application/json; charset=utf-8")
            self.finish(body)
            return
        self._pass_through(response.code, body, response.headers)

    def _pass_through(self, code: int, body: bytes, headers: httputil.HTTPHeaders) -> None:
        if code >= 500 or code == 0:
            raise self.upstream_failed(upstream.UpstreamError("unavailable", f"JMAP answered {code}", code))
        # Stalwart's own request-level JMAP errors (notRequest, limit, 429 …) go back as they are.
        self.set_status(code)
        self.set_header("Content-Type", "application/problem+json")
        retry = headers.get("Retry-After") if headers else None
        if retry:
            self.set_header("Retry-After", retry)
        self.finish(body or b"{}")

    def _abort_stream(self) -> None:
        stream = getattr(self.request.connection, "stream", None)
        rawhttp.close_quietly(stream)


@tornado.web.stream_request_body
class UploadHandler(GatewayHandler):
    """``POST /api/mail/upload/<accountId>/``: the body is streamed to Stalwart."""

    max_body_bytes = policy.OUR_LIMITS["maxSizeUpload"]

    async def prepare(self) -> None:
        self._queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=8)
        self._upload: asyncio.Future[Any] | None = None
        self._received = 0
        self._expected = 0
        self._counted = False
        self._aborted = False
        super().prepare()
        if self._finished:
            return
        stats.requests["upload"] += 1
        try:
            await self._start()
        except GatewayRefusal as refusal:
            self.send_refusal(refusal)

    async def _start(self) -> None:
        account_id = self.path_args[0] if self.path_args else ""
        if not upstream.ID_RE.match(account_id or ""):
            raise ApiError(400, "bad_request", "bad account id")
        length = (self.request.headers.get("Content-Length") or "").strip()
        if not length.isdigit():
            raise ApiError(400, "bad_request", "content_length_required")
        self._expected = int(length)
        self.take_rate()
        cred = await self.credential()
        raw = await self.session_for(cred)
        limits = self.limits_for(raw)
        if self._expected > limits["maxSizeUpload"]:
            raise policy.too_large(f"uploads are limited to {limits['maxSizeUpload']} bytes (maxSizeUpload)")
        if _uploads_active[self.username] >= limits["maxConcurrentUpload"]:
            raise GatewayRefusal("urn:aird:gateway:rateLimited", 429,
                                 "too many uploads at once (maxConcurrentUpload)", retry_after=2)
        _uploads_active[self.username] += 1
        self._counted = True
        content_type = (self.request.headers.get("Content-Type") or "application/octet-stream")[:200]
        queue = self._queue

        async def producer(write: Any) -> None:
            while True:
                chunk = await queue.get()
                if chunk is None:
                    return
                await write(chunk)

        self._cred = cred
        self._account_id = account_id
        self._upload = asyncio.ensure_future(
            upstream.fetch(
                cred, "POST", upstream.upload_path(account_id),
                headers={"Content-Type": content_type, "Content-Length": str(self._expected)},
                body_producer=producer,
                request_timeout=600.0,
            )
        )

    async def data_received(self, chunk: bytes) -> None:
        if self._finished or self._upload is None or self._aborted:
            return
        self._received += len(chunk)
        if self._received > self._expected:
            self._aborted = True
            return
        await self._queue.put(chunk)

    async def post(self, account_id: str) -> None:
        if self._upload is None:
            return
        try:
            if self._aborted or self._received != self._expected:
                self._upload.cancel()
                raise ApiError(400, "bad_request", "body length does not match Content-Length")
            await self._queue.put(None)
            try:
                response = await self._upload
            except upstream.Unauthorized as exc:
                raise self.rejected(exc) from None
            except upstream.UpstreamError as exc:
                raise self.upstream_failed(exc) from None
            body = response.body or b""
            if response.code in (200, 201):
                try:
                    data = json.loads(body)
                except ValueError:
                    raise self.upstream_failed(upstream.UpstreamError("bad_response", "upload answer is not JSON"))
                accounts.record_blobs(self.db_conn, self.username, account_id, [str(data.get("blobId") or "")])
                self.send_json(data, status=201 if response.code == 201 else 200)
                return
            if response.code == 413:
                raise policy.too_large("the mail server refused the upload as too large")
            self._pass_through_upload(response.code, body)
        except GatewayRefusal as refusal:
            self.send_refusal(refusal)
        finally:
            self._release()

    def _pass_through_upload(self, code: int, body: bytes) -> None:
        if code >= 500:
            raise self.upstream_failed(upstream.UpstreamError("unavailable", f"upload answered {code}", code))
        self.set_status(code)
        self.set_header("Content-Type", "application/problem+json")
        self.finish(body or b"{}")

    def _release(self) -> None:
        if self._counted:
            self._counted = False
            _uploads_active[self.username] -= 1
            if _uploads_active[self.username] <= 0:
                _uploads_active.pop(self.username, None)

    def on_connection_close(self) -> None:
        self._aborted = True
        upload = getattr(self, "_upload", None)
        if upload is not None and not upload.done():
            while not self._queue.empty():
                self._queue.get_nowait()
            self._queue.put_nowait(None)
            upload.cancel()
        self._release()
        super().on_connection_close()

    def on_finish(self) -> None:
        self._release()
        super().on_finish()


class DownloadHandler(GatewayHandler):
    """``GET /api/mail/download/<accountId>/<blobId>/<name>``: always a download.

    The ``accept`` type the client sends is ignored (Stalwart would copy it into
    Content-Type): the answer is ``application/octet-stream`` with
    ``Content-Disposition: attachment``, ``nosniff`` and ``CSP: sandbox``.
    """

    async def get(self, account_id: str, blob_id: str, name: str) -> None:
        from aird.core.content_disposition import attachment_content_disposition

        stats.requests["download"] += 1
        try:
            if not upstream.ID_RE.match(account_id) or not upstream.ID_RE.match(blob_id):
                raise ApiError(404, "not_found")
            self.take_rate()
            cred = await self.credential()
            url = upstream.checked_base() + upstream.download_path(account_id, blob_id, name)
        except GatewayRefusal as refusal:
            return self.send_refusal(refusal)
        except upstream.UpstreamError as exc:
            return self.send_refusal(self.upstream_failed(exc))
        headers = {"Authorization": cred.authorization(), "User-Agent": "Aird-mail-gateway/1"}
        wanted_range = self.request.headers.get("Range")
        if wanted_range and len(wanted_range) < 200:
            headers["Range"] = wanted_range
        progress = {"at": time.monotonic()}
        passing = {"ok": False}
        error_body = bytearray()
        ok_codes = (200, 206)

        def on_headers(code: int, upstream_headers: httputil.HTTPHeaders) -> None:
            progress["at"] = time.monotonic()
            passing["ok"] = code in ok_codes
            if not passing["ok"]:
                return
            self.set_status(code)
            self.set_header("Content-Type", "application/octet-stream")
            self.set_header("Content-Disposition", attachment_content_disposition(name or "download"))
            self.set_header("X-Content-Type-Options", "nosniff")
            self.set_header("Content-Security-Policy", "sandbox")
            self.set_header("Cross-Origin-Resource-Policy", "same-origin")
            self.set_header("Cache-Control", "private, no-store")
            for key in ("Content-Length", "Content-Range", "Accept-Ranges"):
                value = upstream_headers.get(key)
                if value:
                    self.set_header(key, value)

        def on_data(chunk: bytes) -> Any:
            progress["at"] = time.monotonic()
            if not passing["ok"]:
                if len(error_body) < 4096:
                    error_body.extend(chunk[:4096])
                return None
            self.write(chunk)
            return self._flush_quietly()

        stream = None
        try:
            stream, connection = await rawhttp.open_get(url, headers, verify=upstream.verify_tls(url))
            self._upstream_stream = stream
            delegate = rawhttp.Response(on_headers, on_data)
            watchdog = asyncio.ensure_future(self._watch(stream, progress))
            try:
                await rawhttp.read(connection, delegate)
            finally:
                watchdog.cancel()
        except Exception as exc:  # connection refused, TLS, stream closed
            rawhttp.close_quietly(stream)
            if self._headers_written:
                rawhttp.close_quietly(getattr(self.request.connection, "stream", None))
                return
            return self.send_refusal(self.upstream_failed(upstream.UpstreamError("unavailable", str(exc)[:200])))
        if delegate.code == 401:
            return self.send_refusal(self.rejected(upstream.Unauthorized(cred)))
        if delegate.code in ok_codes:
            if not self._finished:
                self.finish()
            return
        if delegate.code in (403, 404):
            raise ApiError(404, "not_found")
        if delegate.code == 416:
            raise ApiError(400, "bad_request", "range_not_satisfiable")
        return self.send_refusal(self.upstream_failed(
            upstream.UpstreamError("unavailable", f"download answered {delegate.code}", delegate.code)))

    async def _watch(self, stream: Any, progress: dict[str, float]) -> None:
        while not stream.closed():
            await asyncio.sleep(5)
            if time.monotonic() - progress["at"] > DOWNLOAD_IDLE_S:
                rawhttp.close_quietly(stream)
                return

    def on_connection_close(self) -> None:
        rawhttp.close_quietly(getattr(self, "_upstream_stream", None))
        super().on_connection_close()


def routes() -> list:
    return [
        (r"/api/mail/jmap", JmapHandler),
        (r"/api/mail/upload/([A-Za-z0-9_-]{1,255})/?", UploadHandler),
        (r"/api/mail/download/([A-Za-z0-9_-]{1,255})/([A-Za-z0-9_-]{1,255})/([^/]{1,512})", DownloadHandler),
    ]
