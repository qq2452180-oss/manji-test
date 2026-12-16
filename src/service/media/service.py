"""检查图片、保存文件和 media 记录，再按用户及会话读取图片。"""

import struct
import uuid
import warnings
from io import BytesIO
from typing import BinaryIO

from PIL import Image, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener
import psycopg

from .errors import (
    MediaEmptyError, MediaInvalidImageError, MediaNotFoundError,
    MediaStorageError, MediaTooLargeError, MediaUnsupportedError,
)
from .repository import MediaRepository
from .storage import LocalMediaStorage


# MPO 由 JPEG 解码器读取，HEIC 由 HEIF 解码器读取。
_PHOTO_DECODERS = ("JPEG", "PNG", "WEBP", "HEIF", "AVIF", "GIF", "BMP", "TIFF")
_COVER_EXTENSIONS = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp"}
_MIME_TYPES = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}
register_heif_opener(thumbnails=False)


def _rgb(image: Image.Image) -> Image.Image:
    """JPEG 不支持透明度，将透明区域合成到白底。"""
    if "A" in image.getbands() or "transparency" in image.info:
        rgba = image.convert("RGBA")
        background = Image.new("RGB", rgba.size, "white")
        background.paste(rgba, mask=rgba.getchannel("A"))
        return background
    return image if image.mode == "RGB" else image.convert("RGB")


def _jpeg(image: Image.Image, quality: int, *, icc_profile: bytes | None = None) -> bytes:
    output = BytesIO()
    image.save(output, format="JPEG", quality=quality, icc_profile=icc_profile)
    return output.getvalue()


def _voice_frame(image: Image.Image) -> bytes:
    """按方向适配 1280×720 横屏或竖屏画幅，不放大。"""
    frame = image.copy()
    frame.thumbnail((1280, 720) if frame.width >= frame.height else (720, 1280), Image.Resampling.LANCZOS)
    return _jpeg(frame, quality=85)


def _prepare_image(
    data: bytes, max_pixels: int, *, voice: bool = False, cover: bool = False,
) -> tuple[bytes, str, bytes | None]:
    """访谈只保存可供模型直接读取的 JPEG，封面沿用原有的静态图片存储规则。"""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(data), formats=_PHOTO_DECODERS) as image:
                if image.width * image.height > max_pixels:
                    raise MediaTooLargeError("照片像素过大，请缩小后上传")
                if cover:
                    if image.format != "HEIF" and image.format not in _COVER_EXTENSIONS:
                        raise MediaUnsupportedError("只支持 JPEG、PNG、WebP 或 HEIC/HEIF 照片")
                    if getattr(image, "n_frames", 1) != 1:
                        raise MediaUnsupportedError("暂不支持动画图片，请选择静态照片")
                if image.format == "PNG":
                    # load 只读取像素，额外验证 PNG 数据块校验和。
                    with Image.open(BytesIO(data), formats=("PNG",)) as png:
                        png.verify()

                # HEIF 默认选中主图，其他格式取第 0 帧，包括 MPO、动图和多页扫描件。
                if image.format != "HEIF":
                    image.seek(0)
                try:
                    image.load()
                except RuntimeError as exc:
                    raise MediaInvalidImageError("无法解码这张照片，请重新选择或转为 JPEG") from exc
                # libheif 解码后尺寸可能发生变化。
                if image.width * image.height > max_pixels:
                    raise MediaTooLargeError("照片像素过大，请缩小后上传")
                if cover:
                    if image.format == "HEIF":
                        jpeg = image if image.mode == "RGB" else image.convert("RGB")
                        return _jpeg(jpeg, quality=90, icc_profile=image.info.get("icc_profile")), "jpg", None
                    return data, _COVER_EXTENSIONS[image.format], None

                if image.format != "HEIF":  # libheif 已应用相机方向
                    ImageOps.exif_transpose(image, in_place=True)
                image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
                rgb = _rgb(image)
                rgb.info.clear()  # 不把原始照片的 EXIF、GPS 或注释带进访谈。
                return _jpeg(rgb, quality=90), "jpg", _voice_frame(rgb) if voice else None
    except (Image.DecompressionBombWarning, Image.DecompressionBombError) as exc:
        raise MediaTooLargeError("照片像素过大，请缩小后上传") from exc
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError, EOFError, struct.error) as exc:
        raise MediaInvalidImageError("照片格式无效或文件已损坏，请重新选择") from exc


