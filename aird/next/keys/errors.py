"""Errors the keys package raises. They are :class:`~aird.next.core.http.ApiError`\\ s, so
a :class:`~aird.next.core.http.NextJsonHandler` answers them as ``{error: code, …}`` as they are.

Codes (``docs/e2ee-api.md`` §1.3 and §7, plus the ones this build adds):

* 401 ``device_removed``: the ``X-Aird-Device`` header names a removed device.
* 403 ``not_member``, ``forbidden`` (``device_required``: an active device must make this call),
  ``admin_only`` (admin recovery's device-signed routes).
* 404 ``not_found``, ``unknown_kind``, ``no_lock`` (admin recovery).
* 409 ``exists``, ``not_on``, ``stale_epoch``, ``not_ready``, ``stale_rev``, ``last_unlock``,
  ``recovery_required``, ``not_empty``, ``removed``, ``not_pending``; admin recovery
  (docs/e2ee-admin-recovery.md): ``admin_key_stale``, ``admin_required``, ``admin_recovery_off``, ``managed``.
* 410 ``expired``, ``revoked`` (public vault links).
* 413 ``too_large``.
* 422 ``malformed`` (detail: which field), ``bad_signature``, ``wrong_key``, ``incomplete``,
  ``missing_wraps``, ``plain_rejected``; admin recovery: ``admin_unlock_missing``,
  ``bad_pattern`` (with ``index``), ``too_many``.
* 429 ``rate_limited``.
"""

from __future__ import annotations

from typing import Any

from aird.next.core.http import ApiError


class KeysError(ApiError):
    """An answer from the keys package (status, code, optional detail and extra fields)."""


def malformed(detail: str) -> KeysError:
    """422 ``malformed``: *detail* names the field that is wrong (``bundle.enc``)."""
    return KeysError(422, "malformed", detail)


def fail(status: int, code: str, detail: str = "", **extra: Any) -> KeysError:
    return KeysError(status, code, detail, extra=extra or None)


class PlainRejected(KeysError):
    """A plain (unsealed) value was written to an end-to-end space: HTTP 422 ``plain_rejected``.

    ``fields`` lists the names whose values were not sealed.
    """

    def __init__(self, space: str, fields: list[str]) -> None:
        super().__init__(422, "plain_rejected", space, extra={"fields": list(fields), "space": space})
        self.space = space
        self.fields = list(fields)
