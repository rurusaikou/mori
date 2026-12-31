# Mori 记忆系统 Phase 0（M0）基线报告

> 只观测、不改业务行为。设计依据：记忆系统最终设计 v1.0 第 11.1/14 节、
> M0/M1 实施规格（基于 442946b 审查）。本文记录 Phase 0 动手前的基线与
> Phase 0 补齐的观测面，M1–M3 的验收都与这份基线对照。
> 放在 evaluation 目录下是因为仓库 `docs/` 被 .gitignore 忽略、无法入库。

## 1. 基线坐标

| 项 | 值 |
|---|---|
| 基线 commit | `5a4f920`（稳定upup，2026-12-30；其前 442946b 增加同义表达对照测试） |
| 分支 | `memory-phase0-5`（本地实施，不 push） |
| 正式 Runtime | LangGraph（`MORI_AGENT_RUNTIME=langgraph`），工具 Schema flat |
| Prompt 版本 | `mori-agent-v1.6`（`response/generation/prompts.mjs`） |
| 整轮 deadline | 25 秒（`MORI_AGENT_DEADLINE_MS` 可覆盖） |
| 模型 | 本地 qwen3.5:4b（运行配置，`MORI_LLM_MODEL`）；评估输出自动带 commit + 推理参数 |
| temperature | agent-llm 未设置，用 Provider/Ollama 默认；评估输出如实记 `null`，不编造 |
| maxTokens | 首轮 500 / 事实修复 300 / 收尾 500（Ollama native 时映射 `num_predict`） |

评估基线命令（默认 unified+legacy 与生产不一致，必须显式指定）：

```bash
MORI_EVAL_RUNTIME=langgraph MORI_EVAL_MUSIC_SCHEMA_MODE=flat MORI_EVAL_REPEAT=3 pnpm eval:unified
```

评估输出（Phase 0 起）：首行 `evaluation_configuration` 与末行
`evaluation_summary` 都带 `commit`、`commitDirty`、`inference`
（model/apiStyle/reasoningEffort/temperature/maxTokens/deadlineMs/timeoutMs/promptVersion）；
summary 含 `failures[{id,baseId,category,severity,issues}]`、
`misaction{total,count,rate,ids}`（不该动却动或动错；该动没动不算）、
`memory{annotated,total,passed,accuracy}`。repeat 用例 id 带 `#n` 后缀，
`baseId` 保留原 id。

## 2. 测试基线

```bash
MORI_AGENT_RUNTIME=langgraph node --test $(find apps/api/test -name '*.test.mjs')
```

| 时点 | 结果 |
|---|---|
| 5a4f920（Phase 0 动手前） | 330 pass / 3 todo / 0 fail |
| Phase 0 完成后 | 341 pass / 3 todo / 0 fail（新增 11 条离线测试） |

3 个 todo 为既有待办，Phase 0 未动。

## 3. 评估用例分类（主链）

设计稿写作时为 62 条；5a4f920 新增 2 条 pending_proposal 对照用例，
基线实际 **64 条**（`conversation-cases.mjs`），分类如下：

| category | 条数 |
|---|---|
| decision_stability | 12 |
| action_authorization | 12 |
| music_request | 9 |
| music_context | 7 |
| pending_proposal | 6 |
| music_fact_grounding | 5 |
| conversation_grounding | 5 |
| persona_boundary | 5 |
| memory_boundary | 2 |
| music_feedback | 1 |
| 合计 | 64 |

Phase 0 新增记忆专项 31 条（`memory-cases.mjs`，独立于主链 64 条，
不混进单轮回复/动作计分，主链基线保持可比）：

| category | 条数 | 对应阶段 |
|---|---|---|
| memory_ingestion | 11 | M2 入口分类 SKIP/PASS/PASS_MIXED |
| memory_session | 11 | M1 约束设置/保持/叠加/替换/清除 |
| memory_dedup | 9 | M3 去重/证据合并/冲突保留 |

用例以 `expectedMemory` 标注预期，由评估器纯函数
`evaluateMemoryExpectation` 校验（gateDecision、candidateCount、
candidateCategories、candidateStatus、uniqueCandidateCount、evidenceCount、
deduplicated、constraintsAfter、effectiveConstraints）。
Phase 0 只用合成 observation 离线验证评估器本身；真多轮运行器
（逐轮 execute + post-turn + repository）留 M1 验收前接，标注不改直接计分。
`expectedMemory` 有标注但运行器未产出 `memoryObservation` 时不计分、不扣分。

## 4. 已知污染/问题清单（基线现状，Phase 0 不修）

记忆写入侧：

1. post-turn 逐轮抽取无入口过滤：纯指令（暂停/换一首）、临时约束
   （只想听某歌手）、疑问句都进抽取器，曾产出噪声 candidate
   （如把「那你为什么不暂停」抽成 mood 偏好）。→ M2 Gate。
