> 2026-12-20：Architecture v2.0 已按领域组织主链源码；当前架构、未完成事项和验证结果分别见根目录 `docs/02_SYSTEM_ARCHITECTURE.md`、`docs/08_ISSUES_AND_RETROSPECTIVES.md` 和 `docs/06_QUALITY_ASSURANCE.md`。

# Mori API

Mori 的服务端边界。当前包含音乐特征代理、画像生成、正式 Agent API、隔离 Capability、可选 PostgreSQL/pgvector Memory 和开发调试页面；第三方密钥始终留在 Extension 之外。它仍是本地开发服务：没有正式用户认证和跨设备身份体系；配置 `MORI_MEMORY_DATABASE_URL` 与服务端开发用户后会归档对话、Moment、听歌事件和 Memory，未配置时显式降级为不可用仓储。

```bash
pnpm dev:api
```

启动脚本从仓库根目录的 `.env.local` 读取配置，并使用 Node watch 模式在 API 源码变化后自动重启。`MELODATA_API_KEY` 和 `MELODATA_BASE_URL` 是音乐特征分析必填项；LLM 配置仅在画像叙事、Agent 或 Capability 运行时需要。服务代码不内置 MeloData 地址，缺少 Base URL 时相关服务启动失败并给出配置错误。API 默认监听 `http://127.0.0.1:3211`。Extension 负责采样 Spotify 曲库和本地保存最终画像；服务按 ISRC 将歌曲特征持久化到忽略上传的 `apps/api/data/music-features.json`。重新分析时只请求缓存中不存在的歌曲，每批并发处理五首，并将实际第三方请求限制在每秒 4 次、每分钟 90 次。每完成一个小批次就原子写盘，避免重启或中途限流浪费已经消耗的查询次数。

```dotenv
MELODATA_BASE_URL=https://melodata.voltenworks.com/api/v1
MELODATA_API_KEY=your-server-side-key
```

音乐画像、Capability 与现有 `graph/legacy` Runtime 使用 Structured LLM transport；新增 `unified` Runtime 使用独立 Agent LLM transport。两者共用 `MORI_LLM_ENDPOINT`、`MORI_LLM_MODEL`、API Key、超时和 `MORI_LLM_API_STYLE` 配置，但 Agent transport 发送真实 role messages 和原生 function tools，不要求 JSON Schema 回复。默认使用 Responses API；也可以连接仅支持 Chat Completions 的本地服务。启用统一对话 Runtime 前，需确认所配置模型/兼容服务支持对应 API 风格的 tool calling。

Responses API：

```dotenv
MORI_LLM_ENDPOINT=https://api.deepseek.com/responses
MORI_LLM_API_KEY=your-server-side-key
MORI_LLM_MODEL=your-model-name
```

本机 `127.0.0.1:11434` Chat Completions（当前检测到模型 `qwen3.5:4b`）：

```dotenv
MORI_LLM_API_STYLE=chat_completions
MORI_LLM_ENDPOINT=http://127.0.0.1:11434
MORI_LLM_MODEL=qwen3.5:4b
MORI_LLM_JSON_MODE=json_schema
MORI_LLM_SEND_API_KEY=false
MORI_LLM_TIMEOUT_MS=120000
MORI_LLM_REASONING_EFFORT=none
```

基础地址会自动补成 `/v1/chat/completions`。本地服务不要求鉴权时可省略 `MORI_LLM_API_KEY`；如果同一 `.env.local` 还保留远程 Key，设置 `MORI_LLM_SEND_API_KEY=false` 可确保它不会发往本地服务。本地 thinking 模型通常比远程服务慢，可用 `MORI_LLM_TIMEOUT_MS` 覆盖默认 30 秒。`MORI_LLM_REASONING_EFFORT` 现在同时进入 Structured LLM 与 Agent LLM：Responses 使用 `reasoning.effort`，Chat Completions 使用 `reasoning_effort`；兼容服务支持时设为 `none` 或 `low`，避免隐藏推理消耗全部输出预算。不支持该字段的 Provider 应删除此配置，而不是伪装为已生效。若服务不支持 `response_format.json_schema`，将 JSON 模式改为 `json_object`；连 `response_format` 也不支持时使用 `prompt_only`。

