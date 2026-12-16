# 慢记故事记忆 · 第一步开发审核稿

2026-12-15　·　历史审核稿　·　[原始补丁](story-memory-step-1.patch)　·　[当前开发进度与运行方式](long-term-memory-development.md)

**[记忆模块](../../src/service/memory/__init__.py)已实现切片、向量化和单篇入库。** 从 `src.service.memory` 导入 `MemoryService`，调用 `MemoryService(database_url, embed).index_story(user_id, story_id)`。检索和自动同步尚待开发。下文保留早期设计、测试记录和补丁，使用的是迁移前的目录和类名，请勿在当前工作区应用补丁。

| 审核项 | 这一步的选择 |
| --- | --- |
| 入口 | 后端内部方法，传入已确认的用户 ID 和故事 ID。无对外 HTTP 接口。 |
| 数据 | 仅处理本人当前可读的 `story`。不读取问答、摘要、画像或传记。 |
| 检索 | 512 维，按用户精确计算余弦相似度，最高分达到阈值才返回 1 段。 |
| 更新 | 修改故事后旧版本立即退出新检索。本步需要手动再次索引，下一步才自动同步。 |
| 失败 | 不存在、不可读、已处理或版本已变则跳过。模型或数据库故障抛出异常，便于区分失败和无匹配。 |

## 1. 先看实际演示结果

在临时 PostgreSQL 库用 `StoryRepository.create` 新建《进厂学徒》，再用 `update_completed` 把“周师傅”改为“哥哥”。下表是运行结果，使用本地固定向量，验证数据库行为和返回值。真实中文语义召回另有独立验收。

| 顺序 | 操作 | 实际结果 |
| --- | --- | --- |
| 1 | 首次索引，同版本再索引 | 写入 1 段，重跑写入 0 段 |
| 2 | 问“办喜事那天谁把车借给我了？” | 第 1 版第 0 段，借车人是周师傅 |
| 3 | 问“第一次坐飞机？” | `None` |
| 4 | 保存改稿，暂不重建，重复第 2 问 | `None`，旧版已失效 |
| 5 | 手动重建，重复第 2 问 | 第 2 版第 0 段，借车人是哥哥 |

最后一问返回如下。分数 1.0 来自固定向量，不能据此选线上阈值。

```json
{
  "story_id": 1,
  "story_version": 2,
  "ordinal": 0,
  "title": "进厂学徒",
  "excerpt": "我结婚那天，哥哥把自行车借给了我。",
  "score": 1.0
}
```

## 2. 开发顺序和代码位置

原始审核环境已包含表结构、迁移登记、数据库说明和迁移测试。[审核补丁](story-memory-step-1.patch)基于完成 0029 迁移、尚未创建 `memory.py` 和 `test_story_memory.py` 的代码副本。

| 顺序 | 文件 | 改动 |
| --- | --- | --- |
| 1 | [0028_story_memory.sql](../../src/common/schema/memory/0028_story_memory.sql) | 新建片段表，给故事表添加归属唯一键，保留已有故事内容 |
| 2 | [0029_remove_chunking_version.sql](../../src/common/schema/memory/0029_remove_chunking_version.sql) | 仅删除切片规则版本列，保留故事版本和已有片段 |
| 3 | [src/common/migrate.py](../../src/common/migrate.py) | 将片段表的九列登记到 `REQUIRED_COLUMNS` |
| 4 | [src/common/schema/README.md](../../src/common/schema/README.md) | 登记迁移编号、索引生命周期和版本约束 |
| 5 | `src/service/story/memory.py` | 实现切片、百炼适配、单篇写入和检索 |
| 6 | [src/tests/test_migrate.py](../../src/tests/test_migrate.py) | 更新迁移文件和业务表清单，测试从 0027、0028 升级、维度限制和级联删除 |
| 7 | `src/tests/test_story_memory.py` | 测试读写、用户隔离、并发改稿、故障回滚和可选的真实模型调用 |

### 2.1 建向量表

