"""JMAP as an Aird person, on Stalwart: their calendars, events and uploads.

The person is reached with their hidden "Aird" app password (the ``mailboxes``
row), never the admin token, through the blocking client in
``aird/mail/stalwart.py``; callers run it in a thread pool so the IO loop never
waits on the network. Every request first passes the staging guard
(``aird.next.core.staging.stalwart_allowed``).

Booking's host calendar, busy times and ICS feeds all go through
:class:`PersonJmap`.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, TypeVar
from urllib.parse import quote, urlparse

CORE = "urn:ietf:params:jmap:core"
CALENDARS = "urn:ietf:params:jmap:calendars"
PARSE = "urn:ietf:params:jmap:calendars:parse"
PRINCIPALS = "urn:ietf:params:jmap:principals"
AVAILABILITY = "urn:ietf:params:jmap:principals:availability"
USING = [CALENDARS, PRINCIPALS]

T = TypeVar("T")


class JmapError(RuntimeError):
    """The person's calendar could not be used. ``reason`` is a short code for logs and replies."""

    def __init__(self, reason: str, message: str = "") -> None:
        super().__init__(message or reason)
        self.reason = reason


@dataclass
class Session:
    api: str
    upload_url: str
    account_id: str
    principal_id: str
    default_calendar: str
    calendar_zone: str | None
    max_get: int
    max_set: int
    max_calls: int
    fetched: float
    accounts: tuple[str, ...] = ()
    address: str = field(repr=False, default="")
    secret: str = field(repr=False, default="")
    client: Any = field(repr=False, default=None)