音乐画像只向模型发送四项标准化维度，不发送歌曲列表、Spotify 标识或用户身份；Agent 则按其最小上下文边界调用同一 transport。无论使用哪种协议，解析后仍执行现有 Schema/业务校验。页面确定性指标不受 LLM transport 影响；LLM 未配置、超时或格式不合法时继续使用现有降级逻辑。密钥只允许存在于 API 进程，不能放入 Extension。

API 自身的音乐分析日志按日期写入 `apps/api/logs/api_YYYY-MM-DD.log`；`POST /logs` 接收的 Extension 业务日志按日期写入 `apps/api/logs/backend_YYYY-MM-DD.log`。当天文件不存在时自动创建，存在时继续追加。文件使用“时间 + 级别 + category/event + 中文说明”的单行格式并被 Git 忽略。正常日志不再刷终端，只有文件写入失败才输出 stderr。日志不包含 `MELODATA_API_KEY`、OAuth Token 或 Authorization Header。

## Mori Agent V0 Capability Lab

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

正式 Capability Run 的每个阶段写入 `apps/api/logs/capability_YYYY-MM-DD.log`；Lab 与 Playground 手工请求写入 `capability_debug_YYYY-MM-DD.log`，自动化测试写入 `capability_test_YYYY-MM-DD.log`。三者使用相同的“本地时间 + 来源 + 级别 + 事件 + 中文说明”格式，但来源严格分开。内容保留 runId、模块、Prompt 版本、模型、延迟、Token 或错误；调试日志可能包含手工输入，但始终与用户 Memory、对话存储隔离。

### Agent 日志观测模式

正式 Unified Agent 支持三种观测模式，通过仓库根目录的 `.env.local` 配置。修改后必须重启 API；默认是 `NORMAL`，完整日志默认关闭。

```dotenv
# NORMAL | DEBUG | TRACE
MORI_AGENT_OBSERVABILITY=NORMAL

# TRACE 文件默认保留 3 天；设为正整数可调整
MORI_AGENT_TRACE_RETENTION_DAYS=3

# 可选：统一清理 capability 日志；未设置或非正数时不启用
MORI_AGENT_LOG_RETENTION_DAYS=14
```

| 模式 | 记录范围 | 文件 |
|---|---|---|
| `NORMAL` | 请求状态、决策、Tool/Action 结果、最终回复和阶段耗时；不记录完整 Prompt、模型请求或原始模型输出 | `apps/api/logs/capability_YYYY-MM-DD.log` |
| `DEBUG` | 在 NORMAL 基础上增加 Context 来源、检索状态、筛选/截断过程、Prompt 模块统计和上下文预算；不记录完整正文 | `apps/api/logs/capability_diagnostic_YYYY-MM-DD.log` |
| `TRACE` | 在 DEBUG 基础上记录完整 Context、Prompt、实际模型请求、模型原始输出、流式统计和回复后处理前后差异 | `apps/api/logs/capability_trace_YYYY-MM-DD.log` |

TRACE 用于受控本地排障。它可能包含用户对话、Memory、播放上下文和完整 Prompt，排查结束后应恢复 `NORMAL`，不要长期在共享或生产环境开启。API Key、Access Token、Refresh Token、Authorization Header、Cookie、密码和 Action Result Token 会在写入前递归脱敏；日志不记录模型隐藏思维过程。

实时查看当天 TRACE：

```bash
tail -f apps/api/logs/capability_trace_$(date +%F).log
```

可以使用同一个 `runId` 依次检索 `agent_context_sources_collected`、`agent_context_selection_completed`、`agent_prompt_assembled`、`agent_model_request_snapshot`、`agent_model_raw_output`、Tool 相关事件、`agent_response_postprocessing`、最终结果和 `agent_latency_summary`，回溯一轮请求从输入到用户可见回复的完整路径。日志只记录真实执行过的阶段；未执行检索、检索无结果、Provider 不可用、结果被过滤和成功注入分别使用不同状态，不以模拟内容补齐事件。

