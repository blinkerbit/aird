"""Seed one staging Aird with fake data. Idempotent: run it as often as you like.

kit.py runs this from the checkout with the staging Aird's environment (its
HOME, data folder, mail.env and Stalwart token), after Aird is up:

* Authentik sign-in as on production: Authentik only, with the shared secret
  the staging edge sends;
* people ana, ben, cleo and the admin adam, created with Aird's own
  UserService, which also creates their mailboxes (only Aird creates
  mailboxes), plus the shared mailbox team@ made with aird.mail.shared;
* mail between them (threads with PDF and Word attachments, an invitation and
  its RSVP, newsletters with List-Id and List-Unsubscribe), imported over JMAP
  with the credential Aird keeps for each mailbox, and one message from an
  unverified outside sender injected over SMTP on 127.0.0.1:28025;
* repeating events and contacts over JMAP, and lists, chats and files through
  Aird's own modules;
* three Planner polls among ana, ben and cleo (single choice, ranked with a
  quorum, and find-a-time with slots), written with Aird's poll tables. They
  show their kinds once the ``planner`` flag is on
  (``AIRD_STAGING_FLAGS="planner=1"``).

Everything is fake. Dates are relative to the first run, so a fresh seed looks recent.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import smtplib
import sys
import uuid
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import format_datetime, make_msgid  # noqa: F401  (make_msgid kept for ad-hoc use)
from pathlib import Path

import requests

import fake_files

STALWART = "http://127.0.0.1:28080"
SMTP_PORT = 28025
NS = uuid.UUID("6f1c3f1e-2b7a-4c55-9d1e-5a7a1d0e7a11")
MAIL_CAP = "urn:ietf:params:jmap:mail"
CAL_CAP = "urn:ietf:params:jmap:calendars"
CONTACTS_CAP = "urn:ietf:params:jmap:contacts"
CORE_CAP = "urn:ietf:params:jmap:core"

log = logging.getLogger("seed")


def say(message: str) -> None:
    print(f"seed: {message}", flush=True)


# ---- Aird, in this process -----------------------------------------------------------------

def refuse_unless_staging(state: Path) -> None:
    """Before any Aird code runs, insist on what seed.sh sets up.

    Aird's mail settings read the first of these that is a file: AIRD_MAIL_ENV,
    the root's mail.env, then the server's /opt/aird-home/mail.env, production's,
    with the live Stalwart admin token (checkouts before aird-next 9c104a4). So
    AIRD_MAIL_ENV must be this kit's mail.env, and aird must come from the
    checkout: Aird's virtualenv would otherwise import production's own copy.
    """
    if os.environ.get("AIRD_STAGING") != "1":
        sys.exit("seed: refusing to run without AIRD_STAGING=1; use seed.sh")
    expected = (state / "mail.env").resolve()
    given = os.environ.get("AIRD_MAIL_ENV", "").strip()
    if not given or Path(given).resolve() != expected or not expected.is_file():
        sys.exit(f"seed: refusing to run: AIRD_MAIL_ENV must name {expected}, the kit's own; use seed.sh")
    checkout = os.path.realpath(os.environ.get("AIRD_STAGING_CHECKOUT") or "/nonexistent")
    import aird  # the package itself reads no settings

    loaded = os.path.realpath(os.path.dirname(os.path.dirname(aird.__file__)))
    if loaded != checkout:
        sys.exit(f"seed: refusing to run: imported aird from {loaded}, not the checkout {checkout}; use seed.sh")


def open_aird(state: Path):
    """Point Aird's modules at the staging root and database, as aird.main does."""
    from aird import config, constants
    from aird.mail.settings import load_mail_env

    root = state / "root"
    constants.ROOT_DIR = str(root)
    constants.MULTI_USER = True
    config.ROOT_DIR = str(root)
    config.MULTI_USER = True
    load_mail_env()
    from aird.database.db import get_data_dir
    from aird.db import init_db
    from aird.main import _open_db_connection

    path = os.path.join(get_data_dir(), "aird.sqlite3")
    if not os.path.isfile(path):
        sys.exit(f"seed: no Aird database at {path}; start Aird first (up.sh)")
    constants.DB_PATH = path
    conn = _open_db_connection(path)
    conn.execute("PRAGMA busy_timeout = 10000")
    init_db(conn)
    constants.DB_CONN = conn
    return conn


def seed_sso(conn, secret: str) -> None:
    from aird.core.authentik_sso import load_authentik_sso, save_authentik_sso

    save_authentik_sso(
        conn,
        {
            "enabled": True,
            "username_header": "X-authentik-username",
            "name_header": "X-authentik-name",
            "secret": secret,
            "local_login": False,
        },
    )
    cfg = load_authentik_sso(conn)
    assert cfg["enabled"] and not cfg["local_login"] and cfg["secret"] == secret
    say("Authentik-only sign-in, with the edge's shared secret")


def seed_relay(conn, dead_end: int) -> None:
    """Point Aird's invite relay at a closed staging port.

    Invites go to a relay on 127.0.0.1 (production's listens on 2525, the
    default), which forwards to Brevo. A staging Aird must never reach it, even
    after a test saves relay settings, so the port is a staging one nothing
    listens on.
    """
    from aird.core.authentik_directory import RELAY_KEY, load_relay
    from aird.db.config import save_json_server_config

    relay = load_relay(conn)
    if not 28000 <= int(relay["port"]) <= 28999:
        save_json_server_config(conn, RELAY_KEY, {**relay, "port": dead_end})
    say(f"invite relay: 127.0.0.1:{load_relay(conn)['port']} (nothing listens there)")


