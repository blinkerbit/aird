#!/usr/bin/env python3
"""Present IMAP and SMTP without OAuth.

Outlook stops with an unexpected error when a server offers XOAUTH2.
Stalwart always offers it on TLS. This proxy removes those mechanisms
and adds SMTP submission on port 587, which Outlook can use.

On 587 the proxy already talks TLS to Stalwart, so Stalwart would accept a
password sent before STARTTLS. Until the client starts TLS, the proxy hides
AUTH and answers anything but EHLO, HELO, NOOP, RSET and QUIT with 530.

Port 587 also takes TLS from the first byte, which New Outlook's recommended
settings ask for ("smtp.example.net, 587, SSL/TLS"). It waits up to
TLS_HELLO_WAIT seconds for a TLS hello before it greets in cleartext.
A TLS client sends that hello as soon as the connection is up, so the wait
only delays a STARTTLS client.

Every connection to Stalwart opens with a PROXY protocol v1 line that
names the real client, so Stalwart logs and bans that client instead of
the Docker gateway. Stalwart's IMAP (993) and submission (465) listeners
trust the gateway address for PROXY; see README.md.
"""

from __future__ import annotations

import asyncio
import ipaddress
import os
import socket
import ssl

CERT = "/etc/letsencrypt/live/mail.example.net/fullchain.pem"
KEY = "/etc/letsencrypt/live/mail.example.net/privkey.pem"
BACKEND_IMAP = ("127.0.0.1", 1993)
BACKEND_SMTP = ("127.0.0.1", 1465)
NAME = "mail.example.net"
# STARTTLS clients wait for the greeting, TLS clients speak first. The hello
# is the first data after the TCP handshake, so a third of a second is enough
# to see it. A longer wait only holds the greeting back from STARTTLS clients.
TLS_HELLO_WAIT = 0.3


def scrub(data: bytes) -> bytes:
    if b"AUTH" not in data:
        return data
    for token in (
        b" AUTH=OAUTHBEARER",
        b" AUTH=XOAUTH2",
        b" OAUTHBEARER",
        b" XOAUTH2",
    ):
        data = data.replace(token, b"")
    return data


class Scrubber:
    def __init__(self) -> None:
        self.buf = b""

    def feed(self, data: bytes) -> bytes:
        self.buf += data
        out = []
        while b"\n" in self.buf:
            line, self.buf = self.buf.split(b"\n", 1)
            out.append(scrub(line + b"\n"))
        return b"".join(out)


def server_tls() -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(CERT, KEY)
    return ctx


def client_tls() -> ssl.SSLContext:
    return ssl.create_default_context()


def plain_ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    """Drop an IPv6 zone and unwrap an IPv4-mapped address."""
    ip = ipaddress.ip_address(host.split("%", 1)[0])
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return ip.ipv4_mapped
    return ip


def proxy_line(client: asyncio.StreamWriter) -> bytes | None:
    """PROXY protocol v1 line: the client's address and the one it reached.

    None when the client's address is unknown.
    """
    try:
        src_host, src_port = client.get_extra_info("peername")[:2]
        dst_host, dst_port = client.get_extra_info("sockname")[:2]
        src, dst = plain_ip(src_host), plain_ip(dst_host)
    except (TypeError, ValueError):
        return None
    if src.version != dst.version:
        return None
    family = "TCP4" if src.version == 4 else "TCP6"
    return f"PROXY {family} {src} {dst} {src_port} {dst_port}\r\n".encode("ascii")


async def open_backend(
    backend: tuple[str, int], client: asyncio.StreamWriter
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    """Connect to Stalwart, send the PROXY line in clear, then start TLS.

    The line is built before the first await, because asyncio forgets a TLS
    client's address as soon as it hangs up. A client without an address is
    not passed on: Stalwart would log it as the gateway, which it never blocks.
    """
    line = proxy_line(client)
    if line is None:
        raise ConnectionError("client address unknown")
    reader, writer = await asyncio.open_connection(backend[0], backend[1])
    try:
        writer.write(line)
        await writer.drain()
        await writer.start_tls(client_tls(), server_hostname=NAME)
    except BaseException:
        writer.close()
        raise
    return reader, writer


async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter, scrubber: Scrubber | None) -> None:
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            if scrubber is not None:
                data = scrubber.feed(data)
                if not data:
                    continue
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        writer.close()


async def read_reply(reader: asyncio.StreamReader) -> bytes:
    lines = []
    while True:
        line = await reader.readline()
        if not line:
            break
        lines.append(line)
        if len(line) >= 4 and line[3:4] == b" ":
            break
    return scrub(b"".join(lines))


