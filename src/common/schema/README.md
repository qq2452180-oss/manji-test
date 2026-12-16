# 当前版本数据库结构

这里保存按编号执行的数据库 SQL。0001–0008 是原始建表基线；已发布文件保持不变，后续字段和表通过新增编号 SQL 增量升级。

| 模块 | 执行顺序及文件 | 用途 |
| --- | --- | --- |
| 账号 | `account/0001_users.sql` | 用户、登录凭证、体验身份 |
| 访谈 | `interview/0002_interview_sessions.sql` | 会话、完整消息上下文、消息编号约束 |
| 访谈 | `interview/0003_media.sql` | 图片归属和文件路径 |
| 记忆 | `memory/0004_user_profiles.sql` | 用户画像 |
| 记忆 | `memory/0005_life_events.sql` | 经历索引 |
| 内容 | `content/0006_chapter.sql` | 章节名称、排序及启用状态 |
| 内容 | `content/0007_story.sql` | 故事、摘要、章节关联及记忆处理状态 |
| 内容 | `content/0008_topic.sql` | 话题名称、必填简短说明、所属章节、排序及启用状态 |
| 内容 | `content/0009_story_revisions.sql` | 故事版本和更新时间、补充快照与独立处理进度 |
| 内容 | `content/0010_biography.sql` | 每个用户的传记全文和更新时间 |
| 访谈 | `interview/0011_rtc_calls.sql` | 旧通话元数据表；保留迁移历史，当前 RTC 不使用 |
| 账号 | `account/0012_sms_login.sql` | 用户表增加可为空且唯一的手机号 |
| 账号 | `account/0013_session_expiry.sql` | 正式账号的登录凭证增加固定到期时间 |
| 内容 | `content/0014_decade_catalog.sql` | 主人公出生年代、分年代的卷名与话题小节 |
| 内容 | `content/0015_occupation_topics.sql` | 职业补充话题的用户归属，公共话题保持不变 |
| 账号 | `content/0016_occupation_selection.sql` | 保存职业选择及已完成补题的年代、职业组合 |
| 账号 | `account/0017_gender_selection.sql` | 保存可为空的主人公性别，限定为 `male` 或 `female` |
| 内容 | `content/0018_chapter_stage_titles.sql` | 将三套出生年代模板的章节名更新为对应的人生阶段名 |
| 账号 | `account/0019_user_basic_info.sql` | 主人公基础资料，每个账号最多一份，姓名选填，出生年代、性别、主要职业必填 |
| 内容 | `content/0020_chapter_decade_labels.sql` | 将标准章节的 `volume_title` 更新为访谈卡片上的数字年代 |
| 内容 | `content/0021_template_keys.sql` | 给已有模板章节和公共话题绑定固定编号 |
| 内容 | `content/0022_restore_chapter_volume_titles.sql` | 按章节固定编号恢复原文学卷名 |
| 内容 | `content/0023_birth_decades.sql` | 统一管理已开放的出生年代 |
| 内容 | `content/0024_topic_source.sql` | 标记公共模板题、职业补题和用户手动添加的话题 |
| 内容 | `content/0025_chapter_decade_title.sql` | 保存访谈卡片展示的年代副标题 |
| 内容 | `content/0026_biography_cover.sql` | 每本传记的书名、副标题、作者署名、颜色和封面照片标识 |
| 访谈 | `interview/0027_archive_without_story.sql` | 无生活素材的访谈只归档，保留问答并释放补充入口 |
| 记忆 | `memory/0028_story_memory.sql` | 本人故事的正文片段、向量与来源版本 |
| 记忆 | `memory/0029_remove_chunking_version.sql` | 移除切片规则版本，保留故事版本 |

按全局文件编号执行，不能按模块名称排序。会话建表文件同时创建消息编号校验函数；故事依赖用户、章节和经历表，话题依赖章节表。业务关联使用章节和话题的自增整数 `id`。年代模板通过 `template_key` 与数据库记录对应。话题不保存固定开场问题或参考追问。

## 初始化与检查

