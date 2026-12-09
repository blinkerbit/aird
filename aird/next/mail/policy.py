"""What the JMAP gateway lets through: methods, arguments, limits, the session.

Pure functions over plain data, so every rule has a direct test. The method
list comes from ``aird/next/contracts/gateway_allowlist.json`` through
:func:`aird.next.contracts.allowed_jmap_methods`; the argument guards are the
ones that file names, plus refusing their ``#`` result-reference forms (a
back-reference could otherwise smuggle in a value the guard never saw).

Requests are parsed and then re-serialised before forwarding, so what Stalwart
sees is exactly what was checked (duplicate keys and escapes are normalised).
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from aird.next import contracts

CORE = "urn:ietf:params:jmap:core"
GATEWAY_CAPABILITY = "urn:aird:gateway"
API_URL = "/api/mail/jmap"
UPLOAD_URL = "/api/mail/upload/{accountId}/"
DOWNLOAD_URL = "/api/mail/download/{accountId}/{blobId}/{name}?accept={type}"

#: Capability each method needs, most specific prefix first.
METHOD_CAPABILITIES: tuple[tuple[str, str], ...] = (
    ("Core/", CORE),
    ("Blob/copy", CORE),
    ("Blob/", "urn:ietf:params:jmap:blob"),
    ("Mailbox/", "urn:ietf:params:jmap:mail"),
    ("Thread/", "urn:ietf:params:jmap:mail"),
    ("Email/", "urn:ietf:params:jmap:mail"),
    ("SearchSnippet/", "urn:ietf:params:jmap:mail"),
    ("Identity/", "urn:ietf:params:jmap:submission"),
    ("EmailSubmission/", "urn:ietf:params:jmap:submission"),
    ("VacationResponse/", "urn:ietf:params:jmap:vacationresponse"),
    ("SieveScript/", "urn:ietf:params:jmap:sieve"),
    ("Quota/", "urn:ietf:params:jmap:quota"),
    ("AddressBook/", "urn:ietf:params:jmap:contacts"),
    ("ContactCard/parse", "urn:ietf:params:jmap:contacts:parse"),
    ("ContactCard/", "urn:ietf:params:jmap:contacts"),
    ("CalendarEvent/parse", "urn:ietf:params:jmap:calendars:parse"),
    ("CalendarEventNotification/", "urn:ietf:params:jmap:calendars"),
    ("CalendarEvent/", "urn:ietf:params:jmap:calendars"),
    ("Calendar/", "urn:ietf:params:jmap:calendars"),
    ("ParticipantIdentity/", "urn:ietf:params:jmap:calendars"),
    ("Principal/getAvailability", "urn:ietf:params:jmap:principals:availability"),
    ("Principal/", "urn:ietf:params:jmap:principals"),
    ("ShareNotification/", "urn:ietf:params:jmap:principals"),
    ("x:", "urn:stalwart:jmap"),
)

#: Capabilities that carry information but no methods; kept so sharing works.
INFO_CAPABILITIES = frozenset({"urn:ietf:params:jmap:mail:share", "urn:ietf:params:jmap:principals:owner"})

#: The gateway's own ceilings; the session's are used when lower.
OUR_LIMITS: dict[str, int] = {
    "maxCallsInRequest": 16,
    "maxObjectsInGet": 500,
    "maxObjectsInSet": 500,
    "maxSizeRequest": 5_000_000,
    "maxSizeUpload": 50_000_000,
    "maxConcurrentUpload": 4,
    "requestsPerMinute": 300,
}
RATE_BURST = 60
MAX_CALL_ID = 128
MAX_USING = 32


class GatewayRefusal(Exception):
    """The gateway itself refuses; answered with a ``GatewayError`` body."""

    def __init__(
        self,
        type_: str,
        status: int,
        detail: str,
        *,
        method: str | None = None,
        retry_after: float | None = None,
    ) -> None:
        super().__init__(detail)
        self.type = type_
        self.status = status
        self.detail = detail
        self.method = method
        self.retry_after = retry_after

    def body(self) -> dict[str, Any]:
        out: dict[str, Any] = {"type": self.type, "status": self.status, "detail": self.detail[:1024]}
        if self.method:
            out["method"] = self.method[:128]
        return out


def forbidden_method(method: str) -> GatewayRefusal:
    return GatewayRefusal("urn:aird:gateway:forbiddenMethod", 403, f"{method} is not available here", method=method)


def forbidden_argument(method: str, detail: str) -> GatewayRefusal:
    return GatewayRefusal("urn:aird:gateway:forbiddenArgument", 403, detail, method=method)


def too_large(detail: str, method: str | None = None) -> GatewayRefusal:
    return GatewayRefusal("urn:aird:gateway:tooLarge", 413, detail, method=method)


def capability_of(method: str) -> str | None:
    for prefix, capability in METHOD_CAPABILITIES:
        if method == prefix or method.startswith(prefix) and prefix.endswith(("/", ":")):
            return capability
    return None


def allowed_methods() -> frozenset[str]:
    return contracts.allowed_jmap_methods()


def allowed_capabilities(methods: Iterable[str] | None = None) -> frozenset[str]:
    caps = {CORE, *INFO_CAPABILITIES}
    for method in allowed_methods() if methods is None else methods:
        capability = capability_of(method)
        if capability:
            caps.add(capability)
    return frozenset(caps)


def compute_limits(core: Mapping[str, Any] | None) -> dict[str, int]:
    """``GatewayLimits``: ours, lowered to Stalwart's where it is stricter."""
    limits = dict(OUR_LIMITS)
    for key in ("maxCallsInRequest", "maxObjectsInGet", "maxObjectsInSet", "maxSizeRequest",
                "maxSizeUpload", "maxConcurrentUpload"):
        theirs = (core or {}).get(key)
        if isinstance(theirs, int) and not isinstance(theirs, bool) and theirs >= 1:
            limits[key] = min(limits[key], theirs)
    return limits


