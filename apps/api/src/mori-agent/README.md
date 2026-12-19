# Mori Agent 模块说明

Mori 的产品智能由 Conversation Intelligence、Music Intelligence 和 Personal Intelligence 组成；本目录再按 Perception、Brain、Expression、Action 四个工程主体组织实现。产品智能回答“用户为什么觉得 Mori 聪明”，工程分层回答“代码职责放在哪里”，两者不是同一套分类。完整定义见 [实现说明](../../../../docs/02_SYSTEM_ARCHITECTURE.md)，四层架构见 [系统架构](../../../../docs/02_SYSTEM_ARCHITECTURE.md)，物理目录见 [代码结构](../../../../docs/04_CODE_REFERENCE.md)。

| 产品智能 | 主要工程落点 |
|---|---|
| Conversation Intelligence | `perception/conversation-understanding`、Runtime Context、Decision、Expression |
| Music Intelligence | `perception/song-understanding`、音乐 Action Tools、Spotify 客户端执行 |
| Personal Intelligence | `brain/memory`、Conversation/Listening 事实、Preference 与 Graph |

## 目录边界

```text
mori-agent/
├── perception/                 # 感知：当前消息、上下文、播放事实、歌曲证据
│   ├── state.mjs
│   ├── conversation-understanding.mjs
│   └── song-understanding/
├── brain/                      # 认知：专项 Capability 与 Memory
│   ├── capability-registry.mjs
│   ├── capabilities/
│   └── memory/
├── expression/                 # 表达：Prompt 与发出前质量检查
│   ├── prompts.mjs
│   └── response-quality.mjs
├── action/                     # 行动：受控 Tool；不直接拥有产品状态
│   └── tools/
├── runtime/                    # 四层编排，不承载任何一层的业务判断
│   ├── index.mjs               # 默认 Unified / Graph 与 Legacy 显式回退
│   ├── graph-state.mjs         # MoriGraphState
│   ├── graph-nodes.mjs         # 现有领域函数的 Node Wrapper
│   ├── mori-graph-runtime.mjs  # LangGraph Edge 与执行
│   ├── mori-runtime.mjs        # 迁移期 Legacy Runtime
│   ├── unified-runtime.mjs     # 默认原生 Tool Calling + Streaming Runtime
│   └── runtime-support.mjs     # 三种 Runtime 的共享领域契约
├── shared/                     # LLM、Schema、Logger 等无主体语义基础设施
├── lab/                        # Capability 开发调试页，不进入正式产品
└── playground/                 # Agent 开发调试页，不进入正式产品
```

`runtime`、`shared`、`lab` 和 `playground` 是工程支撑，不是 Mori 的第五种能力。自动化测试位于 `apps/api/test/`，不会与正式运行代码混放。

## 依赖规则

```text
Route → Runtime
Runtime → Perception Understanding → Model Decision → Expression / Action
Brain Capability → Shared
Action Tool → 显式注入的 Repository 或 Song Understanding
```

- Perception 只建立事实和证据，不选择 Tool。
- Brain 形成理解、意图和认知结果，不直接执行外部副作用。
- Expression 只组织或检查面向用户的语言。
- Action 只执行已授权能力。服务端 Action 对客户端音乐操作只返回 `PENDING` 计划；Extension 读取真实 Playback State 后，通过动作结果回写接口更新最终回复与长期归档。
- Runtime 只编排顺序、Trace 和错误边界，不复制四层内部判断。
- Capability 之间禁止互相 import；Memory Capability 与 Memory Repository 是不同职责。
- Moment 不是 Tool，Agent 不能主动创建 Moment。

## 正式执行链路

```text
State validation + Context Preparation
→ Unified Conversation Agent（理解、意图与动作决策）
→ Direct Reply | Read Tool | Side-effect Tool Plan
→ Policy / Tool Result
→ 用户回复 | Extension 执行并回写真实结果
```

每轮最多执行一个 Tool。模型不能直接操作 Spotify；Action 返回客户端动作后，Extension 仍需校验 URI、执行播放并以真实 Playback State 确认结果。

正式 `/agent/run` 默认使用 Unified Runtime。`MORI_AGENT_RUNTIME=graph` 和 `MORI_AGENT_RUNTIME=legacy` 仅用于显式人工回退，并继续使用各自的 Structured Understanding 链。Unified 的客户端动作分支只调用一次 Conversation Model：Tool 返回 `PENDING` 后直接流式输出确定性 planned response，不再调用无真实观察可总结的 Final Response Model；读取型 Tool 仍会把真实观察返回 Agent 继续回答。Unified Agent 拥有唯一语义决策权，Policy 只校验参数、Evidence、权限与状态前置条件。

