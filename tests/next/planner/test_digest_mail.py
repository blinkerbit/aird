"""The digest email end to end: :func:`aird.next.planner.digest.send_digests` through the real
``aird.mail.send.send_system`` (STARTTLS, login, one message with a text and an HTML part) to a
small SMTP server in this process on 127.0.0.1. Nothing leaves the machine: mail.env files are
never read, and the settings point only at the fake server.
"""

from __future__ import annotations

import base64
import datetime as dt
import email
import email.policy
import os
import re
import shutil
import socket
import socketserver
import ssl
import tempfile
import threading
from typing import Any
from unittest import mock

from aird.next.planner import digest, store
from tests.next.planner.support import NOW, PlannerHttpTest

USER = "digest-sender"
PASSWORD = "not-a-real-secret"
SENDER = "noreply@example.com"


def _self_signed(folder: str) -> tuple[str, str]:
    """A throwaway certificate for 127.0.0.1 (the client doesn't check it, as smtplib's STARTTLS doesn't by default)."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(days=1))
        .not_valid_after(now + dt.timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    cert_path, key_path = os.path.join(folder, "cert.pem"), os.path.join(folder, "key.pem")
    with open(cert_path, "wb") as out:
        out.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(key_path, "wb") as out:
        out.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    return cert_path, key_path


class _Session(socketserver.BaseRequestHandler):
    """One SMTP conversation: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL, RCPT, DATA, QUIT."""

    server: "FakeSmtp"

    def _say(self, sock: socket.socket, *lines: str) -> None:
        sock.sendall("".join(f"{line}\r\n" for line in lines).encode("ascii"))

    def handle(self) -> None:  # noqa: C901 - one small state machine
        sock: socket.socket = self.request
        sock.settimeout(10)
        reader = sock.makefile("rb")
        tls = authed = False
        sender, rcpts = "", []
        self._say(sock, "220 fake.example.com ESMTP")
        while True:
            raw = reader.readline()
            if not raw:
                return
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            verb = line.split(" ", 1)[0].upper()
            if verb in ("EHLO", "HELO"):
                offers = ["250-fake.example.com", "250-AUTH PLAIN LOGIN"] + ([] if tls else ["250-STARTTLS"])
                self._say(sock, *offers, "250 8BITMIME")
            elif verb == "STARTTLS" and not tls:
                self._say(sock, "220 Go ahead")
                sock = self.server.tls.wrap_socket(sock, server_side=True)
                reader = sock.makefile("rb")
                tls = True
                self.server.tls_used = True
            elif verb == "AUTH":
                parts = line.split(" ")
                if parts[1].upper() == "PLAIN":
                    blob = parts[2] if len(parts) > 2 else ""
                    if not blob:
                        self._say(sock, "334 ")
                        blob = reader.readline().decode().strip()
                    _zid, user, password = base64.b64decode(blob).decode().split("\0")
                else:
                    self._say(sock, "334 " + base64.b64encode(b"Username:").decode())
                    user = base64.b64decode(reader.readline().strip()).decode()
                    self._say(sock, "334 " + base64.b64encode(b"Password:").decode())
                    password = base64.b64decode(reader.readline().strip()).decode()
                authed = tls and (user, password) == (USER, PASSWORD)
                self._say(sock, "235 Authenticated" if authed else "535 No")
            elif verb == "MAIL":
                if not authed:
                    self._say(sock, "530 Authentication required")
                    continue
                sender, rcpts = re.search(r"<([^>]*)>", line).group(1), []
                self._say(sock, "250 OK")
            elif verb == "RCPT":
                rcpts.append(re.search(r"<([^>]*)>", line).group(1))
                self._say(sock, "250 OK")
            elif verb == "DATA":
                self._say(sock, "354 End with <CRLF>.<CRLF>")
                body: list[bytes] = []
                while True:
                    chunk = reader.readline()
                    if chunk in (b".\r\n", b""):
                        break
                    body.append(chunk[1:] if chunk.startswith(b"..") else chunk)
                self.server.received.append({"from": sender, "to": list(rcpts), "data": b"".join(body)})
                self._say(sock, "250 Queued")
            elif verb in ("RSET", "NOOP"):
                self._say(sock, "250 OK")
            elif verb == "QUIT":
                self._say(sock, "221 Bye")
                return
            else:
                self._say(sock, "502 Not here")


class FakeSmtp(socketserver.ThreadingTCPServer):
    """An SMTP server on 127.0.0.1 (a free port) that keeps what it is given in :attr:`received`."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, folder: str) -> None:
        super().__init__(("127.0.0.1", 0), _Session)
        cert, key = _self_signed(folder)
        self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.tls.load_cert_chain(cert, key)
        self.received: list[dict[str, Any]] = []
        self.tls_used = False

    @property
    def port(self) -> int:
        return int(self.server_address[1])