在项目根目录运行，使用已安装项目依赖的 Python：

```sh
python src/tools/run_sql.py init --database manji_v2
python src/tools/run_sql.py check --database manji_v2
```

工具读取 `src/.env` 的 `DATABASE_URL`（运行环境优先）。`--database` 沿用主机、端口和账号，只替换本次连接的数据库名，不修改配置文件。目标数据库须事先创建，并允许该账号建表。

`init` 在同一事务内建立全部结构和 `src_schema_migrations` 初始化记录；失败时整体回滚。相同文件重复初始化不会重建表。`check` 只读校验记录和全部业务表的必要字段。已有登记数据库运行 `migrate`，先检查已安装文件的校验和，再以事务追加未安装的编号 SQL。0009 不重建故事或访谈，不改变已有正文和来源；现有故事从版本 1 开始。

部署工具还会调用只读 `plan`，校验已有迁移历史并列出待执行编号；数据库已经是最新版本时，也检查必要业务字段。空库只返回计划，不建表；未登记的非空库会被拒绝。在已配置运行环境 `DATABASE_URL` 的终端或应用容器中，可以直接运行：

```sh
python -m src.common.migrate plan
```

该模块命令仅使用环境变量，不自动加载 `src/.env`。输出包括 `pending_versions`、数据库名及实际连接的服务器地址和端口，部署脚本用它核对备份目标，不输出账号或密码。

### 导入话题

本地新库初始化或已有库升级到 0025 后，可在项目根目录或应用容器中对照 `src/data/` 里的年代模板检查目录，再执行导入。修改模板或新增年代文件（例如 `src/data/80.md`）后可重复执行。

```sh
python -m src.tools.sync_topics --plan
python -m src.tools.sync_topics
```

`--plan` 只读比较模板与数据库。不带参数时写入目录。导入脚本使用环境变量 `DATABASE_URL`，未设置时读取 `src/.env`。如果建表时用了 `--database`，请确保 `DATABASE_URL` 指向同一个库。生产发布会自动执行所需同步。用户首次选择年代时只查库，若目录还没有可用话题，选择不会保存。

也可以在 PyCharm 里直接运行 `src/tools/sync_topics.py`。脚本注册新年代，按 `template_key` 新增或更新章节和话题，按文件顺序排序。已有编号不能跨年代或跨章复用。所有年代一起提交，出错整批回滚。

每份 MD 对应该年代的完整模板。文件里移除的话题会自动下架（`is_enabled = FALSE`），原记录和历史访谈保留。已停用的题不会自动启用。整份文件没有话题时取消导入，未读取的年代、没有模板编号的通用题、职业补题和用户自建题不受影响。

### 早期迁移说明

0010 只创建 `biography` 表，不修改已有故事和访谈，也不调用模型。用户明确结束并要求成文后，业务流程读取旧传记、融合本次故事并保存全文。已有用户首次融合时，以现有故事组成初始旧稿。

0011 创建的 `rtc_calls` 表已停止使用，SQL 文件保留以兼容已登记的迁移校验和。当前 RTC 只在单进程内存中管理通话，消息由现有访谈服务保存；重启后重新拨打，不恢复旧通话。就绪检查不再要求 `rtc_calls` 表存在，本次代码清理不删除已有数据库中的表或数据。

0012 在 `users` 表中增加 `phone_e164` 字段，按 E.164 格式保存已验证的手机号，每个号码对应一个账号。已有账号的手机号默认为空。验证码与发送限频记录保存在当前后端进程的内存中，重启后用户可重新获取验证码。

0013 为已有正式账号的有效凭证保留从迁移执行时起算的 30 天过渡期。新登录凭证和升级为正式账号的凭证从签发或升级时起有效 720 小时。查询不会续期，同账号再次登录会立即替换旧凭证。旧游客凭证沿用原访问范围。上线时先执行 `migrate` 和 `check`，再切换应用。旧应用在过渡期间签发的凭证也会由数据库设置期限，只有新版应用执行鉴权时会检查到期时间。浏览器通过同源 HTTPS 使用持久会话 cookie，本地回环地址可使用 HTTP 调试。

