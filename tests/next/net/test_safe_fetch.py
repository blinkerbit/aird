"""aird.net.safe_fetch: blocked address forms, pinning against DNS rebinding,
re-checked redirects, and size and time caps.

The local test server listens on 127.0.0.1, which the real policy refuses, so
tests that need a successful fetch use a policy that lets exactly that one
address through; everything else is still checked by the real rules.
"""

from __future__ import annotations

import asyncio
import gzip
import ipaddress

import pytest
import tornado.web
from tornado.httpserver import HTTPServer
from tornado.testing import bind_unused_port

from aird.net import safe_fetch as sf


# ---------------------------------------------------------------- address rules

BLOCKED_IPS = [
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.19.0.1",  # the Docker gateway Stalwart sees Aird as
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",  # cloud metadata
    "100.64.0.1",  # CGNAT
    "100.127.255.254",
    "0.0.0.0",
    "0.1.2.3",
    "192.0.0.1",
    "192.0.2.10",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",  # IPv4-mapped loopback
    "::ffff:172.19.0.1",
    "::ffff:8.8.8.8",  # IPv4-mapped is refused even for a public address
    "::127.0.0.1",  # IPv4-compatible
    "64:ff9b::7f00:1",  # NAT64 of 127.0.0.1
    "2002:7f00:1::1",  # 6to4 of 127.0.0.1
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",  # Teredo
    "2001:db8::1",
    "fc00::1",
    "fd12:3456::1",  # ULA
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "100::1",
]
PUBLIC_IPS = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"]


@pytest.mark.parametrize("text", BLOCKED_IPS)
def test_special_addresses_are_blocked(text):
    assert sf.address_block_reason(ipaddress.ip_address(text)) is not None


@pytest.mark.parametrize("text", PUBLIC_IPS)
def test_public_addresses_pass(text):
    assert sf.address_block_reason(ipaddress.ip_address(text)) is None


# ---------------------------------------------------------------- URL forms

BLOCKED_URLS = {
    "http://2130706433/": "noncanonical_ip",  # decimal 127.0.0.1
    "http://017700000001/": "noncanonical_ip",  # octal 127.0.0.1
    "http://0x7f000001/": "noncanonical_ip",  # hex
    "http://0x7f.0.0.1/": "noncanonical_ip",
    "http://0177.0.0.1/": "noncanonical_ip",  # octal first byte
    "http://127.1/": "noncanonical_ip",  # shortened
    "http://172.19.1/": "noncanonical_ip",
    "http://2886795265/": "noncanonical_ip",  # decimal 172.19.0.1
    "http://127.0.0.1/": "blocked_address",
    "http://172.19.0.1/": "blocked_address",
    "http://[::1]/": "blocked_address",
    "http://[::ffff:7f00:1]/": "blocked_address",  # mapped, hex form
    "http://[::ffff:127.0.0.1]/": "blocked_address",
    "http://[fd00::1]/": "blocked_address",
    "http://[fe80::1%25eth0]/": "blocked_address",  # scoped link-local
    "http://user:pw@example.com/": "userinfo",
    "http://example.com@127.0.0.1/": "userinfo",
    "ftp://example.com/": "bad_scheme",
    "file:///etc/passwd": "bad_scheme",
    "gopher://example.com/": "bad_scheme",
    "http://example.com:22/": "bad_port",
    "http://example.com:6379/": "bad_port",
    "http:///nohost": "bad_url",
    "http://exa mple.com/": "bad_url",
    "http://example.com/\r\nX: y": "bad_url",
}


@pytest.mark.parametrize(("url", "code"), sorted(BLOCKED_URLS.items()))
def test_bad_urls_are_refused_before_any_lookup(url, code):
    fetcher = sf.SafeFetcher(lookup=_never_lookup)
    with pytest.raises(sf.FetchError) as caught:
        fetcher.check_url(url)
    assert caught.value.code == code


async def _never_lookup(host, port):  # pragma: no cover - must not be called
    raise AssertionError(f"looked up {host}")


def test_good_urls_are_normalised():
    target = sf.parse_target("HTTPS://Bücher.Example/a b?x=1#frag".replace(" ", "%20"))
    assert target.scheme == "https" and target.host == "xn--bcher-kva.example" and target.port == 443
    assert target.url == "https://xn--bcher-kva.example/a%20b?x=1"
    assert sf.parse_target("http://example.com:8080").url == "http://example.com:8080/"


