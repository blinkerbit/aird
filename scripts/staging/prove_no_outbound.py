"""Prove the staging Stalwart cannot deliver mail off the box.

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
mailbox. Exit 0 = proven, 1 = mail could leave, 2 = could not run the probe.
"""

from __future__ import annotations

import base64
import json
import secrets
import smtplib
import ssl
import sys
import time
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


def main(kit) -> int:
    try:
        return prove(kit.state / "users.json", kit.domain)
    except (ProbeError, sa.StalwartAdminError, OSError, smtplib.SMTPException, KeyError, StopIteration) as exc:
        print(f"could not run the probe: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2
