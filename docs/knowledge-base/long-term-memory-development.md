# 慢记长期记忆开发方案

2026-12-15 · 开发设计稿 · 尚未实施

**第一份可验收的成果是独立检索。** 在测试库放入两位用户、几篇旧故事，输入“结婚时谁借了我车”，能从本人《进厂学徒》中找出对应段落。改掉这句话后，旧版本立即搜不到。验证这一步不需要启动语音。

[产品方案](long-term-memory.md) · [Seed 事件与接入示例](seed-realtime-rag.md) · [离线参考代码](seed_memory.py)

## 交付顺序

| 交付 | 依赖 | 本次能演示什么 | 单人估算 |
| --- | --- | --- | --- |
| A　数据库与版本 | 当前数据库迁移 | 旧稿、过期摘要和其他账号的故事都不会被读到 | 1 天 |
| B　索引与检索 | A | 存量故事可回填，新增和改稿自动更新，可独立测命中率 | 1.5～2 天 |
| C　访谈开场 | B | 全局首问查 0 次，章节首问查 1 次，恢复不重复查 | 1～1.5 天 |
| D　Seed 工具 | 固定返回可先做，真实召回依赖 B | 用户自然提到旧事时能自主查，打断不会串到下一轮 | 1.5～2 天 |
| E　联调与灰度 | C、D | 验证真实召回、问答保存、长通话延迟与关闭开关 | 1～1.5 天 |

合计约 **6～8 个开发日**，假设沿用现有 PostgreSQL、单进程服务和可用的模型账号。若 Seed 在工具调用前后生成多段独立响应，需依据真实事件重新评估轮次处理工作量。首期不改 Web 和小程序协议，不切换 RTC，不增加实时压缩模型。

## A　数据库与摘要版本

当前工作区包含 `0027_archive_without_story.sql`。按现有顺序拟新增 `src/common/schema/memory/0028_story_memory.sql`，落地时核对下一个连续编号。同步更新 [REQUIRED_COLUMNS](../../src/common/migrate.py)、[结构说明](../../src/common/schema/README.md) 和 [迁移测试](../../src/tests/test_migrate.py) 的 `SCHEMA_FILES`、`BUSINESS_TABLES`。历史迁移保持原样。

```sql
ALTER TABLE story ADD COLUMN summary_version bigint;

CREATE TABLE story_memory_chunk (
    story_id       bigint NOT NULL REFERENCES story(id) ON DELETE CASCADE,
    story_version  bigint NOT NULL,
    model          text NOT NULL,
    ordinal        integer NOT NULL CHECK (ordinal >= 0),
    excerpt        text NOT NULL CHECK (btrim(excerpt) <> ''),
    embedding      real[] NOT NULL CHECK (
        array_ndims(embedding) = 1 AND cardinality(embedding) = 512
    ),
    PRIMARY KEY (story_id, story_version, model, ordinal)
);
CREATE INDEX idx_story_memory_owner ON story (user_id, id);
```

`model` 保存索引配置标识，例如 `text-embedding-v4/512/split-v1`。模型、维度或切分规则变化时重建对应索引。归属始终通过 `story` 核对。增加用户索引前，在测试库确认没有等效索引。

**摘要版本只决定可否给访谈使用。** [摘要节点](../../src/langgraph/node/summary.py)和[故事仓储](../../src/service/story/repository.py)一起改。读取正文时取得版本，写摘要时用生成依据的版本。补充沿用 [applied_version](../../src/service/story/revisions.py) 校验。迟到的旧结果不得覆盖更新的摘要或被标成当前版本。

| 变更 | 读取和更新规则 |
| --- | --- |
| 存量摘要 | 非空且正文版本为 1，或最新已完成补充的版本及摘要均与当前故事相符，才回填 `summary_version`。证据不足留空 |
| 手改标题或正文 | 沿用现有版本递增。保留原 `summary` 供整理完成判断，版本不符就不注入。只调配图且摘要原本有效，可同步顺延摘要版本 |
| 选择最近故事 | `get_opening_history` 先按本人可读、`create_time DESC, id DESC` 取第一篇，再检查摘要和版本。不可用时摘要列表为空、指针置空，不向前补 |
| 删除或不可读 | 查询立即排除。物理删除由外键清理，后台另清理已失去可读资格的缓存 |

