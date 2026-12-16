"""每本传记一张封面。照片由封面独占，数据库只保存文件标识。"""

from contextlib import contextmanager
import logging
from typing import BinaryIO

import psycopg
from psycopg.rows import dict_row

from ..home import HomeError
from ..media import MediaService
from ..media.errors import MediaStorageError


def _public_cover(row: dict) -> dict:
    return {
        "title": row["title"], "subtitle": row["subtitle"],
        "author_name": row["author_name"], "color": row["color"],
        "photo_url": "/api/biography/cover/photo" if row["photo_path"] else None,
    }


class BiographyCoverService:
    def __init__(self, database_url: str, media: MediaService):
        self._database_url = database_url
        self._media = media

    @contextmanager
    def _connect(self):
        try:
            with psycopg.connect(self._database_url, row_factory=dict_row, connect_timeout=5) as db:
                yield db
        except psycopg.errors.ForeignKeyViolation as exc:
            raise HomeError("传记尚未生成", 404) from exc
        except psycopg.Error as exc:
            raise HomeError("传记封面暂时不可用，请稍后重试", 503) from exc

    def get(self, user_id: int) -> dict | None:
        with self._connect() as db:
            row = db.execute(
                "SELECT title, subtitle, author_name, color, photo_path "
                "FROM biography_cover WHERE user_id = %s", (user_id,),
            ).fetchone()
        return _public_cover(row) if row else None

    def read_photo(self, user_id: int) -> tuple[bytes, str]:
        with self._connect() as db:
            row = db.execute(
                "SELECT photo_path FROM biography_cover WHERE user_id = %s FOR SHARE", (user_id,),
            ).fetchone()
            if not row or not row["photo_path"]:
                raise HomeError("暂无封面照片", 404)
            return self._media.read_image_file(row["photo_path"])

    def _discard(self, path: str) -> None:
        try:
            self._media.delete_image_file(path)
        except MediaStorageError:
            logging.exception("清理已失效的封面照片失败：%s", path)

    def save(
        self, user_id: int, *, title: str, subtitle: str | None, author_name: str | None,
        color: str, photo: BinaryIO | None, remove_photo: bool,
    ) -> dict:
        new_path = None
        if photo is not None:
            new_path, _ = self._media.save_image_file(photo, cover=True)

        try:
            with self._connect() as db:
                # 先写文字并取得当前照片。同一行在本次事务提交前保持锁定。
                row = db.execute("""
                    INSERT INTO biography_cover (user_id, title, subtitle, author_name, color)
                    VALUES (%s, %s, %s, %s, %s)
                    ON CONFLICT (user_id) DO UPDATE SET
                        title = EXCLUDED.title, subtitle = EXCLUDED.subtitle,
                        author_name = EXCLUDED.author_name, color = EXCLUDED.color,
                        updated_time = clock_timestamp()
                    RETURNING title, subtitle, author_name, color, photo_path
                """, (user_id, title, subtitle, author_name, color)).fetchone()
                old_path = row["photo_path"]
                if new_path or remove_photo:
                    db.execute(
                        "UPDATE biography_cover SET photo_path = %s WHERE user_id = %s",
                        (new_path, user_id),
                    )
                    row["photo_path"] = new_path
        except HomeError:
            if new_path:
                self._discard(new_path)
            raise

        if old_path and old_path != row["photo_path"]:
            self._discard(old_path)
        return _public_cover(row)
