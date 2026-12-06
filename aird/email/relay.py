"""Local SMTP relay. Authentik sends here; Brevo is contacted only under the cap.

The default bind is 127.0.0.1. Set AIRD_RELAY_BIND to a comma-separated list when
Authentik runs in Docker and must reach the host. The Brevo key is read from
smtp.details and is not logged.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import smtplib
import ssl
from email import message_from_bytes
from pathlib import Path

from aird.database.db import get_data_dir
from aird.db.schema import init_db
from aird.email.budget import BudgetError, consume_delivery, release_delivery
from aird.email.resolve import looks_like_email
from aird.db.invites import normalize_email

logger = logging.getLogger(__name__)

DETAILS_NAME = "smtp.details"


def details_path() -> Path:
    override = os.environ.get("AIRD_SMTP_DETAILS", "").strip()
    if override:
        return Path(override)
    return Path(__file__).resolve().parents[2] / DETAILS_NAME


def load_upstream(path: Path | None = None) -> dict:
    target = path or details_path()
    lines = [
        line.strip()
        for line in target.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    pairs = {lines[i].lower(): lines[i + 1] for i in range(0, len(lines) - 1, 2)}
    return {
        "host": pairs.get("smtp server", ""),
        "port": int(pairs.get("port", "587")),
        "username": pairs.get("login", ""),
        "password": pairs.get("key", ""),
    }


def envelope_email(value: str) -> str:
    text = (value or "").strip()
    if "<" in text and text.endswith(">"):
        text = text[text.rfind("<") + 1 : -1].strip()
    return normalize_email(text)


def plan_delivery(conn, recipients: list[str]) -> tuple[int, str, str]:
    """Decide one message. Code 550 is permanent, 451 is a temporary database error."""
    if len(recipients) != 1:
        return 550, "", ""
    email = envelope_email(recipients[0])
    if not looks_like_email(email):
        return 550, "", ""
    try:
        kind = consume_delivery(conn, email)
    except BudgetError:
        logger.warning("Email cap check failed for a relay delivery")
        return 451, "", email
    if kind == "refused":
        logger.info("Relay refused a message to %s", email)
        return 550, "", email
    return 250, kind, email


def forward_message(upstream: dict, sender: str, recipient: str, payload: bytes) -> None:
    message = message_from_bytes(payload)
    mail_from = envelope_email(message.get("From", "")) or sender
    smtp = smtplib.SMTP(upstream["host"], int(upstream["port"]), timeout=30)
    try:
        smtp.ehlo()
        smtp.starttls(context=ssl.create_default_context())
        smtp.ehlo()
        smtp.login(upstream["username"], upstream["password"])
        smtp.sendmail(mail_from, [recipient], payload)
    finally:
        try:
            smtp.quit()
        except smtplib.SMTPException:
            smtp.close()


class _Session:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, conn, auth, upstream):
        self.reader = reader
        self.writer = writer
        self.conn = conn
        self.auth = auth
        self.upstream = upstream
        self.authed = False
        self.sender = ""
        self.recipients: list[str] = []
        self.auth_user = ""

    async def run(self) -> None:
        await self._send(220, "aird relay")
        while not self.reader.at_eof():
            line = await self.reader.readline()
            if not line:
                break
            text = line.decode("utf-8", "replace").strip()
            verb, _, rest = text.partition(" ")
            verb = verb.upper()
            if verb in {"EHLO", "HELO"}:
                self.writer.write(b"250-aird\r\n250 AUTH LOGIN\r\n")
                await self.writer.drain()
            elif verb == "AUTH":
                await self._auth(rest)
            elif verb == "MAIL":
                await self._mail(rest)
            elif verb == "RCPT":
                await self._rcpt(rest)
            elif verb == "DATA":
                await self._data()
            elif verb in {"RSET", "NOOP"}:
                self.sender = ""
                self.recipients = []
                await self._send(250, "ok")
            elif verb == "QUIT":
                await self._send(221, "bye")
                break
            else:
                await self._send(500, "command not recognized")
        self.writer.close()
        try:
            await self.writer.wait_closed()
        except Exception:
            return

    async def _auth(self, rest: str) -> None:
        parts = rest.split(" ")
        if not parts or parts[0].upper() != "LOGIN":
            await self._send(504, "AUTH LOGIN only")
            return
        user_b64 = parts[1] if len(parts) > 1 else ""
        if not user_b64:
            await self._send(334, "VXNlcm5hbWU6")
            user_b64 = (await self.reader.readline()).decode("utf-8", "replace").strip()
        await self._send(334, "UGFzc3dvcmQ6")
        pass_b64 = (await self.reader.readline()).decode("utf-8", "replace").strip()
        try:
            user = base64.b64decode(user_b64).decode("utf-8")
            password = base64.b64decode(pass_b64).decode("utf-8")
        except Exception:
            await self._send(535, "authentication failed")
            return
        expected_user, expected_pass = self.auth
        if user == expected_user and password == expected_pass and expected_pass:
            self.authed = True
            await self._send(235, "ok")
            return
        await self._send(535, "authentication failed")

    async def _mail(self, rest: str) -> None:
        if not self.authed:
            await self._send(530, "authentication required")
            return
        self.sender = rest.split(":", 1)[-1].strip()
        self.recipients = []
        await self._send(250, "ok")

    async def _rcpt(self, rest: str) -> None:
        if not self.authed:
            await self._send(530, "authentication required")
            return
        if self.recipients:
            await self._send(550, "one recipient only")
            return
        self.recipients.append(rest.split(":", 1)[-1].strip())
        await self._send(250, "ok")

    async def _data(self) -> None:
        if not self.authed or not self.sender or not self.recipients:
            await self._send(503, "need mail and recipient")
            return
        code, kind, email = plan_delivery(self.conn, self.recipients)
        if code != 250:
            self.recipients = []
            await self._send(code, "message refused" if code == 550 else "try again")
            return
        await self._send(354, "end with <CRLF>.<CRLF>")
        chunks = []
        while True:
            line = await self.reader.readline()
            if line in {b".\r\n", b".\n"}:
                break
            if line.startswith(b".."):
                line = line[1:]
            chunks.append(line)
            if sum(len(part) for part in chunks) > 1_000_000:
                release_delivery(self.conn, email, kind)
                await self._send(552, "message too large")
                return
        payload = b"".join(chunks)
        try:
            await asyncio.to_thread(
                forward_message, self.upstream, self.sender, email, payload
            )
        except Exception:
            logger.warning("Relay did not forward a message to %s", email)
            try:
                release_delivery(self.conn, email, kind)
            except BudgetError:
                logger.warning("Reserved slot was not released")
            await self._send(451, "upstream refused")
            self.recipients = []
            return
        logger.info("Relay forwarded a message to %s", email)
        self.recipients = []
        await self._send(250, "queued")

    async def _send(self, code: int, text: str) -> None:
        self.writer.write(f"{code} {text}\r\n".encode("utf-8"))
        await self.writer.drain()


def open_db():
    import sqlite3

    path = os.path.join(get_data_dir(), "aird.sqlite3")
    conn = sqlite3.connect(path, timeout=5)
    init_db(conn)
    return conn


def bind_hosts() -> list[str]:
    raw = os.environ.get("AIRD_RELAY_BIND", "127.0.0.1")
    hosts = [item.strip() for item in raw.split(",") if item.strip()]
    return hosts or ["127.0.0.1"]


async def serve(
    conn,
    auth: tuple[str, str],
    upstream: dict,
    port: int,
    hosts: list[str] | None = None,
) -> None:
    async def _client(reader, writer):
        await _Session(reader, writer, conn, auth, upstream).run()

    server = await asyncio.start_server(_client, hosts or bind_hosts(), port)
    async with server:
        await server.serve_forever()


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    from aird.core.authentik_directory import load_relay

    conn = open_db()
    relay = load_relay(conn)
    if not relay["password"]:
        raise SystemExit("Save Authentik settings in AirD so the relay password exists")
    upstream = load_upstream()
    if not upstream["host"] or not upstream["username"] or not upstream["password"]:
        raise SystemExit("smtp.details is missing the Brevo login")
    asyncio.run(
        serve(
            conn,
            (relay["username"], relay["password"]),
            upstream,
            int(relay["port"]),
        )
    )


if __name__ == "__main__":
    main()
