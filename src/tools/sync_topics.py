"""按年代导入话题。--plan 只读检查差异，--migrate 在同一事务中升级数据库并导入模板。"""

import argparse
import json
import os
from pathlib import Path
import sys

from dotenv import load_dotenv
import psycopg

SRC_DIR = Path(__file__).resolve().parents[1]
if __package__ in (None, ""):
    sys.path.insert(0, str(SRC_DIR.parent))

from src.common.migrate import apply_migrations
from src.service.catalog import templates


def register_key(key, seen, path):
    if not isinstance(key, str) or not key.strip():
        raise ValueError(f"{path.name} 缺少有效的模板编号")
    if key in seen:
        raise ValueError(f"{path.name} 出现重复的模板编号：{key}")
    seen.add(key)
    return key


def template_rows():
    paths = sorted(templates.DATA_DIRECTORY.glob("[0-9][0-9].md"))
    if not paths:
        raise ValueError("没有找到年代模板 MD 文件，已取消导入")
    result = {}
    chapter_keys = set()
    topic_keys = set()
    for path in paths:
        decade = int(path.stem)
        chapters = []
        for order, volume in enumerate(templates.read_volumes(decade), 1):
            chapter_key = register_key(volume.get("key"), chapter_keys, path)
            chapter = (chapter_key, volume["title"], volume["decade"], volume["volume_title"], order)
            topics = []
            for section in volume["sections"]:
                for topic in section["topics"]:
                    topic_key = register_key(topic.get("key"), topic_keys, path)
                    topics.append((topic_key, section["section"], topic["title"], topic["description"], len(topics) + 1))
            chapters.append((chapter, topics))
        if not any(topics for _, topics in chapters):
            raise ValueError(f"{path.name} 没有话题，已取消导入")
        result[decade] = chapters
    return result


def save_chapter(cursor, decade, chapter):
    saved = cursor.execute("""
        INSERT INTO chapter (birth_decade, template_key, title, decade_title, volume_title, sort_order)
        VALUES (%s, %s, %s, %s, %s, %s)
        ON CONFLICT (template_key) DO UPDATE SET
            title = EXCLUDED.title, decade_title = EXCLUDED.decade_title,
            volume_title = EXCLUDED.volume_title, sort_order = EXCLUDED.sort_order
        WHERE chapter.birth_decade = EXCLUDED.birth_decade
        RETURNING id
    """, (decade, *chapter)).fetchone()
    if not saved:
        raise ValueError(f"章节编号不能跨年代复用：{chapter[0]}")
    return saved[0]


def save_topics(cursor, chapter_id, chapter_key, topics):
    cursor.executemany("""
        INSERT INTO topic (chapter_id, template_key, section_title, title, description, sort_order, source)
        VALUES (%s, %s, %s, %s, %s, %s, 'template')
        ON CONFLICT (template_key) DO UPDATE SET
            section_title = EXCLUDED.section_title, title = EXCLUDED.title,
            description = EXCLUDED.description, sort_order = EXCLUDED.sort_order
        WHERE topic.chapter_id = EXCLUDED.chapter_id
    """, [(chapter_id, *topic) for topic in topics])
    if cursor.rowcount != len(topics):
        raise ValueError(f"话题编号不能跨章节复用：{chapter_key}")


def needs_sync():
    by_decade = template_rows()
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn, conn.cursor() as cursor:
        cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        cursor.execute("SET LOCAL statement_timeout = '120s'")
        for decade, chapters in by_decade.items():
            if not cursor.execute("SELECT 1 FROM birth_decade_options WHERE birth_decade = %s", (decade,)).fetchone():
                return True
            stored_chapters = set(cursor.execute("""
                SELECT template_key, title, decade_title, volume_title, sort_order FROM chapter
                WHERE birth_decade = %s AND template_key IS NOT NULL
            """, (decade,)).fetchall())
            if any(chapter not in stored_chapters for chapter, _ in chapters):
                return True

            # 导入只改模板字段，保留人工停用状态；只有从文件移除的启用题需要下架。
            stored_topics = cursor.execute("""
                SELECT c.template_key, t.template_key, t.section_title, t.title, t.description, t.sort_order,
                       t.is_enabled FROM topic t JOIN chapter c ON c.id = t.chapter_id
                WHERE c.birth_decade = %s AND t.source = 'template' AND t.template_key IS NOT NULL
            """, (decade,)).fetchall()
            expected_rows = {(chapter[0], *topic) for chapter, topics in chapters for topic in topics}
            if not expected_rows.issubset({row[:-1] for row in stored_topics}):
                return True
            expected_keys = {row[1] for row in expected_rows}
            if any(row[-1] and row[1] not in expected_keys for row in stored_topics):
                return True
    return False


def sync_topics(*, migrate=False):
    by_decade = template_rows()
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn, conn.transaction(), conn.cursor() as cursor:
        cursor.execute("SET LOCAL statement_timeout = '120s'")
        if migrate:
            apply_migrations(conn)
        for decade, chapters in by_decade.items():
            cursor.execute("INSERT INTO birth_decade_options (birth_decade) VALUES (%s) ON CONFLICT DO NOTHING",
                           (decade,))
            for chapter, topics in chapters:
                chapter_id = save_chapter(cursor, decade, chapter)
                save_topics(cursor, chapter_id, chapter[0], topics)
            keys = [topic[0] for _, topics in chapters for topic in topics]
            cursor.execute("""
                UPDATE topic t SET is_enabled = FALSE FROM chapter c
                WHERE t.chapter_id = c.id AND c.birth_decade = %s
                  AND t.source = 'template' AND t.is_enabled
                  AND t.template_key IS NOT NULL AND t.template_key <> ALL(%s)
            """, (decade, keys))
            print(f"{decade}.md：{len(chapters)} 章，{len(keys)} 题，本次下架 {cursor.rowcount} 题")
    print("全部模板导入成功")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--plan", action="store_true", help="输出是否需要导入模板")
    modes.add_argument("--migrate", action="store_true", help="在同一事务中执行待升级 SQL 和模板导入")
    args = parser.parse_args(argv)
    load_dotenv(SRC_DIR / ".env")
    if args.plan:
        print(json.dumps({"needs_sync": needs_sync()}))
    else:
        sync_topics(migrate=args.migrate)


if __name__ == "__main__":
    main()