class MediaService:
    def __init__(
        self, repository: MediaRepository, storage: LocalMediaStorage,
        *, max_bytes: int = 10 * 1024 * 1024, max_pixels: int = 50_000_000,
    ) -> None:
        self._repository = repository
        self._storage = storage
        self._max_bytes = max_bytes
        self._max_pixels = max_pixels

    def save_image_file(
        self, stream: BinaryIO, *, voice: bool = False, cover: bool = False,
    ) -> tuple[str, bytes | None]:
        """校验并保存图片，业务方负责把文件标识写入对应的记录。"""
        chunks = []
        size = 0
        try:
            while size <= self._max_bytes:
                chunk = stream.read(min(65_536, self._max_bytes + 1 - size))
                if not chunk:
                    break
                size += len(chunk)
                chunks.append(chunk)
        except (OSError, ValueError) as exc:
            raise MediaStorageError("读取上传照片失败，请重试") from exc
        if size > self._max_bytes:
            raise MediaTooLargeError("照片文件过大，请选择较小的照片")
        if not size:
            raise MediaEmptyError("照片文件不能为空")

        data, extension, frame = _prepare_image(b"".join(chunks), self._max_pixels, voice=voice, cover=cover)
        file_path = f"{uuid.uuid4().hex}.{extension}"
        self._storage.save(file_path, data)
        return file_path, frame

    def delete_image_file(self, file_path: str) -> None:
        self._storage.delete(file_path)

    def upload(self, user_id: int, session_id: str, stream: BinaryIO, *, voice: bool = False) -> int:
        """保存图片和媒体记录，只返回后续访谈需要的图片 ID。"""
        file_path, frame = self.save_image_file(stream, voice=voice)
        saved = [file_path]
        try:
            if frame is not None:
                stem = file_path.rsplit(".", 1)[0]
                self._storage.save(f"{stem}.seed.jpg", frame)
                saved.append(f"{stem}.seed.jpg")
            media_id = self._repository.create(user_id, session_id, file_path)
        except Exception as exc:
            try:
                for key in saved:
                    self._storage.delete(key)
            except MediaStorageError as cleanup_error:
                raise MediaStorageError("照片信息保存失败，文件清理失败") from cleanup_error
            raise MediaStorageError("照片信息保存失败，请重试") from exc
        return media_id

    def _path(self, user_id: int, session_id: str, media_id: int) -> str:
        try:
            asset = self._repository.get(user_id, session_id, media_id)
        except psycopg.Error as exc:
            raise MediaStorageError("照片信息读取失败，请重试") from exc
        if asset is None:
            raise MediaNotFoundError("照片不存在")
        return asset["file_path"]

    def read_voice_frame(self, user_id: int, session_id: str, media_id: int) -> bytes:
        path = self._path(user_id, session_id, media_id)
        try:
            return self._storage.read(path.rsplit(".", 1)[0] + ".seed.jpg")
        except MediaNotFoundError:
            # 兼容此前只保存了原图、尚未继续讲述的照片。
            _, _, frame = _prepare_image(self._storage.read(path), self._max_pixels, voice=True)
            return frame

    def read(self, user_id: int, session_id: str, media_id: int) -> tuple[bytes, str]:
        path = self._path(user_id, session_id, media_id)
        return self.read_image_file(path)

    def read_image_file(self, path: str) -> tuple[bytes, str]:
        data = self._storage.read(path)
        mime_type = _MIME_TYPES[path.rsplit(".", 1)[1]]
        return data, mime_type


__all__ = ["MediaService"]
