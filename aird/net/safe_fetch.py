"""One fetcher for every request Aird makes to an address it did not choose.

Used by the mail image proxy, ICS feed refreshes, logos and favicons, one-click
unsubscribe POSTs and link checks. What it guarantees:

* **Only public addresses.** Private, loopback, link-local, CGNAT, ULA,
  multicast, documentation and other special-purpose ranges are refused, and so
  are IPv4-mapped, IPv4-compatible, 6to4, Teredo and NAT64 IPv6 forms (they
  carry an IPv4 address inside). That includes 172.19.0.1, the Docker gateway
  Stalwart sees Aird as.
* **No address tricks in URLs.** Decimal (``2130706433``), octal (``0177.1``),
  hex (``0x7f.1``) and shortened (``127.1``) IPv4 forms are refused outright;
  only canonical dotted quads and bracketed IPv6 literals are taken as addresses.
  No user info, only http and https, only the allowed ports.
* **Pinned resolution.** A host name is resolved once per hop, every answer is
  checked, and the connection is made to exactly those checked addresses: the
  resolver handed to Tornado *is* the check, so DNS rebinding between check and
  connect cannot happen. One blocked answer refuses the whole hop.
* **Every redirect is re-checked** (followed by hand, never by Tornado).
* **Caps** on bytes (on the wire and after decompression, so gzip bombs stop)
  and on total time across all hops.
* **Nothing about the person leaks:** no cookies, no ``Referer``, no
  ``Authorization``; a neutral ``User-Agent``.
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import re
import socket
import time
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit, urlunsplit

from tornado import httputil
from tornado.httpclient import HTTPClientError, HTTPRequest, HTTPResponse
from tornado.iostream import StreamClosedError
from tornado.netutil import Resolver
from tornado.simple_httpclient import (
    HTTPStreamClosedError,
    HTTPTimeoutError,
    SimpleAsyncHTTPClient,
)

logger = logging.getLogger(__name__)

DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; AirdFetch/1.0)"
DEFAULT_MAX_BYTES = 5 * 1024 * 1024
DEFAULT_TIMEOUT_S = 15.0
DEFAULT_MAX_REDIRECTS = 5
DEFAULT_PORTS = frozenset({80, 443, 8080, 8443})
MAX_URL_LENGTH = 4096
REDIRECT_CODES = frozenset({301, 302, 303, 307, 308})

#: Explicit blocks, checked on top of ``ipaddress``'s own ``is_global``.
_BLOCKED_V4 = tuple(
    ipaddress.ip_network(n)
    for n in (
        "0.0.0.0/8",  # this network
        "10.0.0.0/8",  # private
        "100.64.0.0/10",  # CGNAT (shared address space)
        "127.0.0.0/8",  # loopback
        "169.254.0.0/16",  # link-local, cloud metadata
        "172.16.0.0/12",  # private (Docker networks, 172.19.0.1 among them)
        "192.0.0.0/24",  # IETF protocol assignments
        "192.0.2.0/24",  # documentation
        "192.88.99.0/24",  # 6to4 relay anycast
        "192.168.0.0/16",  # private
        "198.18.0.0/15",  # benchmarking
        "198.51.100.0/24",  # documentation
        "203.0.113.0/24",  # documentation
        "224.0.0.0/4",  # multicast
        "240.0.0.0/4",  # reserved, broadcast
    )
)
_BLOCKED_V6 = tuple(
    ipaddress.ip_network(n)
    for n in (
        "::/128",  # unspecified
        "::1/128",  # loopback
        "::/96",  # IPv4-compatible (deprecated)
        "::ffff:0:0/96",  # IPv4-mapped
        "::ffff:0:0:0/96",  # IPv4-translated
        "64:ff9b::/96",  # NAT64
        "64:ff9b:1::/48",  # local NAT64
        "100::/64",  # discard
        "2001::/23",  # IETF protocol assignments, Teredo among them
        "2001:db8::/32",  # documentation
        "2002::/16",  # 6to4
        "3fff::/20",  # documentation
        "5f00::/16",  # SRv6 SIDs
        "fc00::/7",  # unique local (ULA)
        "fe80::/10",  # link-local
        "fec0::/10",  # site-local (deprecated)
        "ff00::/8",  # multicast
    )
)
_HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*\.?$")
_IPV4_DOTTED = re.compile(r"^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$")

Lookup = Callable[[str, int], Awaitable[list[str]]]
Policy = Callable[[ipaddress.IPv4Address | ipaddress.IPv6Address], str | None]


class FetchError(Exception):
    """A fetch that was refused or failed. ``code`` is short and safe to show."""

    code = "network"

    def __init__(self, message: str = "", *, code: str | None = None, url: str = "") -> None:
        super().__init__(message or (code or self.code))
        if code:
            self.code = code
        self.url = url


class BadUrl(FetchError):
    code = "bad_url"


class BlockedAddress(FetchError):
    code = "blocked_address"


class TooLarge(FetchError):
    code = "too_large"


class FetchTimeout(FetchError):
    code = "timeout"


class TooManyRedirects(FetchError):
    code = "too_many_redirects"


@dataclass
class FetchResult:
    url: str
    status: int
    headers: httputil.HTTPHeaders
    body: bytes
    #: Every URL visited before ``url``, in order.
    redirects: list[str] = field(default_factory=list)
    #: The address the final hop connected to.
    peer: str = ""
    elapsed: float = 0.0

    @property
    def content_type(self) -> str:
        return (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()


def address_block_reason(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str | None:
    """Why *ip* may not be fetched from, or None when it is a public address."""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.scope_id:
            return "scoped"
        if ip.ipv4_mapped is not None:
            return "ipv4_mapped"
        if ip.sixtofour is not None:
            return "6to4"
        if ip.teredo is not None:
            return "teredo"
        for net in _BLOCKED_V6:
            if ip in net:
                return f"special:{net}"
    else:
        for net in _BLOCKED_V4:
            if ip in net:
                return f"special:{net}"
    if ip.is_multicast or ip.is_reserved or ip.is_link_local or ip.is_loopback or ip.is_private:
        return "not_global"
    if not ip.is_global:
        return "not_global"
    return None


def literal_address(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """The address a URL host names directly, refusing every non-canonical IPv4 form.

    Returns None for a host name. Raises :class:`BadUrl` for decimal, octal, hex
    or shortened IPv4 forms, which resolvers would otherwise quietly accept.
    """
    if host.startswith("[") and host.endswith("]"):
        try:
            return ipaddress.IPv6Address(host[1:-1])
        except ValueError:
            raise BadUrl("bad IPv6 literal", code="bad_url") from None
    if _IPV4_DOTTED.match(host):
        return ipaddress.IPv4Address(host)
    trimmed = host.rstrip(".")
    try:
        packed = socket.inet_aton(trimmed)
    except (OSError, ValueError):
        packed = None
    if packed is not None or re.fullmatch(r"(?:0x[0-9a-f]*|\d+)(?:\.(?:0x[0-9a-f]*|\d+))*", trimmed, re.I):
        raise BadUrl("IP address in a non-canonical form", code="noncanonical_ip")
    if ":" in host:
        raise BadUrl("IPv6 literal must be in brackets", code="bad_url")
    return None


@dataclass(frozen=True)
class Target:
    """A URL split into what the fetcher needs, after the syntax checks."""

    url: str
    scheme: str
    host: str  # IDNA-encoded host name, or the bare address of a literal
    port: int
    literal: ipaddress.IPv4Address | ipaddress.IPv6Address | None


def parse_target(url: str, *, allowed_ports: Iterable[int] = DEFAULT_PORTS) -> Target:
    """Check *url*'s syntax (scheme, user info, host form, port). Raises :class:`BadUrl`."""
    if not isinstance(url, str) or not url or len(url) > MAX_URL_LENGTH:
        raise BadUrl("missing or overlong URL")
    if any(ord(ch) < 0x21 or ch == "\x7f" for ch in url):
        raise BadUrl("URL contains spaces or control characters")
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise BadUrl("unparseable URL") from None
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise BadUrl("only http and https", code="bad_scheme")
    netloc = parts.netloc
    if "@" in netloc:
        raise BadUrl("user info is not allowed", code="userinfo")
    hostport = netloc
    if hostport.startswith("["):
        host = hostport[: hostport.find("]") + 1] if "]" in hostport else ""
    else:
        host = hostport.rsplit(":", 1)[0] if ":" in hostport else hostport
    if not host:
        raise BadUrl("no host")
    literal = literal_address(host)
    if literal is None:
        try:
            ascii_host = host.encode("idna").decode("ascii").lower()
        except UnicodeError:
            raise BadUrl("bad host name") from None
        if len(ascii_host) > 253 or not _HOST_RE.match(ascii_host):
            raise BadUrl("bad host name")
        host_out = ascii_host
    else:
        host_out = str(literal)
    if port is None:
        port = 443 if scheme == "https" else 80
    if port not in set(allowed_ports):
        raise BadUrl(f"port {port} is not allowed", code="bad_port")
    netloc_out = f"[{host_out}]" if isinstance(literal, ipaddress.IPv6Address) else host_out
    if parts.port is not None:
        netloc_out = f"{netloc_out}:{port}"
    clean = urlunsplit((scheme, netloc_out, parts.path or "/", parts.query, ""))
    return Target(url=clean, scheme=scheme, host=host_out, port=port, literal=literal)


