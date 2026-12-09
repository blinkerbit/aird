"""Image proxy, one-click unsubscribe and link checks."""

from __future__ import annotations

import base64
import json
import time

import pytest
import tornado.web
from tornado.httpserver import HTTPServer
from tornado.testing import bind_unused_port

from aird.net import safe_fetch
from aird.next import flags
from aird.next.mail import links
from tests.next.mail.conftest import Server, add_person, check
from tests.next.mail.fake_stalwart import JmapWorld

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
SIGNED_AR = "mx.mailserver.test; dkim=pass header.d=news.example header.s=s1 header.b=abc; spf=pass"
SIGNATURE = ("v=1; a=rsa-sha256; c=relaxed/relaxed; d=news.example; s=s1;\r\n\th=from:to:subject:"
             "list-unsubscribe:list-unsubscribe-post; bh=xyz; b=abc")


class Remote:
    """The outside world: images, redirects, unsubscribe endpoints."""

    def __init__(self) -> None:
        self.posts: list[dict] = []
        remote = self

        class Img(tornado.web.RequestHandler):
            def get(self, kind):
                if kind == "png":
                    self.set_header("Content-Type", "text/html")  # the type it claims does not matter
                    self.write(PNG)
                elif kind == "svg":
                    self.set_header("Content-Type", "image/svg+xml")
                    self.write(b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
                elif kind == "html":
                    self.write(b"<html>hi</html>")
                elif kind == "big":
                    self.write(PNG + b"\0" * (links.IMG_MAX_BYTES + 10))
                elif kind == "private":
                    self.redirect("http://10.0.0.1/x.png")
                else:
                    self.set_status(404)

        class Hop(tornado.web.RequestHandler):
            def head(self, n):
                n = int(n)
                if n == 99:
                    self.redirect("/hop/99")
                elif n == 7:
                    self.set_status(405)
                elif n > 0:
                    self.redirect(f"/hop/{n - 1}")
                else:
                    self.set_status(200)

            def get(self, n):
                if int(n) == 7:
                    self.redirect("/hop/0")
                else:
                    self.write("ok")

        class Unsub(tornado.web.RequestHandler):
            def check_xsrf_cookie(self):
                pass

            def post(self):
                remote.posts.append({"body": self.request.body, "headers": dict(self.request.headers)})
                self.write("unsubscribed")

        app = tornado.web.Application([(r"/img/(\w+)", Img), (r"/hop/(\d+)", Hop), (r"/unsub", Unsub)])
        sock, self.port = bind_unused_port()
        self.server = HTTPServer(app)
        self.server.add_sockets([sock])

    def url(self, path: str) -> str:
        return f"http://remote.test:{self.port}{path}"


@pytest.fixture
async def tools(conn, stalwart, flags_on):
    remote = Remote()

    async def lookup(host, port):
        if host == "remote.test":
            return ["127.0.0.1"]
        raise OSError("no such host")

    links.set_fetcher(safe_fetch.SafeFetcher(
        lookup=lookup,
        policy=lambda ip: None if str(ip) == "127.0.0.1" else safe_fetch.address_block_reason(ip),
        allowed_ports={80, 443, remote.port},
    ))
    add_person(conn, stalwart, "ana", account="g")
    world = JmapWorld()
    stalwart.world = world
    server = Server(links.routes(), conn)
    server.remote = remote
    server.world = world
    yield server
    server.close()
    remote.server.stop()
    links.set_fetcher(None)


async def sign(tools, *urls, user="ana"):
    response, data = await tools.call("/api/mail/img/sign", "POST", {"urls": list(urls)}, user=user)
    assert response.code == 200, response.body
    return data["urls"]


# -- image proxy --------------------------------------------------------------------


async def test_signing_refuses_what_cannot_be_proxied(tools):
    good = tools.remote.url("/img/png")
    signed = await sign(tools, good, "javascript:alert(1)", "data:image/png;base64,AAAA", "file:///etc/passwd",
                        "http://10.0.0.1/x.png", "http://[::1]/x.png", "http://2130706433/x.png",
                        "http://remote.test:22/x.png")
    assert signed[good].startswith("/api/mail/img/")
    assert [v for k, v in signed.items() if k != good] == [None] * 7


async def test_png_is_served_with_safe_headers(tools):
    path = (await sign(tools, tools.remote.url("/img/png")))[tools.remote.url("/img/png")]
    response, _ = await tools.call(path)
    assert response.code == 200 and response.body == PNG
    assert response.headers["Content-Type"] == "image/png"
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert "sandbox" in response.headers["Content-Security-Policy"]
    assert response.headers["Cache-Control"].startswith("private")


@pytest.mark.parametrize("kind, status", [("svg", 415), ("html", 415), ("big", 413), ("private", 403),
                                          ("missing", 404)])
async def test_what_the_proxy_refuses(tools, kind, status):
    url = tools.remote.url(f"/img/{kind}")
    response, data = await tools.call((await sign(tools, url))[url])
    assert response.code == status and "error" in data


async def test_signatures_are_personal_and_expire(tools):
    url = tools.remote.url("/img/png")
    path = (await sign(tools, url))[url]
    add_person(tools.app.settings["db_conn"], None, "ben", account="h")
    response, data = await tools.call(path, user="ben")
    assert response.code == 403 and data["detail"] == "bad_signature"
    response, _ = await tools.call(path[:-3] + ("AAA" if not path.endswith("AAA") else "BBB"))
    assert response.code == 403
    old = links.sign_image("ana", url, now=time.time() - 30 * 86400)
    response, data = await tools.call(old)
    assert response.code == 403 and data["detail"] == "expired"
    assert links.sign_image("ana", url) == path  # stable within a day, so browsers can cache


async def test_proxy_flag_and_limits(tools, flags_on):
    response, data = await tools.call("/api/mail/img/sign", "POST", {"urls": ["x"] * 201})
    assert response.code == 400
    flags_on.discard(flags.IMAGE_PROXY)
    response, data = await tools.call("/api/mail/img/sign", "POST", {"urls": []})
    assert response.code == 404 and data == {"error": "disabled"}


def test_sniffing():
    assert links.sniff_image(PNG) == "image/png"
    assert links.sniff_image(b"\xff\xd8\xff\xe0rest") == "image/jpeg"
    assert links.sniff_image(b"GIF89a....") == "image/gif"
    assert links.sniff_image(b"RIFF\0\0\0\0WEBPVP8 ") == "image/webp"
    assert links.sniff_image(b"\0\0\0\x1cftypavif") == "image/avif"
    for data in (b"<svg", b"<?xml version='1.0'?><svg", b"%PDF-1.7", b"", b"\xef\xbb\xbf<svg"):
        assert links.sniff_image(data) is None


# -- one-click unsubscribe ------------------------------------------------------------


def _newsletter(tools, **headers):
    base = {
        "header:List-Unsubscribe:asURLs": [tools.remote.url("/unsub").replace("http://", "https://"),
                                           "mailto:leave@news.example"],
        "header:List-Unsubscribe-Post:asText": "List-Unsubscribe=One-Click",
        "header:DKIM-Signature:asRaw:all": [SIGNATURE],
        "header:Authentication-Results:asText:all": [SIGNED_AR],
    }
    base.update(headers)
    tools.world.add_email("g", "N1", mailboxIds={"inbox": True}, **base)


async def test_one_click_unsubscribe_posts_without_cookies(tools, monkeypatch):
    # The test server speaks plain HTTP; one-click needs https, so the fetcher sees http.
    _newsletter(tools)
    real_fetch = links.fetcher().fetch

    async def via_http(url, **kwargs):
        return await real_fetch(url.replace("https://", "http://"), **kwargs)

    monkeypatch.setattr(links.fetcher(), "fetch", via_http)
    response, data = await tools.call("/api/mail/unsubscribe", "POST", {"accountId": "g", "emailId": "N1"})
    assert response.code == 200 and data == {"done": True, "method": "oneClick", "status": 200}
    (post,) = tools.remote.posts
    assert post["body"] == b"List-Unsubscribe=One-Click"
    assert "Cookie" not in post["headers"] and "Authorization" not in post["headers"]


@pytest.mark.parametrize("headers, reason", [
    ({"header:DKIM-Signature:asRaw:all": []}, "not_signed"),
    ({"header:DKIM-Signature:asRaw:all": [SIGNATURE.replace(":list-unsubscribe-post", "")]}, "not_signed"),
    ({"header:Authentication-Results:asText:all": ["mx.mailserver.test; dkim=fail header.d=news.example",
                                                   SIGNED_AR]}, "not_signed"),
    ({"header:Authentication-Results:asText:all": ["mx.mailserver.test; dkim=pass header.d=other.example"]},
     "not_signed"),
    ({"header:List-Unsubscribe-Post:asText": None}, "no_one_click"),
    ({"header:List-Unsubscribe:asURLs": ["mailto:leave@news.example"]}, "no_one_click"),
    ({"header:List-Unsubscribe:asURLs": None}, "no_unsubscribe_header"),
])
async def test_manual_unsubscribe_when_one_click_is_not_safe(tools, headers, reason):
    _newsletter(tools, **headers)
    response, data = await tools.call("/api/mail/unsubscribe", "POST", {"accountId": "g", "emailId": "N1"})
    assert response.code == 200 and data["done"] is False and data["reason"] == reason
    assert tools.remote.posts == []


async def test_unsubscribe_needs_a_real_message(tools):
    response, data = await tools.call("/api/mail/unsubscribe", "POST", {"accountId": "g", "emailId": "NOPE"})
    assert response.code == 404
    response, data = await tools.call("/api/mail/unsubscribe", "POST", {"accountId": "g/..", "emailId": "N1"})
    assert response.code == 400


def test_dkim_coverage_parsing():
    assert links.dkim_covers([SIGNATURE], [SIGNED_AR])
    assert links.dkim_covers(["DKIM-Signature: " + SIGNATURE], [SIGNED_AR])
    assert links.dkim_covers([SIGNATURE], ["mx; dkim=pass header.i=@news.example"])
    assert not links.dkim_covers([SIGNATURE], [])
    assert not links.dkim_covers(None, [SIGNED_AR])


# -- link check -----------------------------------------------------------------------


async def test_link_check_follows_each_hop(tools):
    start = tools.remote.url("/hop/3")
    response, data = await tools.call("/api/mail/links/check", "POST", {"url": start})
    assert response.code == 200
    assert [h["url"] for h in data["hops"]] == [tools.remote.url(f"/hop/{n}") for n in (3, 2, 1, 0)]
    assert data["final"] == tools.remote.url("/hop/0") and data["status"] == 200


async def test_link_check_falls_back_to_get_and_stops_at_private_hops(tools):
    response, data = await tools.call("/api/mail/links/check", "POST", {"url": tools.remote.url("/hop/7")})
    assert data["final"] == tools.remote.url("/hop/0") and data["status"] == 200
    response, data = await tools.call("/api/mail/links/check", "POST", {"url": "http://10.1.2.3/"})
    assert data["hops"] == [{"url": "http://10.1.2.3/", "error": "blocked_address"}] and "status" not in data
    response, data = await tools.call("/api/mail/links/check", "POST", {"url": tools.remote.url("/hop/99")})
    assert data["hops"][-1]["error"] == "too_many_redirects"


async def test_tools_are_rate_limited(tools, monkeypatch):
    from aird.next.mail import policy

    monkeypatch.setattr(links.LinkCheckHandler, "limiter", policy.RateLimiter(1, burst=1))
    await tools.call("/api/mail/links/check", "POST", {"url": tools.remote.url("/hop/0")})
    response, data = await tools.call("/api/mail/links/check", "POST", {"url": tools.remote.url("/hop/0")})
    assert response.code == 429 and data["error"] == "rate_limited"
    check("ApiError", data)
