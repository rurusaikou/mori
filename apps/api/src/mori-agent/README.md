# Mori API 领域模块

当前源码按 `agent`、`music`、`memory`、`persona`、`response`、`infrastructure`、`evaluation` 组织；`lab` / `playground` 为调试入口。正式入口是预编译 LangGraph；`unified` 仅保留每轮编译图的对照能力。两者共用节点和业务规则，已不存在 Graph / Legacy 旧业务链，也不会在失败时自动重跑。

Agent 负责语义决策和 Action Plan；Music 定义目录查询、推荐、知识和播放契约；Memory 管理用户记忆；Persona 定义表达原则；Response 校验与交付；Infrastructure 提供模型传输和日志；Evaluation 评估行为。Spotify 凭证、目录访问和真实播放仍由 Extension / Player Host 负责。

## 听歌主链

1. `agent/runtime/unified-runtime.mjs` 让 Unified Agent 在直接回复和音乐 Tool 之间做一次语义决策。
2. `agent/policy/action-policy.mjs` 只校验 Tool 白名单、参数、当前轮来源和前置状态，不重做自然语言理解。
3. `routes/agent.mjs` 为通过校验的计划签发 `actionId` 和一次性结果 Token；此时只能说“待执行”，不能说已播放。
4. Extension 的 `music/catalog/music-candidate-service.ts` 读取用户曲库或 Spotify Catalog，执行结构化 `MusicQuery`，并只交付通过约束验收的候选。
5. `music/playback/agent-action-executor.mjs` 请求播放后重新观察 Player Host；只有 URI 一致且处于播放态才是 `SUCCESS`。
6. Extension 基于终态结果生成用户可见文案，再回写 `/agent/action-result`。API 校验 action / exchange / run 身份、顺序和过期时间后，才完成归档和后续 Memory。

详细架构、测试和历史取舍分别维护在 `docs/02_SYSTEM_ARCHITECTURE.md`、`docs/06_QUALITY_ASSURANCE.md` 和 `docs/08_ISSUES_AND_RETROSPECTIVES.md`。
