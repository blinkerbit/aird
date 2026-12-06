from aird.core.content_disposition import attachment_content_disposition


def test_ascii_filename_stays_quoted():
    assert attachment_content_disposition("test.txt") == 'attachment; filename="test.txt"'


def test_chinese_filename_uses_rfc5987():
    header = attachment_content_disposition("城市地理学.pdf")
    assert header.startswith('attachment; filename="download.pdf"; filename*=UTF-8\'\'')
    assert "%E5%9F%8E" in header
    assert header.isascii()


def test_strips_header_injection():
    header = attachment_content_disposition('a"\r\nb.txt')
    assert "\r" not in header
    assert "\n" not in header
    assert header == 'attachment; filename="ab.txt"'
