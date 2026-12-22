"""The switch on Stalwart: register the person's public key and set ``encryptionAtRest``.

Everything goes through Aird's own admin path: :func:`admin_client` is the
mail package's (``aird.next.mail.creds._admin_client``: the configured
Stalwart URL and admin token, refused on a staging Aird unless the Stalwart is
the staging one). The calls are blocking HTTP, so :func:`turn_on` and
:func:`turn_off` run them in a thread. Nothing here is called while the
``e2ee`` flag is off (the routes answer 404 first).

What Stalwart 1.2 does (docs: stalw.art/docs/encryption/at-rest, /pgp,
/ref/object/public-key, /ref/object/account):

* A ``PublicKey`` object belongs to one account; ``Account.encryptionAtRest``
  is ``{"@type":"Disabled"}`` or ``{"@type":"Enabled", publicKey, …}``.
* It encrypts mail stored after the change only (delivered mail always,
  appended mail with ``encryptOnAppend``). Turning it off leaves encrypted
  mail encrypted. Subject, From, To, Cc and Date stay readable.
* OpenPGP v4 and v6 keys: RSA, NIST ECDH, X25519 (legacy and RFC 9580),
  X448, and ML-KEM-768+X25519 / ML-KEM-1024+X448 (RFC 9980, since 1.0.2).
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)


class AtRestError(Exception):
    """``code``: ``unavailable`` (no admin path), ``rejected`` (Stalwart refused the key), ``mismatch``, ``failed``."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail or code


@dataclass
class Registered:
    """What Stalwart made of the key Aird registered."""

    key_id: str
    key_type: str = ""
    fingerprints: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    capabilities: list[str] = field(default_factory=list)


def admin_client() -> Any:
    """Aird's Stalwart admin client, or None (not configured, or a staging Aird pointed elsewhere)."""
    from aird.next.mail.creds import _admin_client

    return _admin_client()


def _hex(text: str) -> str:
    return "".join(ch for ch in str(text).lower() if ch in "0123456789abcdef")


def _mismatch(ours: str, theirs: list[str]) -> bool:
    """True only when Stalwart names fingerprints and ours isn't one of them.

    The shape of ``PublicKey.fingerprints`` isn't pinned down in the docs, so
    anything that doesn't look like a fingerprint (32+ hex digits) is ignored
    rather than taken as a mismatch.
    """
    want = _hex(ours)
    seen = [_hex(item) for item in theirs if len(_hex(item)) >= 32 and len(_hex(item)) == len(str(item).replace(" ", "").replace(":", ""))]
    return bool(seen) and want not in seen


def _register(client: Any, account_id: str, armored: str, fingerprint: str, old_key_id: str) -> Registered:
    from aird.mail.stalwart import PublicKeyRejected, StalwartError

    try:
        key_id = client.create_public_key(account_id, armored)
    except PublicKeyRejected as exc:
        raise AtRestError("rejected", str(exc)) from None
    except StalwartError as exc:
        raise AtRestError("failed", str(exc)) from None
    info = client.public_key(account_id, key_id) or {}
    got = Registered(
        key_id=key_id,
        key_type=str(info.get("keyType") or ""),
        fingerprints=list(info.get("fingerprints") or []),
        warnings=list(info.get("warnings") or []),
        capabilities=list(info.get("capabilities") or []),
    )
    problem = ""
    if _mismatch(fingerprint, got.fingerprints):
        problem = "mismatch"
    elif "unusable" in got.warnings:
        problem = "rejected"
    if problem:
        _quietly_destroy(client, account_id, key_id)
        raise AtRestError(problem, "the mail server read a different key" if problem == "mismatch" else "unusable")
    if old_key_id and old_key_id != key_id:
        # One PublicKey per person: the old one would be a second key every message is encrypted to.
        _quietly_destroy(client, account_id, old_key_id)
    return got


def _quietly_destroy(client: Any, account_id: str, key_id: str) -> None:
    try:
        client.destroy_public_key(account_id, key_id)
    except Exception:  # noqa: BLE001 - best effort; a leftover key only adds a recipient
        logger.warning("mail e2ee: public key %s on %s was not removed", key_id, account_id, exc_info=True)


def _turn_on(account_id: str, armored: str, fingerprint: str, reuse: tuple[str, str]) -> Registered:
    from aird.mail.stalwart import StalwartError

    client = admin_client()
    if client is None:
        raise AtRestError("unavailable", "the mail server admin API is not available")
    reuse_id, reuse_fp = reuse
    got: Registered | None = None
    if reuse_id and reuse_fp == fingerprint:
        try:
            info = client.public_key(account_id, reuse_id)
        except StalwartError:
            info = None
        if info:
            got = Registered(key_id=reuse_id, key_type=str(info.get("keyType") or ""),
                             fingerprints=list(info.get("fingerprints") or []),
                             warnings=list(info.get("warnings") or []),
                             capabilities=list(info.get("capabilities") or []))
    if got is None:
        got = _register(client, account_id, armored, fingerprint, reuse_id)
    try:
        client.set_encryption_at_rest(account_id, got.key_id)
    except StalwartError as exc:
        raise AtRestError("failed", str(exc)) from None
    return got


def _turn_off(account_id: str) -> None:
    from aird.mail.stalwart import StalwartError

    client = admin_client()
    if client is None:
        raise AtRestError("unavailable", "the mail server admin API is not available")
    try:
        client.set_encryption_at_rest(account_id, None)
    except StalwartError as exc:
        raise AtRestError("failed", str(exc)) from None


async def turn_on(account_id: str, armored: str, fingerprint: str, *, reuse: tuple[str, str] = ("", "")) -> Registered:
    """Register the key (or reuse *reuse* = (PublicKey id, fingerprint)) and turn encryption at rest on."""
    return await asyncio.to_thread(_turn_on, account_id, armored, fingerprint, reuse)


async def turn_off(account_id: str) -> None:
    """Back to ``{"@type": "Disabled"}``: mail stored from now on is readable again."""
    await asyncio.to_thread(_turn_off, account_id)


def available() -> bool:
    try:
        return admin_client() is not None
    except Exception:  # noqa: BLE001
        return False
