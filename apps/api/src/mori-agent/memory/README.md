# Mori 记忆系统

分层（与 Muse 的记忆实现同构）：

| 层 | 内容 | 写入 | 读取 |
|---|---|---|---|
| 工作记忆 | 当前会话历史、播放状态、pendingProposal | 每轮 | Context 组装 |
| 情节记忆 | Moment、每日对话归档（conversation_messages） | 每轮落库 / 用户主动保存 | 巩固蒸馏、召回 |
| 语义记忆 | preference/dislike 事实（agent_memories） | post-turn 抽取 → candidate；设置页确认 → confirmed | 混合召回（语义 0.6 + 关键词 0.4，时效衰减 × 置信度） |
| 画像 | taste profile（仅由 confirmed 事实派生） | 事实变化时刷新 | 每轮注入 Context |

规则：
- 抽取永不自动确认；candidate 不进 Context、不进画像。确认只在设置页。
- 冲突事实 supersede 旧事实，不并存；召回只见最新版本。
- 旧记忆不删除，排序按 180 天半衰衰减；用户可单条删除或 DELETE /memory/all 全量硬删除。
- 巩固（consolidation.mjs）每 6 小时消费 daily_analyses dirty 日蒸馏 candidate，并回填缺失 Embedding。
- 记忆不可用时必须显式可见：启动日志 memory chain_status、GET /health、来源标记 SERVER_MEMORY/LOCAL_MEMORY。

模块边界：repository 只管持久化与检索 SQL；extraction 只管抽取；lifecycle 管 post-turn 与巩固编排；retrieval 管召回组合；profile 管画像派生。Agent 只通过 prepareRelevantMemory 与 search_memory 工具读记忆，不直接接触 SQL。