async def test_host_names_that_resolve_to_private_addresses_are_refused():
    async def lookup(host, port):
        return {"localhost": ["127.0.0.1"], "metadata.test": ["169.254.169.254"], "docker.test": ["172.19.0.1"],
                "v6.test": ["::1"], "mapped.test": ["::ffff:10.0.0.1"], "mixed.test": ["93.184.216.34", "10.0.0.7"]}[host]

    fetcher = sf.SafeFetcher(lookup=lookup)
    for host in ("localhost", "metadata.test", "docker.test", "v6.test", "mapped.test", "mixed.test"):
        with pytest.raises(sf.BlockedAddress):
            await fetcher.fetch(f"http://{host}/")


# ---------------------------------------------------------------- live server tests


class _Hello(tornado.web.RequestHandler):
    def get(self):
        self.write({"host": self.request.headers.get("Host"), "cookie": self.request.headers.get("Cookie"),
                    "referer": self.request.headers.get("Referer"), "ua": self.request.headers.get("User-Agent")})

    def post(self):
        self.write({"method": "POST", "body": self.request.body.decode()})


class _Redirect(tornado.web.RequestHandler):
    def get(self):
        self.redirect(self.get_argument("to"), status=int(self.get_argument("code", "302")))

    def post(self):
        self.redirect(self.get_argument("to"), status=int(self.get_argument("code", "302")))


class _Loop(tornado.web.RequestHandler):
    def get(self):
        self.redirect("/loop")


class _Big(tornado.web.RequestHandler):
    def get(self):
        size = int(self.get_argument("n"))
        if self.get_argument("chunked", ""):
            sent = 0
            while sent < size:
                part = min(65536, size - sent)
                self.write(b"x" * part)
                self.flush()
                sent += part
        else:
            self.write(b"x" * size)


class _BigHead(tornado.web.RequestHandler):
    def head(self):
        self.set_header("Content-Length", str(50 * 1024 * 1024))
        self.set_status(200)


class _Bomb(tornado.web.RequestHandler):
    def get(self):
        payload = gzip.compress(b"\0" * (20 * 1024 * 1024))
        self.set_header("Content-Encoding", "gzip")
        self.write(payload)


class _Slow(tornado.web.RequestHandler):
    async def get(self):
        await asyncio.sleep(3)
        self.write("late")


@pytest.fixture
async def server():
    app = tornado.web.Application(
        [(r"/hello", _Hello), (r"/redirect", _Redirect), (r"/loop", _Loop), (r"/big", _Big),
         (r"/bomb", _Bomb), (r"/slow", _Slow), (r"/bighead", _BigHead)]
    )
    sock, port = bind_unused_port()
    http = HTTPServer(app)
    http.add_sockets([sock])
    yield port
    http.stop()


def _allow_test_server(ip):
    """The real policy, except the loopback test server's own address."""
    if str(ip) == "127.0.0.1":
        return None
    return sf.address_block_reason(ip)


def _fetcher(port, answers, **kwargs):
    calls = []

    async def lookup(host, p):
        calls.append(host)
        seq = answers[host]
        return seq.pop(0) if len(seq) > 1 else seq[0]

    fetcher = sf.SafeFetcher(lookup=lookup, policy=_allow_test_server,
                             allowed_ports={80, 443, port}, **kwargs)
    return fetcher, calls


async def test_fetch_sends_no_cookie_or_referer_and_connects_to_the_checked_address(server):
    fetcher, calls = _fetcher(server, {"public.test": [["127.0.0.1"]]})
    result = await fetcher.fetch(f"http://public.test:{server}/hello", headers={"Cookie": "a=b", "Referer": "x"})
    assert result.status == 200 and result.peer == "127.0.0.1"
    body = __import__("json").loads(result.body)
    assert body["host"] == f"public.test:{server}" and body["cookie"] is None and body["referer"] is None
    assert body["ua"] == sf.DEFAULT_USER_AGENT
    assert calls == ["public.test"]


async def test_dns_rebinding_cannot_swap_the_address_after_the_check(server):
    # First answer passes the check and is the one connected to; the "rebound"
    # answer is only ever seen by a later, separate resolution, which is refused.
    fetcher, calls = _fetcher(server, {"rebind.test": [["127.0.0.1"], ["10.0.0.1"]]})
    result = await fetcher.fetch(f"http://rebind.test:{server}/hello")
    assert result.peer == "127.0.0.1" and calls == ["rebind.test"]  # one lookup per hop
    with pytest.raises(sf.BlockedAddress):
        await fetcher.fetch(f"http://rebind.test:{server}/hello")
    assert calls == ["rebind.test", "rebind.test"]


