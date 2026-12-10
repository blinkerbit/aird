"""Tag colours: stored as ``#rrggbb``, shown as the theme's tag colours (``TagColor``).

The wire contract names colours by theme token, never hex, so a stored colour
is shown as the token of the nearest hue (greys as ``neutral``), and a token
chosen in the new web app is stored as that token's hex.
"""

from __future__ import annotations

import colorsys
import re

#: TagColor tokens and the hex each is stored as.
TOKENS: dict[str, str] = {
    "neutral": "#737373",
    "red": "#ef4444",
    "orange": "#f97316",
    "amber": "#f59e0b",
    "yellow": "#eab308",
    "lime": "#84cc16",
    "green": "#22c55e",
    "teal": "#14b8a6",
    "cyan": "#06b6d4",
    "blue": "#3b82f6",
    "indigo": "#6366f1",
    "violet": "#8b5cf6",
    "purple": "#a855f7",
    "pink": "#ec4899",
    "rose": "#f43f5e",
}
#: Hue (degrees) of each colourful token, for the nearest one to a stored colour.
_HUES = (
    ("red", 0),
    ("orange", 25),
    ("amber", 38),
    ("yellow", 48),
    ("lime", 84),
    ("green", 142),
    ("teal", 173),
    ("cyan", 189),
    ("blue", 217),
    ("indigo", 239),
    ("violet", 258),
    ("purple", 271),
    ("pink", 330),
    ("rose", 350),
)
_HEX = re.compile(r"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$")


def token_of(stored: str | None) -> str:
    """The theme colour a stored ``#rrggbb`` (or ``#rgb``) shows as."""
    match = _HEX.match(str(stored or "").strip())
    if not match:
        return "neutral"
    digits = match.group(1)
    if len(digits) == 3:
        digits = "".join(ch * 2 for ch in digits)
    red, green, blue = (int(digits[i : i + 2], 16) / 255 for i in (0, 2, 4))
    hue, lightness, saturation = colorsys.rgb_to_hls(red, green, blue)
    if saturation < 0.15 or lightness < 0.08 or lightness > 0.94:
        return "neutral"
    degrees = hue * 360
    return min(_HUES, key=lambda pair: min(abs(degrees - pair[1]), 360 - abs(degrees - pair[1])))[0]


def hex_of(token: str) -> str | None:
    """The hex a chosen theme colour is stored as; None for an unknown token."""
    return TOKENS.get(str(token or ""))