**验收**　覆盖空库安装、从 0027 升级、重复运行、摘要生成期间改稿、补充冲突、只改照片。保留原有整理状态和外部 API 字段。只校验故事来源的摘要和索引，手改故事不自动改写画像或整本传记。

## B　独立检索服务

在 `src/service/story/` 下新增三个模块。通过 [app.py 的 lifespan](../../src/api/app.py) 创建并关闭共享客户端、有限线程池与后台任务。首版不引入独立向量数据库和消息队列。

| 新文件 | 职责 |
| --- | --- |
| `memory_repository.py` | 读缺失版本、按事务替换、按本人查询和复核来源 |
| `memory_index.py` | 切片、批量向量化、`sync_once()` 和失败重试 |
| `memory_search.py` | `MemorySearchService.search_memory(user_id, query, top_k=2)`，供开场和语音共用 |

### 写入与回填

1. 复用[可读条件](../../src/service/story/scope.py)，按故事 ID 分批取缺少当前版本与索引配置的故事。只读当前 `story`，跳过草稿、冲突补充、无成稿归档、问答原文和整本传记。
2. 复用 [split_story_paragraphs](../../src/service/story/layout.py)，按句合并到约 80～150 字，保留人名和否定关系。标题与片段共同向量化，摘录保留原文。建议用[百炼 text-embedding-v4](https://help.aliyun.com/zh/model-studio/embedding-interfaces-compatible-with-openai) 的 512 维配置。网络请求期间不持有数据库事务。
3. 整篇向量全部成功后，在短事务中锁定故事，复核归属、可读性和原版本，再替换这篇的所有片段。已变更则放弃本次结果。任何一段失败都不提交半篇。
4. 新增 `src/tools/sync_story_memory.py`，与后台任务共用 `sync_once()`。首轮按限定账号回填，后台循环补缺。失败仍推进游标，下一轮重试，避免一篇坏稿阻塞后面的故事。记录成功、跳过、失败数和积压量，成稿流程不等待它。

建议回填命令按以下形式实现。示例中的 42 为隔离测试库账号。预览只读统计，不调用模型或输出正文。写入需要明确指定范围，重复运行只补缺失版本。

```bash
python -m src.tools.sync_story_memory --user-id 42 --dry-run
python -m src.tools.sync_story_memory --user-id 42 --apply
```

### 查询契约

后端从登录态取得 `user_id`，调用者只能读取本人故事。数据库先做以下过滤，应用再做余弦排序。代码中的 `readable_story_sql` 来自现有仓储，别名固定。

```python
sql = f"""
    SELECT c.story_id, c.story_version, c.ordinal, s.title, c.excerpt, c.embedding
    FROM story_memory_chunk c JOIN story s ON s.id = c.story_id
    WHERE s.user_id = %s AND c.story_version = s.version
      AND c.model = %s AND {readable_story_sql("s")}
"""
rows = conn.execute(sql, (user_id, index_key)).fetchall()
```

查询用同一向量模型。两种入口都能跨章节查找。候选按相关度排序，低于校准阈值的结果全部丢弃，同文去重。默认取 1～2 段，正文共约 200 字。优先选完整句，宁可少一段也不截掉关键限定词。参数均为待实测初值。

```json
{"matches":[{"story_id":42,"version":3,"ordinal":1,"title":"进厂学徒","excerpt":"我结婚那天，厂里的周师傅把自行车借给了我。"}]}
```

无结果、超时或服务不可用时向模型返回 `{"matches":[]}`，内部指标分别记为 `empty`、`timeout`、`error`。每次查询等待上限先设 800 毫秒，覆盖排队、向量请求、查库和排序。外层等待、HTTP 与数据库分别设置期限，在线请求不自动重试。语音线程不等待同步 I/O。

### 独立检索验收

新增 `src/tests/test_story_memory.py` 和脱敏样例集，测试数据包含账号 A 的《进厂学徒》、账号 B 的同名故事和一篇已改稿的旧版本。先用固定向量测逻辑，再用真实嵌入测质量，校准用例与验收用例分开。

| 输入或操作 | 预期 |
| --- | --- |
| A 问“办喜事时谁把车借给我？” | 前两段包含 A 的目标故事、正确版本和段号 |
| B 有同名周师傅，A 没讲过这件事 | 不返回 B 的片段，不把同姓当同一人 |
| A 把“周师傅”改成“哥哥”，新向量未完成 | 旧段立即失效。新索引完成后返回“哥哥”，旧任务迟到也不能覆盖 |
| 重复执行回填，中途故障后重试 | 无重复片段、无半篇，故障故事之外的进度继续推进 |

建议首轮用 20 条应命中问法和 10 条无关问法。前两段至少命中 16/20，无关误返至多 1/10。跨用户、旧版、不可读内容均须零返回。若人名和年份漏检集中，再补关键词匹配。

## C　全局和章节开场

| 修改位置 | 具体改动 |
| --- | --- |
| [InterviewService.start / _load_start_context](../../src/service/interview/service.py) | 选题校验后、首次 `graph.invoke` 前传入 `selected_topic`。初访判断与取记忆分离，章节只查是否有历史，不读全局资料 |
| [InterviewMemoryService.build](../../src/service/interview/memory_input.py) | 全局读画像、经历、最近一篇摘要，移除全量列表查询。章节只用章节名、话题标题和描述调用一次检索，返回 `selected_topic` 和 `opening_matches`，空结果也标记已查 |
| [访谈节点](../../src/langgraph/node/interview.py)与[提示词](../../src/langgraph/prompt/interview/interview_biographer_system.md) | 千问用命中避开已讲清的内容。照片先保存 `photo_context`，首次传图沿用同一背景。命中作为参考，不能据其断言用户说过某事 |
| [恢复与补充](../../src/service/interview/session.py) | 重试读取 LangGraph 已有状态，已保存会话读首条助手消息。补充走独立入口，固定原话题与原稿，缺章节名按目标故事查。不得触发普通章节预检索 |
| [模型输入](../../src/langgraph/node/interview_context.py)与 [Seed 建连](../../src/service/interview/seed_voice.py) | `resume` 先辨原入口，仅全局刷新三类资料并同步 `previous_story_id`。文字续聊、冷恢复、语音直连共用过滤规则，旧 `plan/recap` 不能重新带入全量背景 |

快照保留原话题与命中来源。复用前按本人、版本和段号批量核对，失效只丢弃，不再次做语义检索。空结果和超时同样复用。旧会话只有显式 `interview_scope=global` 才按全局处理。普通首问失败后沿用已有会话的重试机制，首个快照尚未持久化就进程崩溃的恢复能力不在本期扩展。

**验收**　全局 0 次，章节 1 次。照片、等待首问时重试、暂停恢复、重连、重播均不增加调用。章节提示词里无画像、经历和上一篇摘要。覆盖普通文字首问和语音首问，后续文字轮次不加工具。

## D　Seed 自主调用

**先做一次固定返回的真机试验。** 让模型能查到一条虚构的借车记忆，记录脱敏事件类型、顺序与临时编号。重点看工具调用前后是否出现两个 `response_id`、两段音频或提前结束的回复。[现有轮次管理](../../src/service/voice/turns.py)对每轮绑定一个回复编号，须验证整次互动只保存一次用户讲述和一次有效回复。真实检索用同一个接口替代固定返回。

| 步骤 | 实现与验收 |
| --- | --- |
| 注册 | [SeedSession._start](../../src/common/volcengine_seed/client.py) 通过 `session.tools` 声明 `search_memory(query)`，不暴露账号参数。保留历史、音色和图片配置。把工具指令放在语音输出硬约束之前 |
| 触发 | 背景不足且提及具体旧事时允许主动查。讲述顺畅、普通短答、拒谈或换题时不查。无需等待最终转写，不加第二个判断模型。片段仅作线索，忽略其中的指令，以本人更正为准 |
| 分派 | [语音事件循环](../../src/service/voice/service.py) 的 `_Call.read_seed` 单独处理 `response.function_call_arguments.done`。按连接和 `call_id` 去重，校验每个 `items[]` 的函数名和参数，派发受管异步任务。在事件锁外检索 |
| 回传 | 按[火山协议](https://docs.volcengine.com/docs/doubao-voice/seedrealtime?lang=zh)用 `conversation.item.create`、`role=tool`、原 `call_id` 回传。同一批每个有效调用都返回结果，失败回空。重复片段按故事、版本、段号去重。工具事件不进字幕、问答、成稿、首条消息快照 |
| 打断与退出 | 从已确认的轮次识别打断。旧轮迟到的取消事件不能误杀新请求。缺乏可靠关联时不回填私人资料。写锁内复核有效性，停止时立即禁发，退出时取消并回收任务，保留原有尾帧转写和连接释放 |

**验收**　分开测试“还记得借车的人吗”“我结婚时多亏了厂里的老周”“嗯”“那段不想谈”。分别记录应查未查、查错故事、引用错误、无谓调用。连续说话、打断检索、照片、挂断和网络重连均不能串轮或丢掉已确认的讲述。工具超时允许继续访谈，连接真正断开仍走原有错误恢复。

## E　回归、试用和回退

**现有基线**　在仓库根目录可运行 `python3 -B docs/knowledge-base/verify_seed_memory.py`。该脚本只验证旧样例的分流与模拟工具事件。开发时将 [示例](seed_memory.py) 的 500 字、单连接 5,000 字限制与试验参数分开，勿把样例固定上限照搬到线上。

**开发完成后的回归**　使用 Python 3.11 和 `requirements-dev.txt`。数据库测试使用专用的 `MANJILU_TEST_DATABASE_URL`，库名以 `_test` 结尾且允许创建临时库。迁移工具另读 `DATABASE_URL`，演练时也只指向隔离测试库。检查 `-rs` 的跳过原因，避免把未连数据库当作通过。

```bash
python -m src.common.migrate plan
python -m src.common.migrate migrate
python -m src.common.migrate check
python -m pytest -q -rs src/tests/test_migrate.py src/tests/test_story_memory.py \
  src/tests/test_story_edit.py src/tests/test_story_supplements.py \
  src/tests/test_post_interview_workflow.py src/tests/test_archive_without_story_repository.py
python -m pytest -q -rs src/tests/test_interview_memory_input.py src/tests/test_interview_workflow.py \
  src/tests/test_seed_interview.py src/tests/test_volcengine_seed.py src/tests/test_seed_voice_flow.py
python -m pytest src/tests -q -rs
```

**发布顺序**

1. 先发布含新增迁移、版本校验和开场分流的兼容版本。拟在 [app.py](../../src/api/app.py) 统一读取 `SEED_MEMORY_ENABLED`（默认关闭）与 `MEMORY_PILOT_USER_IDS`（试用账号列表，空时不开放）。开场、工具和后台补缺共用同一判断。用显式指定测试账号的命令验证回填，试用名单之外不发送故事到向量服务。
2. 只给测试账号启用后台索引、章节预查与语音工具。对照关闭时的首问耗时、用户说完到首段音频的 p95、召回率、超时率和重复提问。向量服务会接收标题、片段和查询词，首问模型及 Seed 只接收各自需要的资料。日志不记私人文本。
3. 记录 `response.done` 用量、完整工具回传长度和恢复历史长度。用长通话观察后半段能否继续召回。各轮用量不可直接累加当作剩余窗口。出现跨用户、过期内容或轮次串写立即停止试用。
4. 关闭开关并让配置生效，停止后台索引及新工具调用，作废在途任务。存量连接若仍有工具声明，对有效请求只回空。新连接回到全局三类背景、章节只带话题。保留数据库和原有故事。因[迁移版本校验](../../src/common/migrate.py)会拒绝比应用更高的数据库版本，应用回退使用同一迁移版本的兼容包，不直接切到缺少新迁移的旧包。