迁移到 0029 后，片段表有 9 个字段，全部非空。每个用户的每篇故事只保留一套片段。组合外键保证 `user_id` 与故事归属一致，查询仍需主动按登录用户过滤。片段记录故事版本和向量模型。故事改稿不受旧索引阻塞。标题取自故事表，向量维度固定为 512。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `BIGINT` | 数据库自动分配的片段行主键，重建后重新分配 |
| `user_id` | `BIGINT` | 故事所属用户，按用户筛选的首列 |
| `story_id` | `BIGINT` | 来源故事，与 `user_id` 一起校验归属 |
| `story_version` | `BIGINT` | 切片时的故事版本，必须大于 0 |
| `chunk_index` | `INTEGER` | 篇内段号，从 0 开始 |
| `chunk_text` | `TEXT` | 正文片段，必须包含非空白字符 |
| `embedding_model` | `TEXT` | 向量模型名称，如 `text-embedding-v4` |
| `embedding` | `REAL[]` | 512 维非零向量，元素均为非空有限数 |
| `create_time` | `TIMESTAMPTZ` | 本次入库时间，默认 `CURRENT_TIMESTAMP` |

下列 SQL 展示 0028 和 0029 依次执行后的等效结构。原始迁移 0028 保持不变。

```sql
-- 组合外键要求父表有对应的唯一键，同时支持按用户定位故事。
ALTER TABLE story ADD CONSTRAINT uq_story_owner_id UNIQUE (user_id, id);

CREATE TABLE story_memory_chunk (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id BIGINT NOT NULL,
    story_id BIGINT NOT NULL,
    story_version BIGINT NOT NULL CHECK (story_version > 0),
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    chunk_text TEXT NOT NULL CHECK (chunk_text ~ '[^[:space:]]'),
    embedding_model TEXT NOT NULL CHECK (embedding_model ~ '[^[:space:]]'),
    embedding REAL[] NOT NULL,
    create_time TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_story_memory_owner FOREIGN KEY (user_id, story_id)
        REFERENCES story (user_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_story_memory_chunk UNIQUE (user_id, story_id, chunk_index),
    -- 余弦计算要求向量非零且每一项均为有限数。先判断形状，再查一维数组中的空值。
    CONSTRAINT ck_story_memory_embedding CHECK (
        CASE WHEN array_ndims(embedding) = 1 AND cardinality(embedding) = 512 THEN
            array_position(embedding, NULL) IS NULL
            AND '-Infinity'::REAL < ALL (embedding)
            AND 'Infinity'::REAL > ALL (embedding)
            AND 0::REAL <> ANY (embedding)
        ELSE FALSE END
    )
);

COMMENT ON TABLE story_memory_chunk IS '故事正文的向量索引，每篇故事按整篇事务替换';
COMMENT ON COLUMN story_memory_chunk.id IS '片段行的唯一编号，重新入库后重新分配';
COMMENT ON COLUMN story_memory_chunk.user_id IS '故事所属用户，与 story_id 一起校验归属';
COMMENT ON COLUMN story_memory_chunk.story_id IS '来源故事编号，删除故事时级联清除片段';
COMMENT ON COLUMN story_memory_chunk.story_version IS '切分时的 story.version，检索时仅使用与故事当前版本相同的片段';
COMMENT ON COLUMN story_memory_chunk.chunk_index IS '片段在故事中的顺序，从 0 开始';
COMMENT ON COLUMN story_memory_chunk.chunk_text IS '正文原文片段，不附加故事标题';
COMMENT ON COLUMN story_memory_chunk.embedding_model IS '生成向量使用的模型名称，如 text-embedding-v4';
COMMENT ON COLUMN story_memory_chunk.embedding IS '512 维非零向量，各元素均为非空有限实数';
COMMENT ON COLUMN story_memory_chunk.create_time IS '本次片段入库的事务时间';
```

### 2.2 切分正文

复用 [split_story_paragraphs](../../src/service/story/layout.py) 规范换行和段落空白。每段最多 200 字。优先在窗口内最后一个句末或段末切开，再找逗号等停顿，连续无标点才按长度拆开。短文和尾段照常保存，不重叠、不补写。向量输入为标题、换行和片段，`chunk_text` 仅保存正文。检索结果为兼容原示例，仍将段号和片段映射为 `ordinal` 和 `excerpt`。

### 2.3 生成向量并整篇写入

