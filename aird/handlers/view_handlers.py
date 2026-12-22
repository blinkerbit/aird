import tornado.iostream
import tornado.web
import os
import mimetypes
import asyncio
import aiofiles
import logging

from aird.handlers.base_handler import (
    BaseHandler,
    get_user_root,
    get_username_string_for_db,
    resolve_handler_rel,
)
from aird.next import shell
from aird.utils.util import (
    is_feature_enabled,
    sanitize_cloud_filename,
    get_file_size_safe,
    browser_media_kind,
)
from aird.core.security import (  # noqa: F401
    is_within_root,
    is_valid_websocket_origin,
    join_path,
)
from aird.core.image_preview import inline_preview_payload
from aird.core.user_storage import (
    USER_VAULT_DIRNAME,
    VAULT_CLIENT,
    VAULT_PATH,
    VAULT_REFUSED,
    is_vault_rel,
    vault_client_refused,
    vault_enabled,
    vault_refused_body,
    vault_shape,
)
from aird.core.mmap_handler import MMapFileHandler
from aird.config import CLOUD_MANAGER
import aird.constants as constants_module
from aird.handlers.constants import (
    APPLICATION_OCTET_STREAM,
)
from aird.constants import CHUNK_SIZE
from aird.cloud import CloudManager
from aird.constants.file_ops import PROVIDER_NOT_CONFIGURED
from aird.core.content_disposition import attachment_content_disposition
from aird.core.http_range import parse_range_header
from aird.core.compression import negotiate_encoding, should_compress, compress_file
from aird.core.file_send import sendfile_available, sendfile_to_socket
from aird.core.rate_limit import TransferRateLimiter

# ---------------------------------------------------------------------------
# Helpers for MainHandler.serve_file (reduce cognitive complexity)
# ---------------------------------------------------------------------------

DOWNLOAD_DISABLED_MSG = (
    "Feature disabled: File download is currently disabled by administrator"
)
_ACCESS_DENIED = "Access denied: You don't have permission to perform this action"


async def _serve_download(handler, abspath, filename):
    """Serve file as attachment with Accept-Ranges and optional Range (206)."""
    if not handler.require_feature("file_download", True, body=DOWNLOAD_DISABLED_MSG):
        return
    user_key = handler.get_display_username() or handler.request.remote_ip or "anonymous"
    if not TransferRateLimiter.try_acquire_concurrent(user_key):
        handler.set_status(429)
        handler.set_header("Retry-After", "5")
        handler.write({"error": "Too many concurrent transfers"})
        return
    try:
        await _serve_download_body(handler, abspath, filename, user_key)
    finally:
        TransferRateLimiter.release_concurrent(user_key)


def _download_socket(handler):
    stream = getattr(handler.request.connection, "stream", None)
    return getattr(stream, "socket", None) if stream else None


def _is_vault_object(abspath: str) -> bool:
    """An Encrypted storage object on disk (ciphertext, which never compresses); False with the flag off."""
    return abspath.endswith(".e2e") and USER_VAULT_DIRNAME in abspath.split(os.sep) and vault_enabled()


def _vault_page_refused(handler, path: str) -> bool:
    """Encrypted storage at ``/files/<path>``: refuse old clients and paths it doesn't keep, answering for it."""
    if not is_vault_rel(path):
        return False
    if vault_client_refused(handler.request.headers.get("User-Agent")):
        handler.set_status(403)
        handler.write(vault_refused_body(VAULT_CLIENT, "files"))
        return True
    if vault_shape(path) is None:
        handler.set_status(400)
        handler.write(vault_refused_body(VAULT_PATH, "files"))
        return True
    return False