音乐知识沿用读取型 `get_track_insight`，但它只是证据提供者，不是主流程裁判。无参数时保留当前/目标歌曲证据读取兼容路径；携带明确 `entity` 时进入确定性的 Provider → Lookup → Cache 路径，Lookup 内部不调用 Song Understanding LLM。只有用途获准且实际可用的 Provider 才会使实体查询 Tool 暴露给 Unified；当前歌曲已有证据时仍可只暴露无参数读取能力。外部结果只有在数据用途明确放行后才会进入本轮回复和后续 `conversationState.musicKnowledge`；`not_found`、`unavailable` 和 `ambiguous` 只约束对应知识维度。

从 v1.5 起，Unified 遵循 Action First、Context First、Retrieval Only When Necessary。`playbackState.currentTrack/previousTrack/status` 是播放器事实，不需要 `get_track_insight` 复核。若模型仍误选知识 Tool，Runtime 不再进行第二次语义判断，但会在确定性收尾中保留并优先表达播放事实；知识源不可用不能使这些事实失效。`unavailable/not_found/ambiguous` 等无证据结果直接生成范围化回复，不再为确定性失败额外调用收尾模型。

从 v1.6 起，Mori 只维护一份 `persona/mori-persona.md`：核心身份定义一次，相处方式、音乐审美、交流、幽默和事实边界是同一人格的不同维度。Tool 选择、参数、授权与执行状态仍只属于 Runtime Prompt 和确定性 Policy。

音乐事实纠错不会自动冻结用户同一轮明确提出的搜索、推荐或播放动作；这些动作仍走原 Action Policy。显式实体且 `refresh=true` 的 `get_track_insight` 可重新核实旧说法。刷新结果必须经过范围化约束后回复，不能把单一来源的 `not_found` 扩大成“作品绝对不存在”。

Mori 主动建议音乐时必须使用无副作用的 `propose_music`，并写入 `conversationState.pendingProposal`。该提议只对紧邻的下一条用户回复有效：接受后转为动作，拒绝、转移话题、读取其他信息或 Tool 校验失败后均清除。`propose_music.response` 必须是等待确认的问句，不得声称已经播放。

三种 Runtime 不会在单次失败后互相自动重跑，以免重复执行播放计划。`npm run test:api` 会把完整 API 测试分别跑在 Legacy 和 Graph 上，并额外覆盖默认 Unified 的 Tool 授权、`pendingProposal`、单次模型动作分支与流式契约。`npm run eval:unified` 执行来自真实 bad case 的主链评测；模型端点不可用时会中止，不会把基础设施失败记成模型 0 分。如需紧急回退，显式设置 `MORI_AGENT_RUNTIME=graph`。

## 专项文档

| 主题 | 文档 |
|---|---|
| 主链全部问题、根因、方案和状态 | [主链问题与改进总账](../../../../docs/08_ISSUES_AND_RETROSPECTIVES.md) |
| 三个用户场景与唯一主流程 | [三场景主流程](../../../../docs/01_PRODUCT_DESIGN.md) |
| 四层模块完成度、证据与验收标准 | [模块成熟度](../../../../docs/03_MODULE_ARCHITECTURE.md) |
| Memory 契约、存储与评判标准 | [Memory V0.1](../../../../docs/03_MODULE_ARCHITECTURE.md) |
| P0–P3 实施与缺陷复盘 | [Memory 演进记录](../../../../docs/03_MODULE_ARCHITECTURE.md) |
| Post-turn 与 Recall 闭环复盘 | [Memory 闭环补全](../../../../docs/03_MODULE_ARCHITECTURE.md) |
| 歌曲四层证据与协作边界 | [Song Understanding V0.1](../../../../docs/03_MODULE_ARCHITECTURE.md) |
| 日志来源与排查方式 | [日志说明](../../../../docs/07_OPERATIONS_TROUBLESHOOTING.md) |
| LangGraph 迁移范围与回退策略 | [迁移记录](../../../../docs/09_TECHNICAL_GOVERNANCE.md) |
| 每个 Tool 的实现、流程图与副作用边界 | [Tool 实现说明](../../../../docs/03_MODULE_ARCHITECTURE.md) |

## 开发入口

- Capability Lab：`http://127.0.0.1:3211/capability-lab`
- Agent Playground：`http://127.0.0.1:3211/agent-playground`
- API 测试：`npm run test:api`
- 全项目检查：`npm run check`

调整某层逻辑时，应在同层修改并补充 `apps/api/test/` 中的回归用例；不要把 Bad Case 文案不断追加到通用 Prompt。

## MC-025：Unified 动作边界与真实音乐结果（实施版）

