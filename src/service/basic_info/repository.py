"""按账号读取和修改个人信息。目录选择仅用于兼容尚未建档的老账号。"""

import psycopg
from psycopg.rows import dict_row

from ..auth import AuthError


class IncompleteBasicInfo(ValueError):
    """合并本次修改后仍缺少建档资料。"""


class BasicInfoRepository:
    def __init__(self, database_url: str) -> None:
        self._database_url = database_url

    def _connect(self):
        if not self._database_url:
            raise psycopg.OperationalError("DATABASE_URL is not configured")
        return psycopg.connect(self._database_url, row_factory=dict_row, connect_timeout=5)

    @staticmethod
    def birth_decades(connection) -> list[int]:
        rows = connection.execute("SELECT birth_decade FROM birth_decade_options ORDER BY birth_decade").fetchall()
        return [row["birth_decade"] for row in rows]

    @staticmethod
    def validate_birth_decade(connection, decade: int) -> None:
        if decade not in BasicInfoRepository.birth_decades(connection):
            raise IncompleteBasicInfo("请选择已开放的出生年代。")

    @staticmethod
    def _read(connection, user_id: int) -> dict:
        """新表已有记录时使用新表，首次保存前沿用账号原来的三项资料。"""
        info = connection.execute(
            """
            SELECT info.real_name,
                   COALESCE(info.birth_decade, u.birth_decade) AS birth_decade,
                   COALESCE(info.gender, u.gender) AS gender,
                   COALESCE(info.occupation, u.occupation) AS occupation
            FROM users AS u LEFT JOIN user_basic_info AS info ON info.user_id = u.id
            WHERE u.id = %s
            """, (user_id,),
        ).fetchone()
        if info is None:
            raise AuthError("请重新登录", 401)
        return info

    def get(self, user_id: int) -> dict:
        with self._connect() as connection:
            return self._read(connection, user_id)

    def patch(self, user_id: int, changes: dict) -> dict:
        with self._connect() as connection:
            if changes.get("birth_decade") is not None:
                self.validate_birth_decade(connection, changes["birth_decade"])
            # 首次保存时还没有资料行。锁住账号，避免两次同时修改互相覆盖。
            connection.execute("SELECT id FROM users WHERE id = %s FOR UPDATE", (user_id,))
            return self.save_locked(connection, user_id, changes)

    @staticmethod
    def save_locked(connection, user_id: int, changes: dict) -> dict:
        """调用方已锁住账号，在同一事务里合并个人资料并保存。"""
        info = BasicInfoRepository._read(connection, user_id)
        info.update(changes)

        # 老账号可能只填过出生年代，合并本次修改后再检查三项必填资料。
        info["occupation"] = (info["occupation"] or "").strip()
        if not info["birth_decade"] or not info["gender"] or not info["occupation"]:
            raise IncompleteBasicInfo("请填写出生年代、性别和主要职业。")
        if len(info["occupation"]) > 50:
            raise IncompleteBasicInfo("主要职业不能超过 50 个字。")

        return connection.execute(
            """
            INSERT INTO user_basic_info (user_id, real_name, birth_decade, gender, occupation)
            VALUES (%(user_id)s, %(real_name)s, %(birth_decade)s, %(gender)s, %(occupation)s)
            ON CONFLICT (user_id) DO UPDATE SET
                real_name = EXCLUDED.real_name,
                birth_decade = EXCLUDED.birth_decade,
                gender = EXCLUDED.gender,
                occupation = EXCLUDED.occupation,
                updated_at = statement_timestamp()
            RETURNING real_name, birth_decade, gender, occupation
            """, {**info, "user_id": user_id},
        ).fetchone()
