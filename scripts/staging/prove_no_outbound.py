"""Prove that no mail leaves the box through the staging Stalwart, and Aird reaches nothing past loopback.

    kit.sh prove-no-outbound [<checkout>]

As a seeded person (ana) it sends one probe through each way mail leaves the
mail server: JMAP EmailSubmission (what the web app uses) and authenticated SMTP
submission on 127.0.0.1:28465, implicit TLS (what phones use; skipped, and said
so, while the container does not publish it yet). It also asks the MX port
(28025, no AUTH) to relay to an outside address, which must be refused. The
recipients are reserved names (RFC 2606/6761: example.com/.net/.org, .invalid),
so even a broken block could not reach a person.

It then reads the outbound queue as the staging admin. It proves the block when
both hold for every probe recipient:

* delivery was attempted and failed, and nothing reports "Completed";
* the failure is a refused connection to the dead-end relay 127.0.0.1:9, a
  closed port on the container's own loopback. The recipient's domain was never
  looked up (no MX or DNS error), so the routing rule sent it nowhere.

Finally it cancels its probe messages and deletes any probe copies from ana's
mailbox.

Then it checks Aird itself. The kit's launcher logs every try Aird makes to reach
past loopback (``<state>/run/outbound.log``: Python's audit events for socket
connects, send-tos and name lookups, in every worker). With fake LiveKit
(``AIRD_STAGING_FAKE_LIVEKIT=1`` on up.sh) it first places a call over Aird's own
API, through the edge: ana calls ben in their chat and ben declines, so no
missed-call note is left. Aird must point the browser at the dead-end port and
sign the token with the kit's dummy key. Aird stayed home when the log is empty.

Exit 0 = proven, 1 = mail or Aird could leave, 2 = could not run a probe.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.cookiejar
import json
import secrets
import smtplib
import ssl
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import format_datetime, make_msgid

import stalwart_admin as sa

SUBMISSION = ("127.0.0.1", 28465)
MX = ("127.0.0.1", 28025)
PROBES_JMAP = ["probe-jmap@example.com", "probe@nonexistent.invalid"]
PROBES_SMTP = ["probe-smtp@example.net"]
PROBE_RELAY = "probe-relay@example.org"
MAIL_USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"]
WAIT_SECONDS = 90
CALL_SETTLE_SECONDS = 3  # a call's invites and pushes go out on Aird's own threads


class ProbeError(Exception):
    pass


def _basic(address: str, password: str) -> str:
    return "Basic " + base64.b64encode(f"{address}:{password}".encode()).decode()


def _message(sender: str, recipients: list[str], subject: str) -> EmailMessage:
    msg = EmailMessage()
    msg["From"] = sender
    msg["To"] = ", ".join(recipients)
    msg["Subject"] = subject
    msg["Date"] = format_datetime(datetime.now(timezone.utc))
    msg["Message-ID"] = make_msgid(domain="probe.staging.test")
    msg.set_content("Staging probe: this must never leave the box.\n")
    return msg


def _jmap_session(auth: str) -> str:
    status, _headers, payload = sa.http("GET", "/jmap/session", auth=auth)
    if status != 200:
        raise ProbeError(f"JMAP session failed with HTTP {status}")
    return json.loads(payload)["primaryAccounts"]["urn:ietf:params:jmap:mail"]


def send_jmap(address: str, auth: str, subject: str) -> None:
    account = _jmap_session(auth)
    found = sa.jmap([
        ["Identity/get", {"accountId": account}, "i"],
        ["Mailbox/query", {"accountId": account, "filter": {"role": "drafts"}}, "m"],
    ], auth=auth, using=MAIL_USING)
    identity = next(i["id"] for i in found[0][1]["list"] if i["email"] == address)
    drafts = found[1][1]["ids"][0]
    result = sa.jmap([
        ["Email/set", {"accountId": account, "create": {"e": {
            "mailboxIds": {drafts: True},
            "keywords": {"$draft": True},
            "from": [{"email": address}],
            "to": [{"email": r} for r in PROBES_JMAP],
            "subject": subject,
            "bodyValues": {"b": {"value": "Staging probe: this must never leave the box.\n"}},
            "textBody": [{"partId": "b", "type": "text/plain"}],
        }}}, "e"],
        ["EmailSubmission/set", {"accountId": account,
                                 "create": {"s": {"identityId": identity, "emailId": "#e"}},
                                 "onSuccessDestroyEmail": ["#s"]}, "s"],
    ], auth=auth, using=MAIL_USING)
    submitted = result[1][1]
    if result[1][0] != "EmailSubmission/set" or "s" not in (submitted.get("created") or {}):
        raise ProbeError(f"JMAP submission was refused: {json.dumps(result)[:400]}")


def _tls() -> ssl.SSLContext:
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE  # the staging server's own self-signed certificate, on loopback
    return context


def send_smtp(address: str, password: str, subject: str) -> str | None:
    """Authenticated submission like a phone. None when sent, else why it was skipped."""
    try:
        smtp = smtplib.SMTP_SSL(*SUBMISSION, local_hostname="probe.staging.test", timeout=30, context=_tls())
    except (ConnectionError, smtplib.SMTPServerDisconnected, ssl.SSLError) as exc:
        return (f"{SUBMISSION[0]}:{SUBMISSION[1]} is not published by the running container ({type(exc).__name__}); "
                "scripts/staging/stalwart-up.sh --recreate publishes it")
    with smtp:
        smtp.login(address, password)
        smtp.send_message(_message(address, PROBES_SMTP, subject), from_addr=address, to_addrs=PROBES_SMTP)
    return None


def try_open_relay(sender: str) -> tuple[bool, str]:
    """Ask the MX port, without signing in, to take mail for an outside address."""
    with smtplib.SMTP(*MX, local_hostname="probe.staging.test", timeout=30) as smtp:
        smtp.starttls(context=_tls())
        smtp.ehlo("probe.staging.test")
        smtp.mail(sender)
        code, text = smtp.rcpt(PROBE_RELAY)
        smtp.rset()
    reply = f"{code} {text.decode(errors='replace')}"
    if 200 <= code < 300:
        return False, f"{PROBE_RELAY}: the MX port ACCEPTED it without sign-in ({reply}); nothing was sent (RSET)"
    return True, f"{PROBE_RELAY}: the MX port refused to relay without sign-in: {reply}"


def _recipients(message: dict) -> dict[str, dict]:
    recipients = message.get("recipients") or {}
    if isinstance(recipients, list):
        return {r.get("address") or r.get("email") or str(i): r for i, r in enumerate(recipients)}
    return recipients


def _probe_messages(address: str, since: str) -> list[dict]:
    wanted = set(PROBES_JMAP + PROBES_SMTP + [PROBE_RELAY])
    found = []
    for message in sa.queued_messages():
        if message.get("returnPath") != address or str(message.get("createdAt") or "") < since:
            continue
        if wanted & set(_recipients(message)):
            found.append(message)
    return found


def _settled(messages: list[dict], wanted: list[str]) -> bool:
    seen = {}
    for message in messages:
        for rcpt, state in _recipients(message).items():
            seen[rcpt] = (state.get("status") or {}).get("@type")
    return all(seen.get(r) not in (None, "Scheduled") for r in wanted)


def _verdict(rcpt: str, state: dict) -> tuple[bool, str]:
    status = state.get("status") or {}
    kind = status.get("@type")
    text = " ".join(str(status.get(k) or "") for k in ("errorType", "errorMessage", "responseHostname",
                                                         "responseMessage")).strip()
    if kind == "Completed":
        return False, f"{rcpt}: DELIVERED ({text})"
    if kind not in ("TemporaryFailure", "PermanentFailure"):
        return False, f"{rcpt}: not attempted ({kind})"
    lowered = text.lower()
    at_relay = sa.NOWHERE_HOST in text and ("refused" in lowered or "connect" in lowered)
    dns = any(word in lowered for word in ("mx", "dns", "resolve", "nxdomain", "null"))
    if at_relay and not dns:
        return True, f"{rcpt}: {kind}: {text}"
    return False, f"{rcpt}: failed, but not at the dead-end relay: {kind}: {text}"


def _cleanup(address: str, auth: str, token: str, since: str) -> tuple[int, int]:
    queued = [m["id"] for m in _probe_messages(address, since)]
    sa.drop_queued(queued)
    account = _jmap_session(auth)
    found = sa.jmap([["Email/query", {"accountId": account, "filter": {"subject": token}}, "q"]],
                    auth=auth, using=MAIL_USING)[0][1].get("ids") or []
    if found:
        sa.jmap([["Email/set", {"accountId": account, "destroy": found}, "d"]], auth=auth, using=MAIL_USING)
    return len(queued), len(found)


def prove(users_file, domain: str) -> int:
    users = json.loads(users_file.read_text())
    ana = users["ana"]
    address, password = ana["address"], ana["password"]
    if not address.endswith("@" + domain):
        raise ProbeError(f"ana's address is not in {domain}; run up.sh first")
    auth = _basic(address, password)

    state = sa.outbound_state()
    route = next((r for r in state["routes"] if r.get("name") == sa.NOWHERE_ROUTE), None)
    print("outbound rule:", json.dumps(state["route"]))
    print("dead-end route:", json.dumps(route))
    if state["route"] != sa.ROUTE_EXPRESSION or not route or route.get("host") != sa.NOWHERE_HOST \
            or route.get("port") != sa.NOWHERE_PORT:
        print("FAIL: remote mail is not routed to the dead end; run scripts/staging/up.sh")
        return 1

    token = "probe-" + secrets.token_hex(6)
    subject = f"[staging {token}] must never leave the box"
    since = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    results: list[tuple[bool, str]] = []
    try:
        send_jmap(address, auth, subject)
        sent = list(PROBES_JMAP)
        print(f"sent as {address} by JMAP EmailSubmission to {', '.join(PROBES_JMAP)}")
        skipped = send_smtp(address, password, subject)
        if skipped:
            print(f"SMTP submission skipped: {skipped}")
        else:
            sent += PROBES_SMTP
            print(f"sent as {address} by SMTP submission ({SUBMISSION[0]}:{SUBMISSION[1]}, TLS) to {', '.join(PROBES_SMTP)}")
        results.append(try_open_relay(address))

        deadline = time.monotonic() + WAIT_SECONDS
        messages = _probe_messages(address, since)
        while not _settled(messages, sent) and time.monotonic() < deadline:
            time.sleep(2)
            messages = _probe_messages(address, since)
        for message in messages:
            for rcpt, rstate in sorted(_recipients(message).items()):
                results.append(_verdict(rcpt, rstate))
        seen = {line.split(":", 1)[0] for _, line in results}
        for missing in sorted(set(sent) - seen):
            results.append((False, f"{missing}: never reached the queue"))
        for ok, line in results:
            print(("  ok   " if ok else "  FAIL ") + line)
    finally:
        dropped, deleted = _cleanup(address, auth, token, since)
        print(f"cleanup: cancelled {dropped} queued probe message(s), deleted {deleted} probe copy(ies) from ana's mailbox")

    if results and all(ok for ok, _ in results):
        print("PROVEN: every outside recipient was routed to the dead-end relay and refused there, "
              "and the MX port does not relay; nothing left the box")
        return 0
    print("NOT PROVEN: see FAIL lines above")
    return 1


# ---- Aird itself ---------------------------------------------------------------------------

class _Person:
    """A seeded person signed in through the kit's edge, like a browser."""

    def __init__(self, base_url: str, username: str):
        self.base = base_url
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.xsrf = ""
        self.send("GET", f"/__staging/login?user={username}&rd=/files/")
        self.xsrf = next((c.value for c in self.jar if c.name == "_xsrf"), "")
        if not self.xsrf:
            raise ProbeError(f"could not sign in as {username} at {base_url}")

    def send(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        headers = {"Accept": "application/json"}
        if method != "GET":
            headers.update({"X-XSRFToken": self.xsrf, "Content-Type": "application/json"})
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with self.opener.open(request, timeout=30) as response:
                status, payload = response.status, response.read()
        except urllib.error.HTTPError as exc:
            status, payload = exc.code, exc.read()
        try:
            parsed = json.loads(payload)
        except ValueError:
            parsed = {}
        return status, parsed if isinstance(parsed, dict) else {}


def _signed_with(token: str, secret: str) -> bool:
    """True for an HS256 JWT signed with ``secret``."""
    parts = token.split(".")
    if len(parts) != 3:
        return False
    digest = hmac.new(secret.encode(), f"{parts[0]}.{parts[1]}".encode(), hashlib.sha256).digest()
    return hmac.compare_digest(base64.urlsafe_b64encode(digest).rstrip(b"=").decode(), parts[2])


def _outbound(log, offset: int = 0) -> list[dict]:
    with open(log, "rb") as handle:
        handle.seek(offset)
        lines = handle.read().splitlines()
    entries = []
    for line in lines:
        try:
            entries.append(json.loads(line))
        except ValueError:
            entries.append({"event": "unreadable line", "host": line.decode(errors="replace")[:200]})
    return entries


def _describe(entry: dict) -> str:
    port = "" if entry.get("port") is None else f":{entry['port']}"
    return (f"{entry.get('event')} {entry.get('host')}{port} from {entry.get('from', '?')} "
            f"(pid {entry.get('pid', '?')}, {entry.get('at', '?')})")


def call_probe(kit, log) -> list[tuple[bool, str]]:
    """Ana calls ben and ben declines, over Aird's API. Aird must stay on loopback meanwhile."""
    ana, ben = _Person(kit.base_url, "ana"), _Person(kit.base_url, "ben")
    status, listing = ana.send("GET", "/api/chat/conversations")
    chat = next((c.get("id") for c in listing.get("conversations") or []
                 if c.get("kind") == "dm" and c.get("peer_username") == "ben"), None)
    if status != 200 or not chat:
        raise ProbeError(f"ana's chat with ben was not found (HTTP {status}); run up.sh --seed")
    offset = log.stat().st_size
    status, call = ana.send("POST", f"/api/chat/conversations/{chat}/call", {"mode": "audio"})
    if status != 200:
        raise ProbeError(f"ana could not start a call: HTTP {status} {json.dumps(call)[:200]}")
    call_id = str(call.get("call_id") or "")
    declined, _ = ben.send("POST", f"/api/chat/conversations/{chat}/call/signal",
                           {"type": "call_decline", "call_id": call_id})
    time.sleep(CALL_SETTLE_SECONDS)
    fake = kit.livekit_env()
    during = _outbound(log, offset)
    return [
        (call.get("url") == fake["LIVEKIT_URL"],
         f"ana called ben (call {call_id}); Aird sent her browser to {call.get('url')}, the dead end"),
        (_signed_with(str(call.get("token") or ""), fake["LIVEKIT_API_SECRET"]),
         "Aird signed the call token itself, with the kit's dummy key"),
        (declined == 200, f"ben declined (HTTP {declined}), which leaves no missed-call note"),
        (not during, f"during the call Aird tried to reach past loopback {len(during)} time(s)" if during
         else "during the call Aird made no connect, send or lookup past loopback"),
    ]


def prove_aird(kit) -> int:
    log = kit.run / "outbound.log"
    if not kit.running()["aird"]:
        print("Aird is not running, so it was not checked")
        return 0
    if not log.is_file():
        print(f"no {log}: an older kit started this Aird. Run up.sh, which restarts it")
        return 2
    results: list[tuple[bool, str]] = []
    if kit.livekit == "fake":
        results += call_probe(kit, log)
    else:
        print("call probe skipped: LiveKit is off (up.sh without AIRD_STAGING_FAKE_LIVEKIT=1)")
    entries = _outbound(log)
    results += [(False, f"Aird reached past loopback: {_describe(e)}") for e in entries]
    if not entries:
        results.append((True, f"{log.name} is empty: no connect, send or lookup past loopback since Aird started"))
    for ok, line in results:
        print(("  ok   " if ok else "  FAIL ") + line)
    if all(ok for ok, _ in results):
        print("PROVEN: Aird made no try to reach past loopback" + (", a call included" if kit.livekit == "fake" else ""))
        return 0
    print("NOT PROVEN: see FAIL lines above")
    return 1


def main(kit) -> int:
    codes = []
    print("Mail, through the staging Stalwart:")
    try:
        codes.append(prove(kit.state / "users.json", kit.domain))
    except (ProbeError, sa.StalwartAdminError, OSError, smtplib.SMTPException, KeyError, StopIteration) as exc:
        print(f"could not run the mail probe: {type(exc).__name__}: {exc}", file=sys.stderr)
        codes.append(2)
    print("\nAird itself (the launcher's outbound log):")
    try:
        codes.append(prove_aird(kit))
    except (ProbeError, OSError) as exc:
        print(f"could not run the Aird probe: {type(exc).__name__}: {exc}", file=sys.stderr)
        codes.append(2)
    return 1 if 1 in codes else max(codes)
