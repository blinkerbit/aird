"""Stalwart management API. Community edition, one node."""

from __future__ import annotations

import logging

import requests

from aird.mail.settings import (
    MAIL_QUOTA_BYTES,
    OUTBOUND_PER_DAY,
    mail_domain,
    public_host,
    server_host,
    stalwart_token,
    stalwart_url,
    system_address,
    support_address,
)

logger = logging.getLogger(__name__)

DAY_MS = 86_400_000


class StalwartError(RuntimeError):
    pass


#: Label of each person's hidden app password that Aird uses to act as them.
SERVICE_PASSWORD_LABEL = "Aird"

#: What the "Aird" service password may not do, even though the person can.
#: Stalwart 1.2 app passwords take ``{"@type": "Disable", "permissions": {...}}``
#: (inherit everything except these). Checked on the staging Stalwart: with
#: these off the password still reads and writes mail, calendars, contacts,
#: rules and sender lists over JMAP, IMAP and DAV, but every call below answers
#: ``forbidden``: changing the password, app passwords, API keys, passkeys,
#: OAuth grants, encryption keys, account settings and push subscriptions.
#: SMTP submission with such a password is not verified yet (the staging
#: Stalwart has no submission listener), so only the new mail gateway asks for
#: it (``aird.next.mail.creds``); other callers keep ``Inherit``.
SERVICE_PASSWORD_DISABLED = (
    "sysAccountPasswordGet",
    "sysAccountPasswordUpdate",
    "sysAppPasswordCreate",
    "sysAppPasswordDestroy",
    "sysAppPasswordGet",
    "sysAppPasswordQuery",
    "sysAppPasswordUpdate",
    "sysApiKeyCreate",
    "sysApiKeyDestroy",
    "sysApiKeyGet",
    "sysApiKeyQuery",
    "sysApiKeyUpdate",
    "sysPasskeyCreate",
    "sysPasskeyDestroy",
    "sysPasskeyGet",
    "sysPasskeyQuery",
    "sysPasskeyUpdate",
    "sysOAuthGrantDestroy",
    "sysOAuthGrantGet",
    "sysOAuthGrantQuery",
    "sysPublicKeyCreate",
    "sysPublicKeyDestroy",
    "sysPublicKeyGet",
    "sysPublicKeyQuery",
    "sysPublicKeyUpdate",
    "sysAccountSettingsUpdate",
    "jmapPushSubscriptionCreate",
    "jmapPushSubscriptionDestroy",
    "jmapPushSubscriptionGet",
    "jmapPushSubscriptionUpdate",
)


def service_password_permissions() -> dict:
    """``permissions`` of a restricted service password (see SERVICE_PASSWORD_DISABLED)."""
    return {"@type": "Disable", "permissions": {name: True for name in SERVICE_PASSWORD_DISABLED}}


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


#: Description of the public key Aird registers for "Encrypt my stored mail".
AT_REST_KEY_DESCRIPTION = "Aird: encrypt my stored mail"


class PublicKeyRejected(StalwartError):
    """Stalwart refused a public key (``x:PublicKey/set`` notCreated): unusable, wrong kind, malformed."""


def encryption_at_rest_body(public_key_id: str | None, *, encrypt_on_append: bool = True) -> dict:
    """``Account.encryptionAtRest`` (Stalwart 1.2): ``Disabled``, or ``Enabled`` with a PublicKey id.

    Subjects always stay readable at rest (``noConfidentiality`` is the only
    protection Stalwart offers at rest). Spam training on plain copies stays
    off. ``encryptOnAppend`` also encrypts what clients store over IMAP APPEND
    and JMAP ``Email/import``/``Email/set``; JMAP drafts (``$draft``) are never
    encrypted, so Aird's drafts and sending keep working. Encryption applies to
    mail stored after the change only, in both directions (Stalwart docs,
    "Encryption at rest").
    """
    if not public_key_id:
        return {"@type": "Disabled"}
    return {
        "@type": "Enabled",
        "publicKey": public_key_id,
        "headerProtection": "noConfidentiality",
        "encryptOnAppend": bool(encrypt_on_append),
        "allowSpamTraining": False,
    }