def rewrite_session(raw: Mapping[str, Any], limits: Mapping[str, int] | None = None) -> dict[str, Any]:
    """Stalwart's session as the browser may see it.

    Gateway URLs, no ``eventSourceUrl`` (the live bridge does that job), only
    capabilities some allowed method needs (plus sharing information), core
    limits lowered to the gateway's, and ``urn:aird:gateway`` with
    ``GatewayLimits``.
    """
    keep = allowed_capabilities()
    raw_caps = raw.get("capabilities") or {}
    limits = dict(limits or compute_limits(raw_caps.get(CORE)))
    caps: dict[str, Any] = {}
    for name, value in raw_caps.items():
        if name not in keep:
            continue
        if name == CORE:
            core = dict(value or {})
            for key in ("maxCallsInRequest", "maxObjectsInGet", "maxObjectsInSet", "maxSizeRequest",
                        "maxSizeUpload", "maxConcurrentUpload"):
                core[key] = limits[key]
            core["maxConcurrentRequests"] = min(int(core.get("maxConcurrentRequests") or 4), 4)
            value = core
        caps[name] = value
    caps.setdefault(CORE, {key: limits[key] for key in limits if key != "requestsPerMinute"})
    caps[GATEWAY_CAPABILITY] = limits
    accounts: dict[str, Any] = {}
    for account_id, account in (raw.get("accounts") or {}).items():
        if not isinstance(account, Mapping):
            continue
        accounts[str(account_id)] = {
            "name": str(account.get("name") or ""),
            "isPersonal": bool(account.get("isPersonal")),
            "isReadOnly": bool(account.get("isReadOnly")),
            "accountCapabilities": {
                cap: val for cap, val in (account.get("accountCapabilities") or {}).items() if cap in keep
            },
        }
    primary = {cap: str(acc) for cap, acc in (raw.get("primaryAccounts") or {}).items() if cap in keep}
    return {
        "capabilities": caps,
        "accounts": accounts,
        "primaryAccounts": primary,
        "username": str(raw.get("username") or ""),
        "apiUrl": API_URL,
        "downloadUrl": DOWNLOAD_URL,
        "uploadUrl": UPLOAD_URL,
        "state": str(raw.get("state") or ""),
    }