async def system_lookup(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    out: list[str] = []
    for _family, _type, _proto, _canon, sockaddr in infos:
        address = str(sockaddr[0])
        if address not in out:
            out.append(address)
    return out


class _Abort(StreamClosedError):
    """Raised inside Tornado callbacks to stop a transfer.

    Tornado answers the fetch with "stream closed" when a callback raises, and
    stays quiet only about StreamClosedError, so the real reason is kept beside
    it and turned into the right :class:`FetchError` afterwards.
    """


class _PinnedResolver(Resolver):
    """Resolves each host once, checks every answer, and hands Tornado only those."""

    def initialize(self, *, fetcher: "SafeFetcher", target: Target) -> None:  # type: ignore[override]
        self._fetcher = fetcher
        self._target = target
        self.pinned: list[str] = []

    async def resolve(  # type: ignore[override]
        self, host: str, port: int, family: socket.AddressFamily = socket.AF_UNSPEC
    ) -> list[tuple[int, object]]:
        if host != self._target.host:
            raise BlockedAddress("unexpected host in resolver", url=self._target.url)
        addresses = await self._fetcher.resolve_checked(self._target)
        self.pinned = list(addresses)
        out: list[tuple[int, object]] = []
        for text in addresses:
            ip = ipaddress.ip_address(text)
            if isinstance(ip, ipaddress.IPv6Address):
                if family == socket.AF_INET:
                    continue
                out.append((socket.AF_INET6, (text, port, 0, 0)))
            else:
                if family == socket.AF_INET6:
                    continue
                out.append((socket.AF_INET, (text, port)))
        if not out:
            raise BlockedAddress("no usable address", url=self._target.url)
        return out

    def close(self) -> None:
        pass


class SafeFetcher:
    """Fetch public URLs with pinned, re-checked resolution and hard caps.

    ``lookup`` (host, port -> addresses) and ``policy`` (address -> reason or
    None) are injectable for tests; production uses the system resolver and
    :func:`address_block_reason`.
    """

    def __init__(
        self,
        *,
        lookup: Lookup | None = None,
        policy: Policy | None = None,
        max_bytes: int = DEFAULT_MAX_BYTES,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        max_redirects: int = DEFAULT_MAX_REDIRECTS,
        allowed_ports: Iterable[int] = DEFAULT_PORTS,
        user_agent: str = DEFAULT_USER_AGENT,
    ) -> None:
        self.lookup = lookup or system_lookup
        self.policy = policy or address_block_reason
        self.max_bytes = int(max_bytes)
        self.timeout_s = float(timeout_s)
        self.max_redirects = int(max_redirects)
        self.allowed_ports = frozenset(int(p) for p in allowed_ports)
        self.user_agent = user_agent
        self.lookups = 0  # number of resolutions made, for tests and health

    def check_url(self, url: str) -> Target:
        """Syntax and literal-address checks only (no DNS). Raises :class:`FetchError`."""
        target = parse_target(url, allowed_ports=self.allowed_ports)
        if target.literal is not None:
            reason = self.policy(target.literal)
            if reason:
                raise BlockedAddress(f"address {target.literal} is not public ({reason})", url=url)
        return target

    async def resolve_checked(self, target: Target) -> list[str]:
        """Resolve *target* once and check every answer. Raises :class:`BlockedAddress`."""
        if target.literal is not None:
            addresses = [str(target.literal)]
        else:
            self.lookups += 1
            try:
                addresses = await self.lookup(target.host, target.port)
            except (OSError, UnicodeError) as exc:
                raise FetchError(f"cannot resolve {target.host}: {exc}", code="dns", url=target.url) from None
        if not addresses:
            raise FetchError(f"{target.host} has no address", code="dns", url=target.url)
        for text in addresses:
            try:
                ip = ipaddress.ip_address(str(text).split("%", 1)[0])
                if "%" in str(text):
                    raise BlockedAddress(f"{target.host} resolves to a scoped address", url=target.url)
            except ValueError:
                raise BlockedAddress(f"{target.host} resolves to a malformed address", url=target.url) from None
            reason = self.policy(ip)
            if reason:
                raise BlockedAddress(
                    f"{target.host} resolves to {ip}, which is not public ({reason})", url=target.url
                )
        return [str(a) for a in addresses]

    async def fetch(
        self,
        url: str,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        max_bytes: int | None = None,
        timeout_s: float | None = None,
        follow_redirects: bool = True,
        max_redirects: int | None = None,
    ) -> FetchResult:
        """Fetch *url*. Raises :class:`FetchError` (never returns a 599)."""
        cap = self.max_bytes if max_bytes is None else int(max_bytes)
        hops_left = self.max_redirects if max_redirects is None else int(max_redirects)
        deadline = time.monotonic() + (self.timeout_s if timeout_s is None else float(timeout_s))
        started = time.monotonic()
        visited: list[str] = []
        method = method.upper()
        current = url
        while True:
            target = self.check_url(current)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise FetchTimeout("time cap reached", url=current)
            response, peer, data = await self._one_hop(target, method, headers, body, cap, remaining)
            location = response.headers.get("Location") if response.code in REDIRECT_CODES else None
            if location and follow_redirects:
                if hops_left <= 0:
                    raise TooManyRedirects("too many redirects", url=current)
                hops_left -= 1
                visited.append(target.url)
                current = urljoin(target.url, location.strip())
                if response.code in (301, 302, 303) and method not in ("GET", "HEAD"):
                    method, body = "GET", None
                continue
            return FetchResult(
                url=target.url,
                status=response.code,
                headers=response.headers,
                body=bytes(data),
                redirects=visited,
                peer=peer,
                elapsed=time.monotonic() - started,
            )

    async def _one_hop(
        self,
        target: Target,
        method: str,
        headers: Mapping[str, str] | None,
        body: bytes | None,
        cap: int,
        remaining: float,
    ) -> tuple[HTTPResponse, str, bytearray]:
        resolver = _PinnedResolver(fetcher=self, target=target)
        # Tornado's own body cap (wire and decompressed) only reports "stream
        # closed", so it is set out of the way: on_header and on_chunk, which see
        # every piece of at most 64 KB, enforce the real cap.
        client = SimpleAsyncHTTPClient(
            force_instance=True,
            resolver=resolver,
            max_clients=1,
            max_body_size=1 << 40,
        )
        data = bytearray()
        abort: dict[str, str] = {}

        def on_header(line: str) -> None:
            name, _, value = line.partition(":")
            if name.strip().lower() == "content-length" and method != "HEAD":  # HEAD has no body
                try:
                    declared = int(value.strip())
                except ValueError:
                    return
                if declared > cap:
                    abort["reason"] = "too_large"
                    raise _Abort()

        def on_chunk(chunk: bytes) -> None:
            data.extend(chunk)
            if len(data) > cap:
                abort["reason"] = "too_large"
                raise _Abort()

        send_headers = httputil.HTTPHeaders()
        for key, value in (headers or {}).items():
            if key.lower() in ("cookie", "authorization", "referer", "host", "proxy-authorization"):
                continue
            send_headers[key] = value
        send_headers.setdefault("User-Agent", self.user_agent)
        request = HTTPRequest(
            target.url,
            method=method,
            headers=send_headers,
            body=body if method not in ("GET", "HEAD") else None,
            allow_nonstandard_methods=method not in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"),
            follow_redirects=False,
            connect_timeout=min(10.0, remaining),
            request_timeout=remaining,
            streaming_callback=on_chunk,
            header_callback=on_header,
            decompress_response=True,
            validate_cert=True,
        )
        try:
            response = await client.fetch(request, raise_error=False)
        except FetchError:
            raise
        except Exception as exc:  # TLS, refused connection, closed stream, …
            if abort.get("reason") == "too_large":
                raise TooLarge(f"more than {cap} bytes", url=target.url) from None
            if isinstance(exc, HTTPTimeoutError):
                raise FetchTimeout("time cap reached", url=target.url) from None
            if isinstance(exc, HTTPStreamClosedError):
                raise FetchError("connection closed", url=target.url) from None
            if isinstance(exc, HTTPClientError):
                raise FetchError(f"HTTP error {exc.code}", url=target.url) from None
            raise FetchError((str(exc) or type(exc).__name__)[:200], url=target.url) from None
        finally:
            client.close()
        if abort.get("reason") == "too_large":
            raise TooLarge(f"more than {cap} bytes", url=target.url)
        peer = resolver.pinned[0] if resolver.pinned else (str(target.literal) if target.literal else "")
        return response, peer, data


_default: SafeFetcher | None = None


def default_fetcher() -> SafeFetcher:
    global _default
    if _default is None:
        _default = SafeFetcher()
    return _default