def _download_wants_compression(handler, abspath, mime_type, file_size, byte_range):
    if _is_vault_object(abspath):
        return None
    encoding = negotiate_encoding(
        handler.request.headers.get("Accept-Encoding"),
        constants_module.COMPRESSION_CONFIG.get("algorithms"),
    )
    if not encoding:
        return None
    if not should_compress(
        path=abspath,
        mime_type=mime_type,
        file_size=file_size,
        has_range=bool(byte_range),
        remote_ip=handler.request.remote_ip or "",
        compression_enabled=is_feature_enabled("compression", True),
        mode=constants_module.COMPRESSION_CONFIG.get("mode", "wan_only"),
        min_bytes=int(constants_module.COMPRESSION_CONFIG.get("min_bytes", 1024)),
        max_bytes=int(constants_module.COMPRESSION_CONFIG.get("max_bytes", 50 * 1024 * 1024)),
        corporate_cidrs=constants_module.CORPORATE_IP_CIDRS,
    ):
        return None
    return encoding


async def _stream_chunks_to_handler(handler, chunk_iter, user_key):
    async for chunk in chunk_iter:
        await TransferRateLimiter.wait_for_bytes(
            user_key, len(chunk), direction="download"
        )
        handler.write(chunk)
        await handler.flush()


def _mark_download_body_sent(handler) -> None:
    """sendfile writes past Tornado's buffer, so the framed body is already done."""
    conn = getattr(handler.request, "connection", None)
    if conn is not None and hasattr(conn, "_expected_content_remaining"):
        conn._expected_content_remaining = 0


async def _try_sendfile_download(handler, abspath, offset, length, user_key):
    """Send the body with sendfile after the HTTP headers.

    Returns True when this function owns the outcome, including a failed
    send that must not be followed by another copy of the body.
    """
    if not is_feature_enabled("transfer_sendfile", False) or not sendfile_available():
        return False
    sock = _download_socket(handler)
    if not sock:
        return False
    # Headers must be on the wire first. sendfile writes the raw socket and
    # would otherwise put file bytes ahead of the HTTP status line.
    await handler.flush()
    sent = await sendfile_to_socket(sock, abspath, offset, length)
    if sent == length:
        _mark_download_body_sent(handler)
        await TransferRateLimiter.wait_for_bytes(user_key, length, direction="download")
        return True
    if sent == 0:
        return False
    stream = getattr(getattr(handler.request, "connection", None), "stream", None)
    if stream is not None and not stream.closed():
        stream.close()
    _mark_download_body_sent(handler)
    return True


async def _serve_download_range(handler, abspath, byte_range, file_size, user_key, use_compression):
    start, end = byte_range.start, byte_range.end
    handler.set_status(206)
    handler.set_header("Content-Range", f"bytes {start}-{end}/{file_size}")
    handler.set_header("Content-Length", str(byte_range.length))
    if handler.request.method == "HEAD":
        return
    if not use_compression and await _try_sendfile_download(
        handler, abspath, start, byte_range.length, user_key
    ):
        return
    await _stream_chunks_to_handler(
        handler,
        MMapFileHandler.serve_file_chunk(abspath, start=start, end=end),
        user_key,
    )


async def _serve_download_compressed(handler, abspath, encoding, user_key):
    handler.set_header("Content-Encoding", encoding)
    handler.set_header("Vary", "Accept-Encoding")
    level = int(constants_module.COMPRESSION_CONFIG.get("level", 6))
    compressed = await compress_file(abspath, encoding, level)
    await TransferRateLimiter.wait_for_bytes(
        user_key, len(compressed), direction="download"
    )
    handler.write(compressed)
    await handler.flush()


async def _serve_download_full(handler, abspath, file_size, user_key):
    handler.set_header("Content-Length", str(file_size))
    if handler.request.method == "HEAD":
        return
    if await _try_sendfile_download(handler, abspath, 0, file_size, user_key):
        return
    await _stream_chunks_to_handler(
        handler, MMapFileHandler.serve_file_chunk(abspath), user_key
    )