@dataclass
class CheckedRequest:
    body: dict[str, Any]
    #: Blob/upload calls whose created ids must be recorded (call ids).
    blob_uploads: list[str]
    methods: list[str]


def _count(value: Any) -> int:
    if isinstance(value, (list, dict)):
        return len(value)
    return 0


def check_request(
    data: Any,
    *,
    limits: Mapping[str, int],
    owns_blob: Callable[[str], bool],
    session_accounts: Iterable[str] | None,
    methods: frozenset[str] | None = None,
) -> CheckedRequest:
    """Check a JMAP request against the allowlist, guards and limits.

    Raises :class:`GatewayRefusal`, or ``ValueError`` when it is not a JMAP
    request at all. Returns the normalised request to forward.
    """
    allowed = allowed_methods() if methods is None else methods
    if not isinstance(data, dict):
        raise ValueError("not a JMAP request")
    using = data.get("using")
    calls = data.get("methodCalls")
    if not isinstance(using, list) or not all(isinstance(u, str) for u in using) or len(using) > MAX_USING:
        raise ValueError("using must be a list of strings")
    if not isinstance(calls, list):
        raise ValueError("methodCalls must be a list")
    if len(calls) > limits["maxCallsInRequest"]:
        raise too_large(f"at most {limits['maxCallsInRequest']} method calls per request (maxCallsInRequest)")
    keep_caps = allowed_capabilities(allowed)
    clean_using = [CORE] + [u for u in dict.fromkeys(using) if u in keep_caps and u != CORE]
    created_ids = data.get("createdIds")
    if created_ids is not None and (
        not isinstance(created_ids, dict) or not all(isinstance(v, str) for v in created_ids.values())
    ):
        raise ValueError("createdIds must map ids to ids")
    clean_calls: list[list[Any]] = []
    blob_uploads: list[str] = []
    blob_creations: set[str] = set()
    names: list[str] = []
    accounts = set(session_accounts or ())
    for item in calls:
        if not isinstance(item, list) or len(item) != 3:
            raise ValueError("each method call is [name, arguments, callId]")
        name, args, call_id = item
        if not isinstance(name, str) or not isinstance(args, dict) or not isinstance(call_id, str):
            raise ValueError("each method call is [name, arguments, callId]")
        if len(call_id) > MAX_CALL_ID:
            raise ValueError("callId is too long")
        if name not in allowed:
            raise forbidden_method(name)
        _check_limits(name, args, limits)
        _check_guards(name, args, owns_blob=owns_blob, accounts=accounts, blob_creations=blob_creations)
        if name == "Blob/upload":
            blob_uploads.append(call_id)
            create = args.get("create")
            if isinstance(create, dict):
                blob_creations.update(str(k) for k in create)
        clean_calls.append([name, args, call_id])
        names.append(name)
    body: dict[str, Any] = {"using": clean_using, "methodCalls": clean_calls}
    if created_ids is not None:
        body["createdIds"] = created_ids
    return CheckedRequest(body=body, blob_uploads=blob_uploads, methods=names)


def _check_limits(name: str, args: Mapping[str, Any], limits: Mapping[str, int]) -> None:
    verb = name.rsplit("/", 1)[-1]
    max_get, max_set = limits["maxObjectsInGet"], limits["maxObjectsInSet"]
    if verb in ("get", "lookup") and _count(args.get("ids")) > max_get:
        raise too_large(f"at most {max_get} ids per get (maxObjectsInGet)", name)
    if name == "SearchSnippet/get" and _count(args.get("emailIds")) > max_get:
        raise too_large(f"at most {max_get} ids per get (maxObjectsInGet)", name)
    if verb == "set":
        total = _count(args.get("create")) + _count(args.get("update")) + _count(args.get("destroy"))
        if total > max_set:
            raise too_large(f"at most {max_set} changes per set (maxObjectsInSet)", name)
    if verb in ("copy", "upload") and _count(args.get("create")) > max_set:
        raise too_large(f"at most {max_set} objects per {verb} (maxObjectsInSet)", name)
    if name == "Email/import" and _count(args.get("emails")) > max_set:
        raise too_large(f"at most {max_set} emails per import (maxObjectsInSet)", name)
    if name == "Blob/copy" and _count(args.get("blobIds")) > max_set:
        raise too_large(f"at most {max_set} blobs per copy (maxObjectsInSet)", name)
    if verb == "parse" and _count(args.get("blobIds")) > max_get:
        raise too_large(f"at most {max_get} blobs per parse (maxObjectsInGet)", name)


