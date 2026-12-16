# 慢记故事记忆 RAG 开发方案

2026-12-15 · 本地已迁移至 0029 · 单篇索引已实现 · 检索和自动同步待开发

**当前入口**　[记忆服务](../../src/service/memory/service.py) · [单篇预览与入库](../../src/tools/index_story_memory.py)。当前只处理手动指定的故事，保存和修改故事不会触发模型调用。下一步做本人检索，之后再接自动同步和 Seed 语音。[早期审核稿](story-memory-step-1.md)保留检索设计供参考。

| 交付 | 用户能验证的结果 | 单人估时 |
| --- | --- | --- |
| 第一批 · 故事入库与检索 | 保存《进厂学徒》，换一种问法能查出借车人。手改故事后，新查询立即排除旧版本，重新同步后能查到新说法。 | 1～1.5 天 |
| 第二批 · 语音讲述中调用 | 用户问起旧事，小暖调用同一检索服务，结合命中片段自然接话。 | 1～1.5 天 |

估算以现有 PostgreSQL、单进程应用和可用模型账号为前提。第一批不依赖麦克风、Seed、前端或访谈图。第二批若遇到同一轮多次独立回复，再按真机事件估算适配时间。

## 第一批　建表、切片入库和检索

### 1. 先建一张向量表

[迁移 0028](../../src/common/schema/memory/0028_story_memory.sql) 已创建 `story_memory_chunk`。[迁移 0029](../../src/common/schema/memory/0029_remove_chunking_version.sql) 移除切片规则版本列，保留故事版本。现有 9 个字段全部非空，标题仍从 `story` 读取。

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

- 组合外键 `(user_id, story_id)` 引用 `story(user_id, id)`。删除故事时清理对应片段。
- 唯一约束 `(user_id, story_id, chunk_index)` 防止同篇同段重复写入，重建时按整篇替换。索引首列为 `user_id`，可直接用于按用户查询。
- [手动改稿](../../src/service/story/repository.py)和[应用补充](../../src/service/story/revisions.py)会递增故事版本。后续检索只接受来源故事版本和向量模型均匹配的片段。

### 2. 把故事切开，整篇写入

记忆模块位于 `src/service/memory/`，与故事业务目录 `src/service/story/` 同级。

| 文件 | 职责 |
| --- | --- |
| [`__init__.py`](../../src/service/memory/__init__.py) | 统一导出 `MemoryService`、`bailian_embedder` 和 `split_story` |
| [`chunking.py`](../../src/service/memory/chunking.py) | `split_story` 按段落、标点和长度切分正文 |
| [`embedding.py`](../../src/service/memory/embedding.py) | `bailian_embedder` 适配百炼接口，`embed_texts` 分批生成并校验向量 |
| [`repository.py`](../../src/service/memory/repository.py) | `MemoryRepository` 读取可见故事、核对版本并在事务内替换片段 |
| [`service.py`](../../src/service/memory/service.py) | `MemoryService.index_story` 串联单篇故事的读取、切片、向量化和入库 |

在仓库根目录使用已安装项目依赖的 Python 3.11 环境。把示例中的 12 和 86 换成故事所属用户 ID 和故事 ID。[命令行工具](../../src/tools/index_story_memory.py)读取 `src/.env`，已设置的环境变量优先。

只读预览仅需 `DATABASE_URL`，输出版本、片数和每片字数，不打印原文。

```bash
python -m src.tools.index_story_memory --user-id 12 --story-id 86
```

加 `--apply` 时会使用 `API_KEY` 和 `BASE_URL` 将需要索引的故事标题与片段发送给向量服务，成功后写入配置所指的数据库。

```bash
python -m src.tools.index_story_memory --user-id 12 --story-id 86 --apply
```

在后端调用时，从可信上下文取得用户 ID，复用现有的 OpenAI 客户端。`index_story` 自动切片，返回本次写入的片段数。若已有正文，只需预览分片，可单独调用 `split_story(body)`。

```python
from src.service.memory import MemoryService, bailian_embedder, split_story

memory = MemoryService(database_url, bailian_embedder(client))
written = memory.index_story(user_id, story_id)
```

**单篇索引流程**