## Mori Agent V0.1

正式产品与调试页面复用 Agent 执行器，但使用不同 Tool 配置：

| 场景 | 入口 | `search_music` | 生产环境 |
|---|---|---|---|
| Extension 聊天 | `POST /agent/run` | Extension 真实曲库候选 | 保留，需 Extension Origin |
| Agent Playground | `/agent-playground`、`POST /agent/playground/run` | Mock | 关闭 |

Agent 一次最多执行一个 Tool；Moment 始终是用户操作，不是 Tool。正式上下文、播放动作校验、Trace 与限制统一记录在 [`docs/02_SYSTEM_ARCHITECTURE.md`](../../docs/02_SYSTEM_ARCHITECTURE.md) 的“对话与记忆”，本 README 只保留 API 运维入口。

`/agent/run` 默认使用 Unified Runtime。LangGraph 收敛迁移进行中：`MORI_AGENT_RUNTIME=langgraph` 启用新图骨架（与 Unified 共用节点实现，图只编译一次、逐轮依赖经 configurable 注入），行为应与 Unified 一致；评估放行后切为默认并删除旧 Runtime。需要人工回退到 Graph 或 Legacy 时设置：

```dotenv
MORI_AGENT_RUNTIME=langgraph
# 或 MORI_AGENT_RUNTIME=graph
# 或 MORI_AGENT_RUNTIME=legacy
```

整轮处理有统一 25 秒 deadline（不区分模型冷/热启动），超时返回失败而不是无限等待；可用 `MORI_AGENT_DEADLINE_MS` 覆盖，设为 `0` 关闭。

迁移进度（第 1–5 步已落地，待真机评估后执行第 6 步删旧）：图骨架开关与 deadline；真流式（Ollama NDJSON、句级事实门、前端去 reset 与假打字机）；原生 tool calling 定型（`play_music` 统一入口，结构化决策 JSON 已删除，compact/legacy schema 仅供评估对照）；记忆混合召回（Embedding+关键词融合）与 candidate 隔离（未确认记忆不进 Context/画像，确认只在扩展设置页）；router 规则直达（播放控制、明确搜歌、提议答复，条件词请求落回模型）。全链路有端到端测试覆盖：流式闲聊、router 控制、action-result 回写、明确搜歌、条件推荐、提议答复。

不要在一次失败请求中自动切换 Runtime 重跑，否则可能重复调用 Tool 或计划同一个播放动作。删除该配置即可恢复默认 Unified。Unified 使用 `mori-persona.md`、分层且有字符预算的 Context Builder 和真实 role 消息；Memory 注入会保留确认状态、来源、匹配理由和证据摘要。每轮最多执行一个 Tool，Unified Agent 是唯一语义决策者；playback/search/recommend 在执行前只经过确定性的参数、Evidence、权限与状态前置条件校验，成功后复用现有 Extension 执行、Spotify 确认和 Action Result 回写。

Unified 支持从 `/agent/stream` 获取 SSE 增量文本；旧 Runtime 也兼容该端点，但只发送最终结果。流式回复若随后转入 Tool，会先发 reset 事件，再在 Observation 后流式输出最终回复。流式播放状态仍受现有事实保护。

`get_track_insight` 的显式歌曲/歌手查询复用轻量 Music Knowledge Lookup。外部知识源默认关闭；本地确认使用权限后可配置：

```dotenv
MORI_WIKIDATA_ENABLED=true
MORI_WIKIPEDIA_ENABLED=true
MORI_WIKIMEDIA_LLM_INPUT_ALLOWED=true
MORI_WIKIMEDIA_CACHE_ALLOWED=true
```

Provider 返回带来源的有限事实，Lookup 负责确定性匹配、超时、请求去重和结果整理，进程内 Cache 负责短期复用。Lookup 不调用额外 LLM；Unified 的当前歌曲分析也直接读取已有证据，由对话模型完成收尾表达。没有权限或来源不可用时返回 `unavailable`；已检查来源没有匹配时返回 `not_found`，不得据此断言作品不存在。当前实现未把 Spotify Content 放入音乐知识链，也未接入歌词源。