def _check_guards(
    name: str,
    args: Mapping[str, Any],
    *,
    owns_blob: Callable[[str], bool],
    accounts: set[str],
    blob_creations: set[str],
) -> None:
    if name == "Mailbox/set":
        if "#onDestroyRemoveEmails" in args:
            raise forbidden_argument(name, "onDestroyRemoveEmails may not be a result reference")
        if args.get("onDestroyRemoveEmails") not in (None, False):
            raise forbidden_argument(name, "onDestroyRemoveEmails must be absent or false; move mail to Trash first")
    elif name == "Email/import":
        if "#emails" in args:
            raise forbidden_argument(name, "emails may not be a result reference")
        emails = args.get("emails")
        if not isinstance(emails, dict):
            return  # Stalwart answers invalidArguments itself
        for creation_id, spec in emails.items():
            if not isinstance(spec, dict):
                continue
            if any(key.startswith("#") for key in spec):
                raise forbidden_argument(name, f"emails/{creation_id} may not use result references")
            blob_id = spec.get("blobId")
            if not isinstance(blob_id, str):
                continue
            if blob_id.startswith("#"):
                if blob_id[1:] not in blob_creations:
                    raise forbidden_argument(name, "only blobs uploaded through this gateway can be imported")
            elif not owns_blob(blob_id):
                raise forbidden_argument(name, "only blobs uploaded through this gateway can be imported")
    elif name == "SieveScript/set":
        # One script is active per account, and Aird's mail rules are Stalwart's
        # "managed" script: activating a client script, or deactivating the
        # active one (checked on 1.2.2), switches the rules off. Rules go
        # through x:MailRule.
        if "onSuccessActivateScript" in args or "#onSuccessActivateScript" in args:
            raise forbidden_argument(
                name, "onSuccessActivateScript must be absent; it would switch off your mail rules")
        if "#onSuccessDeactivateScript" in args or args.get("onSuccessDeactivateScript") not in (None, False):
            raise forbidden_argument(
                name, "onSuccessDeactivateScript must be absent or false; it would switch off your mail rules")
    elif name == "Blob/copy":
        for key in ("fromAccountId", "accountId"):
            if f"#{key}" in args:
                raise forbidden_argument(name, f"{key} may not be a result reference")
            value = args.get(key)
            if not isinstance(value, str) or value not in accounts:
                raise forbidden_argument(name, f"{key} must be an account in your session")


class RateLimiter:
    """Token bucket per person, per worker (like Aird's transfer limits).

    Stalwart's own ``maxConcurrentRequests`` per account is the global backstop.
    """

    def __init__(self, per_minute: int, burst: int = RATE_BURST) -> None:
        self.rate = max(per_minute, 1) / 60.0
        self.burst = float(max(burst, 1))
        self._buckets: dict[str, tuple[float, float]] = {}

    def take(self, key: str, now: float | None = None) -> float:
        """0 when allowed now, else the seconds until a request would be."""
        now = time.monotonic() if now is None else now
        tokens, updated = self._buckets.get(key, (self.burst, now))
        tokens = min(self.burst, tokens + (now - updated) * self.rate)
        if tokens >= 1.0:
            self._buckets[key] = (tokens - 1.0, now)
            return 0.0
        self._buckets[key] = (tokens, now)
        return (1.0 - tokens) / self.rate

    def forget_idle(self, older_than_s: float = 600.0) -> None:
        now = time.monotonic()
        for key, (_tokens, updated) in list(self._buckets.items()):
            if now - updated > older_than_s:
                self._buckets.pop(key, None)