async def _serve_download_body(handler, abspath, filename, user_key):
    handler.set_header("Content-Disposition", attachment_content_disposition(filename))
    mime_type, _ = mimetypes.guess_type(abspath)
    mime_type = mime_type or APPLICATION_OCTET_STREAM
    handler.set_header("Content-Type", mime_type)

    try:
        file_size = os.path.getsize(abspath)
    except OSError:
        handler.set_status(404)
        handler.write("File not found")
        return

    handler.set_header("Accept-Ranges", "bytes")
    byte_range = parse_range_header(handler.request.headers.get("Range"), file_size)
    encoding = _download_wants_compression(handler, abspath, mime_type, file_size, byte_range)

    if byte_range:
        await _serve_download_range(
            handler, abspath, byte_range, file_size, user_key, encoding
        )
        return

    if encoding:
        await _serve_download_compressed(handler, abspath, encoding, user_key)
        return

    await _serve_download_full(handler, abspath, file_size, user_key)


def _raw_mode_allows_same_origin_frame(mime_type: str, abspath: str) -> bool:
    """Inline PDF/image raw responses may be embedded in our own pages."""
    if mime_type.startswith("image/"):
        return True
    if mime_type == "application/pdf":
        return True
    return browser_media_kind(os.path.basename(abspath)) is not None


#: Types a browser runs as a page of this site when opened directly (scripts,
#: forms, links): HTML, XHTML, SVG and any other XML, and saved web pages.
_RAW_PAGE_TYPES = frozenset(
    {
        "text/html",
        "application/xhtml+xml",
        "application/xml",
        "text/xml",
        "text/xsl",
        "message/rfc822",
        "multipart/related",
    }
)


def _raw_mode_sandbox(mime_type: str) -> str | None:
    """The Content-Security-Policy for a raw file a browser would run as a page, else None.

    Someone else may have uploaded the file, so it opens in a sandbox: no
    script, an origin of its own (no cookies, no API calls), nothing fetched;
    inline styles and data: pictures still show. It is chat's ``_FILE_CSP``
    plus those two. SVG stays embeddable in our own pages, like other images.
    """
    kind = mime_type.split(";", 1)[0].strip().lower()
    if kind not in _RAW_PAGE_TYPES and not kind.endswith("+xml"):
        return None
    ancestors = "'self'" if kind == "image/svg+xml" else "'none'"
    return f"default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors {ancestors}"


async def _serve_raw_mode(handler, abspath):
    """Serve raw file content (inline) for client-side consumption."""
    try:
        preview = inline_preview_payload(abspath)
        if preview:
            data, mime_type = preview
            handler.set_header("Content-Type", mime_type)
            handler.set_header("Content-Disposition", "inline")
            handler.set_header("X-Frame-Options", "SAMEORIGIN")
            handler.set_header("Content-Length", str(len(data)))
            handler.write(data)
            return
        mime_type = APPLICATION_OCTET_STREAM
        try:
            guessed_type, _ = mimetypes.guess_type(abspath)
            if guessed_type:
                mime_type = guessed_type
        except Exception:
            logging.debug("mimetypes.guess_type failed for raw serve", exc_info=True)
        handler.set_header("Content-Type", mime_type)
        handler.set_header("Content-Disposition", "inline")
        sandbox = _raw_mode_sandbox(mime_type)
        if sandbox:
            handler.set_header("Content-Security-Policy", sandbox)
        if _raw_mode_allows_same_origin_frame(mime_type, abspath):
            # Default DENY would block the web app's own <iframe>/<embed> previews.
            handler.set_header("X-Frame-Options", "SAMEORIGIN")
        file_size = os.path.getsize(abspath)
        if MMapFileHandler.should_use_mmap(file_size):
            async for chunk in MMapFileHandler.serve_file_chunk(abspath):
                handler.write(chunk)
                await handler.flush()
        else:
            async with aiofiles.open(abspath, "rb") as f:
                while True:
                    chunk = await f.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    handler.write(chunk)
                    await handler.flush()
    except tornado.iostream.StreamClosedError:
        logging.debug("Client closed raw file stream for %s", abspath)
        return
    except Exception:
        logging.exception("Error serving raw file")
        if not handler.request.connection.stream.closed():
            handler.set_status(500)
            handler.write("Error serving file")