# Sections production has on. Override per run with AIRD_STAGING_FLAGS="name=1,other=0";
# flags apply to a running Aird within seconds.
PRODUCTION_LIKE_FLAGS = {
    "direct_messages": True,
    "lists": True,
    "polls": True,
    "meet": True,
    "reminders": True,
    "voice_video": True,
    # What the new web app needs, on in production since 2026-12-10
    # (who sees a section is then up to its plugin scope).
    "mail_client": True,
    "calendar": True,
    "contacts": True,
    "booking": True,
    "mail_gateway": True,
    "mail_live": True,
    "next_timers": True,
    "image_proxy": True,
    "calendar_freebusy": True,
    "calendar_feeds": True,
}


def seed_flags(conn) -> dict[str, bool]:
    from aird.db.config import load_feature_flags, save_feature_flags

    wanted = dict(PRODUCTION_LIKE_FLAGS)
    for item in os.environ.get("AIRD_STAGING_FLAGS", "").split(","):
        if "=" in item:
            name, value = item.split("=", 1)
            wanted[name.strip()] = value.strip().lower() in {"1", "true", "on", "yes"}
    save_feature_flags(conn, wanted)
    flags = load_feature_flags(conn)
    on = sorted(name for name, value in flags.items() if value)
    say(f"feature flags on: {', '.join(on)}")
    return flags


def seed_people(conn, people: dict[str, dict]) -> None:
    from aird.db.quota import set_user_quota
    from aird.db.users import get_user_by_username, set_authentik_username, update_user
    from aird.email.invite_letters import ESTATE_QUOTA_BYTES
    from aird.mail import provision, store
    from aird.mail.stalwart import client_from_env
    from aird.services.user_service import UserService

    service = UserService()
    for username, person in people.items():
        user = get_user_by_username(conn, username)
        if user is None:
            user = service.create_user(conn, username, person["password"], role=person["role"])
            say(f"created {username} ({person['role']}) with Aird's UserService")
        update_user(conn, int(user["id"]), active=True, role=person["role"], must_change_password=False,
                    display_name=person["name"])
        set_authentik_username(conn, int(user["id"]), username)
        set_user_quota(conn, username, ESTATE_QUOTA_BYTES)
        row = store.mailbox_row(conn, username)
        if not row or not row.get("stalwart_id"):
            provision.provision_user(conn, username, person["password"])
            row = store.mailbox_row(conn, username)
        if not row or not row.get("stalwart_id"):
            sys.exit(f"seed: Aird did not create a mailbox for {username}; see Aird's log")
        if not row.get("service_secret"):
            # Aird's own lazy path (aird.mail.avatar_contact): an "Aird" app password.
            secret = client_from_env().create_app_password(str(row["stalwart_id"]), "Aird")
            store.save_mailbox(conn, username, row["address"], row["stalwart_id"], secret)
        if row["address"] != person["address"]:
            sys.exit(f"seed: {username} has mailbox {row['address']}, expected {person['address']}")
    say(f"people and their mailboxes: {', '.join(people)}")


def seed_shared(conn, domain: str) -> str:
    from aird.mail import shared

    address = f"team@{domain}"
    members = ["ana", "ben", "cleo"]
    if shared.get_shared(conn, address) is None:
        result = shared.create_shared(conn, address, "Team", actor="adam", members=members)
        if result.get("failed"):
            sys.exit(f"seed: shared mailbox members failed: {result['failed']}")
        say(f"shared mailbox {address} for {', '.join(members)}")
    else:
        for name in members:
            shared.add_member(conn, address, name, actor="adam")
    return address


def mailbox_secret(conn, username: str) -> tuple[str, str]:
    from aird.mail import store

    row = store.mailbox_row(conn, username) or {}
    return str(row.get("address") or ""), str(row.get("service_secret") or "")


# ---- JMAP, as each person, with the credential Aird keeps ----------------------------------

class Jmap:
    def __init__(self, login: str, secret: str):
        self.http = requests.Session()
        self.http.auth = (login, secret)
        info = self.http.get(f"{STALWART}/jmap/session", timeout=30)
        info.raise_for_status()
        self.session = info.json()
        self.primary = self.session.get("primaryAccounts") or {}
        self.accounts = self.session.get("accounts") or {}

    def account(self, cap: str = MAIL_CAP) -> str:
        return str(self.primary.get(cap) or "")

    def shared_account(self, name: str) -> str | None:
        for account_id, data in self.accounts.items():
            if str(data.get("name", "")).lower() == name.lower() and account_id != self.account():
                return account_id
        return None

    def call(self, calls: list, using: list[str]) -> list:
        response = self.http.post(
            f"{STALWART}/jmap/", json={"using": [CORE_CAP, *using], "methodCalls": calls}, timeout=60
        )
        response.raise_for_status()
        out = response.json().get("methodResponses") or []
        for name, result, cid in out:
            if name == "error":
                raise RuntimeError(f"JMAP {cid}: {result.get('type')} {result.get('description', '')}")
        return out

    def one(self, method: str, args: dict, using: list[str]) -> dict:
        return self.call([[method, args, "0"]], using)[0][1]

    def upload(self, account_id: str, data: bytes, ctype: str) -> str:
        response = self.http.post(
            f"{STALWART}/jmap/upload/{account_id}/", data=data, headers={"Content-Type": ctype}, timeout=60
        )
        response.raise_for_status()
        return str(response.json()["blobId"])