- Unified 中第一轮 Conversation Model 是唯一的语义决策者；`runtime/action-policy.mjs` 只校验 Tool、参数、当前轮原文 Evidence、待确认提议与播放前置条件。Unified 音乐动作的 Tool Schema 不再要求模型复制 `authorizationQuote`，Policy 从当前真实用户原文绑定证据；兼容调用若仍提交显式引句，则错误或陈旧引句仍被拒绝。拒绝的副作用不再进入自由收尾模型；Evidence 不是独立的语义授权证明。
- 正式 API 签发独立 `actionId`、一次性结果 token、关联 `runId/exchangeId`、执行截止和回写有效期。Extension 回写 `lifecycle=FINISHED` 与业务 `outcome`，分离 `selectedTrack` 和 `observedPlayback`；HTTP 200 或流程结束不意味着歌曲已经播放。校验与相关测试见 `routes/action-result-contract.mjs`。当前 pending 注册表在 API 内存中，重启恢复及跨客户端操作竞争仍未解决。
- `shared/music-request.mjs` 定义结构化目录目标、推荐条件、歌曲反馈与依据。`search_music` 在完整可读取个人曲库中匹配歌曲、歌手、专辑、版本，排除拒绝 URI 后再进行 Spotify 目录搜索兜底。简繁字转换使用通用字符映射，不为某位歌手硬编码；不保证所有别名或译名命中。
- `recommend_music` 的情景/期望特征与目录实体分离；Extension 按已有曲库、明确反馈、缓存歌曲特征与真实画像排序。`POST /music-features` 只读已有 MeloData 缓存，不现场调用第三方分析。缺少特征时不虚构实际节奏或情绪，并将缺失信息作为推荐依据的一部分。
- 推荐执行依据及业务结果以 `musicAction` 随 assistant 消息进入后续 Context；历史音乐事实位于独立 system 上下文，不再拼接进用户原话。Unified 的文本增量实时进入视觉层，Tool 路由或事实修正用 `reset` 撤回临时内容。模型必须交付 `DIRECT_RESPONSE` 或 `TOOL_DECISION`；Transport 保留 Provider 的完成状态。首次未产生任何 Tool Call 的空决策或不完整决策才允许使用精简上下文重试一次，已经出现 Tool Call 时绝不重试或执行该不完整结果。
- Unified 主链另输出七个可读诊断阶段：用户输入、意图识别、可复核决策依据、Agent 决策、Tool 调用、Tool 结果和最终结果。“决策依据”只记录输入状态与模型实际输出，不记录或猜测模型隐藏思维过程。
- `record_music_feedback` 记录明确关联歌曲的 LIKE/DISLIKE/SKIP；短期反馈与长期反馈分离，跨日本地保留有限的明确长期反馈，复用相关 confirmed Memory。个人曲库属于当前账号可读数据，不等价于用户明确喜欢每首歌。播放器和真实模型联调仍需要在本地完成。

## Unified v1.4：2026-12-02 多轮播放与知识闭环修订

- **问题与根因**：真实对话中播放确认超时后仍沿用旧失败文案；无选歌依据时编造用户偏好；换歌重复读取 Context，且授权引句复制错误造成拒绝；未验证作品删句后残留无依据描述。
- **主链**：`runtime/unified-runtime.mjs` 使用 `expression/prompts.mjs` 的 Unified Prompt；不再暴露重复读取的 `get_music_context`，但保留旧 Runtime 的回退实现。普通对话和动作规划仍为一次模型决策（已有空决策重试例外）；显式知识读取最多另一次对话模型调用。Unified 的 `get_track_insight` 直接读取歌曲证据，不再调用内部分析模型；各已配置歌曲证据源的请求预算为 3 秒，旧 Runtime 仍保留分析接口。
- **上下文**：`activeMusicRequest` 保存上次选歌条件，不是新的授权；`recommend_music.continueSelection` 由本轮模型明确选择，Policy 复用已有歌手/专辑/特征范围，排除当前 URI，不继承单曲标题和版本。`lastMusicSelection` 保存真实选中结果及依据，避免 12 条历史窗口丢失。当前播放和历史超时并存，不把超时升级为成功或臆断操作来源。
- **执行**：`recommendationEvidence` 兼容字段现同时支持 SEARCH 和 RECOMMEND 的真实排序依据。Extension 使用确认目标 URI 的实际 SDK/Web API 观察作为动作结果，避免确认成功后再次读取到陈旧状态；未确认时不重复播放，不声称成功。
- **知识/事实**：外部知识源仍需显式配置并授权（见 API README）。无法核实的回复整体降级，不保留有潜在依赖的句子；读取成功但所问事实不受支持时也使用来源限制。轻量检查不是完备语义验证器。
- **验证**：离线回归覆盖证据绑定、范围继承、超时与新播放并存、选歌依据回写、证据读取无内部 LLM、全段降级。真实模型新增歌手范围、换歌和超时追问评测。当前补丁环境无法安装项目依赖，完整 Runtime/构建、真实模型、Spotify 及 Provider 联调仍需在项目环境完成。
- **遗留**：不自动改变数据使用权限，不新建知识库或 Agent；旧 Runtime 尚有人工回退及测试依赖，暂不删除。模型意图准确率、未授权误操作率、延迟和任意自然语言事实的准确性不能由这些确定性测试保证。
