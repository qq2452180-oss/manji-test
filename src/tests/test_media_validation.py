from io import BytesIO
from unittest.mock import Mock

from PIL import Image
import pytest

from src.service.media import MediaService
from src.service.media.errors import (
    MediaInvalidImageError, MediaNotFoundError, MediaStorageError, MediaTooLargeError, MediaUnsupportedError,
)
from src.service.media.storage import LocalMediaStorage


@pytest.mark.parametrize(("size", "orientation", "expected"), [
    ((1600, 900), 6, (720, 1280)),
    ((1800, 1200), 1, (1080, 720)),
    ((80, 32), 1, (80, 32)),
])
def test_private_voice_frame_keeps_original_and_corrects_orientation(tmp_path, size, orientation, expected):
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
    assert media.read(7, "11", 17) == (original, "image/png")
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


def test_voice_upload_rolls_back_both_files_and_text_upload_keeps_only_original(tmp_path):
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
    assert [p.read_bytes() for p in tmp_path.iterdir()] == [source.getvalue()]


@pytest.mark.parametrize(("case", "error"), [
    ("truncated", MediaInvalidImageError),
    ("multiple_images", MediaUnsupportedError),
    ("pixel_limit", MediaTooLargeError),
    ("byte_limit", MediaTooLargeError),
])
def test_invalid_heif_is_rejected_before_storage(case, error):
    source = BytesIO()
    image = Image.new("RGB", (48, 32), "blue")
    options = {"save_all": True, "append_images": [image.copy()]} if case == "multiple_images" else {}
    image.save(source, format="HEIF", **options)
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
