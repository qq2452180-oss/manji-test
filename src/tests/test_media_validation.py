from io import BytesIO
from unittest.mock import Mock

from PIL import Image
import pytest

from src.service.media import MediaService
from src.service.media.errors import MediaInvalidImageError, MediaTooLargeError, MediaUnsupportedError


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
