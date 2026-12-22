"""Mail and Files: attach a file from Files, save an attachment into Files.

Both go through Aird's own file rules, as the signed-in person:

* ``POST /api/mail/files/attach`` ``{"accountId", "path"}`` — the path is resolved
  like the Files section does (mounts, ``@owner/`` tag grants, confinement),
  must be a regular file the person may download (the ``file_download``
  feature and the ``file.download`` access check, since attaching sends the
  file out), at most the session's ``maxSizeUpload``. It is streamed to
  Stalwart's upload endpoint and answers ``201 {"accountId", "blobId",
  "type", "size", "name"}``, ready for ``Email/set`` attachments.
* ``POST /api/mail/files/save`` ``{"accountId", "blobId", "name", "folder"?,
  "type"?}`` — the blob is streamed from Stalwart to a staging file, then moved
  into the person's tree by ``finalize_upload_to_disk``: modify privileges, the
  ``file_upload`` feature, the ``file.write`` access check, destination
  validation (extensions, confinement, read-only mounts), the storage quota
  and the audit log. A name already taken gets `` (1)``, `` (2)`` … Answers
  ``201 {"path", "name", "size"}``. With ``"emailId"`` (and ``"subject"``,
  the message's subject for the tag's origin), the saved file gets the
  automatic tag ``email-attachment``.

Files attached from Files are remembered, so when the message is sent the
sender's file gets ``email-attachment`` too (:mod:`aird.next.mail.autotags`).
"""

from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import posixpath
import tempfile
from typing import Any

from aird.next import flags
from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.mail import accounts, autotags, creds, policy, rawhttp, upstream
from aird.next.mail import db as mail_db

CHUNK = 256 * 1024
DEFAULT_FOLDER = "Mail attachments"
MAX_NAME = 255
limiter = policy.RateLimiter(120, burst=30)


def _feature(key: str) -> bool:
    from aird.utils.util import is_feature_enabled

    return bool(is_feature_enabled(key, True))


class _FilesTool(NextJsonHandler):
    flag = flags.MAIL_GATEWAY
    plugin = "mail"
    max_body_bytes = 16 * 1024

    def take_rate(self) -> None:
        wait = limiter.take(self.username)
        if wait > 0:
            raise ApiError(429, "rate_limited", retry_after=round(wait, 1))

    async def credential(self) -> creds.Credential:
        try:
            return await creds.get(self.db_conn, self.username)
        except creds.CredentialError as exc:
            if exc.code == "no_mailbox":
                raise ApiError(404, "not_found", "no_mailbox") from None
            raise ApiError(503, "unavailable", exc.code, retry_after=60) from None

    def rejected(self, exc: upstream.Unauthorized) -> ApiError:
        creds.reject(self.db_conn, exc.cred, source="mail_files")
        upstream.sessions.drop(exc.cred.username)
        return ApiError(503, "unavailable", "credential_rejected")

    def upstream_failed(self, exc: upstream.UpstreamError) -> ApiError:
        mail_db.record_event(self.db_conn, "mail_files", f"upstream_{exc.code}", username=self.username,
                             detail=exc.detail)
        return ApiError(503, "unavailable", "mail_server", retry_after=5)

    async def limits(self, cred: creds.Credential) -> dict[str, int]:
        try:
            raw = await upstream.sessions.get(cred)
        except upstream.Unauthorized as exc:
            raise self.rejected(exc) from None
        except upstream.UpstreamError as exc:
            raise self.upstream_failed(exc) from None
        return policy.compute_limits((raw.get("capabilities") or {}).get(policy.CORE))

    def denied_by_policy(self, action: str, rel: str, size: int | None) -> bool:
        decision = self.check_access(action, resource_path=rel, resource_size=size)
        return decision is not None and decision.is_deny

    def ids(self, data: dict[str, Any], *keys: str) -> list[str]:
        out = []
        for key in keys:
            value = data.get(key)
            if not isinstance(value, str) or not upstream.ID_RE.match(value):
                raise ApiError(400, "bad_request", f"{key} is required")
            out.append(value)
        return out