class DigestMailTest(PlannerHttpTest):
    def setUp(self):
        super().setUp()
        folder = tempfile.mkdtemp(prefix="aird-smtp-")
        self.addCleanup(shutil.rmtree, folder, True)
        self.smtp = FakeSmtp(folder)
        thread = threading.Thread(target=self.smtp.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        self.addCleanup(self.smtp.server_close)
        self.addCleanup(self.smtp.shutdown)
        env = {
            "AIRD_MAIL_SMTP_HOST": "127.0.0.1",
            "AIRD_MAIL_SMTP_PORT": str(self.smtp.port),
            "AIRD_MAIL_SMTP_USER": USER,
            "AIRD_MAIL_SMTP_PASSWORD": PASSWORD,
            "AIRD_MAIL_SMTP_FROM": SENDER,
            "AIRD_SITE_NAME": "Aird",
        }
        for patcher in (
            # Never read a mail.env (a development copy's or a server's): only the settings above.
            mock.patch("aird.mail.settings._MAIL_ENV_LOADED", True),
            mock.patch.dict(os.environ, env),
            mock.patch("aird.services.email_service.public_base_url", lambda: "https://aird.example.com"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        # ben and cleo have Aird mailboxes; only ben asked for the email.
        from aird.mail.schema import ensure_mail_schema

        conn = self.conn()
        ensure_mail_schema(conn)
        for name in ("ben", "cleo"):
            conn.execute(
                "INSERT INTO mailboxes (username, address, quota_bytes, created_at) VALUES (?, ?, 1, '2026-01-01T00:00:00+00:00')",
                (name, f"{name}@example.com"),
            )
        conn.commit()
        team, (book, pack) = self.task("Team <A&B>", "Book the hall", "Pack the van", participants=["ben", "cleo"])
        self.change(team, book, assignees=["ben", "cleo"], dueAt="2026-12-22T15:00:00+00:00")
        self.change(team, pack, assignees=["ben", "cleo"], dueAt="2026-12-21T09:00:00+00:00")
        store.put_settings(conn, "ben", {"digestTime": "11:00", "digestEmail": True, "zone": "Europe/Berlin"})
        store.put_settings(conn, "cleo", {"digestTime": "11:00", "digestEmail": False, "zone": "Europe/Berlin"})

    def test_one_digest_arrives_with_a_text_and_an_html_part(self):
        # 10:00 UTC is 11:00 in Berlin, the time both asked for.
        assert digest.send_digests(self.conn(), now=NOW) == 2
        # Both got the in-app entry; only ben an email.
        assert [item["kind"] for item in self.feed("cleo")].count("planner.digest") == 1
        assert self.smtp.tls_used
        (got,) = self.smtp.received
        assert got["from"] == SENDER and got["to"] == ["ben@example.com"]
        message = email.message_from_bytes(got["data"], policy=email.policy.default)
        assert message["To"] == "ben@example.com" and message["From"] == SENDER
        assert message["Subject"] == "Your day: 1 due, 1 overdue"
        assert message.get_content_type() == "multipart/alternative"
        assert [part.get_content_type() for part in message.iter_parts()] == ["text/plain", "text/html"]
        text = message.get_body(("plain",)).get_content()
        html = message.get_body(("html",)).get_content()
        assert "- Pack the van · Mon 21 Dec, 10:00 · Team <A&B>" in text and "- Book the hall · 16:00 · Team <A&B>" in text
        assert "Open the Planner: https://aird.example.com/planner" in text
        assert html.index("Overdue") < html.index("Due today")
        assert "Pack the van" in html and "Mon 21 Dec, 10:00" in html and "16:00" in html and "Europe/Berlin" in html
        assert "Team &lt;A&amp;B&gt;" in html and "Team <A&B>" not in html
        assert 'href="https://aird.example.com/planner"' in html
        # Once a day.
        assert digest.send_digests(self.conn(), now=NOW) == 0
        assert len(self.smtp.received) == 1

    def test_nothing_is_sent_when_mail_is_not_set_up(self):
        with mock.patch.dict(os.environ, {"AIRD_MAIL_SMTP_HOST": ""}):
            assert digest.send_digests(self.conn(), now=NOW) == 2
        assert self.smtp.received == []