def roles(jm: Jmap, account_id: str) -> dict[str, str]:
    got = jm.one("Mailbox/get", {"accountId": account_id, "properties": ["id", "name", "role"]}, [MAIL_CAP])
    found = {}
    for box in got.get("list") or []:
        if box.get("role"):
            found[box["role"]] = box["id"]
        found.setdefault("name:" + str(box.get("name", "")).lower(), box["id"])
    return found


def message_ids(jm: Jmap, account_id: str) -> set[str]:
    """Message-IDs already in the account. (Stalwart 1.2.2 cannot filter on Message-ID.)"""
    seen: set[str] = set()
    position = 0
    while True:
        result = jm.call(
            [
                ["Email/query", {"accountId": account_id, "position": position, "limit": 200}, "q"],
                ["Email/get", {"accountId": account_id, "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                               "properties": ["messageId"]}, "g"],
            ],
            [MAIL_CAP],
        )
        ids = result[0][1].get("ids") or []
        for item in result[1][1].get("list") or []:
            seen.update(item.get("messageId") or [])
        if len(ids) < 200:
            return seen
        position += len(ids)


def import_raw(jm: Jmap, account_id: str, raw: bytes, mailbox_id: str, keywords: dict, when: datetime) -> None:
    blob = jm.upload(account_id, raw, "message/rfc822")
    result = jm.one(
        "Email/import",
        {
            "accountId": account_id,
            "emails": {
                "m": {
                    "blobId": blob,
                    "mailboxIds": {mailbox_id: True},
                    "keywords": keywords,
                    "receivedAt": when.strftime("%Y-%m-%dT%H:%M:%SZ"),
                }
            },
        },
        [MAIL_CAP],
    )
    if result.get("notCreated"):
        raise RuntimeError(f"Email/import failed: {json.dumps(result['notCreated'])[:300]}")


# ---- the fake mail ------------------------------------------------------------------------

class Mail:
    """One message, delivered by import into each local mailbox it reaches."""

    def __init__(self, key: str, sender: str, to: list[str], subject: str, text: str, when: datetime, *,
                 cc: list[str] | None = None, html: str = "", reply: "Mail | None" = None,
                 attachments: list[tuple[str, str, bytes]] | None = None, headers: dict[str, str] | None = None,
                 calendar: tuple[str, str] | None = None):
        self.key, self.sender, self.to, self.cc = key, sender, to, cc or []
        self.subject, self.text, self.html, self.when = subject, text, html, when
        self.reply, self.attachments, self.headers = reply, attachments or [], headers or {}
        self.calendar = calendar
        self.message_id = ""

    def build(self, domain: str, names: dict[str, str]) -> bytes:
        def addr(who: str) -> str:
            if "@" in who:
                return who
            return f"{names.get(who, who.title())} <{who}@{domain}>"

        self.message_id = f"<{self.key}.{domain}@seed.staging.test>"
        msg = EmailMessage()
        msg["From"] = addr(self.sender)
        msg["To"] = ", ".join(addr(x) for x in self.to)
        if self.cc:
            msg["Cc"] = ", ".join(addr(x) for x in self.cc)
        msg["Subject"] = self.subject
        msg["Date"] = format_datetime(self.when)
        msg["Message-ID"] = self.message_id
        if self.reply is not None:
            parent = self.reply
            refs = [parent.message_id]
            while parent.reply is not None:
                parent = parent.reply
                refs.insert(0, parent.message_id)
            msg["In-Reply-To"] = self.reply.message_id
            msg["References"] = " ".join(refs)
        for key, value in self.headers.items():
            msg[key] = value
        msg.set_content(self.text)
        if self.html:
            msg.add_alternative(self.html, subtype="html")
        if self.calendar:
            method, body = self.calendar
            msg.add_alternative(body, subtype="calendar", params={"method": method})
            # Clients also look for the invitation as a file.
            msg.add_attachment(body.encode(), maintype="application", subtype="ics", filename="invite.ics")
        for filename, ctype, data in self.attachments:
            maintype, subtype = ctype.split("/", 1)
            msg.add_attachment(data, maintype=maintype, subtype=subtype, filename=filename)
        return msg.as_bytes()

    def local_people(self, people: set[str]) -> list[str]:
        return [who for who in [*self.to, *self.cc] if who in people or who == "team"]


def fake_mail(domain: str, anchor: datetime) -> list[Mail]:
    def at(days: int, hour: int, minute: int = 0) -> datetime:
        day = (anchor - timedelta(days=days)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        return day

    plan_pdf = fake_files.pdf("Q3 plan (fake)", [
        "Goals: ship the new Mail section to staging; trim page weight by a third.",
        "Owners: Ben (plan), Ana (mail), Cleo (calendar).",
        "Milestones: kit ready, gateway on staging, first section live for the team.",
        "Everything in this document is fake data from the Aird staging kit.",
    ])
    budget_docx = fake_files.docx("Q3 budget (fake)", [
        "Travel: 1,200. Hardware: 800. Software: 450.",
        "Contingency: 10 percent of the total.",
        "This document is fake data from the Aird staging kit.",
    ])
    agenda_pdf = fake_files.pdf("Team offsite agenda (fake)", [
        "09:30 Coffee and plans", "11:00 Demos", "13:00 Lunch by the harbour", "15:00 Retro",
    ])
    review_start = at(-2, 10, 0)
    review_end = review_start + timedelta(hours=1)
    stamp = at(1, 9, 0).strftime("%Y%m%dT%H%M%SZ")
    uid = f"design-review.{domain}@seed.staging.test"
    request = fake_files.ics(
        "REQUEST", uid, "Design review", review_start.strftime("%Y%m%dT%H%M%SZ"), review_end.strftime("%Y%m%dT%H%M%SZ"),
        ("Ben Brooks", f"ben@{domain}"), [("Ana Alvarez", f"ana@{domain}", "NEEDS-ACTION")], stamp, location="Room 2",
    )
    reply = fake_files.ics(
        "REPLY", uid, "Design review", review_start.strftime("%Y%m%dT%H%M%SZ"), review_end.strftime("%Y%m%dT%H%M%SZ"),
        ("Ben Brooks", f"ben@{domain}"), [("Ana Alvarez", f"ana@{domain}", "ACCEPTED")], stamp, location="Room 2",
    )
    when_review = review_start.strftime("%a %d %b %H:%M UTC")

    q1 = Mail("q3-plan-1", "ben", ["ana"], "Q3 planning", (
        "Hi Ana,\n\nHere is the first cut of the Q3 plan. Could you look at the mail part before Thursday?\n\n"
        "Thanks,\nBen"), at(6, 9, 12), cc=["cleo"], attachments=[("Q3 plan.pdf", "application/pdf", plan_pdf)])
    q2 = Mail("q3-plan-2", "ana", ["ben"], "Re: Q3 planning", (
        "Looks good. Two notes: the gateway goes first, and the staging kit needs a day.\n\nAna"),
        at(6, 11, 40), cc=["cleo"], reply=q1)
    q3 = Mail("q3-plan-3", "ben", ["ana"], "Re: Q3 planning", (
        "Agreed. Budget attached; numbers are rough.\n\nBen"), at(5, 8, 5), cc=["cleo"], reply=q2,
        attachments=[("Q3 budget.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                      budget_docx)])
    l1 = Mail("lunch-1", "cleo", ["ana"], "Lunch on Friday?", "Noodles at 12:30? I can book.\n\nCleo", at(2, 12, 30))
    l2 = Mail("lunch-2", "ana", ["cleo"], "Re: Lunch on Friday?", "Yes please!\n\nAna", at(2, 13, 2), reply=l1)
    off = Mail("offsite-1", "adam", ["team"], "Team offsite: agenda", (
        "Hello team,\n\nThe agenda for the offsite is attached. Bring a laptop for the demos.\n\nAdam"),
        at(1, 16, 20), attachments=[("Offsite agenda.pdf", "application/pdf", agenda_pdf)])
    inv = Mail("design-review-invite", "ben", ["ana"], f"Invitation: Design review @ {when_review}", (
        f"Ben Brooks invited you to Design review on {when_review} in Room 2.\n\nAccept, maybe or decline in your calendar."),
        at(1, 9, 0), calendar=("REQUEST", request))
    rsvp = Mail("design-review-rsvp", "ana", ["ben"], "Accepted: Design review", (
        "Ana Alvarez accepted Design review."), at(1, 9, 30), reply=inv, calendar=("REPLY", reply))
    news_html = (
        "<html><body><h1>The Weekly Harbour</h1><p>Boats, tides and a recipe for fish stew.</p>"
        "<p><img src='https://harbour-weekly.example/img/boats.png' alt='Boats' width='320'></p>"
        "<p><a href='https://harbour-weekly.example/read/{n}'>Read online</a> | "
        "<a href='https://harbour-weekly.example/unsubscribe/{who}'>Unsubscribe</a></p></body></html>"
    )
    letters = []
    for n, days in ((1, 9), (2, 2)):
        for who in ("ana", "ben"):
            letters.append(Mail(
                f"harbour-weekly-{n}-{who}", "The Weekly Harbour <news@harbour-weekly.example>", [who],
                f"The Weekly Harbour #{40 + n}: tides and stew",
                "Boats, tides and a recipe for fish stew. Read online: https://harbour-weekly.example/read/"
                f"{n}\nUnsubscribe: https://harbour-weekly.example/unsubscribe/{who}\n",
                at(days, 7, 0), html=news_html.format(n=n, who=who),
                headers={
                    "List-Id": "The Weekly Harbour <weekly.harbour-weekly.example>",
                    "List-Unsubscribe": f"<https://harbour-weekly.example/unsubscribe/{who}>, "
                                        f"<mailto:unsubscribe@harbour-weekly.example?subject=unsubscribe-{who}>",
                    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
                    "Precedence": "list",
                },
            ))
    letters.append(Mail(
        "tooling-updates-1-ana", "Tooling Updates <updates@tooling.example>", ["ana"],
        "Product updates for December", "New: dark mode. Fixed: the export button.\n",
        at(4, 18, 45),
        headers={
            "List-Id": "<product-updates.tooling.example>",
            "List-Unsubscribe": "<mailto:leave@tooling.example?subject=leave>",
        },
    ))
    return [q1, q2, q3, l1, l2, off, inv, rsvp, *letters]


def seed_mail(conn, domain: str, people: dict[str, dict], anchor: datetime) -> None:
    names = {name: person["name"] for name, person in people.items()}
    names["team"] = "Team"
    clients: dict[str, Jmap] = {}
    for name in people:
        address, secret = mailbox_secret(conn, name)
        clients[name] = Jmap(address, secret)
    team_via = clients["ana"]
    team_account = team_via.shared_account(f"team@{domain}") or team_via.shared_account("team")
    accounts = {name: (jm, jm.account()) for name, jm in clients.items()}
    if team_account:
        accounts["team"] = (team_via, team_account)
    else:
        say("note: ana's session does not list the team mailbox yet; skipping mail into it")
    boxes = {name: roles(jm, account) for name, (jm, account) in accounts.items()}
    present = {name: message_ids(jm, account) for name, (jm, account) in accounts.items()}
    added = 0
    for mail in fake_mail(domain, anchor):
        raw = mail.build(domain, names)
        bare = mail.message_id.strip("<>")
        targets: list[tuple[str, str, dict]] = []
        if mail.sender in accounts:
            targets.append((mail.sender, boxes[mail.sender]["sent"], {"$seen": True}))
        for who in mail.local_people(set(people)):
            if who in accounts:
                seen = {"$seen": True} if mail.when < anchor - timedelta(days=3) else {}
                targets.append((who, boxes[who]["inbox"], seen))
        for who, mailbox_id, keywords in targets:
            if bare in present[who]:
                continue
            jm, account = accounts[who]
            import_raw(jm, account, raw, mailbox_id, keywords, mail.when)
            present[who].add(bare)
            added += 1
    say(f"mail: {added} new copies imported (threads, attachments, invite + RSVP, newsletters)")


def seed_unverified(conn, domain: str, anchor: datetime) -> None:
    """One message from an outside sender that nothing vouches for, over SMTP port 25."""
    address, secret = mailbox_secret(conn, "ana")
    jm = Jmap(address, secret)
    message_id = f"unverified-invoice.{domain}@unverified-sender.example"
    if message_id in message_ids(jm, jm.account()):
        return
    msg = EmailMessage()
    msg["From"] = "Billing Department <billing@unverified-sender.example>"
    msg["To"] = f"Ana Alvarez <ana@{domain}>"
    msg["Subject"] = "Your invoice is overdue - act now"
    msg["Date"] = format_datetime(anchor - timedelta(hours=5))
    msg["Message-ID"] = f"<{message_id}>"
    msg.set_content(
        "Dear customer,\n\nYour invoice INV-0000 is overdue. Pay at https://unverified-sender.example/pay\n\n"
        "(Fake staging data: this sender has no SPF, DKIM or DMARC.)\n"
    )
    with smtplib.SMTP("127.0.0.1", SMTP_PORT, local_hostname="mx.unverified-sender.example", timeout=30) as smtp:
        smtp.send_message(msg, from_addr="bounce@unverified-sender.example", to_addrs=[f"ana@{domain}"])
    say("unverified outside sender: delivered to ana over SMTP (127.0.0.1:28025)")


# ---- calendars and contacts ----------------------------------------------------------------

def _default_calendar(jm: Jmap, account_id: str) -> str:
    got = jm.one("Calendar/get", {"accountId": account_id}, [CAL_CAP])
    calendars = got.get("list") or []
    for cal in calendars:
        if cal.get("isDefault"):
            return cal["id"]
    if calendars:
        return calendars[0]["id"]
    created = jm.one("Calendar/set", {"accountId": account_id, "create": {"c": {"name": "Calendar"}}}, [CAL_CAP])
    return created["created"]["c"]["id"]


def _existing_uids(jm: Jmap, account_id: str, kind: str, cap: str) -> set[str]:
    query = jm.call(
        [[f"{kind}/query", {"accountId": account_id, "limit": 500}, "q"],
         [f"{kind}/get", {"accountId": account_id, "#ids": {"resultOf": "q", "name": f"{kind}/query", "path": "/ids"},
                          "properties": ["uid"]}, "g"]],
        [cap],
    )
    return {str(item.get("uid")) for item in query[1][1].get("list") or []}


def seed_calendar(conn, domain: str, anchor: datetime) -> None:
    address, secret = mailbox_secret(conn, "ana")
    ana = Jmap(address, secret)
    account = ana.account(CAL_CAP) or ana.account()
    calendar_id = _default_calendar(ana, account)
    have = _existing_uids(ana, account, "CalendarEvent", CAL_CAP)
    monday = (anchor - timedelta(days=anchor.weekday() + 7)).date()

    def local(day, hour: int, minute: int = 0) -> str:
        return f"{day.isoformat()}T{hour:02d}:{minute:02d}:00"

    events = {
        f"standup.{domain}@seed.staging.test": {
            "title": "Team standup", "start": local(monday, 9, 30), "timeZone": "Europe/London", "duration": "PT15M",
            "recurrenceRules": [{"@type": "RecurrenceRule", "frequency": "weekly",
                                 "byDay": [{"@type": "NDay", "day": d} for d in ("mo", "we", "fr")]}],
            "locations": {"l": {"@type": "Location", "name": "Video call"}},
        },
        f"one-to-one.{domain}@seed.staging.test": {
            "title": "1:1 with Ben", "start": local(monday + timedelta(days=3), 15, 0), "timeZone": "Asia/Kolkata",
            "duration": "PT30M",
            "recurrenceRules": [{"@type": "RecurrenceRule", "frequency": "weekly", "interval": 2}],
        },
        f"monthly-review.{domain}@seed.staging.test": {
            "title": "Monthly review", "start": local(monday + timedelta(days=1), 14, 0), "timeZone": "Europe/London",
            "duration": "PT1H",
            "recurrenceRules": [{"@type": "RecurrenceRule", "frequency": "monthly",
                                 "byDay": [{"@type": "NDay", "day": "tu", "nthOfPeriod": 1}], "count": 12}],
        },
        f"cleo-birthday.{domain}@seed.staging.test": {
            "title": "Cleo's birthday", "start": local(monday + timedelta(days=10), 0, 0), "showWithoutTime": True,
            "duration": "P1D", "recurrenceRules": [{"@type": "RecurrenceRule", "frequency": "yearly"}],
        },
    }
    create = {}
    for n, (uid, body) in enumerate(events.items()):
        if uid in have:
            continue
        create[f"e{n}"] = {"@type": "Event", "uid": uid, "calendarIds": {calendar_id: True}, **body}
    if create:
        result = ana.one("CalendarEvent/set", {"accountId": account, "create": create}, [CAL_CAP])
        if result.get("notCreated"):
            raise RuntimeError(f"CalendarEvent/set: {json.dumps(result['notCreated'])[:400]}")
    seed_design_review(conn, domain, anchor)
    say(f"calendar: {len(create)} new repeating events for ana (standup, 1:1, monthly review, birthday)")


def seed_design_review(conn, domain: str, anchor: datetime) -> None:
    """The invited event in both calendars, ana's copy accepted (matches the RSVP mail)."""
    start = (anchor + timedelta(days=2)).replace(hour=10, minute=0, second=0, microsecond=0)
    uid = f"design-review.{domain}@seed.staging.test"
    participants = {
        "ben": {"@type": "Participant", "name": "Ben Brooks", "email": f"ben@{domain}",
                "sendTo": {"imip": f"mailto:ben@{domain}"}, "roles": {"owner": True, "attendee": True},
                "participationStatus": "accepted"},
        "ana": {"@type": "Participant", "name": "Ana Alvarez", "email": f"ana@{domain}",
                "sendTo": {"imip": f"mailto:ana@{domain}"}, "roles": {"attendee": True},
                "participationStatus": "accepted", "expectReply": True},
    }
    for who in ("ben", "ana"):
        address, secret = mailbox_secret(conn, who)
        jm = Jmap(address, secret)
        account = jm.account(CAL_CAP) or jm.account()
        if uid in _existing_uids(jm, account, "CalendarEvent", CAL_CAP):
            continue
        body = {
            "@type": "Event", "uid": uid, "title": "Design review", "calendarIds": {_default_calendar(jm, account): True},
            "start": start.strftime("%Y-%m-%dT%H:%M:%S"), "timeZone": "Etc/UTC", "duration": "PT1H",
            "locations": {"l": {"@type": "Location", "name": "Room 2"}},
            "organizerCalendarAddress": f"mailto:ben@{domain}", "participants": participants,
        }
        result = jm.one("CalendarEvent/set", {"accountId": account, "create": {"e": body}, "sendSchedulingMessages": False},
                        [CAL_CAP])
        if result.get("notCreated"):
            raise RuntimeError(f"CalendarEvent/set (design review): {json.dumps(result['notCreated'])[:400]}")


def seed_contacts(conn, domain: str) -> None:
    address, secret = mailbox_secret(conn, "ana")
    ana = Jmap(address, secret)
    account = ana.account(CONTACTS_CAP) or ana.account()
    books = ana.one("AddressBook/get", {"accountId": account}, [CONTACTS_CAP]).get("list") or []
    book = next((b["id"] for b in books if b.get("isDefault")), books[0]["id"] if books else "")
    if not book:
        book = ana.one("AddressBook/set", {"accountId": account, "create": {"b": {"name": "Contacts"}}},
                       [CONTACTS_CAP])["created"]["b"]["id"]
    have = _existing_uids(ana, account, "ContactCard", CONTACTS_CAP)
    cards = {
        "ben": ("Ben Brooks", f"ben@{domain}", "Aird", "+44 20 7946 0001"),
        "cleo": ("Cleo Chen", f"cleo@{domain}", "Aird", "+44 20 7946 0002"),
        "adam": ("Adam Admin", f"adam@{domain}", "Aird", ""),
        "priya": ("Priya Nair", "priya@client.example", "Client Example Ltd", "+91 22 5550 0101"),
        "harbour": ("The Weekly Harbour", "news@harbour-weekly.example", "Harbour Weekly", ""),
    }
    create = {}
    for key, (full, email, org, phone) in cards.items():
        uid = f"seed:{key}.{domain}"
        if uid in have:
            continue
        card = {
            "@type": "Card", "version": "1.0", "uid": uid, "addressBookIds": {book: True},
            "name": {"full": full}, "emails": {"main": {"address": email}},
            "organizations": {"o": {"name": org}},
        }
        if phone:
            card["phones"] = {"p": {"number": phone}}
        create[key] = card
    if create:
        result = ana.one("ContactCard/set", {"accountId": account, "create": create}, [CONTACTS_CAP])
        if result.get("notCreated"):
            raise RuntimeError(f"ContactCard/set: {json.dumps(result['notCreated'])[:400]}")
    say(f"contacts: {len(create)} new cards for ana")


# ---- Aird data: lists, chats, files ---------------------------------------------------------

def seed_lists(anchor: datetime) -> None:
    from aird.plugins.collab import lists_db
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()  # the lists code wants its own connection with sqlite3.Row rows

    def due(days: int) -> str:
        return (anchor + timedelta(days=days)).replace(hour=17, minute=0, second=0, microsecond=0).strftime(
            "%Y-%m-%dT%H:%M:%SZ")

    wanted = [
        ("ana", "Groceries", "todo", "private", [], [
            {"text": "Oat milk", "done": True}, {"text": "Bread"}, {"text": "Tomatoes", "done": True},
            {"text": "Coffee beans"}, {"text": "Basil"},
        ]),
        ("ana", "Lisbon trip", "todo", "private", ["ben"], [
            {"text": "Book flights", "done": True}, {"text": "Hotel near Alfama", "due_at": due(3)},
            {"text": "Tram 28 tickets", "due_at": due(10)}, {"text": "Pastéis de nata tour"},
        ]),
        ("ana", "Reading list", "bullet", "public", [], [
            {"text": "Designing Data-Intensive Applications"}, {"text": "The Pragmatic Programmer"},
            {"text": "Thinking in Systems", "depth": 1},
        ]),
        ("ben", "Q3 tasks", "todo", "private", ["ana", "cleo"], [
            {"text": "Draft the plan", "done": True}, {"text": "Budget review", "due_at": due(1)},
            {"text": "Staging kit sign-off", "due_at": due(2)},
        ]),
    ]
    made = 0
    for organizer, title, kind, visibility, participants, items in wanted:
        existing = [row for row in lists_db.list_lists_for_user(conn, organizer)
                    if row.get("title") == title and row.get("organizer") == organizer]
        if existing:
            continue
        lists_db.create_list(conn, organizer=organizer, title=title, kind=kind, visibility=visibility,
                             items=items, participants=participants)
        made += 1
    say(f"lists: {made} new (groceries, a trip shared with ben, a reading list, ben's Q3 tasks)")


def seed_polls(anchor: datetime) -> None:
    """Three private polls among ana, ben and cleo: one per new kind the Planner shows (idempotent)."""
    from aird.plugins.collab import polls_db
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()

    def at(days: int, hour: int) -> datetime:
        return (anchor + timedelta(days=days)).replace(hour=hour, minute=0, second=0, microsecond=0)

    def stamp(moment: datetime) -> str:
        return moment.astimezone(timezone.utc).isoformat()

    wanted = [
        # organizer, question, kind, people, options [(label, start hour/day or None)], votes {who: [option index…]}, quorum, closes
        ("ana", "Team lunch on Friday?", "single", ["ben", "cleo"],
         [("Dosa", None), ("Pizza", None), ("Thali", None)], {"ben": [1], "cleo": [0]}, None, at(4, 9)),
        ("ben", "Where should the offsite be?", "ranked", ["ana", "cleo"],
         [("Lisbon", None), ("Porto", None), ("Madrid", None), ("Seville", None)],
         {"ana": [1, 0], "cleo": [2, 1, 0]}, 3, at(7, 17)),
        ("cleo", "Design review: which slot suits?", "time", ["ana", "ben"],
         [("", (2, 10)), ("", (2, 15)), ("", (3, 11))], {"ana": [0, 2], "ben": [2]}, None, at(1, 17)),
    ]  # fmt: skip
    made = 0
    for organizer, question, kind, people, options, votes, quorum, closes in wanted:
        if conn.execute("SELECT 1 FROM polls WHERE organizer = ? AND question = ?", (organizer, question)).fetchone():
            continue
        poll = polls_db.create_poll(conn, organizer=organizer, question=question, visibility="private",
                                    allow_multi=kind == "time", options=[], participants=people)
        poll_id = poll["id"]
        ids = []
        for index, (label, slot) in enumerate(options):
            option_id = f"{poll_id[:10]}-o{index}"
            starts = ends = None
            if slot is not None:
                start = at(slot[0], slot[1])
                starts, ends = stamp(start), stamp(start + timedelta(hours=1))
            conn.execute(
                "INSERT INTO poll_options (id, poll_id, label, sort_order, starts_at, ends_at) VALUES (?,?,?,?,?,?)",
                (option_id, poll_id, label, index, starts, ends),
            )
            ids.append(option_id)
        conn.execute(
            "UPDATE polls SET kind = ?, quorum = ?, show_voters = ?, closes_at = ? WHERE id = ?",
            (kind, quorum, 1 if kind == "time" else 0, stamp(closes), poll_id),
        )
        for who, picks in votes.items():
            for rank, index in enumerate(picks, start=1):
                conn.execute(
                    "INSERT OR IGNORE INTO poll_votes (poll_id, option_id, username, created_at, rank) VALUES (?,?,?,?,?)",
                    (poll_id, ids[index], who, stamp(anchor), rank if kind == "ranked" else None),
                )
        conn.commit()
        try:
            # The closing reminders, when the planner flag and the timer kind are there.
            from aird.next.polls import planner

            planner.schedule_closing(conn, poll_id)
        except Exception:  # noqa: BLE001 - the poll stands without them
            log.debug("no closing timers for %s", poll_id, exc_info=True)
        made += 1
    conn.close()
    say(f"polls: {made} new (ana's lunch, ben's ranked offsite with a quorum of 3, cleo's find-a-time)")


def seed_chats(conn) -> None:
    from aird.db.users import get_user_by_username
    from aird.plugins.chat import db as chat_db

    def uid(name: str) -> int:
        return int(get_user_by_username(conn, name)["id"])

    def msg_id(key: str) -> str:
        return str(uuid.uuid5(NS, f"chat:{key}"))

    def accept(conversation: str, people: list[str]) -> None:
        # Aird delivers a message only to members who have accepted, so every
        # seeded chat is accepted before anyone speaks (like the real flow).
        for who in people:
            conv = chat_db.get_conversation(who, conversation)
            me = next((m for m in (conv or {}).get("members", []) if m["username"] == who), None)
            if me is not None and not int(me.get("accepted", 1)):
                chat_db.respond_to_request(actor=who, conversation_id=conversation, action="accept", central=conn)

    def say_all(conversation: str, lines: list[tuple[str, str, str]]) -> int:
        members = [m["username"] for m in chat_db.members_of(lines[0][1], conversation)]
        if all(chat_db.get_message(m, msg_id(key)) is not None for key, _, _ in lines for m in members):
            return 0
        # Something is missing from someone's box: send the whole script again,
        # in order, so every member sees the same conversation.
        for key, who, text in lines:
            chat_db.insert_message(conn, username=who, conversation_id=conversation, msg_type="text",
                                   body=text, message_id=msg_id(key))
        return len(lines)

    dm = chat_db.find_dm_conversation("ana", "ben") or chat_db.create_dm_conversation(conn, uid("ana"), uid("ben"))
    accept(dm, ["ana", "ben"])
    new = say_all(dm, [
        ("ab1", "ben", "Morning! Did you see the Q3 plan?"),
        ("ab2", "ana", "Yes, replied by mail. The staging kit comes first."),
        ("ab3", "ben", "Makes sense. Lunch later?"),
        ("ab4", "ana", "Can't today, maybe Friday with Cleo?"),
        ("ab5", "ben", "👍"),
    ])
    dm2 = chat_db.find_dm_conversation("ana", "cleo") or chat_db.create_dm_conversation(conn, uid("ana"), uid("cleo"))
    accept(dm2, ["ana", "cleo"])
    new += say_all(dm2, [
        ("ac1", "cleo", "Booked noodles for Friday 12:30."),
        ("ac2", "ana", "Perfect, thank you!"),
    ])
    group = next((c["id"] for c in chat_db.list_conversations(conn, "ana")
                  if c.get("kind") != "dm" and c.get("title") == "Q3 planning"), None)
    if group is None:
        group = chat_db.create_group_conversation(conn, creator_username="ana", title="Q3 planning",
                                                  member_usernames=["ben", "cleo"])
    accept(group, ["ben", "cleo"])
    new += say_all(group, [
        ("g1", "ben", "Welcome to the Q3 planning group."),
        ("g2", "cleo", "Calendar bits are on me."),
        ("g3", "ana", "Mail and the gateway on me."),
        ("g4", "ben", "Design review is in everyone's calendar."),
    ])
    # One request left pending on purpose, for the request UI: adam -> ana.
    if chat_db.find_dm_conversation("adam", "ana") is None and chat_db.find_dm_conversation("ana", "adam") is None:
        chat_db.create_dm_conversation(conn, uid("adam"), uid("ana"))
    say(f"chats: {new} messages sent (ana-ben, ana-cleo, group 'Q3 planning'); adam->ana request pending")


def seed_files(people: dict[str, dict], state: Path) -> None:
    from aird.core.user_storage import user_data_dir_for_username

    root = str(state / "root")
    plan = fake_files.pdf("Q3 plan (fake)", ["Fake staging document.", "Goals, owners and milestones."])
    budget = fake_files.docx("Budget 2027 (fake)", ["Fake staging document.", "Travel, hardware, software."])
    files = {
        "ana": {
            "Documents/Q3 plan.pdf": plan,
            "Documents/Budget 2027.docx": budget,
            "Documents/Meeting notes.md": b"# Meeting notes\n\n- Kit first\n- Gateway next\n\n(Fake staging data.)\n",
            "Photos/Harbour.png": fake_files.png(320, 200, (24, 90, 160), (220, 235, 245)),
            "Photos/Sunset.png": fake_files.png(320, 200, (250, 140, 60), (40, 20, 80)),
            "todo.txt": b"water the plants\ncall the bank\n",
        },
        "ben": {
            "Plans/Offsite agenda.pdf": fake_files.pdf("Offsite agenda (fake)", ["09:30 Coffee", "11:00 Demos"]),
            "notes.txt": b"Ben's notes (fake staging data).\n",
        },
        "cleo": {"Calendar ideas.txt": b"Week view, agenda view, quick add.\n"},
        "adam": {"Admin/Runbook.md": b"# Runbook\n\nFake staging data.\n"},
    }
    written = 0
    for user, entries in files.items():
        base = Path(user_data_dir_for_username(user, root_dir=root, multi_user=True))
        for rel, data in entries.items():
            target = base / rel
            if target.is_file() and target.read_bytes() == data:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            written += 1
    say(f"files: {written} written into the people's Files")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", required=True, type=Path)
    args = parser.parse_args()
    logging.basicConfig(level=logging.WARNING, format="seed: %(levelname)s %(name)s: %(message)s")
    state: Path = args.state
    refuse_unless_staging(state)
    people = json.loads((state / "users.json").read_text())
    secrets_env = {}
    for line in (state / "secrets.env").read_text().splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            secrets_env[key] = value
    info = json.loads((state / "info.json").read_text())
    domain = info["mail_domain"]
    anchor_file = state / "seed-anchor"
    if not anchor_file.is_file():
        anchor_file.write_text(datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") + "\n")
    anchor = datetime.strptime(anchor_file.read_text().strip(), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)

    from aird.mail.settings import mail_domain, stalwart_url

    if mail_domain() != domain or not stalwart_url().startswith("http://127.0.0.1:28"):
        sys.exit("seed: not pointed at the staging mail domain and Stalwart; refusing")
    conn = open_aird(state)
    seed_sso(conn, secrets_env["AIRD_AUTHENTIK_SECRET"])
    seed_flags(conn)
    seed_relay(conn, int(info["ports"]["dead_end"]))
    seed_people(conn, people)
    seed_shared(conn, domain)
    seed_mail(conn, domain, people, anchor)
    seed_unverified(conn, domain, anchor)
    seed_calendar(conn, domain, anchor)
    seed_contacts(conn, domain)
    seed_lists(anchor)
    seed_polls(anchor)
    seed_chats(conn)
    seed_files(people, state)
    say("done")


if __name__ == "__main__":
    main()