async def test_one_private_answer_refuses_the_whole_hop(server):
    fetcher, _ = _fetcher(server, {"mixed.test": [["127.0.0.1", "10.1.2.3"]]})
    with pytest.raises(sf.BlockedAddress):
        await fetcher.fetch(f"http://mixed.test:{server}/hello")


async def test_redirects_are_followed_and_each_hop_rechecked(server):
    fetcher, calls = _fetcher(server, {"a.test": [["127.0.0.1"]], "b.test": [["127.0.0.1"]],
                                       "internal.test": [["10.0.0.5"]]})
    ok = await fetcher.fetch(f"http://a.test:{server}/redirect?to=http://b.test:{server}/hello")
    assert ok.status == 200 and ok.url == f"http://b.test:{server}/hello"
    assert ok.redirects == [f"http://a.test:{server}/redirect?to=http://b.test:{server}/hello"]
    assert calls == ["a.test", "b.test"]
    for bad, error in [
        ("http://internal.test/", sf.BlockedAddress),
        ("http://2130706433/", sf.BadUrl),
        ("http://[::ffff:7f00:1]/", sf.BlockedAddress),
        ("http://169.254.169.254/latest/meta-data/", sf.BlockedAddress),
        ("ftp://a.test/", sf.BadUrl),
        (f"http://a.test:{server + 1 if server < 65535 else server - 1}/", sf.BadUrl),
    ]:
        with pytest.raises(error):
            await fetcher.fetch(f"http://a.test:{server}/redirect?to={bad}")


async def test_redirect_loops_stop(server):
    fetcher, _ = _fetcher(server, {"a.test": [["127.0.0.1"]]}, max_redirects=3)
    with pytest.raises(sf.TooManyRedirects):
        await fetcher.fetch(f"http://a.test:{server}/loop")


async def test_redirects_can_be_left_unfollowed(server):
    fetcher, _ = _fetcher(server, {"a.test": [["127.0.0.1"]]})
    result = await fetcher.fetch(f"http://a.test:{server}/redirect?to=http://internal.test/",
                                 follow_redirects=False)
    assert result.status == 302 and result.headers["Location"] == "http://internal.test/"


async def test_post_303_becomes_get(server):
    fetcher, _ = _fetcher(server, {"a.test": [["127.0.0.1"]]})
    result = await fetcher.fetch(f"http://a.test:{server}/redirect?code=303&to=/hello", method="POST", body=b"x=1")
    assert result.status == 200 and b'"host"' in result.body


@pytest.mark.parametrize("chunked", ["", "1"])
async def test_size_cap(server, chunked):
    fetcher, _ = _fetcher(server, {"a.test": [["127.0.0.1"]]}, max_bytes=100_000)
    small = await fetcher.fetch(f"http://a.test:{server}/big?n=1000&chunked={chunked}")
    assert len(small.body) == 1000
    with pytest.raises(sf.TooLarge):
        await fetcher.fetch(f"http://a.test:{server}/big?n=500000&chunked={chunked}")


async def test_head_answers_are_not_held_to_the_body_cap(server):
    fetcher, _ = _fetcher(server, {"a.test": [["127.0.0.1"]]}, max_bytes=1000)
    result = await fetcher.fetch(f"http://a.test:{server}/bighead", method="HEAD")
    assert result.status == 200 and result.body == b""


async def test_gzip_bombs_stop_at_the_cap_after_decompression(server):
    fetcher, _ = _fetcher(server, {"a.test": [["127.0.0.1"]]}, max_bytes=1_000_000)
    with pytest.raises(sf.TooLarge):
        await fetcher.fetch(f"http://a.test:{server}/bomb")


async def test_time_cap(server):
    fetcher, _ = _fetcher(server, {"a.test": [["127.0.0.1"]]}, timeout_s=0.5)
    with pytest.raises(sf.FetchTimeout):
        await fetcher.fetch(f"http://a.test:{server}/slow")


async def test_unresolvable_hosts_fail_cleanly():
    async def lookup(host, port):
        raise OSError("Name or service not known")

    with pytest.raises(sf.FetchError) as caught:
        await sf.SafeFetcher(lookup=lookup).fetch("http://nowhere.invalid/")
    assert caught.value.code == "dns"