def wants_file_content(handler) -> bool:
    """The request asks for the file itself: ``?download=1`` or ``?mode=raw``."""
    return bool(handler.get_argument("download", None)) or handler.get_argument("mode", "view") == "raw"


class RootHandler(BaseHandler):
    def get(self):
        from aird.next import shell

        name = get_username_string_for_db(self) if self.current_user else ""
        self.redirect(shell.home_path(name, self.db_conn) if name else "/files/")


class MainHandler(BaseHandler):
    #: Lists and serves (Range downloads) Encrypted storage's ciphertext too (see resolve_handler_rel).
    vault_paths = True

    def shell_eligible(self) -> bool:
        """Folders and file views may get the new web app; downloads and raw files never."""
        if self.get_query_argument("download", None) is not None:
            return False
        if self.get_query_argument("mode", "view") != "view" or self.request.headers.get("Range"):
            return False
        path = self.path_args[0] if self.path_args else ""
        if is_vault_rel(path):
            # Encrypted storage's screens (/files/.aird-vault/<folder>/<file>) name things the
            # browser decrypts; most aren't paths on disk.
            return not vault_client_refused(self.request.headers.get("User-Agent"))
        abspath, confine = resolve_handler_rel(self, path)
        if not abspath or not confine or not is_within_root(abspath, confine):
            return False
        return os.path.isdir(abspath) or os.path.isfile(abspath)

    async def _handle_file_path(self, path: str) -> None:
        if _vault_page_refused(self, path):
            return
        abspath, confine = resolve_handler_rel(self, path)
        if not abspath or not confine:
            self.set_status(403)
            self.write(_ACCESS_DENIED)
            return

        if not is_within_root(abspath, confine):
            self.set_status(403)
            self.write(_ACCESS_DENIED)
            return

        if os.path.isdir(abspath):
            if self.request.method == "HEAD":
                self.set_status(405)
                self.write("HEAD not supported for directories")
                return
            shell.serve_page(self)
            return

        if os.path.isfile(abspath):
            if not await self.serve_file(self, abspath, virtual_rel=path):
                shell.serve_page(self)
            return

        self.set_status(404)
        self.write(
            "File not found: The requested file may have been moved or deleted"
        )

    @tornado.web.authenticated
    async def get(self, path):
        await self._handle_file_path(path)

    @tornado.web.authenticated
    async def head(self, path):
        await self._handle_file_path(path)

    @staticmethod
    async def serve_file(handler, abspath, user_root=None, virtual_rel=None) -> bool:
        """Send the file for ``?download=1`` or ``?mode=raw``.

        False, with nothing sent, for any other request: the file's page is the
        web app's, which the caller serves (or redirects to).
        """
        if not wants_file_content(handler):
            return False
        filename = os.path.basename(abspath)
        rel_path = (virtual_rel or "").replace("\\", "/").strip("/")
        if not rel_path:
            if user_root is None:
                user_root = get_user_root(handler)
            rel_path = os.path.relpath(abspath, user_root).replace("\\", "/")
        file_size = get_file_size_safe(abspath)

        if handler.get_argument("download", None):
            decision = handler.check_access(
                "file.download", resource_path=rel_path, resource_size=file_size
            )
            if decision is not None and decision.is_deny:
                handler.set_status(403)
                handler.write(decision.reason)
                return True
            await _serve_download(handler, abspath, filename)
            return True

        if is_vault_rel(rel_path) or _is_vault_object(abspath):
            # Showing a file in the page (and the RAW preview) needs its content: the browser decrypts.
            handler.set_status(403)
            handler.write(vault_refused_body(VAULT_REFUSED, "raw"))
            return True
        decision = handler.check_access(
            "file.read", resource_path=rel_path, resource_size=file_size
        )
        if decision is not None and decision.is_deny:
            handler.set_status(403)
            handler.write(decision.reason)
            return True
        await _serve_raw_mode(handler, abspath)
        return True


