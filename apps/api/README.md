# Mori API

[项目首页](../../README.md) · [Agent 执行链路](src/mori-agent/README.md) · [扩展排障](../extension/README.md)

## 启动

所有命令在仓库根目录执行。将配置写入该目录的 `.env.local`，用 `pnpm dev:api` 启动。修改环境变量后重启进程，注意终端已导出的同名变量会优先生效。默认监听 `127.0.0.1:3211`。如设置 `MORI_API_PORT`，请同步修改扩展选项中的 Mori API URL。

| 配置 | 何时需要 |
|---|---|
| `MELODATA_BASE_URL` | **启动必填**。[启动入口](src/server.mjs) 在监听端口前创建[音乐画像服务](src/services/music-profile.mjs)，缺少地址会退出 |
| `MELODATA_API_KEY` | 调用 `POST /music-profile` 时必填。缺少密钥时该接口返回 503 |
| `MORI_LLM_ENDPOINT`、`MORI_LLM_MODEL` | 聊天、隔离能力测试和画像叙事。模型需支持所用接口及工具调用 |
| 数据库和向量服务 | 可选。见[会话与长期记忆](#会话与长期记忆) |

启动后用 `curl http://127.0.0.1:3211/health` 检查监听状态和 memory 字段。接口不测试模型或 Spotify 连接。

### 音乐画像

以下为配置示例。请使用自己的服务地址与密钥。

```dotenv
MELODATA_BASE_URL=https://melodata.voltenworks.com/api/v1
MELODATA_API_KEY=your-server-side-key
```

特征按 ISRC 缓存到 `apps/api/data/music-features.json`。每批最多处理五首，实际外部请求限每秒 4 次、每分钟 90 次。叙事模型只接收四项画像维度。模型未配置或叙事生成失败时仍可使用已有的确定性指标。

## 语言模型

[聊天传输](src/mori-agent/infrastructure/agent-llm.mjs) 和[结构化传输](src/mori-agent/infrastructure/llm.mjs) 共用环境变量。后者用于隔离能力、记忆抽取和画像叙事，只接受 `responses` 或 `chat_completions`。两者共用本机 Ollama 时推荐以下配置，模型名按实际安装情况填写。

```dotenv
MORI_LLM_API_STYLE=chat_completions
MORI_LLM_ENDPOINT=http://127.0.0.1:11434
MORI_LLM_MODEL=qwen3.5:4b
MORI_LLM_JSON_MODE=json_schema
MORI_LLM_SEND_API_KEY=false
MORI_LLM_TIMEOUT_MS=120000
MORI_LLM_REASONING_EFFORT=none
```

- 本机 Chat Completions 基础地址补为 `/v1/chat/completions`。自动工具决策如何切换原生接口见[本地 Ollama](#本地-ollama-agent-tool-transport)。`ollama_native` 仅聊天传输支持。
- 使用远程 Responses 接口时，将 `MORI_LLM_API_STYLE` 设为 `responses`（默认值），填写实际支持该协议的端点和模型。需要鉴权时设置 `MORI_LLM_API_KEY` 并去掉示例中的 `MORI_LLM_SEND_API_KEY=false`。不要将服务端密钥写入扩展。
- `MORI_LLM_TIMEOUT_MS` 控制单次请求，默认 30 秒。聊天还有独立的整轮时限，默认 25 秒。仅提高单次超时不会延长整轮时限。
- `MORI_LLM_JSON_MODE` 用于结构化 Chat Completions，可选 `json_schema`、`json_object`、`prompt_only`。按服务支持情况选择。`MORI_LLM_REASONING_EFFORT` 在原生 Ollama 调用中只有 `none` 映射为 `think: false`。

## Capability Lab

非生产环境启动 API 后访问 `http://127.0.0.1:3211/capability-lab`。Lab 可分别编辑并运行 Memory、Understanding、Connection、Reflection、Companionship；每个模块使用自己的 Prompt、JSON Schema 和 `execute(input)`，不会自动串联。生产环境（`NODE_ENV=production`）不注册 Lab 与 Capability Debug 路由。

独立 API：

```text
POST /agent/capabilities/memory
POST /agent/capabilities/understanding
POST /agent/capabilities/connection
POST /agent/capabilities/reflection
POST /agent/capabilities/companionship
GET  /agent/capability-logs
```

开发调试路由在常规 Origin 检查之前处理，只适合受控本机环境。`GET /agent/capability-logs` 返回当前进程最近 100 条记录。请勿在共享环境暴露调试页面。

## Agent 日志观测模式

正式聊天支持三种观测模式，通过仓库根目录的 `.env.local` 配置。修改后必须重启 API；默认是 `NORMAL`，完整日志默认关闭。

```dotenv
# NORMAL | DEBUG | TRACE
MORI_AGENT_OBSERVABILITY=NORMAL

# TRACE 文件默认保留 3 天；设为正整数可调整
MORI_AGENT_TRACE_RETENTION_DAYS=3

# 可选：清理 TRACE 以外的 capability 日志；未设置或非正数时不启用
MORI_AGENT_LOG_RETENTION_DAYS=14
```

| 模式 | 记录范围 | 文件 |
|---|---|---|
| `NORMAL` | 请求状态、决策、Tool/Action 结果、最终回复和阶段耗时；不记录完整 Prompt、模型请求或原始模型输出 | `apps/api/logs/capability_YYYY-MM-DD.log` |
| `DEBUG` | 增加 Context 来源、检索状态、筛选过程、Prompt 模块统计和上下文预算 | `apps/api/logs/capability_diagnostic_YYYY-MM-DD.log` |
| `TRACE` | 在 DEBUG 基础上记录完整 Context、Prompt、实际模型请求、模型原始输出、流式统计和回复后处理前后差异 | `apps/api/logs/capability_trace_YYYY-MM-DD.log` |

NORMAL 下，调试和测试来源分别使用 `capability_debug_`、`capability_test_` 前缀。DEBUG 和 TRACE 按观测级别选文件，优先于来源。日志按本机日期追加，触发对应事件后才创建。只有 API 服务监听成功后，才会在当天首次写入 Capability 日志时检查过期文件。独立测试和评测只追加日志。TRACE 单独计算保留期，设为 0 仍按 3 天处理。

普通日志也可能包含用户原话。TRACE 用于受控本地排障。它可能包含用户对话、Memory、播放上下文和完整 Prompt，排查结束后应恢复 `NORMAL`，不要长期在共享或生产环境开启。API Key、Access Token、Refresh Token、Authorization Header、Cookie、密码和 Action Result Token 会在写入前递归脱敏；日志不记录模型隐藏思维过程。

实时查看当天 TRACE：

```bash
tail -f apps/api/logs/capability_trace_$(date +%F).log
```

可以使用同一个 `runId` 依次检索 `agent_context_sources_collected`、`agent_context_selection_completed`、`agent_prompt_assembled`、`agent_model_request_snapshot`、`agent_model_raw_output`、Tool 相关事件、`agent_response_postprocessing`、最终结果和 `agent_latency_summary`，回溯一轮请求从输入到用户可见回复的完整路径。日志只记录真实执行过的阶段；未执行检索、检索无结果、Provider 不可用、结果被过滤和成功注入分别使用不同状态，不以模拟内容补齐事件。

## 聊天接口

| 入口 | 用途 |
|---|---|
| `POST /agent/stream` | 扩展默认入口。SSE 发送 started、progress 和最终 result。HTTP 已返回 200 时，仍要检查末帧的 `result.success`、`statusCode` 和 `errorCode` |
| `POST /agent/run` | 非流式 JSON 接口。扩展在流式入口返回 404 时改用该入口 |
| `POST /agent/action-result` | 客户端回写执行结果。用 exchangeId、runId 和 actionId 关联计划与结果 |
| `/agent-playground`、`POST /agent/playground/run` | 开发环境的模拟搜索和对话调试，不使用正式客户端播放链路 |

默认 `MORI_AGENT_RUNTIME=langgraph`。对照测试可改为 `unified`，两者共享节点。不要在失败后切换入口并重放动作。`MORI_AGENT_DEADLINE_MS` 控制整轮时限，默认 25000，设为 0 关闭。`MORI_MUSIC_TOOL_SCHEMA_MODE` 默认使用 flat，另有 compact 和 legacy 供对照。详见 [Agent 源码导读](src/mori-agent/README.md)。

## 音乐知识

`get_track_insight` 的显式歌曲/歌手查询复用轻量 Music Knowledge Lookup。外部知识源默认关闭；本地确认使用权限后可配置：

```dotenv
MORI_WIKIDATA_ENABLED=true
MORI_WIKIPEDIA_ENABLED=true
MORI_WIKIMEDIA_LLM_INPUT_ALLOWED=true
MORI_WIKIMEDIA_CACHE_ALLOWED=true
```

Provider 返回带来源的有限事实，Lookup 负责确定性匹配、超时、请求去重和结果整理，进程内 Cache 负责短期复用。Lookup 不调用额外 LLM；Unified 的当前歌曲分析也直接读取已有证据，由对话模型完成收尾表达。没有权限或来源不可用时返回 `unavailable`；已检查来源没有匹配时返回 `not_found`，不得据此断言作品不存在。正式对话不直接下载歌词。可选的 `MORI_TRACK_BACKGROUND_PREFETCH=true` 会把确认播放后的歌曲名与歌手用于背景查询，要求以上四项均已开启，并事先确认数据用途许可。普通聊天只读缓存。

可选的 `MORI_WIKIDATA_ENDPOINT` 填完整 API 路径，`MORI_WIKIPEDIA_ENDPOINT` 填站点根地址。默认地址见 [Provider 配置](src/mori-agent/music/providers/providers.mjs)。

## 真实模型评测

`pnpm test:api` 运行离线回归。真实模型评测默认沿用 unified 入口和 legacy 工具结构。要复测默认服务的 LangGraph 入口和 flat 工具结构，在 macOS 或 Linux 上运行以下命令。

```bash
MORI_EVAL_RUNTIME=langgraph MORI_EVAL_MUSIC_SCHEMA_MODE=flat pnpm eval:unified
```

可用 `MORI_EVAL_CASES` 指定逗号分隔的样本 ID，`MORI_EVAL_REPEAT` 控制重复次数。评估使用真实模型、模拟输入和动作计划，不执行播放。结果输出到终端，脚本启用了 TRACE，注意本地日志中的样本文本。自动评分仍需人工复核。

先看汇总的 `runtime` 判断请求是否跑完，再看 `passRate` 判断用例是否通过。逐条记录中的 `directRoute` 标出命中的快捷路径，`runId` 用于查日志。比如同一条“轻快”提议下，回复“行”和“行啊 你试试”都应保留原选歌条件。只生成 RECOMMEND 动作还不够。

## 会话与长期记忆

未配置数据库时，带 `threadId` 的会话由进程内 MemorySaver 保存，重启后失效。长期记忆需要 PostgreSQL、pgvector 和 pg_trgm。API 启动会运行 [schema.sql](src/mori-agent/memory/repository/schema.sql)，并在 `mori_threads` 初始化 PostgresSaver。旧库升级前请先备份。已配置但连接或迁移失败时，服务启动会报错。

```dotenv
MORI_MEMORY_DATABASE_URL=postgresql://mori:password@127.0.0.1:5432/mori
MORI_MEMORY_USER_ID=local-development-user
```

`MORI_MEMORY_USER_ID` 是本地开发身份。已连库但未配置身份时用 `mori-local-user`，多用户不能共用这个默认值。启动先看 `memory/chain_status` 中的 `repositoryAvailable`、`threadBackend`、`postTurnExtraction` 和 `embeddingConfigured`。它们只能证明配置接通，抽取成功还要看任务日志。

| 配置 | 默认行为 |
|---|---|
| `MORI_EMBEDDING_ENDPOINT`、`MORI_EMBEDDING_MODEL` | 同时配置才启用向量。维度须匹配现有列。没有可比向量时使用关键词 |
| `MORI_MEMORY_JOBS` | 默认开启。设置 `off` 后改为直接在后台处理，不再提供队列恢复 |
| `MORI_MEMORY_JOB_BATCH_SIZE`、`MORI_MEMORY_JOB_MAX_WAIT_MS` | 默认 1 条或 60,000 毫秒。长期歌曲反馈触发立即处理 |
| `MORI_MEMORY_CANDIDATE_TTL_DAYS` | 默认 30 天，正整数可改，`0`、`off`、`false` 关闭。按更新时间归档超期候选，已确认记录不受影响 |
| `MORI_MEMORY_MAINTENANCE` | 默认开启，启动和每 6 小时调度。单独关闭维护任务时，巩固仍会检查候选有效期 |
| `MORI_MEMORY_RECALL_MIN_SCORE`、`MORI_MEMORY_PROFILE_MIN_SCORE`、`MORI_MEMORY_CONVERSATION_MIN_SCORE` | 普通记忆、个人信息、原始对话的默认门槛依次为 0.1、0.2、0.3。提及冷却 `MORI_MEMORY_MENTION_COOLDOWN_MS` 默认 1,800,000 毫秒 |

### 验证记忆

从仓库根目录运行。测试只使用合成输入。

| 命令 | 验证范围 |
|---|---|
| `npm run eval:memory` | 离线检查入口分类、会话约束和用例标注。9 条去重样本只检查标注 |
| `npm run test:memory:pg` | 本机数据库与回环 HTTP，模型输出固定。需要安装两个数据库扩展并允许创建临时表和 schema。使用隔离表和随机检查点 schema，最后回滚 |
| `MORI_TEST_LOCAL_EXTRACTION=1 npm run test:memory:pg` | 上一项加本机真实抽取。仅允许本机模型地址，对话模型仍固定。耗时包含后台处理 |
| `npm run memory:stats` | 只读统计。返回 `schema_not_ready` 时检查服务是否完成初始化。缺少日志样本的指标为 `null` |

手动复核时，用隔离测试身份说“我喜欢徐佳莹”。等 `memory_job_completed` 后在设置中查看候选，确认后用新会话提到歌手，检查 DEBUG 里的 `recallDecisions`。近期对话、历史原文、画像与偏好分开统计，复述刚说过的话不能证明偏好已确认。详见[代码路径](src/mori-agent/README.md#记忆从哪里来)。

## 运维与访问边界

API 入口在 [server.mjs](src/server.mjs)。[HTTP 路由](src/routes/) 处理请求与回写，[服务](src/services/) 处理特征缓存和音乐画像，[Agent](src/mori-agent/README.md) 负责对话决策。正式 API 接受 Chrome 扩展 Origin 和无 Origin 的本地请求，JSON Body 上限 2 MiB。Origin 检查无法验证用户身份。当前服务缺少正式账号认证、跨设备隔离和生产配额管理。

API 自身事件写入 `api_` 日志，扩展经 `POST /logs` 转发的事件写入 `backend_` 日志。

查看日志：

```bash
tail -f apps/api/logs/api_$(date +%F).log
tail -f apps/api/logs/backend_$(date +%F).log
tail -f apps/api/logs/capability_$(date +%F).log
```

## 本地 Ollama Agent Tool Transport

显式指定 `/api/chat` 时，首次决策和工具结果回传都走原生接口。工具参数使用对象，工具结果用 `tool_name` 关联。使用本机 11434 端口的 `/v1/chat/completions` 时，默认仅将首次自动工具决策切换到原生接口。设置 `MORI_AGENT_OLLAMA_NATIVE=false` 可关闭自动切换，不会改写显式指定的 `/api/chat`。自定义 Ollama 地址可用 `true` 启用自动切换。

`/agent/stream` 向扩展发送 SSE。上游 Ollama 原生流使用 NDJSON，普通 `/agent/run` 请求使用非流式响应。TRACE 中对照 `agent_model_request_snapshot.request.body.stream`、`agent_model_raw_output` 和 `agent_unified_transport_failed`。工具调用可以没有正文首字。
