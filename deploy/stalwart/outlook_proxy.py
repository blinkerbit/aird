#!/usr/bin/env python3
"""Present IMAP and SMTP without OAuth.

Outlook stops with an unexpected error when a server offers XOAUTH2.
Stalwart always offers it on TLS. This proxy removes those mechanisms
and adds SMTP submission on port 587, which Outlook can use.
"""

from __future__ import annotations

import asyncio
import ssl

CERT = "/etc/letsencrypt/live/mail.example.net/fullchain.pem"
KEY = "/etc/letsencrypt/live/mail.example.net/privkey.pem"
BACKEND_IMAP = ("127.0.0.1", 1993)
BACKEND_SMTP = ("127.0.0.1", 1465)
NAME = "mail.example.net"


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


def offer_starttls(reply: bytes) -> bytes:
    if b"STARTTLS" in reply.upper():
        return reply
    lines = reply.splitlines(keepends=True)
    if not lines:
        return reply
    lines.insert(1 if len(lines) > 1 else 0, b"250-STARTTLS\r\n")
    return b"".join(lines)


async def implicit(port: int, backend: tuple[str, int]) -> None:
    ctx = server_tls()

    async def handle(client_r: asyncio.StreamReader, client_w: asyncio.StreamWriter) -> None:
        try:
            backend_r, backend_w = await asyncio.open_connection(
                backend[0], backend[1], ssl=client_tls(), server_hostname=NAME
            )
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


async def submission(port: int) -> None:
    """Port 587 starts in cleartext, then STARTTLS. The mail server is already on TLS."""
    ctx = server_tls()

    async def handle(client_r: asyncio.StreamReader, client_w: asyncio.StreamWriter) -> None:
        try:
            backend_r, backend_w = await asyncio.open_connection(
                BACKEND_SMTP[0], BACKEND_SMTP[1], ssl=client_tls(), server_hostname=NAME
            )
            client_w.write(await read_reply(backend_r))
            await client_w.drain()
            while True:
                line = await client_r.readline()
                if not line:
                    client_w.close()
                    backend_w.close()
                    return
                if line.strip().upper() == b"STARTTLS":
                    client_w.write(b"220 Ready to start TLS\r\n")
                    await client_w.drain()
                    break
                backend_w.write(line)
                await backend_w.drain()
                reply = await read_reply(backend_r)
                if line.strip().upper().startswith(b"EHLO"):
                    reply = offer_starttls(reply)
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

    server = await asyncio.start_server(handle, None, port)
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
