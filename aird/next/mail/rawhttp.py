"""Streaming GETs to Stalwart with real backpressure and an abort handle.

Tornado's ``AsyncHTTPClient`` drops the return value of ``streaming_callback``,
so a slow reader cannot slow the upstream down, and an in-flight request cannot
be closed from outside. This drives Tornado's own ``HTTP1Connection`` with a
delegate instead: ``on_data`` may return an awaitable (for example the
browser-side ``flush()``), which Tornado waits for before reading more, and the
caller keeps the ``IOStream`` so it can close it (idle watchdog, the browser
went away, the bridge stopping a stream).

Only for Aird's own, configured Stalwart; arbitrary URLs go through
:mod:`aird.net.safe_fetch`.
"""

from __future__ import annotations

import inspect
import ssl
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import urlsplit

from tornado import httputil
from tornado.http1connection import HTTP1Connection, HTTP1ConnectionParameters
from tornado.iostream import IOStream
from tornado.tcpclient import TCPClient

OnHeaders = Callable[[int, httputil.HTTPHeaders], Awaitable[None] | None]
OnData = Callable[[bytes], Awaitable[None] | None]


class Response(httputil.HTTPMessageDelegate):
    def __init__(self, on_headers: OnHeaders | None, on_data: OnData | None) -> None:
        self.code = 0
        self.reason = ""
        self.headers = httputil.HTTPHeaders()
        self.finished = False
        self.closed = False
        self._on_headers = on_headers
        self._on_data = on_data

    async def headers_received(
        self,
        start_line: httputil.RequestStartLine | httputil.ResponseStartLine,
        headers: httputil.HTTPHeaders,
    ) -> None:
        assert isinstance(start_line, httputil.ResponseStartLine)
        self.code = start_line.code
        self.reason = start_line.reason
        self.headers = headers
        if self._on_headers is not None:
            result = self._on_headers(self.code, headers)
            if inspect.isawaitable(result):
                await result

    async def data_received(self, chunk: bytes) -> None:
        if self._on_data is not None:
            result = self._on_data(chunk)
            if inspect.isawaitable(result):
                await result

    def finish(self) -> None:
        self.finished = True

    def on_connection_close(self) -> None:
        self.closed = True


def _ssl_context(verify: bool) -> ssl.SSLContext:
    context = ssl.create_default_context()
    if not verify:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    return context


async def open_get(
    url: str,
    headers: dict[str, str],
    *,
    verify: bool = True,
    connect_timeout: float = 10.0,
) -> tuple[IOStream, HTTP1Connection]:
    """Connect and send a GET for *url*; read the answer with :func:`read`."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("bad upstream URL")
    secure = parts.scheme == "https"
    port = parts.port or (443 if secure else 80)
    stream = await TCPClient().connect(
        parts.hostname,
        port,
        ssl_options=_ssl_context(verify) if secure else None,  # SNI uses the host name
        timeout=connect_timeout,
    )
    stream.set_nodelay(True)
    connection = HTTP1Connection(
        stream,
        True,
        HTTP1ConnectionParameters(no_keep_alive=True, max_header_size=64 * 1024, max_body_size=1 << 40),
    )
    send = httputil.HTTPHeaders()
    for key, value in headers.items():
        send[key] = value
    send["Host"] = parts.netloc
    send["Connection"] = "close"
    send.setdefault("Accept-Encoding", "identity")
    target = parts.path or "/"
    if parts.query:
        target += "?" + parts.query
    connection.write_headers(httputil.RequestStartLine("GET", target, "HTTP/1.1"), send)
    connection.finish()
    return stream, connection


async def read(connection: HTTP1Connection, delegate: Response) -> bool:
    """Read the answer into *delegate*. False when the stream closed early."""
    try:
        return bool(await connection.read_response(delegate))
    except Exception:
        if connection.stream is not None:
            connection.stream.close()
        raise


def close_quietly(stream: Any) -> None:
    try:
        if stream is not None and not stream.closed():
            stream.close()
    except Exception:
        pass
