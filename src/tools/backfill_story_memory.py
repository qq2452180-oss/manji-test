"""为历史故事生成并保存向量，自动跳过索引已是最新的故事。"""

import argparse
import os
from pathlib import Path
import sys

from dotenv import load_dotenv
from openai import OpenAI
import psycopg

SRC_DIR = Path(__file__).resolve().parents[1]
if __package__ in (None, ""):
    sys.path.insert(0, str(SRC_DIR.parent))

from src.service.memory import MemoryService, bailian_embedder


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--user-id", type=int, help="仅处理指定用户，默认处理全部用户")
    args = parser.parse_args()
    if args.user_id is not None and args.user_id <= 0:
        parser.error("用户 ID 必须为正整数")

    load_dotenv(SRC_DIR / ".env")
    for key in ("DATABASE_URL", "API_KEY", "BASE_URL"):
        if not os.getenv(key, "").strip():
            parser.error(f"缺少配置 {key}")

    dsn = os.environ["DATABASE_URL"]
    with psycopg.connect(dsn, connect_timeout=5) as conn:
        stories = conn.execute(
            "SELECT user_id, id FROM story WHERE %s::bigint IS NULL OR user_id = %s ORDER BY id",
            (args.user_id, args.user_id),
        ).fetchall()

    indexed = skipped = failed = 0
    with OpenAI(api_key=os.environ["API_KEY"], base_url=os.environ["BASE_URL"], timeout=15) as client:
        memory = MemoryService(dsn, bailian_embedder(client))
        for user_id, story_id in stories:
            try:
                if memory.index_story(user_id, story_id):
                    indexed += 1
                else:
                    skipped += 1
            except Exception as error:
                failed += 1
                print(f"故事 {story_id} 失败（{type(error).__name__}）", file=sys.stderr)

    print(f"共 {len(stories)} 篇，已写入 {indexed} 篇，跳过 {skipped} 篇，失败 {failed} 篇。")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
