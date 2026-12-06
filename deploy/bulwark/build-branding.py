#!/usr/bin/env python3
"""Sync webmail branding from aird/static (same lockup as /files nav)."""

from __future__ import annotations

import shutil
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
STATIC = ROOT / "aird" / "static"
IMG = STATIC / "img"
OUT = Path(__file__).resolve().parent / "branding"


def lockup() -> None:
    icon = Image.open(IMG / "logo-icon.png").convert("RGBA")
    text = Image.open(IMG / "logo-text.png").convert("RGBA")
    target_h = text.size[1]
    scale = target_h / icon.size[1]
    icon = icon.resize((int(icon.size[0] * scale), target_h), Image.Resampling.LANCZOS)
    gap = max(8, target_h // 6)
    w = icon.size[0] + gap + text.size[0]
    h = max(icon.size[1], text.size[1])
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    canvas.paste(icon, (0, (h - icon.size[1]) // 2), icon)
    canvas.paste(text, (icon.size[0] + gap, (h - text.size[1]) // 2), text)
    OUT.mkdir(parents=True, exist_ok=True)
    canvas.save(OUT / "logo-lockup.png", optimize=True)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for name in ("favicon.png", "favicon.svg"):
        src = STATIC / name
        if src.is_file():
            shutil.copy2(src, OUT / name)
    shutil.copy2(IMG / "logo-icon.png", OUT / "logo-icon.png")
    for name in ("pwa-icon-192.png", "pwa-icon-512.png"):
        shutil.copy2(IMG / name, OUT / name.replace("pwa-icon", "pwa"))
    lockup()
    print("branding written to", OUT)


if __name__ == "__main__":
    main()