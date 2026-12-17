"""In-app updates for the Aird Android app, which is installed from this server rather than a store.

Releases live outside the repository, in ``AIRD_ANDROID_RELEASES_DIR`` (default ``~/aird-releases/android``):

- ``latest.json``: ``{"version_code": 300, "version_name": "3.0.0", "sha256": "<hex>", "size": 123, "notes": "..."}``
- ``aird-<version_code>.apk``: the signed APK it describes.

The app asks ``GET /api/android/latest`` and downloads ``GET /api/android/apk/<version_code>`` (resumable with
``Range: bytes=N-``), checks the SHA-256 and hands the file to Android's installer. Signed-in users only.
"""

from __future__ import annotations

import json
import logging
import os
import re

import aiofiles
import tornado.web

from aird.handlers.base_handler import BaseHandler

logger = logging.getLogger(__name__)

_APK_TYPE = "application/vnd.android.package-archive"
_CHUNK = 256 * 1024
_RANGE = re.compile(r"^bytes=(\d+)-$")


def releases_dir() -> str:
    return os.path.expanduser(os.environ.get("AIRD_ANDROID_RELEASES_DIR") or "~/aird-releases/android")


def latest_release() -> dict | None:
    """The published release, or None when nothing (valid) is published."""
    root = releases_dir()
    try:
        with open(os.path.join(root, "latest.json"), encoding="utf-8") as fh:
            info = json.load(fh)
        code = int(info["version_code"])
        apk = os.path.join(root, f"aird-{code}.apk")
        size = os.path.getsize(apk)
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return {
        "version_code": code,
        "version_name": str(info.get("version_name") or code),
        "sha256": str(info.get("sha256") or ""),
        "size": size,
        "notes": str(info.get("notes") or ""),
        "published_at": info.get("published_at"),
        "url": f"/api/android/apk/{code}",
    }


class AndroidLatestHandler(BaseHandler):
    @tornado.web.authenticated
    def get(self):
        self.set_header("Content-Type", "application/json")
        self.set_header("Cache-Control", "no-store")
        release = latest_release()
        if release is None:
            self.set_status(404)
            self.write(json.dumps({"error": "none"}))
            return
        self.write(json.dumps(release))


class AndroidApkHandler(BaseHandler):
    @tornado.web.authenticated
    async def get(self, version_code: str):
        release = latest_release()
        if release is None or str(release["version_code"]) != version_code:
            self.set_status(404)
            self.set_header("Content-Type", "application/json")
            self.write(json.dumps({"error": "not_found"}))
            return
        path = os.path.join(releases_dir(), f"aird-{release['version_code']}.apk")
        size = int(release["size"])
        start = 0
        match = _RANGE.match(self.request.headers.get("Range", "").strip())
        if match:
            start = int(match.group(1))
            if start >= size:
                self.set_status(416)
                self.set_header("Content-Range", f"bytes */{size}")
                return
            self.set_status(206)
            self.set_header("Content-Range", f"bytes {start}-{size - 1}/{size}")
        self.set_header("Content-Type", _APK_TYPE)
        self.set_header("Content-Length", str(size - start))
        self.set_header("Accept-Ranges", "bytes")
        self.set_header("Content-Disposition", f'attachment; filename="aird-{release["version_name"]}.apk"')
        self.set_header("Cache-Control", "private, no-transform")
        async with aiofiles.open(path, "rb") as fh:
            await fh.seek(start)
            while True:
                chunk = await fh.read(_CHUNK)
                if not chunk:
                    break
                self.write(chunk)
                await self.flush()