def public_http_allowed_endpoints() -> dict:
    """Public HTTPS for mail clients and Authentik sign-in. Management API stays closed."""
    private_net = (
        "is_ip_in_cidr(remote_ip, '127.0.0.0/8') || "
        "is_ip_in_cidr(remote_ip, '172.16.0.0/12')"
    )
    return {
        "match": {
            "0": {"if": private_net, "then": "200"},
            "1": {"if": "starts_with(path, '/api')", "then": "200"},
            "2": {
                "if": "starts_with(path, '/metrics') || starts_with(path, '/form')",
                "then": "404",
            },
            "3": {"if": "starts_with(path, '/jmap')", "then": "200"},
            "4": {"if": "starts_with(path, '/admin') || starts_with(path, '/account') || starts_with(path, '/login') || starts_with(path, '/auth')", "then": "200"},
            "5": {"if": "starts_with(path, '/dav')", "then": "200"},
            "6": {"if": "starts_with(path, '/autodiscover')", "then": "200"},
            "7": {"if": "starts_with(path, '/mail/')", "then": "200"},
            "8": {
                "if": "contains(['robots.txt', '.well-known'], split(path, '/')[1])",
                "then": "200",
            },
            "9": {"if": "path == '/'", "then": "200"},
        },
        "else": "404",
    }


def mail_client_services(hostname: str) -> dict:
    """Outlook autodiscover only lists protocols present here."""
    return {
        "services/imap": {"hostname": hostname, "cleartext": False},
        # cleartext advertises SMTP submission on 587. Outlook fails on 465 alone.
        "services/smtp": {"hostname": hostname, "cleartext": True},
        "providerInfo/providerName": "Aird",
        "providerInfo/providerShortName": "Aird",
    }


def outlook_sasl() -> dict:
    """Password only. XOAUTH2 makes Outlook stop with an unexpected error."""
    return {
        "saslMechanisms": {
            "match": {
                "0": {"if": "local_port != 25 && is_tls", "then": "[plain, login]"}
            },
            "else": "false",
        }
    }


def certificate_names(domain: str, server: str) -> dict:
    return {
        f"mail.{domain}": True,
        server: True,
        f"autodiscover.{domain}": True,
        f"autoconfig.{domain}": True,
    }