class AttachHandler(_FilesTool):
    async def post(self) -> None:
        from aird.core.security import is_within_root
        from aird.core.user_storage import VAULT_REFUSED, is_vault_rel, vault_refused_body
        from aird.handlers.base_handler import resolve_handler_rel

        data = self.json_body()
        (account_id,) = self.ids(data, "accountId")
        rel = data.get("path")
        if not isinstance(rel, str) or not rel.strip() or len(rel) > 4096:
            raise ApiError(400, "bad_request", "path is required")
        if not _feature("file_download"):
            raise ApiError(403, "forbidden", "file_download_disabled")
        if is_vault_rel(rel.strip().strip("/")):
            # Encrypted storage: the server holds only ciphertext, so it can't attach the file.
            raise ApiError(403, VAULT_REFUSED, vault_refused_body(VAULT_REFUSED)["detail"], extra={"feature": "attach"})
        self.take_rate()
        abspath, confine = resolve_handler_rel(self, rel)
        if not abspath or not confine or not is_within_root(abspath, confine):
            raise ApiError(403, "forbidden", "path")
        if not os.path.isfile(abspath):
            raise ApiError(404, "not_found")
        size = os.path.getsize(abspath)
        if self.denied_by_policy("file.download", rel.strip("/"), size):
            raise ApiError(403, "forbidden", "policy")
        cred = await self.credential()
        limits = await self.limits(cred)
        if size > limits["maxSizeUpload"]:
            raise ApiError(413, "too_large", f"attachments are limited to {limits['maxSizeUpload']} bytes")
        name = os.path.basename(abspath)
        kind = mimetypes.guess_type(name)[0] or "application/octet-stream"
        handle = await asyncio.to_thread(open, abspath, "rb")

        async def producer(write: Any) -> None:
            sent = 0
            while sent < size:
                chunk = await asyncio.to_thread(handle.read, min(CHUNK, size - sent))
                if not chunk:
                    raise OSError("the file got shorter while it was being attached")
                sent += len(chunk)
                await write(chunk)

        try:
            response = await upstream.fetch(
                cred, "POST", upstream.upload_path(account_id),
                headers={"Content-Type": kind, "Content-Length": str(size)},
                body_producer=producer, request_timeout=600.0,
            )
        except upstream.Unauthorized as exc:
            raise self.rejected(exc) from None
        except upstream.UpstreamError as exc:
            raise self.upstream_failed(exc) from None
        finally:
            await asyncio.to_thread(handle.close)
        if response.code == 413:
            raise ApiError(413, "too_large")
        if response.code in (403, 404):
            raise ApiError(403, "forbidden", "account")
        if response.code not in (200, 201):
            raise self.upstream_failed(upstream.UpstreamError("unavailable", f"upload answered {response.code}"))
        try:
            answer = json.loads(response.body or b"{}")
        except ValueError:
            raise self.upstream_failed(upstream.UpstreamError("bad_response", "upload answer is not JSON")) from None
        blob_id = str(answer.get("blobId") or "")
        accounts.record_blobs(self.db_conn, self.username, account_id, [blob_id])
        sent_size = int(answer.get("size") or size)
        autotags.record_attached(self.db_conn, self.username, account_id, blob_id, rel.strip("/"), name, sent_size)
        self.send_json({"accountId": account_id, "blobId": blob_id, "type": kind,
                        "size": sent_size, "name": name}, status=201)


def _clean_name(name: Any) -> str:
    if not isinstance(name, str):
        return ""
    name = name.replace("\\", "/").rsplit("/", 1)[-1].strip().strip(".")
    name = "".join(ch for ch in name if ch >= " " and ch not in '<>:"|?*')
    return name[:MAX_NAME]


def _numbered(name: str, n: int) -> str:
    stem, ext = os.path.splitext(name)
    return f"{stem} ({n}){ext}"


