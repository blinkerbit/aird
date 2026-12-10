# aird.next.files

Server side of the new web app's Files section. The section talks to Aird's
existing file routes (`/api/files/*`, `/files/*?mode=raw|download=1`,
`/upload`, `/api/upload/range/*`, `/ws/bulk`, `/mkdir`, `/rename`, `/copy`,
`/move`, `/delete`, `/edit`, `/stream/*`, `/api/favorites*`, `/api/folder-size`,
`/api/download/zip`), so the Android app, aird-cli and old links keep working.

This package only adds what those routes lack:

- `GET /api/file-thumbs?path=&size=&v=` (`thumbs.py`): a WebP of a photo, at
  most 64/128/256/512 px, for the grid and list. Same access rules as a raw
  read (own tree, mounts, tag-shared paths, ABAC `file.read`); EXIF orientation
  applied; camera RAW uses its embedded JPEG; SVG is never drawn; HEIC needs
  pillow-heif (absent, so those keep their icon). Cached by the browser for a
  year (`v` is the file's mtime), ETag for revalidation, nothing stored on the
  server. Two decodes at a time per worker. Behind the `next_shell` flag.

Tests: `scripts/pytest-next.sh tests/next/files`.
