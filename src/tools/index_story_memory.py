"""预览或写入单篇故事的向量索引。"""

import argparse
import os
from pathlib import Path
import sys

from dotenv import load_dotenv
from openai import OpenAI, OpenAIError
import psycopg

from src.service.memory import MemoryService, bailian_embedder, split_story
from src.service.story import StoryRepository


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--user-id", required=True, type=int, help="故事所属用户 ID")
    parser.add_argument("--story-id", required=True, type=int, help="已保存的故事 ID")
    parser.add_argument("--apply", action="store_true", help="将标题和片段发送给向量模型并写入数据库")
    args = parser.parse_args(argv)
    if args.user_id <= 0 or args.story_id <= 0:
        parser.error("用户和故事 ID 必须为正整数")

    load_dotenv(Path(__file__).resolve().parents[1] / ".env")
    required = ["DATABASE_URL"]
    if args.apply:
        required.extend(["API_KEY", "BASE_URL"])
    for key in required:
        if not os.environ.get(key):
            parser.error(f"缺少配置 {key}")
    dsn = os.environ["DATABASE_URL"]
    try:
        if not args.apply:
            story = StoryRepository(dsn).get_completed(args.user_id, args.story_id)
            if not story:
                print("跳过，未找到该用户可读的故事。")
                return 0
            chunks = split_story(story["body"])
            print(f"只读预览，第 {story['version']} 版，共 {len(chunks)} 段，各段字数 {[len(c) for c in chunks]}")
            return 0

        with OpenAI(api_key=os.environ["API_KEY"], base_url=os.environ["BASE_URL"],
                    timeout=15, max_retries=0) as client:
            service = MemoryService(dsn, bailian_embedder(client))
            count = service.index_story(args.user_id, args.story_id)
        print(f"写入 {count} 段。" if count else "写入 0 段。故事不可读、正文为空、索引已是最新或生成期间发生改稿。")
        return 0
    except (psycopg.Error, OpenAIError, ValueError) as error:
        # 原始异常可能包含请求正文、数据库行或服务凭证。
        print(f"故事索引失败（{type(error).__name__}）。", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