class PersonJmap:
    """Blocking JMAP calls as one person; sessions are cached per address for a few minutes."""

    SESSION_TTL = 600.0

    def __init__(
        self,
        *,
        credentials: Callable[[str], tuple[str, str] | None] | None = None,
        base_url: Callable[[], str] | None = None,
        client_factory: Callable[[str], Any] | None = None,
    ) -> None:
        self._credentials = credentials or mailbox_credentials
        self._base_url = base_url or _stalwart_url
        self._client_factory = client_factory or _client
        self._sessions: dict[str, Session] = {}
        self._lock = threading.Lock()

    # -- reaching the person -------------------------------------------------------

    def target(self, person: str) -> tuple[Any, str, str, str]:
        """(client, address, secret, base URL) for *person*, after the staging guard."""
        from aird.next.core.staging import stalwart_allowed

        url = self._base_url()
        if not url:
            raise JmapError("not_configured", "the mail server is not configured")
        if not stalwart_allowed(url):
            raise JmapError("staging_guard", "this staging Aird may not use that mail server")
        found = self._credentials(person)
        if not found or not found[0] or not found[1]:
            raise JmapError("no_mailbox", "this person has no mailbox credential")
        address, secret = found
        return self._client_factory(url), address, secret, url

    def address(self, person: str) -> str:
        found = self._credentials(person)
        return str(found[0]) if found else ""

    def session(self, person: str, *, fresh: bool = False) -> Session:
        client, address, secret, base = self.target(person)
        with self._lock:
            cached = self._sessions.get(address)
        if cached and not fresh and time.monotonic() - cached.fetched < self.SESSION_TTL:
            cached.client, cached.secret = client, secret
            return cached
        api, info = self._guard(address, lambda: client.jmap_session(address, secret))
        primary = info.get("primaryAccounts") or {}
        account_id = str(primary.get(CALENDARS) or "")
        if not account_id:
            raise JmapError("no_calendar", "calendars are not enabled for this person")
        caps = ((info.get("accounts") or {}).get(account_id) or {}).get("accountCapabilities") or {}
        principal = str(
            (caps.get(PRINCIPALS) or {}).get("currentUserPrincipalId")
            or (caps.get("urn:ietf:params:jmap:principals:owner") or {}).get("principalId")
            or account_id
        )
        core = (info.get("capabilities") or {}).get(CORE) or {}
        session = Session(
            api=api,
            upload_url=_local_url(str(info.get("uploadUrl") or ""), base),
            account_id=account_id,
            principal_id=principal,
            default_calendar="",
            calendar_zone=None,
            max_get=_positive(core.get("maxObjectsInGet"), 500),
            max_set=_positive(core.get("maxObjectsInSet"), 500),
            max_calls=_positive(core.get("maxCallsInRequest"), 16),
            fetched=time.monotonic(),
            accounts=tuple(sorted(str(key) for key in (info.get("accounts") or {}))),
            address=address,
            secret=secret,
            client=client,
        )
        calendars = self.request(session, [("Calendar/get", {"accountId": account_id}, "c")])
        items = [c for c in (calendars.get("Calendar/get") or {}).get("list") or [] if isinstance(c, dict)]
        default = next((c for c in items if c.get("isDefault")), items[0] if items else None)
        if not default:
            raise JmapError("no_calendar", "this person has no calendar")
        session.default_calendar = str(default.get("id"))
        zone = default.get("timeZone")
        session.calendar_zone = zone if isinstance(zone, str) and zone else None
        with self._lock:
            self._sessions[address] = session
        return session

    def forget(self, person: str) -> None:
        address = self.address(person)
        with self._lock:
            self._sessions.pop(address, None)

    # -- requests ----------------------------------------------------------------------

    def run(self, person: str, work: Callable[[Session], T]) -> T:
        """``work(session)``, once more with a fresh session if the server answered oddly."""
        try:
            return work(self.session(person))
        except JmapError as exc:
            if exc.reason != "unavailable":
                raise
            # A stale session (moved account, rotated calendar): one retry with a fresh one.
            return work(self.session(person, fresh=True))

    def replies(self, session: Session, calls: list, *, using: list[str] | None = None) -> list[tuple[str, dict, str]]:
        return self._guard(
            session.address,
            lambda: session.client.jmap_user(session.address, session.secret, using or USING, calls, api=session.api),
        )

    def request(self, session: Session, calls: list, *, using: list[str] | None = None) -> dict[str, dict]:
        """One JMAP request; replies by method name."""
        return {name: result for name, result, _cid in self.replies(session, calls, using=using)}

    def request_by_id(self, session: Session, calls: list, *, using: list[str] | None = None) -> dict[str, dict]:
        """One JMAP request; replies by call id (for several calls of one method)."""
        return {cid: result for _name, result, cid in self.replies(session, calls, using=using)}

    def upload(self, session: Session, data: bytes, content_type: str, *, account_id: str | None = None) -> dict[str, Any]:
        """Upload *data* to the person's (or *account_id*'s) blobs; returns ``{blobId, type, size}``."""
        if not session.upload_url:
            raise JmapError("unavailable", "the mail server offers no upload")
        url = session.upload_url.replace("{accountId}", quote(account_id or session.account_id, safe=""))
        client = session.client
        if hasattr(client, "jmap_upload"):
            sent = self._guard(session.address, lambda: client.jmap_upload(session.address, session.secret, url, data, content_type))
        else:
            sent = self._guard(session.address, lambda: _post_blob(client, session, url, data, content_type))
        if not isinstance(sent, dict) or not sent.get("blobId"):
            raise JmapError("unavailable", "the mail server did not take the upload")
        return {"blobId": str(sent["blobId"]), "type": str(sent.get("type") or content_type), "size": int(sent.get("size") or len(data))}

    def _guard(self, address: str, fn: Callable[[], Any]) -> Any:
        """Run one blocking call, turning its failures into JmapError."""
        import requests

        from aird.mail.stalwart import StalwartError

        try:
            return fn()
        except requests.HTTPError as exc:
            status = getattr(exc.response, "status_code", 0)
            with self._lock:
                self._sessions.pop(address, None)
            if status in (401, 403):
                raise JmapError("credential_rejected", "the mail server refused the credential") from exc
            if status == 413:
                raise JmapError("too_large", "the mail server refused the size") from exc
            raise JmapError("unavailable", f"mail server answered {status}") from exc
        except (requests.ConnectionError, requests.Timeout) as exc:
            raise JmapError("unreachable", "the mail server did not answer") from exc
        except StalwartError as exc:
            raise JmapError("rejected", str(exc)) from exc
        except (ValueError, KeyError, TypeError) as exc:  # unreadable reply
            raise JmapError("unavailable", "the mail server sent an unreadable reply") from exc


def _post_blob(client: Any, session: Session, url: str, data: bytes, content_type: str) -> dict:
    import requests

    verify = client._verify_tls() if hasattr(client, "_verify_tls") else True
    response = requests.post(
        url, data=data, headers={"Content-Type": content_type}, auth=(session.address, session.secret), timeout=60, verify=verify
    )
    response.raise_for_status()
    return response.json()


def _local_url(url: str, base: str) -> str:
    """*url* on *base* when Aird talks to Stalwart on loopback but Stalwart names its public host."""
    if not url or not base:
        return url
    found, home = urlparse(url), urlparse(base)
    if home.hostname in {"127.0.0.1", "localhost"} and found.netloc != home.netloc:
        return f"{base.rstrip('/')}{found.path}"
    return url


def _positive(value: Any, default: int) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else default


def _stalwart_url() -> str:
    from aird.mail.settings import stalwart_url

    return stalwart_url()


def _client(url: str) -> Any:
    from aird.mail.stalwart import Stalwart

    # jmap_session / jmap_user authenticate as the person; no admin token is used.
    return Stalwart(url, "")


def mailbox_credentials(person: str) -> tuple[str, str] | None:
    """The person's mailbox address and hidden Aird app password, from the ``mailboxes`` table."""
    from aird.mail.identity import delivery_mailbox
    from aird.next.calendar import db

    with db.session() as conn:
        row = delivery_mailbox(conn, person)
    if not row:
        return None
    return str(row.get("address") or ""), str(row.get("service_secret") or "")
