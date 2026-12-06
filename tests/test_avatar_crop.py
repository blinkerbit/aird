import io

from PIL import Image

from aird.core.avatar import avatar_path, process_and_save


def _png(size, color, paste=None):
    image = Image.new("RGB", size, color)
    if paste is not None:
        swatch, box = paste
        image.paste(swatch, box)
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def test_crop_keeps_the_chosen_side_then_resizes(tmp_path):
    red = Image.new("RGB", (80, 80), (255, 0, 0))
    data = _png((200, 80), (0, 0, 255), (red, (0, 0)))
    err = process_and_save(tmp_path, "ada", data, crop=(0, 0, 0.4, 1))
    assert err is None
    with Image.open(avatar_path(tmp_path, "ada")) as saved:
        assert saved.size == (80, 80)
        pixel = saved.getpixel((4, 4))
    assert pixel[0] > 200 and pixel[2] < 40


def test_missing_crop_uses_the_center_square(tmp_path):
    red = Image.new("RGB", (80, 80), (255, 0, 0))
    data = _png((200, 80), (0, 0, 255), (red, (0, 0)))
    err = process_and_save(tmp_path, "ada", data)
    assert err is None
    with Image.open(avatar_path(tmp_path, "ada")) as saved:
        assert saved.size == (80, 80)
        pixel = saved.getpixel((70, 4))
    assert pixel[2] > 200