class SaveHandler(_FilesTool):
    async def post(self) -> None:
        from aird.core.browse_paths import mounts_for_username
        from aird.handlers.base_handler import get_user_root, get_username_string_for_db
        from aird.handlers.file_op_handlers import _validate_upload_destination, finalize_upload_to_disk
        import aird.constants as constants_module

        data = self.json_body()
        account_id, blob_id = self.ids(data, "accountId", "blobId")
        email_id = data.get("emailId")
        if email_id is not None and (not isinstance(email_id, str) or not upstream.ID_RE.match(email_id)):
            raise ApiError(400, "bad_request", "emailId")
        subject = data.get("subject")
        subject = subject[:300] if isinstance(subject, str) else ""
        name = _clean_name(data.get("name"))
        if not name:
            raise ApiError(400, "bad_request", "name is required")
        folder = data.get("folder", DEFAULT_FOLDER)
        if not isinstance(folder, str) or len(folder) > 1024:
            raise ApiError(400, "bad_request", "folder")
        folder = posixpath.normpath("/" + folder.replace("\\", "/")).strip("/")
        if not self.has_modify_privileges():
            raise ApiError(403, "forbidden", "read_only")
        if not _feature("file_upload"):
            raise ApiError(403, "forbidden", "file_upload_disabled")
        self.take_rate()
        user_root = get_user_root(self)
        mounts = mounts_for_username(self.db_conn, get_username_string_for_db(self) or "")
        final_name = None
        for n in range(0, 100):
            candidate = name if n == 0 else _numbered(name, n)
            path, problem = _validate_upload_destination(folder, candidate, user_root, mounts)
            if problem is not None:
                raise ApiError(problem[0] if problem[0] in (400, 403, 413, 415) else 400,
                               "forbidden" if problem[0] == 403 else "bad_request", str(problem[1])[:200])
            if not os.path.exists(path):
                final_name = candidate
                break
        if final_name is None:
            raise ApiError(409, "conflict", "name_taken")
        rel = f"{folder}/{final_name}" if folder else final_name
        if self.denied_by_policy("file.write", rel, None):
            raise ApiError(403, "forbidden", "policy")
        cred = await self.credential()
        url = upstream.checked_base() + upstream.download_path(account_id, blob_id, final_name)
        cap = int(getattr(constants_module, "MAX_FILE_SIZE", 512 * 1024 * 1024))
        fd, temp_path = tempfile.mkstemp(prefix=".aird_up_")
        size = await self._download(cred, url, fd, temp_path, cap)
        try:
            ok, status, message = await asyncio.to_thread(
                finalize_upload_to_disk,
                upload_dir=folder,
                filename=final_name,
                temp_path=temp_path,
                user_root=user_root,
                username=self.username,  # quotas are kept per users.username
                db_conn=self.db_conn,
                quota_service=self.get_service("quota_service"),
                audit_service=self.get_service("audit_service"),
                remote_ip=self.request.remote_ip,
                upload_bytes=size,
            )
        finally:
            if os.path.exists(temp_path):
                os.remove(temp_path)
        if not ok:
            code = {413: "too_large", 403: "forbidden", 415: "bad_request"}.get(status, "unavailable")
            raise ApiError(status if status in (400, 403, 413, 415) else 503, code, str(message)[:200])
        if email_id:
            from aird.next.tags import auto

            auto.apply(self.db_conn, self.username, "email-attachment", "file", rel,
                       autotags.origin_of(account_id, email_id, subject))
        self.send_json({"path": rel, "name": final_name, "size": size}, status=201)

    async def _download(self, cred: creds.Credential, url: str, fd: int, temp_path: str, cap: int) -> int:
        written = {"n": 0, "code": 0}

        def on_headers(code: int, headers: Any) -> None:
            written["code"] = code
            length = headers.get("Content-Length") if code == 200 else None
            if length and length.isdigit() and int(length) > cap:
                raise ApiError(413, "too_large")

        async def write_chunk(chunk: bytes) -> None:
            await asyncio.to_thread(os.write, fd, chunk)

        def on_data(chunk: bytes) -> Any:
            if written["code"] != 200:
                return None
            written["n"] += len(chunk)
            if written["n"] > cap:
                raise ApiError(413, "too_large")
            return write_chunk(chunk)

        stream = None
        try:
            headers = {"Authorization": cred.authorization(), "User-Agent": "Aird-mail-files/1"}
            stream, connection = await rawhttp.open_get(url, headers, verify=upstream.verify_tls(url))
            delegate = rawhttp.Response(on_headers, on_data)
            await rawhttp.read(connection, delegate)
        except ApiError:
            self._drop(fd, temp_path)
            raise
        except Exception as exc:
            self._drop(fd, temp_path)
            raise self.upstream_failed(upstream.UpstreamError("unavailable", str(exc)[:200])) from None
        finally:
            rawhttp.close_quietly(stream)
        os.close(fd)
        if delegate.code == 401:
            os.remove(temp_path)
            raise self.rejected(upstream.Unauthorized(cred))
        if delegate.code in (403, 404):
            os.remove(temp_path)
            raise ApiError(404, "not_found")
        if delegate.code != 200:
            os.remove(temp_path)
            raise self.upstream_failed(upstream.UpstreamError("unavailable", f"download answered {delegate.code}"))
        return written["n"]

    @staticmethod
    def _drop(fd: int, temp_path: str) -> None:
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            os.remove(temp_path)
        except OSError:
            pass


def routes() -> list:
    return [
        (r"/api/mail/files/attach", AttachHandler),
        (r"/api/mail/files/save", SaveHandler),
    ]