固定多轮回归样例可用 Mock 随 `pnpm test:api` 离线运行；要用当前配置的真实模型逐条评估，可运行：

```bash
pnpm eval:unified
```

评估器会检查固定 Bad Case 的话题线索和明确禁止的臆造内容；它是筛查器，不是完整语义正确性证明。结果会打印在终端，不会写入正式 Capability 日志。

正式 Memory 为可选配置：

```dotenv
MORI_MEMORY_DATABASE_URL=postgresql://mori:password@127.0.0.1:5432/mori
MORI_MEMORY_USER_ID=local-development-user
```

`MORI_MEMORY_USER_ID` 只是 V0.1 本地开发身份，不能用于生产多用户隔离。Embedding 和 Schema 说明见 [`03_MODULE_ARCHITECTURE.md`](../../docs/03_MODULE_ARCHITECTURE.md)。

## 结构

```text
apps/api/
├── server.mjs                    # 稳定启动入口
└── src/
    ├── server.mjs                # HTTP composition 与路由分发
    ├── http.mjs                  # Origin、Body Size 与 JSON 边界
    ├── logging.mjs               # 结构化日志
    ├── routes/
    │   ├── logs.mjs
    │   ├── music-profile.mjs
    │   ├── capabilities.mjs
    │   └── agent.mjs
    ├── mori-agent/
    │   ├── perception/               # 会话、播放事实与歌曲理解
    │   ├── brain/                    # Intent、五个 Capability 与 Memory
    │   ├── expression/               # Prompt 与回复质量门
    │   ├── action/                   # 受控 Tool
    │   ├── runtime/                  # 四层编排与 Trace
    │   ├── shared/                   # Schema、LLM transport、Debug logger
    │   ├── lab/                      # Capability 调试页面
    │   └── playground/               # Agent 调试页面
    └── services/
        ├── feature-store.mjs
        ├── music-portrait.mjs
        └── music-profile.mjs
```

浏览器请求只接受 `chrome-extension://` Origin；无 Origin 请求仅用于本机 CLI 诊断。JSON Body 上限为 2 MiB，避免异常网页占用本地 API 内存。生产环境仍必须增加身份认证，不能把 Origin 校验视为用户授权。

查看日志：

```bash
tail -f apps/api/logs/api_$(date +%F).log
tail -f apps/api/logs/backend_$(date +%F).log
tail -f apps/api/logs/capability_$(date +%F).log
```

仍待后端补齐：

- Mori 用户身份与会话；
- Spotify OAuth 回调、Refresh Token 加密存储和短期 Token 签发；
- AI Provider 调用与限流；
- 正式认证下的对话、音乐记忆和跨设备同步；
- 隐私授权、审计日志和数据删除。

Extension UI、Chrome Service Worker 和 Player Host 都不属于后端。新增后端实现时应按 `auth/`、`spotify/`、`companion/`、`memory/`、`users/`、`database/` 分类，并通过 `packages/contracts/` 暴露前后端契约。

### 本地 Ollama Agent Tool Transport

本地 `localhost/127.0.0.1:11434` 的自动工具决策使用 Ollama `/api/chat` 原生非流式协议，直接读取 `message.tool_calls` 对象参数。原先决策文本本来就等待公共输出校验，因此不需要 SSE 来执行工具。Structured LLM、读取工具后的收尾和远程 API 保留原协议。可设置 `MORI_AGENT_OLLAMA_NATIVE=false` 对照旧接口，或对自定义 Ollama 地址设置 `true`。该开关不改变语义决策或动作授权。TRACE 的 `agent_model_request_snapshot` 显示实际协议及请求，`agent_model_raw_output` 显示原生 tool call 数量和参数；若原生响应仍无调用，需要继续验证模型本身的工具选择能力，而不是归因于 Spotify。