def user_outbound_throttle() -> dict:
    """10 deliveries per sender per day to recipients outside the mail domain. System mail is exempt."""
    domain = mail_domain()
    return {
        "description": "10 messages per mailbox per day to external recipients",
        "enable": True,
        "key": {"sender": True},
        "match": {
            "else": (
                f"!ends_with(recipient, '@{domain}') && "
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
        verify_tls = not (
            self.base_url.startswith("https://127.0.0.1")
            or self.base_url.startswith("https://localhost")
        )
        response = requests.post(
            f"{self.base_url}/jmap/",
            json=payload,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            },
            timeout=getattr(self, "timeout", 30),
            verify=verify_tls,
        )
        response.raise_for_status()
        data = response.json()
        responses = data.get("methodResponses") or data.get("methodCalls") or []
        if not responses:
            raise StalwartError("mail server returned an empty JMAP response")
        name, result, _cid = responses[0]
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

    def list_accounts(self) -> list[dict]:
        """Every account: people (User) and shared mailboxes (Group)."""
        ids = self._query_ids("x:Account/query", {})
        if not ids:
            return []
        got = self.call("x:Account/get", {"ids": ids})
        return [item for item in got.get("list") or [] if isinstance(item, dict)]

    def find_account(self, address: str) -> str | None:
        """The personal mailbox (a User account) whose address this is.

        Groups and aliases never match: they are not anyone's own mailbox.
        """
        wanted = address.strip().lower()
        try:
            ids = self._query_ids("x:Account/query", {"filter": {"email": wanted}})
        except StalwartError:
            ids = self._query_ids("x:Account/query", {})
        if not ids:
            return None
        got = self.call("x:Account/get", {"ids": ids})
        for item in got.get("list") or []:
            if item.get("@type") not in (None, "User"):
                continue
            email = str(item.get("emailAddress") or "").strip().lower()
            if email == wanted:
                return str(item.get("id") or "") or None
        return None

    def address_in_use(self, address: str) -> bool:
        """True when any account, group, or alias already answers to this address."""
        wanted = address.strip().lower()
        if "@" not in wanted:
            return False
        local, domain = wanted.split("@", 1)
        domain_ids: set[str] = set()
        ids = self._query_ids("x:Domain/query", {})
        domains = self.call("x:Domain/get", {"ids": ids}).get("list") or [] if ids else []
        for item in domains:
            if str(item.get("name") or "").strip().lower() == domain:
                domain_ids.add(str(item.get("id") or ""))
        for item in self.list_accounts():
            if str(item.get("emailAddress") or "").strip().lower() == wanted:
                return True
            aliases = item.get("aliases") or {}
            values = aliases.values() if isinstance(aliases, dict) else aliases
            for alias in values:
                if not isinstance(alias, dict):
                    continue
                if str(alias.get("name") or "").strip().lower() != local:
                    continue
                if str(alias.get("domainId") or "") in domain_ids:
                    return True
        return False

    def create_group(self, local: str, domain_id: str, name: str) -> str:
        """A shared mailbox. Members reach it with their own sign-in; it has none."""
        created = self.call(
            "x:Account/set",
            {
                "create": {
                    "g1": {
                        "@type": "Group",
                        "name": local,
                        "domainId": domain_id,
                        "description": name or local,
                        "roles": {"@type": "Default"},
                        "permissions": {"@type": "Inherit"},
                        "quotas": {"maxDiskQuota": MAIL_QUOTA_BYTES},
                        "aliases": {},
                    }
                }
            },
        )
        if created.get("notCreated"):
            raise StalwartError("shared mailbox was not created")
        group_id = str(((created.get("created") or {}).get("g1") or {}).get("id") or "")
        if not group_id:
            raise StalwartError("shared mailbox was not created")
        return group_id

    def set_group_member(self, account_id: str, group_id: str, member: bool) -> None:
        """Add or remove one person. Membership lives on the person's account."""
        if not account_id or not group_id:
            raise StalwartError("mailbox was not found")
        result = self.call(
            "x:Account/set",
            {"update": {account_id: {f"memberGroupIds/{group_id}": True if member else None}}},
        )
        if result.get("notUpdated") or account_id not in (result.get("updated") or {}):
            raise StalwartError("mailbox access was not changed")

    def destroy_group(self, group_id: str) -> None:
        """Delete a shared mailbox and its mail. Members must be removed first."""
        result = self.call("x:Account/set", {"destroy": [group_id]})
        if result.get("notDestroyed") or group_id not in (result.get("destroyed") or []):
            raise StalwartError("shared mailbox was not removed")

    def ensure_oidc_user(self, local: str, domain_id: str) -> str:
        address = f"{local}@{mail_domain()}"
        existing = self.find_account(address)
        if existing:
            return existing
        body = user_account_body(local, domain_id, "")
        body.pop("credentials", None)
        created = self.call("x:Account/set", {"create": {"u1": body}})
        row = (created.get("created") or {}).get("u1") or {}
        if created.get("notCreated"):
            raise StalwartError("mailbox was not created")
        account_id = str(row.get("id") or "")
        if not account_id:
            raise StalwartError("mailbox was not created")
        return account_id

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
        """A new app password's secret, with the person's own rights."""
        return self.create_app_password_with_id(account_id, description)[1]

    def create_app_password_with_id(
        self, account_id: str, description: str, *, permissions: dict | None = None
    ) -> tuple[str, str]:
        """(id, secret) of a new app password; *permissions* defaults to ``Inherit``."""
        created = self.call(
            "x:AppPassword/set",
            {
                "accountId": account_id,
                "create": {
                    "p1": {
                        "description": description,
                        "permissions": permissions or {"@type": "Inherit"},
                        "allowedIps": {},
                    }
                },
            },
        )
        row = (created.get("created") or {}).get("p1") or {}
        secret = str(row.get("secret") or "")
        if not secret:
            raise StalwartError("app password was not created")
        return str(row.get("id") or ""), secret

    def list_app_passwords(self, account_id: str) -> list[dict]:
        """Name and date of each app password. Never the secret."""
        ids = self._query_ids("x:AppPassword/query", {"accountId": account_id})
        if not ids:
            return []
        got = self.call("x:AppPassword/get", {"accountId": account_id, "ids": ids})
        items = []
        for item in got.get("list") or []:
            password_id = str(item.get("id") or "")
            if not password_id:
                continue
            created = str(item.get("createdAt") or item.get("created") or "")
            items.append(
                {
                    "id": password_id,
                    "description": str(item.get("description") or ""),
                    "created": created[:10],
                }
            )
        return items

    def destroy_app_password(self, account_id: str, password_id: str) -> None:
        result = self.call(
            "x:AppPassword/set", {"accountId": account_id, "destroy": [password_id]}
        )
        if result.get("notDestroyed") or password_id not in (result.get("destroyed") or []):
            raise StalwartError("app password was not removed")

    # -- Encryption at rest ("Encrypt my stored mail", aird.next.mail.e2ee) -------------

    def create_public_key(self, account_id: str, armored: str, description: str = AT_REST_KEY_DESCRIPTION) -> str:
        """Register an OpenPGP public key on *account_id*; its PublicKey id.

        Raises :class:`PublicKeyRejected` with Stalwart's reason when the key is
        refused (private material, no encryption subkey, an unsupported
        algorithm, expired or revoked).
        """
        if not account_id or not armored:
            raise StalwartError("mailbox or key was missing")
        created = self.call(
            "x:PublicKey/set",
            {"accountId": account_id, "create": {"k1": {"description": description, "key": armored}}},
        )
        refused = (created.get("notCreated") or {}).get("k1")
        if refused:
            reason = ""
            if isinstance(refused, dict):
                reason = str(refused.get("description") or refused.get("type") or "")
            raise PublicKeyRejected(reason or "the mail server refused the key")
        key_id = str(((created.get("created") or {}).get("k1") or {}).get("id") or "")
        if not key_id:
            raise StalwartError("public key was not saved")
        return key_id

    def public_key(self, account_id: str, key_id: str) -> dict | None:
        """What Stalwart read from a registered key: keyType, fingerprints, warnings, capabilities."""
        if not account_id or not key_id:
            return None
        got = self.call("x:PublicKey/get", {"accountId": account_id, "ids": [key_id]})
        for item in got.get("list") or []:
            if isinstance(item, dict) and str(item.get("id") or "") == key_id:
                return {
                    "id": key_id,
                    "keyType": str(item.get("keyType") or ""),
                    "fingerprints": _strings(item.get("fingerprints")),
                    "warnings": _names(item.get("warnings")),
                    "capabilities": _names(item.get("capabilities")),
                }
        return None

    def destroy_public_key(self, account_id: str, key_id: str) -> None:
        if not account_id or not key_id:
            return
        result = self.call("x:PublicKey/set", {"accountId": account_id, "destroy": [key_id]})
        if result.get("notDestroyed") and key_id in (result.get("notDestroyed") or {}):
            raise StalwartError("public key was not removed")

    def set_encryption_at_rest(self, account_id: str, public_key_id: str | None, *, encrypt_on_append: bool = True) -> None:
        """Turn encryption at rest on for *account_id* with that PublicKey, or off with None."""
        if not account_id:
            raise StalwartError("mailbox was not found")
        body = encryption_at_rest_body(public_key_id, encrypt_on_append=encrypt_on_append)
        result = self.call("x:Account/set", {"update": {account_id: {"encryptionAtRest": body}}})
        refused = (result.get("notUpdated") or {}).get(account_id)
        if refused or account_id not in (result.get("updated") or {}):
            reason = str(refused.get("description") or refused.get("type") or "") if isinstance(refused, dict) else ""
            raise StalwartError(reason or "encryption at rest was not changed")

    def encryption_at_rest(self, account_id: str) -> dict:
        """The account's ``encryptionAtRest`` as Stalwart has it now."""
        got = self.call("x:Account/get", {"ids": [account_id], "properties": ["encryptionAtRest"]})
        for item in got.get("list") or []:
            if isinstance(item, dict) and str(item.get("id") or account_id) == account_id:
                value = item.get("encryptionAtRest")
                return value if isinstance(value, dict) else {"@type": "Disabled"}
        raise StalwartError("mailbox was not found")

    def destroy_account(self, account_id: str) -> None:
        if not account_id:
            return
        self.call("x:Account/set", {"destroy": [account_id]})

    def set_password(self, account_id: str, password: str) -> bool:
        """Change the password of one account. False when it has no password to change."""
        if not account_id or not password:
            return False
        result = self.call(
            "x:Account/set",
            {"update": {account_id: {"credentials/0/secret": password}}},
        )
        return not result.get("notUpdated") and account_id in (result.get("updated") or {})

    def ensure_mail_clients(self) -> None:
        """Publish IMAP and SMTP for Outlook, and the autodiscover certificate names."""
        self.call(
            "x:SystemSettings/set",
            {"update": {"singleton": mail_client_services(public_host())}},
        )
        self.call(
            "x:MtaStageAuth/set",
            {"update": {"singleton": outlook_sasl()}},
        )
        domain = mail_domain()
        self.call(
            "x:Domain/set",
            {
                "update": {
                    self.domain_id(domain): {
                        "certificateManagement/subjectAlternativeNames": certificate_names(
                            domain, server_host()
                        )
                    }
                }
            },
        )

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

    def ensure_http_access_control(self) -> None:
        body = public_http_allowed_endpoints()
        self.call(
            "x:Http/set",
            {
                "update": {
                    "singleton": {
                        "allowedEndpoints": body,
                        "redirectRoot": "/admin",
                        "usePermissiveCors": True,
                    }
                }
            },
        )

    def _verify_tls(self) -> bool:
        return not (
            self.base_url.startswith("https://127.0.0.1")
            or self.base_url.startswith("https://localhost")
        )

    def jmap_session(self, address: str, secret: str) -> tuple[str, dict]:
        response = requests.get(
            f"{self.base_url}/.well-known/jmap",
            auth=(address, secret),
            timeout=20,
            verify=self._verify_tls(),
        )
        response.raise_for_status()
        info = response.json()
        api = str(info.get("apiUrl") or "")
        if api and self.base_url:
            from urllib.parse import urlparse

            api_parts = urlparse(api)
            base_parts = urlparse(self.base_url)
            if base_parts.hostname in {"127.0.0.1", "localhost"} and api_parts.netloc != base_parts.netloc:
                api = f"{self.base_url.rstrip('/')}{api_parts.path or '/jmap/'}"
        if not api:
            raise StalwartError("mailbox session was not available")
        return api, info if isinstance(info, dict) else {}

    def jmap_user(
        self,
        address: str,
        secret: str,
        using: list[str],
        calls: list[tuple[str, dict, str]],
        *,
        api: str | None = None,
    ) -> list[tuple[str, dict, str]]:
        if not api:
            api, _info = self.jmap_session(address, secret)
        payload = {
            "using": ["urn:ietf:params:jmap:core", *using],
            "methodCalls": [[name, args, cid] for name, args, cid in calls],
        }
        response = requests.post(
            api,
            json=payload,
            auth=(address, secret),
            timeout=30,
            verify=self._verify_tls(),
        )
        response.raise_for_status()
        data = response.json()
        out: list[tuple[str, dict, str]] = []
        for name, result, cid in data.get("methodResponses") or []:
            if name == "error":
                description = ""
                if isinstance(result, dict):
                    description = str(result.get("description") or result.get("type") or "")
                raise StalwartError(description or "mail server rejected the request")
            out.append((str(name), result if isinstance(result, dict) else {}, str(cid)))
        return out

    def push_contact_photo(
        self,
        login: str,
        secret: str,
        target_email: str,
        display_name: str,
        uri: str,
        media_type: str,
        *,
        create: bool,
    ) -> None:
        """Set the Aird portrait on this mailbox's card for target_email."""
        from aird.mail.jscontact import (
            CONTACTS_CAP,
            card_create,
            card_has_email,
            default_address_book,
            media_with_photo,
        )

        api, info = self.jmap_session(login, secret)
        if CONTACTS_CAP not in (info.get("capabilities") or {}):
            raise StalwartError("contacts are not enabled")
        accounts = info.get("primaryAccounts") or {}
        account_id = str(accounts.get(CONTACTS_CAP) or accounts.get("urn:ietf:params:jmap:mail") or "")
        if not account_id:
            raise StalwartError("contact account was not found")
        using = [CONTACTS_CAP]
        found = self.jmap_user(
            login,
            secret,
            using,
            [
                (
                    "ContactCard/query",
                    {"accountId": account_id, "filter": {"email": target_email}},
                    "q",
                ),
                (
                    "ContactCard/get",
                    {
                        "accountId": account_id,
                        "#ids": {"resultOf": "q", "name": "ContactCard/query", "path": "/ids"},
                        "properties": ["id", "emails", "media"],
                    },
                    "g",
                ),
            ],
            api=api,
        )
        cards = []
        for name, result, _cid in found:
            if name == "ContactCard/get":
                cards = [item for item in (result.get("list") or []) if isinstance(item, dict)]
        matches = []
        for card in cards:
            if not card.get("id"):
                continue
            if card.get("emails") and not card_has_email(card, target_email):
                continue
            matches.append(card)
        if matches:
            update = {
                str(card["id"]): {"media": media_with_photo(card.get("media"), uri, media_type)}
                for card in matches
            }
            saved = self.jmap_user(
                login,
                secret,
                using,
                [("ContactCard/set", {"accountId": account_id, "update": update}, "s")],
                api=api,
            )
            _raise_contact_set(saved, "notUpdated")
            return
        if not create:
            return
        books = self.jmap_user(
            login,
            secret,
            using,
            [("AddressBook/get", {"accountId": account_id}, "b")],
            api=api,
        )
        book_list = []
        for name, result, _cid in books:
            if name == "AddressBook/get":
                book_list = [item for item in (result.get("list") or []) if isinstance(item, dict)]
        book_id = default_address_book(book_list)
        if not book_id:
            created_books = self.jmap_user(
                login,
                secret,
                using,
                [("AddressBook/set", {"accountId": account_id, "create": {"b1": {"name": "Contacts"}}}, "c")],
                api=api,
            )
            book_id = _created_id(created_books, "b1")
        if not book_id:
            raise StalwartError("address book was not found")
        created = self.jmap_user(
            login,
            secret,
            using,
            [
                (
                    "ContactCard/set",
                    {
                        "accountId": account_id,
                        "create": {"c1": card_create(book_id, target_email, display_name, uri, media_type)},
                    },
                    "s",
                )
            ],
            api=api,
        )
        _raise_contact_set(created, "notCreated")
        if not _created_id(created, "c1"):
            raise StalwartError("contact card was not created")

    def list_attachments(self, address: str, secret: str) -> list[dict]:
        api, info = self.jmap_session(address, secret)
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
                        "properties": ["id", "subject", "receivedAt", "from", "attachments"],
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
            verify=self._verify_tls(),
        )
        response.raise_for_status()
        data = response.json()
        files = []
        for name, result, _cid in data.get("methodResponses") or []:
            if name != "Email/get" or not isinstance(result, dict):
                continue
            for item in result.get("list") or []:
                subject = str(item.get("subject") or "")
                sender_email = ""
                sender_name = ""
                from_list = item.get("from") or []
                if isinstance(from_list, list) and from_list and isinstance(from_list[0], dict):
                    sender_email = str(from_list[0].get("email") or "").strip()
                    sender_name = str(from_list[0].get("name") or "").strip()
                for attachment in item.get("attachments") or []:
                    filename = str(attachment.get("name") or "attachment")
                    blob_id = str(attachment.get("blobId") or attachment.get("partId") or "")
                    files.append(
                        {
                            "name": filename,
                            "subject": subject,
                            "size": int(attachment.get("size") or 0),
                            "from_email": sender_email,
                            "from_name": sender_name or sender_email,
                            "email_id": str(item.get("id") or ""),
                            "blob_id": blob_id,
                            "received_at": str(item.get("receivedAt") or ""),
                        }
                    )
        return files

    def _query_ids(self, method: str, arguments: dict) -> list[str]:
        result = self.call(method, arguments)
        return [str(item) for item in (result.get("ids") or [])]


def _strings(value) -> list[str]:
    """Every string in *value* (a list, a JMAP set or objects), keys of sets included."""
    out: list[str] = []
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for key, item in value.items():
            if item is True:
                out.append(str(key))
            else:
                out.extend(_strings(item))
    elif isinstance(value, list):
        for item in value:
            out.extend(_strings(item))
    return out


def _names(value) -> list[str]:
    """A JMAP set (``{"a": true}``) or list as sorted strings."""
    if isinstance(value, dict):
        return sorted(str(k) for k, v in value.items() if v)
    if isinstance(value, list):
        return sorted(str(v) for v in value if v)
    return []


def _created_id(responses: list[tuple[str, dict, str]], key: str) -> str:
    for _name, result, _cid in responses:
        created = result.get("created") if isinstance(result, dict) else None
        if isinstance(created, dict) and isinstance(created.get(key), dict):
            return str(created[key].get("id") or "")
    return ""


def _raise_contact_set(responses: list[tuple[str, dict, str]], field: str) -> None:
    for _name, result, _cid in responses:
        failed = result.get(field) if isinstance(result, dict) else None
        if not isinstance(failed, dict) or not failed:
            continue
        first = next(iter(failed.values()))
        description = ""
        if isinstance(first, dict):
            description = str(first.get("description") or first.get("type") or "")
        raise StalwartError(description or "contact card was not saved")


def client_from_env() -> Stalwart | None:
    if not stalwart_url() or not stalwart_token():
        return None
    return Stalwart(stalwart_url(), stalwart_token())
