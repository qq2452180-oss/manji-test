from io import BytesIO
from unittest.mock import Mock

from PIL import Image
import pytest

from src.service.media import MediaService
from src.service.media.errors import (
    MediaEmptyError, MediaInvalidImageError, MediaNotFoundError, MediaStorageError, MediaTooLargeError,
)
from src.service.media.storage import LocalMediaStorage


@pytest.mark.parametrize(("size", "orientation", "expected"), [
    ((1600, 900), 6, (720, 1280)),
    ((1800, 1200), 1, (1080, 720)),
    ((80, 32), 1, (80, 32)),
])
def test_voice_photo_and_frame_correct_orientation_and_composite_white(tmp_path, size, orientation, expected):
    repository = Mock()
    repository.create.return_value = 17
    media = MediaService(repository, LocalMediaStorage(tmp_path))
    source = BytesIO()
    exif = Image.Exif()
    exif[274] = orientation
    Image.new("RGBA", size, (25, 0, 0, 0)).save(source, "PNG", exif=exif)
    original = source.getvalue()
    assert media.upload(7, "11", BytesIO(original), voice=True) == 17
    path = repository.create.call_args.args[-1]
    repository.get.side_effect = lambda *args: {"file_path": path} if args == (7, "11", 17) else None
    photo, mime = media.read(7, "11", 17)
    assert mime == "image/jpeg" and path.endswith(".jpg")
    with Image.open(BytesIO(photo)) as jpeg:
        assert jpeg.format == "JPEG" and jpeg.mode == "RGB" and not jpeg.getexif()
        assert jpeg.size == (size[::-1] if orientation == 6 else size)
        assert jpeg.getpixel((0, 0)) == (255, 255, 255)
    frame = media.read_voice_frame(7, "11", 17)
    derivative = next(tmp_path.glob("*.seed.jpg"))
    assert frame == derivative.read_bytes()
    with Image.open(BytesIO(frame)) as jpeg:
        assert jpeg.format == "JPEG" and jpeg.mode == "RGB" and jpeg.size == expected
        assert not jpeg.getexif()
        assert jpeg.getpixel((0, 0)) == (255, 255, 255)
    with pytest.raises(MediaNotFoundError):
        media.read_voice_frame(8, "11", 17)
    derivative.unlink()
    assert media.read_voice_frame(7, "11", 17) == frame


def test_voice_upload_rolls_back_both_files_and_text_upload_keeps_only_jpeg(tmp_path):
    repository = Mock()
    media = MediaService(repository, LocalMediaStorage(tmp_path))
    source = BytesIO()
    Image.new("RGB", (20, 30), "red").save(source, "JPEG")
    repository.create.side_effect = RuntimeError("failed")
    with pytest.raises(MediaStorageError):
        media.upload(7, "11", BytesIO(source.getvalue()), voice=True)
    assert not list(tmp_path.iterdir())
    repository.create.side_effect = None
    media.upload(7, "11", BytesIO(source.getvalue()))
    [path] = tmp_path.iterdir()
    assert path.suffix == ".jpg" and not path.name.endswith(".seed.jpg")
    with Image.open(path) as jpeg:
        assert jpeg.format == "JPEG" and jpeg.size == (20, 30)


@pytest.mark.parametrize(("case", "error"), [
    ("truncated", MediaInvalidImageError),
    ("pixel_limit", MediaTooLargeError),
    ("byte_limit", MediaTooLargeError),
])
def test_invalid_heif_is_rejected_before_storage(case, error):
    source = BytesIO()
    image = Image.new("RGB", (48, 32), "blue")
    image.save(source, format="HEIF")
    data = source.getvalue()
    if case == "truncated":
        data = data[:len(data) // 2]
    storage, repository = Mock(), Mock()
    media = MediaService(repository, storage, max_pixels=1024 if case == "pixel_limit" else 48 * 32,
                         max_bytes=len(data) - 1 if case == "byte_limit" else len(data))
    with pytest.raises(error):
        media.upload(7, "11", BytesIO(data))
    storage.save.assert_not_called()
    repository.create.assert_not_called()


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "BMP", "TIFF"])
def test_large_photos_are_resized_and_do_not_keep_private_metadata(tmp_path, fmt):
    media = MediaService(Mock(), LocalMediaStorage(tmp_path))
    source = BytesIO()
    exif = Image.Exif()
    exif[315] = "private author"
    exif[34853] = {1: "N", 2: (30, 15, 0)}
    Image.new("RGB", (2560, 1280), "green").save(
        source, fmt, exif=exif.tobytes(), comment=b"private comment",
    )
    path, frame = media.save_image_file(BytesIO(source.getvalue()))
    assert frame is None
    with Image.open(tmp_path / path) as image:
        image.load()
        assert image.format == "JPEG" and image.size == (2048, 1024)
        assert not image.getexif() and "comment" not in image.info


@pytest.mark.parametrize("fmt", ["HEIF", "MPO", "GIF", "TIFF", "WEBP", "PNG", "AVIF"])
def test_primary_photo_or_first_frame_is_used_for_text_and_voice(tmp_path, fmt):
    media = MediaService(Mock(), LocalMediaStorage(tmp_path))
    source = BytesIO()
    first = Image.new("RGB", (48, 32), "red")
    second = Image.new("RGB", first.size, "blue")
    options = {"primary_index": 1} if fmt == "HEIF" else {}
    first.save(source, fmt, save_all=True, append_images=[second], **options)
    path, frame = media.save_image_file(BytesIO(source.getvalue()), voice=True)
    expected = (0, 0, 255) if fmt == "HEIF" else (255, 0, 0)
    for data in (media.read_image_file(path)[0], frame):
        with Image.open(BytesIO(data)) as image:
            assert image.format == "JPEG" and image.size == first.size
            assert image.getpixel((0, 0)) == pytest.approx(expected, abs=10)


@pytest.mark.parametrize("fmt", ["PNG", "WEBP"])
def test_existing_photos_can_still_be_read_and_used_for_voice(tmp_path, fmt):
    storage = LocalMediaStorage(tmp_path)
    repository = Mock()
    media = MediaService(repository, storage)
    source = BytesIO()
    Image.new("RGB", (48, 32), "blue").save(source, fmt)
    key = "a" * 32 + "." + fmt.lower()
    storage.save(key, source.getvalue())
    repository.get.return_value = {"file_path": key}
    assert media.read(7, "11", 17) == (source.getvalue(), "image/" + fmt.lower())
    with Image.open(BytesIO(media.read_voice_frame(7, "11", 17))) as frame:
        assert frame.format == "JPEG" and frame.size == (48, 32)


@pytest.mark.parametrize("data", [b"", b"<svg/>", b"\xff\xd8\xff", b"P6\n1 1\n255\nabc"])
def test_invalid_or_unsupported_file_never_reaches_storage(data):
    repository, storage = Mock(), Mock()
    with pytest.raises(MediaInvalidImageError if data else MediaEmptyError):
        MediaService(repository, storage).upload(7, "11", BytesIO(data))
    storage.save.assert_not_called()
    repository.create.assert_not_called()