已打开标签页中仍有效的正式账号 Bearer 凭证可通过同源 `POST /api/auth/session/upgrade` 一次性交换为新的 30 天浏览器会话。交换会替换数据库摘要。旧凭证立即失效，新 cookie 凭证无法再次通过该接口续期。

## 随应用发布自动升级

在本机执行 `./deploy.sh status`。若 `database_migrations` 和 `topic_sync` 均为 `true`，提交本次代码、模板和新增 SQL，确认工作区干净后，低峰期执行 `./deploy.sh publish`。发布后再次执行 `./deploy.sh status`，核对运行版本、`healthy: true`、`drift: false` 和 `database_upgrade_pending: null`。如缺少任一能力，先更新服务器脚本。[服务器脚本安装说明](../../../deploy/production/README.md#首次配置或更新服务器脚本)

服务器在候选容器中使用 Compose 配置的 `DATABASE_URL`。有待执行 SQL 时，先备份数据库。新版候选镜像执行 `python -m src.tools.sync_topics --migrate`，先调用已有 SQL 迁移器，再在同一事务中同步年代模板，最后一起提交。结构已是最新时，先用 `src.tools.sync_topics --plan` 检查目录，发现差异后才备份并写入。迁移计划中未声明 `topic_sync: true` 的历史镜像沿用旧迁移命令。候选容器通过结构和健康检查后才切换应用。

数据库备份保存在服务器 `/root/manji-src/deploy/src/database-backups/`，为 PostgreSQL custom 格式，目录权限 `700`、文件权限 `600`。脚本检查归档可读性。媒体文件保存在独立数据卷中。备份失败会在写入前停止。`--migrate` 中的模板同步失败时，本次 SQL 迁移和目录写入会一起回滚。进入写入阶段后发生的失败会保留备份和 `database-upgrade.json`。在 `./deploy.sh status` 的 `database_upgrade_pending` 查看恢复记录，再重试同一发布包或发布修复版本。

结构或目录发生写入的发布成功后会清空上一版应用回滚记录。后续发布若无需写入数据库，可照常回滚应用。数据库结构升级和应用切换之间可能短暂出现就绪检查 503，切换会中断语音通话。[回滚和异常恢复](../../../deploy/production/README.md#回滚和异常恢复)

## 后续修改

0014 为章节和账号增加出生年代，为话题增加小节名。同一年代的账号共用公共目录，故事和会话保留原来的章节和话题 ID。

0015 为 `topic` 增加可空的 `owner_user_id`。已有话题保持公共，新生成的职业话题仅所属用户可见、可选。用户已选择出生年代后，调用 `CatalogService.append_occupation_topics(user_id, yaml_text)`，传入模型返回的 YAML 文本，返回追加后的个人目录。输入沿用 `full_biography_by_decade → decades → sections → topics`，只列新增题；卷和小节必须已存在，不设固定条数上限。生成时由模型根据职业和现有目录的空缺决定数量，要求语义不重复、不凑数量，没有合适新题时可返回空清单。后端跳过完全相同的标题和描述，包括本批重复及重复提交；错误会直接抛出，整批不写入。此入口不调用模型，也不改写模板文件。

0016 在 `users` 保存 `occupation` 和 `occupation_topic_keys`。确认年代和职业后先返回基础目录，职业补题在当前进程的后台线程中执行，通过 `call_qwen_thinking` 生成 YAML，默认思考强度为 `high`，本次模型超时为 1000 秒。模型生成不占用数据库事务；写回时才锁定用户行，重新核对年代、职业并去重追加。成功追加（包括没有新题）后记录组合，同一组合的进行中任务和已完成结果会复用，失败可再次提交重试。目录接口通过 `occupation_status` 返回生成状态，失败时附 `occupation_error`；前端生成中轮询，完成后更新目录。任务状态只保存在进程内存，不做任务持久化或重启恢复，重启后可重新提交。其他用户的目录保持独立。上线前先执行 `migrate` 和 `check`。

0017 在 `users` 增加可为空的 `gender` 字段，`male` 表示男，`female` 表示女，已有账号保持为空。首次确认主人公资料时随年代、职业一起保存；个人目录读取、职业补题和重试均保留性别。资料已确认后，不允许提交不同性别；旧客户端省略性别或传空值时保留原值。上线前先执行 `migrate` 和 `check`。

0019 新建 `user_basic_info`，使用 `user_id` 作为主键并关联 `users.id`。姓名未填写时使用 `NULL`。两个时间字段在插入时自动初始化，后续修改资料时由写入方同步更新 `updated_at`。本次迁移仅建表，保留 `users` 的原有字段和数据，不从历史目录选择或 AI 画像自动填入资料。业务接入前，不能根据新表中是否有记录判断老账号是否已选章节模板。

0020 曾将标准卷名改成数字年代。0022 按固定编号将匹配这些数字年代的记录恢复为模板中的文学卷名。

0021 将 YAML 的 `key` 存在 `chapter.template_key` 和 `topic.template_key` 中。例如，70 后的第一章为 `c70_001`，将“祖上的故事与家族渊源”移到第一位后，它仍用 `t70_005`，“我出生那天”仍用 `t70_001`。改标题或调顺序时保留原编号，新增内容时分配新编号。通用章节和用户的职业补题以空值表示没有对应的模板编号。首次导入新目录时会写入模板中的编号。

0023 让账号、个人资料和章节的 `birth_decade` 共同引用 `birth_decade_options`。正式页面从 `GET /api/catalog/birth-decades` 获取选项。

0024 为 `topic.source` 回填来源。公共模板题和通用题为 `template`，职业补题为 `occupation`，用户手动添加的题使用 `manual`。后两类必须关联所属账号，且模板编号为空。按模板同步时，使用来源为 `template` 且有固定编号的记录。

0025 新增 `chapter.decade_title`。导入时将模板中的 `decade`（例如「1970年代」「2020年至今」）写入此列，`title` 保存人生阶段，`volume_title` 保存文学卷名。目录展示和职业补题均从数据库读取，更新后无需重启后端。

0026 新增 `biography_cover`。用户首次保存封面时创建记录，原有传记查询返回 `cover: null`。编辑封面仅更新封面表的时间戳，正文继续使用 `biography.updated_time` 做版本校验。

0027 新增 `interview_sessions.archived_without_story`，已有访谈默认为 `false`。无可成文内容的访谈结束后仍可在历史记录回看，首页不再提示继续整理。补充访谈归档时，对应 `story_revisions.status` 同步改为 `archived_without_story`，保留原故事和版本，允许发起新的补充。

0028 新增 `story_memory_chunk` 空表。组合外键 `(user_id, story_id)` 引用 `story(user_id, id)`，防止把片段写到其他用户的故事下。每个故事的 `chunk_index` 从 0 开始，同一段号只保留一行。删除故事时级联清理片段。固定 512 维的 `embedding` 使用 PostgreSQL 原生 `REAL[]`。本迁移不调用模型或回填数据。

0029 删除 `chunking_version`，保留已有片段、向量和 `story_version`。检索时核对登录用户、故事可读性、来源故事版本和 `embedding_model`。调整切片规则时，需显式重建受影响的故事索引。

已安装的 SQL 不再修改；新增结构放入连续编号文件。`migrate` 校验历史并仅执行新增文件，整个升级失败会回滚。已有库升级前备份，在隔离测试库验证旧数据和重复执行；`check` 要求结构与完整迁移记录一致。工具不接管未登记的非空数据库。

```sh
python src/tools/run_sql.py migrate --database manji_v2
python src/tools/run_sql.py check --database manji_v2
```

需要手工执行单张表时，可运行 `python src/tools/run_sql.py` 交互选择，或指定 `--file memory/0004_user_profiles.sql`。单文件模式不记录整库初始化状态，`check` 需要通过 `init` 完整初始化的库。