1. `index_story(user_id, story_id)` 同时核对归属和[可读条件](../../src/service/story/scope.py)。当前故事版本和模型已有对应片段时返回 0，不请求模型。首次读取后关闭数据库连接。
2. 复用 OpenAI SDK 调用[百炼 text-embedding-v4](https://help.aliyun.com/zh/model-studio/embedding-interfaces-compatible-with-openai)，每批最多 10 段，显式请求 512 维。按响应中的 `index` 恢复次序，拒绝缺段、重复、维度错误、非有限值和零向量。
3. 所有批次成功后再打开事务。锁定故事行，复核归属、可读性及版本。若其他任务已为同版故事写好相同模型的片段则跳过。删除该篇旧片段并写入全部新片段，任何一条插入失败都回滚。这样改短正文也不会遗留多余尾段。
4. 旧任务完成时若已有新稿，则返回 0。第二步的自动同步可直接复用该方法，本次不加定时器或消息队列。

### 2.4 查询并复核原文

1. `search_memory(user_id, query)` 对空查询直接返回 `None`。用相同模型将其余查询转为向量。
2. SQL 关联 `story`，只取本人可读、故事版本和向量模型匹配的候选编号及向量。Python 计算余弦相似度。低于 `min_score` 不返回，平分时取故事 ID 和段号较小的一条。
3. 排序结束后重新查询命中行，按相同条件核对来源，再读取标题和原文。若排序期间已改稿，丢弃这次命中。只返回 1 段，不输出向量。

### 2.5 后端调用示例

以下代码演示接入位置，尚未挂到正式业务入口。用户标识由可信调用方提供。真实调用会将标题、片段和查询词发送给百炼，联调时只使用隔离测试库和虚构故事。

```python
import os

from openai import OpenAI
from src.service.story.memory import StoryMemoryService, bailian_embedder


def verify_one_story(test_dsn: str, user_id: int, story_id: int, min_score: float):
    with OpenAI(api_key=os.environ["API_KEY"], base_url=os.environ["BASE_URL"],
                timeout=15, max_retries=0) as client:
        memory = StoryMemoryService(test_dsn, bailian_embedder(client), min_score=min_score)
        written = memory.index_story(user_id, story_id)
        hit = memory.search_memory(user_id, "办喜事那天谁把车借给我了？")
        return written, hit
```

`min_score` 由调用方显式传入。真实模型用例先比较“一次婚礼借车”和“一次乘船出海”的得分，用两者的中点试验另一组正反问法。这个小样本只验证接口和检索流程，尚不足以确定所有用户的通用阈值。

## 3. 验收与复现

在 0029 结构下使用 Python 3.11 和 PostgreSQL 18.6 验证。56 项迁移测试通过，包含已存片段从 0028 升级后其余字段不变的检查。隔离副本中的 12 项记忆用例使用本地固定向量，全部通过。1 项百炼真实向量测试未开启。

| 验证场景 | 结果 |
| --- | --- |
| 从 0027 升级、重复迁移、错误维度、删除故事 | 原故事保留，重复迁移保留片段，511 维被拒绝，删除时级联清理 |
| 两个账号同名故事、本人不可读故事、无章节全局故事 | 不串账号，不可读内容被排除，显式全局故事可检索 |
| 长文 11 段、响应乱序、第二批失败 | 分成 10 段和 1 段请求，按返回编号复位，失败时无半篇入库 |
| 手改正文、缩短故事、旧任务迟到、排序期间改稿 | 旧版本不再返回，新版不被旧任务覆盖，多余尾段消失 |
| 重复索引、同版并发、写到一半失败 | 同版重跑不请求模型，同版并发不重复替换，写入失败后可重试 |
| 真实同义问法、无关问法和分数阈值 | 已提供可选测试，尚未验证实际模型效果 |

### 3.1 审核代码与检查补丁

以下命令只适用于上述原始审核环境。当前项目的运行和回归命令见[总体方案第 2 节](long-term-memory-development.md)。

```bash
git apply --stat docs/knowledge-base/story-memory-step-1.patch
git apply --check --whitespace=error-all docs/knowledge-base/story-memory-step-1.patch
```

### 3.2 在隔离副本复现

以下命令用于审核通过后的独立测试副本。使用已安装 `requirements-dev.txt` 的 Python 3.11 环境。`MANJILU_TEST_DATABASE_URL` 需指向库名以 `_test` 结尾、可创建临时库的 PostgreSQL 测试环境。测试自行执行迁移并清理临时库，无需为业务库执行迁移。

```bash
git apply docs/knowledge-base/story-memory-step-1.patch
python -m pytest -q -rs src/tests/test_migrate.py src/tests/test_story_memory.py \
  src/tests/test_story_edit.py src/tests/test_story_supplements.py \
  src/tests/test_story_creation_idempotency.py
```

### 3.3 可选的百炼真实检索验收

在上述测试环境另行设置 `API_KEY` 和 `BASE_URL`。下列单独命令会产生真实向量接口调用，仅使用测试中创建的虚构数据。

```bash
MANJI_TEST_REAL_EMBEDDING=1 python -m pytest -q -rs -s \
  src/tests/test_story_memory.py::test_real_embedding_roundtrip
```

用例加入同名故事和骑车上班的干扰片段。预期“办喜事那天谁把车借给我了”命中 A 的周师傅，“第一次坐飞机”返回空，改稿重建后命中哥哥。只有该用例实际通过才能确认这组问法的真实召回效果。测试如被跳过，先检查测试库配置。

## 4. 服务完整源码

下列 `src/service/story/memory.py` 与补丁逐字一致。当前模型为 `text-embedding-v4`。若只调整切分规则，需清理受影响的片段并重新索引。调整维度还要迁移数据库约束。

```python
"""手动索引一篇可读故事，按用户检索当前版本的正文片段。"""

from collections.abc import Callable
from math import fsum, hypot, isfinite
import re

from openai import OpenAI
import psycopg
from psycopg.rows import dict_row

from .layout import split_story_paragraphs
from .scope import readable_story_sql

MODEL = "text-embedding-v4"
DIMENSIONS = 512
MAX_CHARS = 200
BATCH_SIZE = 10
Embed = Callable[[list[str]], list[list[float]]]

_SENTENCE_END = re.compile(r'(?:[。！？!?]+[”’」』）】"]*|\n)')
_PAUSE = re.compile(r"[，、；：,;:]")


def split_story(body: str) -> list[str]:
    """合并短段，长文优先在句末拆分。只规范段落边界，不添加标题。"""
    text = "\n".join(split_story_paragraphs(body))
    chunks = []
    start = 0
    while start < len(text):
        end = min(start + MAX_CHARS, len(text))
        if end < len(text):
            for pattern in (_SENTENCE_END, _PAUSE):
                cut = max((m.end() for m in pattern.finditer(text, start, end)), default=0)
                if cut:
                    end = cut
                    break
        excerpt = text[start:end].strip()
        if excerpt:
            chunks.append(excerpt)
        start = end
    return chunks


def bailian_embedder(client: OpenAI) -> Embed:
    """由调用方管理客户端的凭证、超时和关闭。每批返回与输入顺序相同的向量。"""
    def embed(texts: list[str]) -> list[list[float]]:
        response = client.embeddings.create(
            model=MODEL, input=texts, dimensions=DIMENSIONS, encoding_format="float",
        )
        items = sorted(response.data, key=lambda item: item.index)
        if [item.index for item in items] != list(range(len(texts))):
            raise ValueError("向量返回编号不完整或重复")
        return [item.embedding for item in items]

    return embed


def _norm(vector: list[float]) -> float:
    if len(vector) != DIMENSIONS or not all(
        type(value) in (int, float) and isfinite(value) for value in vector
    ):
        raise ValueError("向量维度或数值无效")
    norm = hypot(*vector)
    if not isfinite(norm) or norm == 0:
        raise ValueError("向量长度无效")
    return norm


# 排名和读取原文使用同一套资格判断。SQL 中的别名是固定常量。
_ELIGIBLE = f"""
    FROM story_memory_chunk AS c
    JOIN story AS s ON s.user_id = c.user_id AND s.id = c.story_id
    WHERE c.user_id = %s AND c.story_version = s.version
      AND c.embedding_model = %s
      AND {readable_story_sql("s")}
"""


def _best_match(rows: list[dict], query: list[float], min_score: float) -> dict | None:
    length = hypot(*query)
    best = None
    for row in rows:
        candidate = row["embedding"]
        denominator = length * _norm(candidate)
        score = fsum(a * b for a, b in zip(query, candidate)) / denominator
        score = max(-1.0, min(1.0, score))
        if score >= min_score and (best is None or score > best["score"]):
            best = {**row, "score": score}
    return best


class StoryMemoryService:
    def __init__(self, database_url: str, embed: Embed, *, min_score: float):
        if not database_url:
            raise ValueError("缺少数据库连接配置")
        if not -1 <= min_score <= 1:
            raise ValueError("余弦相似度阈值必须在 -1 到 1 之间")
        self._database_url = database_url
        self._embed = embed
        self._min_score = min_score

    def _connect(self):
        return psycopg.connect(self._database_url, row_factory=dict_row, connect_timeout=5)

    def _vectors(self, texts: list[str]) -> list[list[float]]:
        vectors = []
        for offset in range(0, len(texts), BATCH_SIZE):
            batch = texts[offset:offset + BATCH_SIZE]
            result = self._embed(batch)
            if len(result) != len(batch):
                raise ValueError("向量数量与输入不符")
            for vector in result:
                _norm(vector)
            vectors.extend(result)
        return vectors

    def index_story(self, user_id: int, story_id: int) -> int:
        """返回写入的片段数。无权读取、无正文、已经索引或生成期间版本变化时返回 0。"""
        with self._connect() as conn:
            story = conn.execute(
                f"""SELECT s.title, s.body, s.version FROM story AS s
                    WHERE s.user_id = %s AND s.id = %s AND {readable_story_sql("s")}
                      AND NOT EXISTS (
                          SELECT 1 FROM story_memory_chunk AS c
                          WHERE c.user_id = s.user_id AND c.story_id = s.id
                            AND c.story_version = s.version
                            AND c.embedding_model = %s
                      )""",
                (user_id, story_id, MODEL),
            ).fetchone()
        if not story:
            return 0
        chunks = split_story(story["body"])
        if not chunks:
            return 0

        # 此时读取连接已经关闭。整篇向量准备好后才开启写事务。
        vectors = self._vectors([f"{story['title']}\n{text}" for text in chunks])
        version = story["version"]
        with self._connect() as conn:
            current = conn.execute(
                f"""SELECT s.id FROM story AS s
                    WHERE s.user_id = %s AND s.id = %s AND s.version = %s
                      AND {readable_story_sql("s")} FOR UPDATE OF s""",
                (user_id, story_id, version),
            ).fetchone()
            if not current:
                return 0
            # 等待行锁期间，另一个任务可能已经写入了同一版。
            if conn.execute(
                """SELECT 1 FROM story_memory_chunk
                   WHERE user_id = %s AND story_id = %s AND story_version = %s
                     AND embedding_model = %s LIMIT 1""",
                (user_id, story_id, version, MODEL),
            ).fetchone():
                return 0
            conn.execute(
                "DELETE FROM story_memory_chunk WHERE user_id = %s AND story_id = %s",
                (user_id, story_id),
            )
            with conn.cursor() as cur:
                cur.executemany(
                    """INSERT INTO story_memory_chunk
                           (user_id, story_id, story_version, chunk_index, chunk_text,
                            embedding_model, embedding)
                       VALUES (%s, %s, %s, %s, %s, %s, %s::real[])""",
                    [(user_id, story_id, version, i, text, MODEL, vectors[i])
                     for i, text in enumerate(chunks)],
                )
        return len(chunks)

    def search_memory(self, user_id: int, query: str) -> dict | None:
        """只返回达到阈值的第一条。数据库或模型异常交给调用方处理。"""
        query = query.strip()
        if not query:
            return None
        vector = self._vectors([query])[0]
        with self._connect() as conn:
            conn.autocommit = True
            rows = conn.execute(
                "SELECT c.id, c.story_id, c.story_version, c.embedding "
                + _ELIGIBLE + " ORDER BY c.story_id, c.chunk_index",
                (user_id, MODEL),
            ).fetchall()
            best = _best_match(rows, vector, self._min_score)
            if best is None:
                return None
            # 排序时可能发生改稿。用新快照复核权限和版本，只读命中行的原文。
            hit = conn.execute(
                "SELECT c.story_id, c.story_version, c.chunk_index AS ordinal, s.title, c.chunk_text AS excerpt "
                + _ELIGIBLE + " AND c.id = %s AND c.story_id = %s AND c.story_version = %s",
                (user_id, MODEL, best["id"], best["story_id"], best["story_version"]),
            ).fetchone()
        return {**hit, "score": best["score"]} if hit else None
```