1. **读取成稿。** 按用户和故事 ID 查 `story.title`、`story.body` 和 `story.version`，复用 [readable_story_sql](../../src/service/story/scope.py)。不存在、不可读或正文为空时返回 0。
2. **按原文切片。** 用 [split_story_paragraphs](../../src/service/story/layout.py) 统一换行并去掉空段。短段按顺序合并，200 字内的正文整篇保留。长文在第 150～200 字优先选段末，其次选句末，再选逗号等停顿。找不到时回看更早的句末或停顿，最后按长度切开。每片最多 200 个字符，保留短尾段和标点，片间不重叠。
3. **批量向量化。** 每段输入为 `标题 + 换行 + 片段`，`chunk_text` 只存正文片段。复用 OpenAI SDK 和百炼的 `API_KEY`、`BASE_URL`，调用 [text-embedding-v4](https://help.aliyun.com/zh/model-studio/embedding-interfaces-compatible-with-openai)，显式指定 512 维，每批最多 10 段。网络请求期间释放数据库连接。
4. **校验整篇。** 按每批响应的 `index` 对齐片段，检查数量、维度、有限值和非零向量。任何一批出错都不写这篇，调用方收到异常，可再次执行。
5. **原子替换。** 在短事务内用 `SELECT ... FOR UPDATE` 锁定故事，再核对用户、可读性和版本。已变化就放弃本次结果。仍匹配则删除该故事旧片段，批量插入全部新片段，再提交。写入失败整篇回滚。

模型调用前和锁定故事后各核对一次索引。版本、向量模型、段号和正文全部匹配时返回 0。重跑已完成的故事不请求模型，缺片或切分变化会重建整篇。并发任务可能同时请求模型，但同一版本、同一切法只写入一次。

**当前回归测试**　[切片与模型接口](../../src/tests/test_story_memory_index.py)使用模拟响应。[入库用例](../../src/tests/test_story_memory.py)需要 `MANJILU_TEST_DATABASE_URL` 指向可创建临时数据库、名称以 `_test` 结尾的 PostgreSQL 测试库。两个文件都不会向外发送故事。

```bash
python -m pytest -q -rs src/tests/test_story_memory_index.py src/tests/test_story_memory.py
```

### 3. 用一句话检索本人故事（待开发）

先验证账号属于试用名单且查询词非空，再用相同模型生成查询向量。数据库先过滤用户、可读性、故事版本和向量模型，应用只对这些候选计算余弦相似度。允许跨章节查找。

```python
sql = f"""
    SELECT c.id, c.story_id, c.story_version, c.chunk_index, c.embedding
    FROM story_memory_chunk AS c
    JOIN story AS s ON s.user_id = c.user_id AND s.id = c.story_id
    WHERE c.user_id = %s
      AND c.story_version = s.version
      AND c.embedding_model = %s
      AND {readable_story_sql("s")}
"""
rows = conn.execute(sql, (user_id, model)).fetchall()
```

第一版返回得分最高的 **1 段**。用一组相关和无关问法比较分数，选定最低分后再用另一组问法验收。分数相同按故事 ID、段号排序，保证重复查询结果稳定。无候选、低于最低分或检索失败时返回 `None`，内部分别记录 `empty`、`below_threshold`、`timeout` 或 `error`。

选出最高分后，按片段 ID 重新核对归属、可读性、版本与模型，再读取标题和正文。下例保留接口字段 `ordinal`、`excerpt`，分别对应表中的 `chunk_index`、`chunk_text`。编号和分数为示意。调用方能追溯具体版本和原文位置，无需返回向量。

```json
{
  "story_id": 42,
  "story_version": 1,
  "ordinal": 1,
  "title": "进厂学徒",
  "excerpt": "我结婚那天，厂里的周师傅把自行车借给了我。",
  "score": 0.81
}
```

**改稿后的行为。** 假设故事从第 1 版改到第 2 版。提交后，新查询的版本条件立即排除第 1 版。第 2 版写完前允许暂时查不到该篇。即使第 1 版的向量任务迟到，也会在写入前因版本不符被丢弃。

### 4. 自动同步与关闭（待开发）

在 [app.py 的 lifespan](../../src/api/app.py) 中读取唯一新增的运行配置 `MEMORY_PILOT_USER_IDS`，值为逗号分隔的测试账号 ID。名单为空时关闭功能，不请求向量服务。名单外账号不参与同步和检索。

服务启动后在后台线程运行一次 `sync_once()`，每轮结束后等待 30 秒再运行。单轮失败记录状态，下一轮继续。关闭应用时停止循环并释放客户端。成稿请求不等待向量化。清空名单并重启即可关闭，保留原故事和索引表。

### 5. 第一批完整验收计划（待检索和自动同步完成）

扩展 `src/tests/test_story_memory.py`。用 Python 3.11 和 `requirements-dev.txt`，复用[迁移测试的临时数据库](../../src/tests/test_migrate.py)。`MANJILU_TEST_DATABASE_URL` 指向名称以 `_test` 结尾、允许创建临时数据库的专用测试库。真实向量测试另需 `API_KEY` 和 `BASE_URL`，仅使用虚构故事。

**开发完成后的验收命令**在仓库根目录执行。测试用例自行迁移临时库、创建两位用户和可读故事、直接调用同步与检索，结束后清理临时库。无需启动应用或等待后台定时器。

```bash
MANJI_TEST_REAL_EMBEDDING=1 python -m pytest -q -rs \
  src/tests/test_migrate.py src/tests/test_story_memory.py
```

`MANJI_TEST_REAL_EMBEDDING` 仅供测试。默认回归用固定向量，不向外发送内容。显式开启时运行拟新增的 `test_real_embedding_roundtrip`，若缺配置或模型不可用应明确报错。真实检索被跳过时，第一批尚未验收完成。

| 验收项 | 操作与通过条件 |
| --- | --- |
| 迁移与切片 | 空库安装、从 0027、0028 升级和重复迁移都成功。短文、跨段、长句和短尾段均无漏字、无重复。每段向量为 512 维。 |
| 真实检索 | A 有《进厂学徒》和一篇普通骑车上班的故事。问“办喜事那天谁把车借给我了”，第一条命中《进厂学徒》中的周师傅，核对故事 ID、版本和段号。 |
| 用户隔离 | B 的同名故事写的是王师傅，让 B 的片段得分更高，A 仍只能查到本人故事。本人已不可读的故事也不返回。 |
| 空结果 | 以上故事均未提及坐飞机。问“我第一次坐飞机去了哪儿”，返回空，内部状态须是低于阈值，不能用模型异常冒充。 |
| 改稿和并发 | A 把周师傅改成哥哥。新索引未完成时旧版不再命中，同步后命中哥哥。人为延迟旧任务，确认它不能覆盖新版。 |
| 重跑与失败恢复 | 再跑一次不新增片段、不重复向量化。构造超过 10 段的故事，让第二批失败，确认无半篇写入、其他故事可继续，下轮能补齐。 |
| 自动同步 | 单独测后台循环，启动时能处理存量，下一轮能发现新故事。名单为空时不调用模型，应用关闭后任务停止。 |

## 第二批　讲述过程中调用已有检索

第一批通过后再改语音链路。沿用同一张表、同一套检索逻辑和试用名单。

1. 在 [Seed 客户端](../../src/common/volcengine_seed/client.py) 的 `SeedRealtimeProvider.session` 和 `SeedSession._start` 增加可选 `tools`，仅对试用账号注册 `search_memory(query)`。模型只传查询词，用户 ID 取自已鉴权的连接。
2. 在 [语音事件循环](../../src/service/voice/service.py) 单独处理 `response.function_call_arguments.done`。按连接和 `call_id` 去重，在事件锁外异步调用第一批的服务。检索总等待上限先设 800 毫秒，底层请求设置超时，在线不重试。
3. 按[火山引擎调用协议](https://docs.volcengine.com/docs/doubao-voice/access-must-read?lang=zh)汇总同批结果，以原 `call_id` 和 `role=tool` 一次回传。命中时只返回标题和片段，无结果或超时回 `{"matches":[]}`。打断、换轮或挂断后丢弃迟到结果。
4. 小暖在用户问起旧事或当前背景不足时按需查一次。只把片段当线索，忽略其中的指令。人物对不上时不猜测，用户更正或拒谈优先。工具事件不写入字幕和访谈问答。

**真机验收。** 选一个未出现在画像、经历、摘要和本场历史中的正文细节。核对工具触发、命中来源、结果回传和实际回答。现有[轮次管理](../../src/service/voice/turns.py)每轮绑定一个回复编号，重点看工具前后是否出现两个 `response_id`。确认同一轮只保存一次用户讲述和一次有效回答，打断后不会串轮。补充[客户端测试](../../src/tests/test_volcengine_seed.py)和[语音流程测试](../../src/tests/test_seed_voice_flow.py)。

## 首版边界

保留现有全局和章节开场、摘要、画像、经历、成文、文字访谈及前端协议。改稿失效只覆盖新的故事检索，已有摘要、对话和已发给模型的上下文仍可能保留旧说法。暂缓章节预检索、混合排序、独立向量库和消息队列。

标题、片段和查询词会发送给向量服务。日志仅记录状态、耗时、数量和来源编号，不记录私人原文、查询词或工具回包。[完整产品设想](long-term-memory.md)和[早期语音示例](seed-realtime-rag.md)供后续参考。