PRE_TLS_COMMANDS = {b"EHLO", b"HELO", b"NOOP", b"RSET", b"QUIT"}
MUST_STARTTLS = b"530 5.7.0 Must issue a STARTTLS command first\r\n"


def before_tls(reply: bytes) -> bytes:
    """Cleartext EHLO reply: offer STARTTLS, and hide AUTH until TLS is up."""
    lines = reply.splitlines()
    if not lines or not lines[0].startswith(b"250"):
        return reply
    texts = [lines[0][4:]]
    for line in lines[1:]:
        word = line[4:].split(b" ", 1)[0].upper()
        if word not in (b"AUTH", b"STARTTLS") and not word.startswith(b"AUTH="):
            texts.append(line[4:])
    texts.insert(1, b"STARTTLS")
    last = len(texts) - 1
    return b"".join(
        b"250" + (b" " if i == last else b"-") + text + b"\r\n" for i, text in enumerate(texts)
    )


async def implicit(port: int, backend: tuple[str, int]) -> None:
    ctx = server_tls()

    async def handle(client_r: asyncio.StreamReader, client_w: asyncio.StreamWriter) -> None:
        try:
            backend_r, backend_w = await open_backend(backend, client_w)
        except Exception:
            client_w.close()
            return
        await asyncio.gather(
            pipe(backend_r, client_w, Scrubber()),
            pipe(client_r, backend_w, None),
        )

    server = await asyncio.start_server(handle, None, port, ssl=ctx)
    async with server:
        await server.serve_forever()


class PausedStreamProtocol(asyncio.StreamReaderProtocol):
    """Hand a connection to its handler before any of its bytes are read."""

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        transport.pause_reading()
        super().connection_made(transport)


async def opens_with_tls(client: asyncio.StreamWriter) -> bool:
    """True when the client's first byte starts a TLS handshake record.

    Reading is paused, so this peeks at the socket and leaves the byte for
    the TLS handshake. A duplicate descriptor is watched, because asyncio
    refuses a reader on one that a transport owns.
    """
    loop = asyncio.get_running_loop()
    sock = socket.socket(fileno=os.dup(client.get_extra_info("socket").fileno()))
    try:
        ready = loop.create_future()
        loop.add_reader(sock.fileno(), lambda: ready.done() or ready.set_result(None))
        try:
            await asyncio.wait_for(ready, TLS_HELLO_WAIT)
        except asyncio.TimeoutError:
            return False
        finally:
            loop.remove_reader(sock.fileno())
        return sock.recv(1, socket.MSG_PEEK) == b"\x16"
    except OSError:
        return False
    finally:
        sock.close()


async def submission(port: int) -> None:
    """Port 587: TLS from the first byte, or cleartext and then STARTTLS.

    Either way the mail server is already on TLS.
    """
    ctx = server_tls()

    async def handle(client_r: asyncio.StreamReader, client_w: asyncio.StreamWriter) -> None:
        try:
            if await opens_with_tls(client_w):
                # TLS from the first byte: from here on, the same as 465.
                await client_w.start_tls(ctx)
                backend_r, backend_w = await open_backend(BACKEND_SMTP, client_w)
                await asyncio.gather(
                    pipe(backend_r, client_w, Scrubber()),
                    pipe(client_r, backend_w, None),
                )
                return
            client_w.transport.resume_reading()
            backend_r, backend_w = await open_backend(BACKEND_SMTP, client_w)
            client_w.write(await read_reply(backend_r))
            await client_w.drain()
            while True:
                line = await client_r.readline()
                if not line:
                    client_w.close()
                    backend_w.close()
                    return
                verb = line.strip().split(b" ", 1)[0].upper()
                if verb == b"STARTTLS":
                    client_w.write(b"220 Ready to start TLS\r\n")
                    await client_w.drain()
                    break
                if verb not in PRE_TLS_COMMANDS:
                    client_w.write(MUST_STARTTLS)
                    await client_w.drain()
                    continue
                backend_w.write(line)
                await backend_w.drain()
                reply = await read_reply(backend_r)
                if verb == b"EHLO":
                    reply = before_tls(reply)
                client_w.write(reply)
                await client_w.drain()
            await client_w.start_tls(ctx)
        except Exception:
            client_w.close()
            return
        await asyncio.gather(
            pipe(backend_r, client_w, Scrubber()),
            pipe(client_r, backend_w, None),
        )

    loop = asyncio.get_running_loop()
    server = await loop.create_server(
        lambda: PausedStreamProtocol(asyncio.StreamReader(), handle), None, port
    )
    async with server:
        await server.serve_forever()


async def main() -> None:
    await asyncio.gather(
        implicit(993, BACKEND_IMAP),
        implicit(465, BACKEND_SMTP),
        submission(587),
    )


if __name__ == "__main__":
    asyncio.run(main())
