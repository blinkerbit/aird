"""The mail server parts against the staging Stalwart (opt-in).

Run with::

    AIRD_NEXT_STAGING_MAIL=1 scripts/pytest-next.sh tests/next/mail/test_staging.py -n 0

Uses the test principals of domain ``mailserver.test`` from
``~/.config/aird-next/staging/mailserver.json`` (made by the mail-server session:
ana, ben, with restricted "Aird" app passwords) and the staging Stalwart URL
from ``admin.env``. A staging Aird (``AIRD_STAGING=1``) only talks to
127.0.0.1:28000-28999, so nothing here can reach the live mail server. Every
sign-in uses a valid password (failed ones get the docker gateway banned).
Everything a test creates is removed again.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from tornado.simple_httpclient import SimpleAsyncHTTPClient

from aird.net import safe_fetch
from aird.next import live as next_live
from aird.next.mail import creds, gateway, links, live, push_actions, timers, upstream
from tests.next.mail.conftest import Server, check
from tests.next.mail.test_timers import FakeQueue

CONFIG = Path("~/.config/aird-next/staging/mailserver.json").expanduser()
ADMIN_ENV = Path("~/.config/aird-next/staging/admin.env").expanduser()
STAGING = os.environ.get("AIRD_NEXT_STAGING_MAIL") == "1"

pytestmark = pytest.mark.skipif(not STAGING, reason="set AIRD_NEXT_STAGING_MAIL=1 to use the staging Stalwart")

MAIL = "urn:ietf:params:jmap:mail"
SUBMISSION = "urn:ietf:params:jmap:submission"
CORE = "urn:ietf:params:jmap:core"


def _staging_url() -> str:
    for line in ADMIN_ENV.read_text().splitlines():
        if line.startswith("STALWART_URL="):
            return line.split("=", 1)[1].strip().rstrip("/")
    raise AssertionError("no STALWART_URL in admin.env")


async def until(predicate, timeout: float = 30.0, message: str = "condition") -> None:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for {message}")


@pytest.fixture
async def staged(conn, flags_on, monkeypatch):
    from aird.mail import store

    url = _staging_url()
    assert url.startswith("http://127.0.0.1:28"), "staging only"
    monkeypatch.setenv("AIRD_STAGING", "1")
    monkeypatch.setenv("AIRD_STALWART_URL", url)
    data = json.loads(CONFIG.read_text())
    for name in ("ana", "ben"):
        user = data["users"][name]
        conn.execute("INSERT OR IGNORE INTO users (username, password_hash, role, active, created_at) "
                     "VALUES (?, '', 'user', 1, '')", (name,))
        store.save_mailbox(conn, name, user["address"], user["id"], user["app_restricted"])
    conn.commit()
    client = SimpleAsyncHTTPClient(force_instance=True, max_clients=16, max_body_size=1 << 40)
    upstream.set_http_client(client)
    server = Server([*gateway.routes(), *links.routes(), *push_actions.routes()], conn)
    yield SimpleNamespace(conn=conn, server=server, url=url, users=data["users"])
    server.close()
    upstream.set_http_client(None)
    client.close()


async def jmap(staged, username: str, calls: list, using=(MAIL,)) -> list:
    cred = await creds.get(staged.conn, username, create=False)
    return await upstream.call(cred, list(using), calls)


async def role_mailbox(staged, username: str, account: str, role: str) -> str:
    answer = await jmap(staged, username, [["Mailbox/query", {"accountId": account, "filter": {"role": role}}, "m"]])
    return upstream.result(answer, "m")["ids"][0]


async def destroy_by_subject(staged, username: str, account: str, subject: str) -> int:
    """Remove *username*'s messages with this subject (read back, not searched: indexing lags)."""
    answer = await jmap(staged, username, [
        ["Email/query", {"accountId": account, "sort": [{"property": "receivedAt", "isAscending": False}],
                         "limit": 200}, "q"],
        ["Email/get", {"accountId": account, "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                       "properties": ["subject"]}, "g"],
    ])
    ids = [e["id"] for e in upstream.result(answer, "g")["list"] if e.get("subject") == subject]
    if ids:
        await jmap(staged, username, [["Email/set", {"accountId": account, "destroy": ids}, "d"]])
    return len(ids)


async def send_as(staged, username: str, to: str, subject: str) -> None:
    """Send a message the way a person does (JMAP submission), leaving no copy with the sender."""
    user = staged.users[username]
    account = user["id"]
    answer = await jmap(staged, username, [["Identity/get", {"accountId": account}, "i"]], using=(MAIL, SUBMISSION))
    identity = next(i["id"] for i in upstream.result(answer, "i")["list"] if i["email"] == user["address"])
    drafts = await role_mailbox(staged, username, account, "drafts")
    answer = await jmap(staged, username, [
        ["Email/set", {"accountId": account, "create": {"m": {
            "mailboxIds": {drafts: True}, "keywords": {"$draft": True, "$seen": True},
            "from": [{"email": user["address"]}], "to": [{"email": to}], "subject": subject,
            "bodyValues": {"b": {"value": "hello from the checks"}},
            "textBody": [{"partId": "b", "type": "text/plain"}]}}}, "c"],
        ["EmailSubmission/set", {"accountId": account, "create": {"s": {"emailId": "#m", "identityId": identity}},
                                 "onSuccessDestroyEmail": ["#s"]}, "s"],
    ], using=(MAIL, SUBMISSION))
    assert upstream.result(answer, "s").get("created"), upstream.result(answer, "s")


def _message(to: str, subject: str) -> bytes:
    return (f"From: Staging Probe <probe@example.net>\r\nTo: {to}\r\nSubject: {subject}\r\n"
            f"Message-ID: <{uuid.uuid4().hex}@example.net>\r\nDate: "
            f"{datetime.now(timezone.utc).strftime('%a, %d %b %Y %H:%M:%S +0000')}\r\n\r\nhello from the checks\r\n"
            ).encode()


async def test_gateway(staged):
    s = staged.server
    response, session = await s.call("/api/mail/jmap", user="ana")
    assert response.code == 200, response.body
    limits = check("GatewayLimits", session["capabilities"]["urn:aird:gateway"])
    assert limits["maxSizeUpload"] <= 50_000_000 and limits["maxCallsInRequest"] <= 16
    assert "eventSourceUrl" not in session and "g" in session["accounts"]
    assert "urn:ietf:params:jmap:websocket" not in session["capabilities"]

    response, data = await s.call("/api/mail/jmap", "POST", {"using": [CORE], "methodCalls": [
        ["x:AppPassword/get", {"accountId": "g"}, "a"]]}, user="ana")
    assert response.code == 403 and data["type"] == "urn:aird:gateway:forbiddenMethod"

    raw = _message("ana@mailserver.test", "gateway staging check")
    response, up = await s.call("/api/mail/upload/g/", "POST", raw, user="ana",
                                headers={"Content-Type": "message/rfc822"})
    assert response.code in (200, 201), response.body
    inbox = await role_mailbox(staged, "ana", "g", "inbox")
    response, data = await s.call("/api/mail/jmap", "POST", {"using": [CORE, MAIL], "methodCalls": [
        ["Email/import", {"accountId": "g", "emails": {"e": {"blobId": up["blobId"], "mailboxIds": {inbox: True},
                                                              "keywords": {"$seen": True}}}}, "i"],
    ]}, user="ana")
    assert response.code == 200, response.body
    created = data["methodResponses"][0][1]["created"]["e"]
    try:
        response, data = await s.call("/api/mail/jmap", "POST", {"using": [CORE, MAIL], "methodCalls": [
            ["Email/get", {"accountId": "g", "ids": [created["id"]], "properties": ["subject", "blobId"]}, "g"]]},
            user="ana")
        email = data["methodResponses"][0][1]["list"][0]
        assert email["subject"] == "gateway staging check"
        response, _ = await s.call(f"/api/mail/download/g/{email['blobId']}/message.eml?accept=text%2Fhtml",
                                   user="ana")
        assert response.code == 200 and response.body.replace(b"\r\n", b"\n") == raw.replace(b"\r\n", b"\n")
        assert response.headers["Content-Type"] == "application/octet-stream"
        assert response.headers["Content-Disposition"].startswith("attachment")
        # ben cannot import ana's upload, and Stalwart never sees the attempt.
        response, data = await s.call("/api/mail/jmap", "POST", {"using": [CORE, MAIL], "methodCalls": [
            ["Email/import", {"accountId": "h", "emails": {"e": {"blobId": up["blobId"],
                                                                  "mailboxIds": {"x": True}}}}, "i"]]}, user="ben")
        assert response.code == 403 and data["type"] == "urn:aird:gateway:forbiddenArgument"
    finally:
        await s.call("/api/mail/jmap", "POST", {"using": [CORE, MAIL], "methodCalls": [
            ["Email/set", {"accountId": "g", "destroy": [created["id"]]}, "d"]]}, user="ana")


async def test_live_bridge(staged, monkeypatch, pushes):
    sent: list[dict] = []
    next_live.set_transport(lambda username, payload: sent.append(payload))
    monkeypatch.setattr(live, "START_SPREAD_S", 0.0)
    bridge = live.Bridge(wanted=lambda: ["ana"], prefs=lambda u: {}, rand=lambda: 0.0)
    subject = f"bridge staging check {uuid.uuid4().hex[:6]}"
    try:
        await bridge.reconcile()
        await until(lambda: bridge.streams["ana"].state == "open", message="stream open")
        # Mail from outside lands in Junk on staging (spam filter), which never notifies;
        # ben's mail is local and authenticated, so it reaches ana's Inbox.
        await send_as(staged, "ben", "ana@mailserver.test", subject)
        await until(lambda: pushes, message="push for the new mail")
        payload = pushes[0]["payload"]  # checked as a PushPayloadV2 by the fixture
        assert payload["kind"] == "mail.new" and subject in payload["body"]
        assert [a["id"] for a in payload["actions"]] == ["archive", "read"]
        states = [p for p in sent if p["type"] == "live_state"]
        assert states and check("LiveState", states[0])["topic"] == "mail:g"
        note = check("Notify", next(p for p in sent if p["type"] == "notify"))
        assert note["notifyId"] == payload["notifyId"]
        # The Mark read button, as the service worker presses it (no XSRF token).
        response, _ = await staged.server.call("/api/mail/act", "POST", {"token": payload["actions"][1]["token"]},
                                               xsrf=False)
        assert response.code == 204
        email_id = note["entity"]["id"]
        answer = await jmap(staged, "ana", [["Email/get", {"accountId": "g", "ids": [email_id],
                                                           "properties": ["keywords"]}, "k"]])
        assert upstream.result(answer, "k")["list"][0]["keywords"].get("$seen") is True
    finally:
        bridge.stop_all()
        next_live.set_transport(None)
        await asyncio.sleep(1)
        await destroy_by_subject(staged, "ana", "g", subject)
        await destroy_by_subject(staged, "ben", "h", subject)


async def test_timers(staged, monkeypatch, pushes):
    notes: list[dict] = []
    monkeypatch.setattr(timers, "_learned_hold_s", None)
    next_live.set_transport(lambda username, payload: notes.append(payload))
    queue = FakeQueue()
    inbox = await role_mailbox(staged, "ana", "g", "inbox")
    drafts = await role_mailbox(staged, "ana", "g", "drafts")
    answer = await jmap(staged, "ana", [["Mailbox/set", {"accountId": "g", "create": {
        "z": {"name": f"aird-snooze-{uuid.uuid4().hex[:6]}"}}}, "m"]])
    snooze_box = upstream.result(answer, "m")["created"]["z"]["id"]
    made: list[str] = []
    submissions: list[str] = []
    try:
        # mail.snooze
        response, up = await staged.server.call("/api/mail/upload/g/", "POST",
                                                _message("ana@mailserver.test", "snooze staging check"),
                                                user="ana", headers={"Content-Type": "message/rfc822"})
        answer = await jmap(staged, "ana", [["Email/import", {"accountId": "g", "emails": {"e": {
            "blobId": up["blobId"], "mailboxIds": {snooze_box: True}, "keywords": {"$seen": True}}}}, "i"]])
        snoozed = upstream.result(answer, "i")["created"]["e"]["id"]
        made.append(snoozed)
        row = await queue.run(queue.add("mail.snooze", {"accountId": "g", "emailIds": [snoozed],
                                                        "snoozedMailboxId": snooze_box}))
        assert row["state"] == "done", row.get("lastError")
        answer = await jmap(staged, "ana", [["Email/get", {"accountId": "g", "ids": [snoozed],
                                                           "properties": ["mailboxIds", "keywords"]}, "g"]])
        email = upstream.result(answer, "g")["list"][0]
        assert email["mailboxIds"] == {inbox: True} and "$seen" not in email["keywords"]
        assert any(n["kind"] == "mail.snooze" for n in notes if n["type"] == "notify")

        # mail.send_later: held by Stalwart (FUTURERELEASE) when within maxDelayedSend
        answer = await jmap(staged, "ana", [["Identity/get", {"accountId": "g"}, "i"]], using=(MAIL, SUBMISSION))
        identities = upstream.result(answer, "i")["list"]
        if not identities:
            answer = await jmap(staged, "ana", [["Identity/set", {"accountId": "g", "create": {"x": {
                "name": "Ana", "email": "ana@mailserver.test"}}}, "i"]], using=(MAIL, SUBMISSION))
            identity = upstream.result(answer, "i")["created"]["x"]["id"]
        else:
            identity = identities[0]["id"]
        answer = await jmap(staged, "ana", [["Email/set", {"accountId": "g", "create": {"d": {
            "mailboxIds": {drafts: True}, "keywords": {"$draft": True, "$seen": True},
            "from": [{"email": "ana@mailserver.test"}], "to": [{"email": "ben@mailserver.test"}],
            "subject": "send-later staging check", "bodyValues": {"b": {"value": "later"}},
            "textBody": [{"partId": "b", "type": "text/plain"}]}}}, "c"]])
        draft = upstream.result(answer, "c")["created"]["d"]["id"]
        made.append(draft)
        # Stalwart's session says 30 days but its SMTP queue holds 7: trusting the session,
        # the real refusal is read and turned into a deferral.
        monkeypatch.setattr(timers, "MAX_HOLD_S", 30 * 86400)
        send_at = datetime.now(timezone.utc) + timedelta(days=10)
        payload = {"accountId": "g", "emailId": draft, "identityId": identity,
                   "sendAt": send_at.strftime("%Y-%m-%dT%H:%M:%SZ")}
        row = await queue.run(queue.add("mail.send_later", payload))
        assert row["state"] == "pending" and row["attempts"] == 0, row.get("lastError")
        assert abs(timers._learned_hold_s - 7 * 86400) <= 120, timers._learned_hold_s
        # Within the learned hold: submitted with HOLDUNTIL.
        send_at = datetime.now(timezone.utc) + timedelta(days=3)
        payload["sendAt"] = send_at.strftime("%Y-%m-%dT%H:%M:%SZ")
        row = await queue.run(queue.add("mail.send_later", payload))
        assert row["state"] == "done", row.get("lastError")
        row["state"] = "pending"
        assert (await queue.run(row))["state"] == "done"
        answer = await jmap(staged, "ana", [
            ["EmailSubmission/query", {"accountId": "g", "filter": {"emailIds": [draft]}}, "q"],
            ["EmailSubmission/get", {"accountId": "g", "#ids": {"resultOf": "q", "name": "EmailSubmission/query",
                                                                "path": "/ids"}}, "s"],
        ], using=(MAIL, SUBMISSION))
        found = upstream.result(answer, "s")["list"]
        submissions = [f["id"] for f in found]
        assert len(found) == 1 and found[0]["undoStatus"] == "pending", found
        # Too far ahead for Stalwart to hold: deferred without asking it.
        far = {**payload, "sendAt": (datetime.now(timezone.utc) + timedelta(days=45)).strftime("%Y-%m-%dT%H:%M:%SZ")}
        row = await queue.run(queue.add("mail.send_later", far))
        assert row["state"] == "pending" and row["attempts"] == 0
        assert len(submissions) == 1

        # mail.follow_up on the scheduled message: nobody has answered
        row = await queue.run(queue.add("mail.follow_up", {"accountId": "g", "emailId": draft}))
        assert row["state"] == "done"
        assert any(n["kind"] == "mail.follow_up" for n in notes if n["type"] == "notify")
    finally:
        next_live.set_transport(None)
        if submissions:
            answer = await jmap(staged, "ana", [["EmailSubmission/set", {"accountId": "g", "update": {
                s: {"undoStatus": "canceled"} for s in submissions}}, "u"]], using=(MAIL, SUBMISSION))
            assert not upstream.result(answer, "u").get("notUpdated"), "a held message could not be canceled"
        await jmap(staged, "ana", [["Email/set", {"accountId": "g", "destroy": made}, "d"],
                                   ["Mailbox/set", {"accountId": "g", "destroy": [snooze_box]}, "m"]])


async def test_fetcher_and_image_proxy_on_the_real_network(staged):
    fetcher = safe_fetch.SafeFetcher()
    with pytest.raises(safe_fetch.BadUrl):
        await fetcher.fetch(staged.url + "/jmap/session")  # never the mail server: not a web port
    with pytest.raises(safe_fetch.BlockedAddress):
        await fetcher.fetch("http://127.0.0.1/jmap/session")  # nor anything on loopback
    image = "https://www.google.com/favicon.ico"
    try:
        result = await fetcher.fetch(image, max_bytes=1_000_000)
    except safe_fetch.FetchError as exc:
        pytest.skip(f"no outside network here: {exc.code}")
    assert links.sniff_image(result.body)
    links.set_fetcher(None)
    response, data = await staged.server.call("/api/mail/img/sign", "POST", {"urls": [image]}, user="ana")
    path = data["urls"][image]
    response, _ = await staged.server.call(path, user="ana")
    assert response.code == 200 and response.headers["Content-Type"].startswith("image/")
