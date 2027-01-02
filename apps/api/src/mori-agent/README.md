# Mori Agent 源码导读

[项目首页](../../../../README.md) · [API 配置与日志](../../README.md) · [扩展执行端](../../../extension/README.md)

从 [server.mjs](../server.mjs) 开始。正式聊天和 Playground 各自创建 Agent，使用不同的音乐工具配置。正式聊天把选歌和播放交给扩展，Playground 使用模拟搜索，不能验证 Spotify 的实际执行。

## 一轮请求经过哪里

1. **接收请求**　[Agent 路由](../routes/agent.mjs) 处理 `POST /agent/stream` 和 `POST /agent/run`，按用户和 threadId 恢复近期对话。流式入口先发送 started 事件。
2. **选择路径**　[Runtime 入口](agent/runtime/index.mjs) 默认使用预编译的 LangGraph。对照入口 unified 每轮编译同一张图。[Router](agent/runtime/router-rules.mjs) 可直接处理部分播放控制、明确点歌和待确认提议答复。命中时可跳过模型。
3. **理解与决策**　其余请求进入 [Unified Runtime](agent/runtime/unified-runtime.mjs)。[Context Builder](agent/context/context-builder.mjs) 组织近期消息、播放状态与相关记忆。[人格文本](persona/mori-persona.md) 定义表达风格，[工具契约](agent/tools/contracts.mjs) 定义参数。默认使用扁平的 `play_music`，随后适配为搜索或推荐。
4. **校验与交付**　[决策契约](agent/decision/decision-contract.mjs) 检查输出与工具参数。快捷路径与模型选择的音乐动作共用 [Action Policy](agent/policy/action-policy.mjs)。只读工具可以再调用模型整理答案。播放动作等待客户端回写。自然语言建议本身不会生成待确认提议。
5. **执行与确认**　Runtime 为动作生成 actionId，HTTP 路由签发 actionResultToken。扩展的[候选服务](../../../extension/src/music/catalog/music-candidate-service.ts) 负责召回和验收。[动作执行器](../../../extension/src/music/playback/agent-action-executor.mjs) 对点歌检查所选 URI 与实际播放状态，对暂停、继续及切歌按对应条件确认。
6. **完成本轮**　扩展调用 `POST /agent/action-result`。路由按[结果契约](../routes/action-result-contract.mjs) 校验身份、时序与重复回写。已验收的动作结果随实际回复保存到会话历史。恢复后可以追问推荐依据，当前是否在播仍以扩展最新观察为准。

## 记忆从哪里来

1. [聊天路由](../routes/agent.mjs) 用服务端身份和 threadId 恢复会话。提议、播放观察与会话约束随最近交流保存。工作记忆只追加实际回复。音乐动作等客户端回写之后才追加，失败结果也可以解释上一轮发生了什么。
2. [后台任务](memory/lifecycle/memory-jobs.mjs) 在归档后处理直接回复和成功的动作回写。先看 [入口筛选](memory/lifecycle/ingestion-gate.mjs)，再看 [抽取校验](memory/lifecycle/validation.mjs) 和 [写入](memory/lifecycle/post-turn-processor.mjs)。抽取事实、自动瞬间和长期歌曲反馈先成为候选。用户主动保存的瞬间直接确认。
3. [设置接口](../routes/memory.mjs) 负责确认、编辑、拒绝与删除。编辑只改正文，不会重新解析歌手、方向或场景。确认后才允许该偏好替换同场景旧记录。删除派生记忆与清空原始会话是两个操作。
4. [任务所需上下文](agent/context/context-requirement.mjs) 限定本轮查询范围。[准备记忆](agent/runtime/runtime-support.mjs) 并行取数，再由 [Context Gate](memory/retrieval/context-gate.mjs) 控制相关性、场景、冷却及条数。历史原文带角色和日期单独进入上下文。长期摘要只在没有 thread 摘录且还有预算时使用。
5. [推荐上下文](music/recommendation/recommendation-context.mjs) 汇总确认过的偏好和近期播放行为，仅随 RECOMMEND 下发。用户点播走 SEARCH。推荐决策和实际播放分表记录，后续用歌曲 URI 查最近一次决策。单次跳过只提供行为信号。

数据库回归见 [postgres-chain.integration.mjs](../../test/mori-agent/brain/memory/postgres-chain.integration.mjs)，命令和配置见 [API README](../../README.md#会话与长期记忆)。

## 如何定位问题

| 现象 | 优先检查 |
|---|---|
| 模型没有返回有效结果 | [模型传输](infrastructure/agent-llm.mjs) 与 [调用记录](infrastructure/model-attempt.mjs)。核对上游协议、完成帧、失败阶段和重试次数 |
| 模型原文与气泡不同 | [事实校验](response/validation/)、[最终文本交付](response/delivery/public-response.mjs) 和客户端回写。检查本轮是否出现 reset |
| 用户说“行”，但没有播放 | 检查上轮是否保存了待确认提议、本轮的 decisionSource、授权结果和目录查询。提议在签发动作令牌前消费，不能等播放器回写才清理 |
| 换会话后记忆有差异 | [会话历史](memory/archive/thread-history.mjs) 保存完成的交流，执行图不恢复待执行动作。[长期记忆](memory/) 的候选需用户确认后才参与偏好召回 |
| 想复现一次模型误判 | [固定评测用例](evaluation/conversation-cases.mjs) 和 [评估器](evaluation/conversation-evaluator.mjs)。真实模型评估与离线回归分开记录 |