class CloudProviderMixin:
    def get_cloud_provider(self, provider_name: str):
        manager: CloudManager = self.application.settings.get(
            "cloud_manager", CLOUD_MANAGER
        )
        provider = manager.get(provider_name)
        if not provider:
            self.set_status(404)
            self.write({"error": PROVIDER_NOT_CONFIGURED})
            return None
        return provider

    def get_cloud_manager(self):
        return self.application.settings.get("cloud_manager", CLOUD_MANAGER)


class CloudProvidersHandler(BaseHandler, CloudProviderMixin):
    @tornado.web.authenticated
    def get(self):
        manager: CloudManager = self.get_cloud_manager()
        providers = [
            {
                "name": provider.name,
                "label": provider.label,
                "root": provider.root_identifier,
            }
            for provider in manager.list_providers()
        ]
        self.write({"providers": providers})


class CloudFilesHandler(BaseHandler, CloudProviderMixin):
    @tornado.web.authenticated
    async def get(self, provider_name: str):
        provider = self.get_cloud_provider(provider_name)
        if not provider:
            return

        folder_id = self.get_query_argument("folder", provider.root_identifier)
        try:
            files = await asyncio.to_thread(
                provider.list_files, folder_id or provider.root_identifier
            )
        except Exception as exc:
            self.handle_cloud_error(
                exc,
                f"Failed to list cloud files for provider {provider_name}",
                "Failed to load cloud files",
            )
            return

        payload = {
            "provider": provider_name,
            "folder": folder_id or provider.root_identifier,
            "files": [cloud_file.to_dict() for cloud_file in files],
        }
        self.write(payload)


class CloudDownloadHandler(BaseHandler, CloudProviderMixin):
    @tornado.web.authenticated
    async def get(self, provider_name: str):
        provider = self.get_cloud_provider(provider_name)
        if not provider:
            return

        file_id = self.get_query_argument("file_id", "").strip()
        if not file_id:
            self.set_status(400)
            self.write({"error": "file_id is required"})
            return

        requested_name = self.get_query_argument("file_name", "").strip()

        try:
            download = await asyncio.to_thread(provider.download_file, file_id)
        except Exception as exc:
            self.handle_cloud_error(
                exc,
                f"Failed to download cloud file from {provider_name}",
                "Failed to download cloud file",
            )
            return

        filename = sanitize_cloud_filename(
            requested_name or getattr(download, "name", None)
        )
        if not filename:
            filename = f"{provider_name}-file"

        self.set_header(
            "Content-Type", download.content_type or APPLICATION_OCTET_STREAM
        )
        self.set_header("Content-Disposition", attachment_content_disposition(filename))
        if download.content_length:
            self.set_header("Content-Length", str(download.content_length))

        iterator = download.iter_chunks()
        try:
            while True:
                chunk = await asyncio.to_thread(next, iterator, None)
                if not chunk:
                    break
                self.write(chunk)
                await self.flush()
        finally:
            download.close()


class NoCacheStaticFileHandler(tornado.web.StaticFileHandler):
    def set_extra_headers(self, path):
        version = self.get_query_argument("v", default="")
        rel = (path or "").replace("\\", "/")
        # The new web app's files carry their content hash in the name; only its
        # manifest changes in place.
        hashed_app_file = rel.startswith("app/") and not rel.startswith(("app/manifest", "app/manifests/"))
        if version or hashed_app_file:
            self.set_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            self.set_header("Cache-Control", "no-cache, no-store, must-revalidate")
            self.set_header("Pragma", "no-cache")
            self.set_header("Expires", "0")
        # The document is cross-origin isolated. Dedicated workers must return
        # compatible isolation/resource headers too, otherwise Chromium blocks
        # the worker before any upload request is sent.
        self.set_header("Cross-Origin-Embedder-Policy", "credentialless")
        self.set_header("Cross-Origin-Resource-Policy", "same-origin")
        self.set_header("X-Content-Type-Options", "nosniff")