2. consolidation 每 6 小时重抽 dirty 日全部用户消息，与 post-turn 双通道；
   Gate 只堵一处会被另一处绕回。→ M2 两处共享纯函数。
3. 直写 HTTP 入口 `routes/memory.mjs` 的 upsertMusicFact 无扩展调用方，
   疑似遗留，未确认去留。→ M2 前确认。
4. 去重靠 fact_key + content 匹配的 SELECT-then-INSERT，无锁无唯一约束，
   并发可产生重复候选；attribute 简繁/全半角不归一（徐佳莹/徐佳瑩不合并）；
   dimension 代码不校验枚举。→ M3。
5. candidate 三重隔离（SQL/运行时/Context）扎实，但 confirmed 后召回引用
   仍未真机验证（召回 matchCount 曾长期为 0）。
6. Router 对单次/持续请求零区分信号：「只想听徐佳莹的」与「放一首徐佳莹的歌」
   都落 LLM 成 play_music{artist}，作用范围信息丢失；无 Session 约束状态。→ M1。
7. thread-history checkpoint save 缺省 null 会清 pendingProposal；
   新 channel 须三态语义（undefined 保持/null 清除/对象更新）。→ M1 注意。
8. Extension `executeMusicQuery` 不复核 entity 硬约束，漏过滤仍可能报 SATISFIED。→ M1。
9. 「换一首」现状为 NEXT 直达切歌，不走重新选歌；与约束保持的语义关系待拍板
   （默认保持 NEXT 语义）。

日志侧（Phase 0 前）：

10. `agent_route_received` 无 threadId；归档日志无 user/assistant messageId，
    requestId→exchangeId→messageId→candidate 串不起来。
11. router 只有 direct 日志、无 matchedRule、无 miss 日志，规则覆盖率算不出。
12. post-turn 完成日志只有计数，无 candidateRecords/gateDecision；
    `music_fact_upserted` 去重分支根本不打日志，且 payload 的 `category`
    字段覆盖 logInfo 的日志分类，describe 模板永远匹配不上、字段进不了文件。
13. 两套日志模板丢字段：capabilityStage 模板未引用字段不进文件，
    logInfo 无模板事件只剩「记录事件」。新增字段必须同步补模板。

评估侧（Phase 0 前）：

14. summarizeEvaluationRun 无 failures 清单、无 misaction 单列，
    repeat 后 id 带后缀但汇总不保留 baseId；运行输出无 commit/推理参数。
15. 评估器只验单轮回复/动作/决策，不验抽取/Gate/去重/约束；
    memory_boundary 仅 2 条。

## 5. 日志字段现状表（Phase 0 后）

关联键：requestId + exchangeId + runId + threadId + actionId（无 conversationId）。

| 环节 | 事件 | Phase 0 补齐字段 |
|---|---|---|
| HTTP 入口 | `agent_route_received` | `threadId` |
| Router 命中 | `agent_router_direct` | `matchedRule`（如 `playback_control_pause`、`explicit_search_titled`、`proposal_yes`） |
| Router 未命中 | `agent_router_miss`（新增） | `matchedRule`（null 或 mock 回退时的实际规则）、`reason`（`no_rule_matched`/`explicit_search_mock_fallback`）、`hasPendingProposal`、`hasCurrentTrack`、`messageLength` |
| 对话归档 | `agent_conversation_archived`、`agent_action_result_archived` | `userMessageId`、`assistantMessageId` |
| 记忆抽取完成 | `memory/post_turn_processing_completed`、`memory/explicit_feedback_persisted` | `gateDecision`（M2 前恒 `not_evaluated`）、`candidateRecords[{id,category,status,deduplicated,evidenceMessageIds}]`（moment 类别记 `moment`；仓库未回报 deduplicated 时为 `null`，不把未知说成未去重） |
| 事实写入 | `memory/music_fact_upserted`（含去重分支，新增日志） | `exchangeId`、`deduplicated`、`sourceMessageId`、`status`、`factCategory`（原 `category` 改名，修复覆盖日志分类的 bug） |

模板同步：capability logger 新增 `agent_router_miss` 模板、
`agent_route_received` 模板带 Thread；logging.mjs 新增/补齐
`post_turn_processing_completed`、`explicit_feedback_persisted`、
`music_fact_upserted` 模板，字段能进日志文件而非只进内存。

仍缺（留后续阶段）：constraintsBefore/After、effectiveConstraints（M1）；
gateReason、extractionTriggered（M2）；dedupDecision、实体解析结果（M3）；
consolidation 通道尚无 candidateRecords/gateDecision（M2 双通道一起补）。

## 6. 回滚

Phase 0 为纯日志/评估/文档改动，不改 Prompt、不加语义规则、不改业务行为；
revert Phase 0 commit 即回滚，无数据迁移。
