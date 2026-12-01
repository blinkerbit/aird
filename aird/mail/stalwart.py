"""Stalwart management API. Community edition, one node."""

from __future__ import annotations

import logging

import requests

from aird.mail.settings import (
    MAIL_QUOTA_BYTES,
    OUTBOUND_PER_DAY,
    mail_domain,
    stalwart_token,
    stalwart_url,
    system_address,
    support_address,
)

logger = logging.getLogger(__name__)

DAY_MS = 86_400_000


class StalwartError(RuntimeError):
    pass


def user_account_body(local: str, domain_id: str, password: str) -> dict:
    return {
        "@type": "User",
        "name": local,
        "domainId": domain_id,
        "description": local,
        "credentials": {"0": {"@type": "Password", "secret": password}},
        "roles": {"@type": "User"},
        "permissions": {"@type": "Inherit"},
        "quotas": {"maxDiskQuota": MAIL_QUOTA_BYTES},
        "encryptionAtRest": {"@type": "Disabled"},
        "aliases": {},
        "memberGroupIds": {},
    }


def user_outbound_throttle() -> dict:
    """10 deliveries per sender per day. System and support mail are exempt."""
    return {
        "description": "10 messages per mailbox per day",
        "enable": True,
        "key": {"sender": True},
        "match": {
            "else": (
                f"sender != '{system_address()}' && sender != '{support_address()}'"
            )
        },
        "rate": {"count": OUTBOUND_PER_DAY, "period": DAY_MS},
    }


class Stalwart:
    def __init__(self, base_url: str, token: str):
        self.base_url = (base_url or "").rstrip("/")
        self.token = token

    def call(self, method: str, arguments: dict) -> dict:
        payload = {
            "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
            "methodCalls": [[method, arguments, "c0"]],
        }
        response = requests.post(
            f"{self.base_url}/jmap/",
            json=payload,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            },
            timeout=30,
        )
        response.raise_for_status()
        data = response.json()
        name, result, _cid = data["methodCalls"][0]
        if name == "error":
            description = ""
            if isinstance(result, dict):
                description = str(result.get("description") or result.get("type") or "")
            raise StalwartError(description or "mail server rejected the request")
        if not isinstance(result, dict):
            raise StalwartError("mail server returned an unexpected response")
        return result

    def domain_id(self, name: str | None = None) -> str:
        wanted = (name or mail_domain()).strip().lower()
        ids = self._query_ids("x:Domain/query", {})
        if not ids:
            raise StalwartError(f"Domain {wanted} is not on the mail server")
        got = self.call("x:Domain/get", {"ids": ids})
        for item in got.get("list") or []:
            if str(item.get("name") or "").strip().lower() == wanted:
                return str(item.get("id") or "")
        raise StalwartError(f"Domain {wanted} is not on the mail server")

    def find_account(self, address: str) -> str | None:
        wanted = address.strip().lower()
        try:
            ids = self._query_ids("x:Account/query", {"filter": {"email": wanted}})
        except StalwartError:
            ids = self._query_ids("x:Account/query", {})
        if not ids:
            return None
        got = self.call("x:Account/get", {"ids": ids})
        for item in got.get("list") or []:
            email = str(item.get("emailAddress") or "").strip().lower()
            local = str(item.get("name") or "").strip().lower()
            if email == wanted or (local and wanted.startswith(local + "@")):
                return str(item.get("id") or "") or None
        return None

    def ensure_user(self, local: str, domain_id: str, password: str) -> str:
        address = f"{local}@{mail_domain()}"
        existing = self.find_account(address)
        if existing:
            self.call(
                "x:Account/set",
                {"update": {existing: {"credentials/0/secret": password, "quotas": {"maxDiskQuota": MAIL_QUOTA_BYTES}}}},
            )
            return existing
        created = self.call(
            "x:Account/set",
            {"create": {"u1": user_account_body(local, domain_id, password)}},
        )
        row = (created.get("created") or {}).get("u1") or {}
        if created.get("notCreated"):
            raise StalwartError("mailbox was not created")
        account_id = str(row.get("id") or "")
        if not account_id:
            raise StalwartError("mailbox was not created")
        return account_id

    def create_app_password(self, account_id: str, description: str) -> str:
        created = self.call(
            "x:AppPassword/set",
            {
                "accountId": account_id,
                "create": {
                    "p1": {
                        "description": description,
                        "permissions": {"@type": "Inherit"},
                        "allowedIps": {},
                    }
                },
            },
        )
        row = (created.get("created") or {}).get("p1") or {}
        secret = str(row.get("secret") or "")
        if not secret:
            raise StalwartError("app password was not created")
        return secret

    def destroy_account(self, account_id: str) -> None:
        if not account_id:
            return
        self.call("x:Account/set", {"destroy": [account_id]})

    def ensure_outbound_throttle(self) -> None:
        body = user_outbound_throttle()
        try:
            ids = self._query_ids("x:MtaOutboundThrottle/query", {})
        except StalwartError:
            ids = []
        if ids:
            got = self.call("x:MtaOutboundThrottle/get", {"ids": ids})
            for item in got.get("list") or []:
                if item.get("description") == body["description"]:
                    self.call(
                        "x:MtaOutboundThrottle/set",
                        {"update": {str(item.get("id")): body}},
                    )
                    return
        self.call("x:MtaOutboundThrottle/set", {"create": {"t1": body}})

    def list_attachments(self, address: str, secret: str) -> list[dict]:
        session = requests.get(
            f"{self.base_url}/.well-known/jmap",
            auth=(address, secret),
            timeout=20,
        )
        session.raise_for_status()
        info = session.json()
        api = str(info.get("apiUrl") or "")
        accounts = info.get("primaryAccounts") or {}
        account_id = accounts.get("urn:ietf:params:jmap:mail") or ""
        if not api or not account_id:
            return []
        payload = {
            "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
            "methodCalls": [
                [
                    "Email/query",
                    {
                        "accountId": account_id,
                        "limit": 40,
                        "sort": [{"property": "receivedAt", "isAscending": False}],
                    },
                    "q",
                ],
                [
                    "Email/get",
                    {
                        "accountId": account_id,
                        "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
                        "properties": ["subject", "receivedAt", "attachments"],
                    },
                    "g",
                ],
            ],
        }
        response = requests.post(
            api,
            json=payload,
            auth=(address, secret),
            timeout=30,
        )
        response.raise_for_status()
        data = response.json()
        files = []
        for name, result, _cid in data.get("methodCalls") or []:
            if name != "Email/get" or not isinstance(result, dict):
                continue
            for item in result.get("list") or []:
                subject = str(item.get("subject") or "")
                for attachment in item.get("attachments") or []:
                    filename = str(attachment.get("name") or "attachment")
                    files.append(
                        {
                            "name": filename,
                            "subject": subject,
                            "size": int(attachment.get("size") or 0),
                        }
                    )
        return files

    def _query_ids(self, method: str, arguments: dict) -> list[str]:
        result = self.call(method, arguments)
        return [str(item) for item in (result.get("ids") or [])]


def client_from_env() -> Stalwart | None:
    if not stalwart_url() or not stalwart_token():
        return None
    return Stalwart(stalwart_url(), stalwart_token())
