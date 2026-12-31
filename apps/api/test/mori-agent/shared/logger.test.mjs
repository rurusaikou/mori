/** 验证 Capability 阶段日志对开发者可读，避免退回纯 JSON 串。 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { formatCapabilityLogLine, observabilityMode, sanitizeLogData } from '../../../src/mori-agent/infrastructure/logger.mjs'

test('standalone evaluations cannot prune server traces with their own retention defaults', async t => {
  // 仅对临时目录中的合成日志执行清理。子进程退出时异步日志队列已排空。
  const root = await mkdtemp(join(tmpdir(), 'mori-retention-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'src/mori-agent/infrastructure')
  const logs = join(root, 'logs')
  await mkdir(source, { recursive: true })
  await mkdir(logs)
  await copyFile(new URL('../../../src/mori-agent/infrastructure/logger.mjs', import.meta.url), join(source, 'logger.mjs'))
  const trace = join(logs, 'capability_trace_2020-01-01.log')
  await writeFile(trace, 'fixture')
  const run = (init, env = {}) => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { capabilityStage, enableServerLogRetention } from './logger.mjs'
    ${init}
    capabilityStage({ runId: 'probe', logSource: 'test' }, 'probe')
  `], { cwd: source, env })
  run('')
  assert.equal(await readFile(trace, 'utf8'), 'fixture')
  run('enableServerLogRetention()', { MORI_AGENT_TRACE_RETENTION_DAYS: '36500' })
  assert.equal(await readFile(trace, 'utf8'), 'fixture')
  run('enableServerLogRetention()')
  await assert.rejects(readFile(trace), { code: 'ENOENT' })
})

test('observability defaults to NORMAL and log sanitization removes credentials only', () => {
  assert.equal(observabilityMode(), 'NORMAL')
  assert.equal(observabilityMode('trace'), 'TRACE')
  assert.deepEqual(sanitizeLogData({ apiKey: 'secret', access_token: 'token', tokenUsage: { total: 2 }, authorizationQuote: '暂停一下' }), {
    apiKey: '[REDACTED]', access_token: '[REDACTED]', tokenUsage: { total: 2 }, authorizationQuote: '暂停一下',
  })
})

test('formats the eight observability events as readable stages', () => {
  const base = { timestamp: '2026-12-19T00:00:00.000Z', runId: 'observe-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.6' }
  for (const stage of ['agent_context_sources_collected','agent_context_selection_completed','agent_prompt_assembled','agent_model_request_snapshot','agent_model_raw_output','agent_response_postprocessing','agent_context_budget_summary','agent_latency_summary']) {
    assert.doesNotMatch(formatCapabilityLogLine({ ...base, stage, value: 1 }), /进入阶段/u)
  }
})

test('formats a completed capability run as readable Chinese text', () => {
  const line = formatCapabilityLogLine({ source: 'test', timestamp: '2026-11-08T12:00:00.000Z', runId: 'run-1', capability: 'memory', promptVersion: 'memory-v0.2', stage: 'completed', latency: 238, output: { facts: [], moments: [] } })
  assert.match(line, /\[测试\] \[信息\] \[mori_agent\/memory\/completed\]/)
  assert.match(line, /执行成功，耗时 238ms/)
  assert.match(line, /输出：{"facts":\[\],"moments":\[\]}/)
})

test('formats a failed capability stage as readable Chinese error', () => {
  const line = formatCapabilityLogLine({ timestamp: '2026-11-08T12:00:00.000Z', runId: 'run-2', capability: 'reflection', promptVersion: 'reflection-v0.1', stage: 'failed', latency: 4, error: '临时状态不得覆盖长期理解' })
  assert.match(line, /\[错误\]/)
  assert.match(line, /原因：临时状态不得覆盖长期理解/)
})

test('distinguishes evidence provenance from action policy authorization', () => {
  const line = formatCapabilityLogLine({ timestamp: '2026-11-29T01:00:00.000Z', runId: 'action-evidence', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.1', stage: 'agent_action_evidence_validated', tool: 'playback_control', source: 'CURRENT_TURN' })
  assert.match(line, /证据来源校验通过/)
  assert.match(line, /不代表再次判断用户意图/)
})

test('makes Unified model latency and first-token latency directly observable', () => {
  const started = formatCapabilityLogLine({ timestamp: '2026-11-29T03:21:29.000Z', runId: 'latency-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.2', stage: 'agent_unified_model_started', promptChars: 4890, toolCount: 8, maxTokens: 500 })
  const first = formatCapabilityLogLine({ timestamp: '2026-11-29T03:21:31.000Z', runId: 'latency-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.2', stage: 'agent_unified_first_delta', ttftMs: 2012 })
  assert.match(started, /开始 Unified 模型调用/)
  assert.match(started, /"promptChars":4890/)
  assert.match(first, /首个文本增量/)
  assert.match(first, /"ttftMs":2012/)
})

test('formats the Unified flow as readable diagnostic blocks', () => {
  const base = { source: 'runtime', timestamp: '2026-11-30T13:00:00.000Z', runId: 'flow-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.3' }
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_flow_input', userMessage: '暂停一下' }), /【1\/6 用户输入】/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_flow_intent', type: 'PLAYBACK_CONTROL' }), /【2\/6 Agent 意图识别】/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_flow_analysis', playbackStatus: 'playing' }), /只记录可复核上下文事实/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_flow_decision', route: 'TOOL' }), /【4\/6 Agent 决策】/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_flow_tool_call', tool: 'playback_control' }), /【5\/6 Tool 调用】/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_flow_tool_result', ok: true }), /【6\/6 Tool 结果】/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_flow_result', status: 'ACTION_PLANNED' }), /【最终结果】/)
})

test('formats retry, invalid decision, and transport failure diagnostics', () => {
  const base = { source: 'runtime', timestamp: '2026-12-01T12:00:00.000Z', runId: 'retry-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.3' }
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_decision_retry_started', reason: 'EMPTY_DECISION' }), /受控决策重试/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_decision_retry_completed', valid: false }), /重试结束/)
  assert.match(formatCapabilityLogLine({ ...base, stage: 'agent_unified_model_invalid', attempts: [] }), /DIRECT_RESPONSE 或 TOOL_DECISION/)
  const failed = formatCapabilityLogLine({ ...base, stage: 'agent_unified_transport_failed', phase: 'initial', error: 'disconnect' })
  assert.match(failed, /Transport 失败/)
  assert.match(failed, /\[错误\]/)
})

test('formats lightweight music knowledge lookup and retraction diagnostics', () => {
  const base = { source: 'runtime', timestamp: '2026-12-02T12:00:00.000Z', runId: 'knowledge-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.3' }
  const completed = formatCapabilityLogLine({ ...base, stage: 'agent_music_knowledge_completed', lookupId: 'lookup-1', cacheHit: true, outcome: 'found', factCount: 2 })
  const retracted = formatCapabilityLogLine({ ...base, stage: 'agent_music_fact_retracted', lookupId: 'lookup-1', reason: 'insufficient_evidence' })
  assert.match(completed, /音乐知识查询完成/)
  assert.match(completed, /lookup-1/)
  assert.match(retracted, /不再可信的音乐事实/)
})

test('formats agent tool stages as readable Chinese text', () => {
  const line = formatCapabilityLogLine({ timestamp: '2026-11-09T12:00:00.000Z', runId: 'agent-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v0.2', model: 'test', stage: 'agent_tool_call', name: 'search_memory' })
  assert.match(line, /Agent 选择调用 Tool/)
  assert.match(line, /search_memory/)
})

test('makes deterministic response fact fallbacks observable', () => {
  const line = formatCapabilityLogLine({ timestamp: '2026-11-25T11:13:16.000Z', runId: 'agent-repair-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.0', stage: 'agent_response_fact_fallback', issue: '未确认播放状态变化', rejectedResponse: '音乐已经暂停了。', response: '音乐还在继续。' })
  assert.match(line, /自然语言安全兜底/)
  assert.match(line, /音乐已经暂停了/)
  assert.match(line, /音乐还在继续/)
})

test('marks pending playback control as a client action plan instead of completed execution', () => {
  const toolLine = formatCapabilityLogLine({ timestamp: '2026-11-23T09:39:39.000Z', runId: 'agent-control-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.0', stage: 'agent_tool_result', name: 'playback_control', result: { status: 'PENDING', operation: 'playback_control', command: 'NEXT' } })
  assert.match(toolLine, /待客户端执行的动作计划/)
  assert.match(toolLine, /尚未完成真实操作/)

  const completedLine = formatCapabilityLogLine({ timestamp: '2026-11-23T09:39:43.000Z', runId: 'agent-control-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.0', stage: 'completed', latency: 15383, output: { finalResponse: '正在切换。', plannedAction: { type: 'playback_control', command: 'NEXT' } } })
  assert.match(completedLine, /服务端决策与动作规划完成/)
  assert.match(completedLine, /仍待客户端执行和确认/)
})

test('formats the client playback result under the original Agent run', () => {
  const line = formatCapabilityLogLine({ source: 'runtime', timestamp: '2026-11-23T09:39:50.000Z', runId: 'agent-control-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.0', stage: 'agent_client_action_failed', command: 'NEXT', status: 'FAILED', error: 'Spotify 未确认歌曲已经切换' })
  assert.match(line, /Run agent-control-1/)
  assert.match(line, /\[错误\]/)
  assert.match(line, /客户端播放动作执行失败/)
  assert.match(line, /Spotify 未确认歌曲已经切换/)
})

test('distinguishes a planned response from the user-visible client result', () => {
  const base = { source: 'runtime', timestamp: '2026-11-26T12:50:35.000Z', runId: 'agent-two-phase', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.1' }
  const planned = formatCapabilityLogLine({ ...base, stage: 'agent_planned_response', response: '好，我先试着切到下一首，等播放器确认一下。', plannedAction: { type: 'playback_control', command: 'NEXT' } })
  const visible = formatCapabilityLogLine({ ...base, stage: 'agent_user_visible_response', response: '切到下一首。', status: 'COMPLETED', currentTrack: { uri: 'spotify:track:b', title: 'B', artist: '歌手 B' } })
  assert.match(planned, /非用户最终回复/)
  assert.match(visible, /用户最终看到的回复/)
  assert.match(visible, /切到下一首/)
})

test('marks runtime capability logs separately from test logs', () => {
  const line = formatCapabilityLogLine({ source: 'runtime', timestamp: '2026-11-17T12:00:00.000Z', runId: 'real-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v0.6', stage: 'agent_final_response', response: '真实回复' })
  assert.match(line, /\[真实\] \[信息\]/)
  assert.doesNotMatch(line, /\[测试\]/)
})

test('marks playground and lab logs as debug', () => {
  const line = formatCapabilityLogLine({ source: 'debug', timestamp: '2026-11-17T12:00:00.000Z', runId: 'debug-1', capability: 'conversation_agent', promptVersion: 'mori-agent-v0.6', stage: 'agent_input' })
  assert.match(line, /\[调试\] \[信息\]/)
})

test('summarizes large agent input instead of logging memory contents', () => {
  const line = formatCapabilityLogLine({
    source: 'runtime',
    timestamp: '2026-11-18T12:00:00.000Z',
    runId: 'real-2',
    capability: 'conversation_agent',
    promptVersion: 'mori-agent-v0.6',
    stage: 'agent_input',
    userMessage: '随便听首歌吧',
    currentTrack: null,
    playbackState: { status: 'none', currentTrack: null },
    conversationHistory: [{ role: 'user', content: '旧消息正文' }],
    fakeMemory: [{ id: 'm1', content: '不应写入日志的记忆正文' }],
  })
  assert.match(line, /"conversationHistoryCount":1/)
  assert.match(line, /"fakeMemoryCount":1/)
  assert.doesNotMatch(line, /不应写入日志/)
  assert.doesNotMatch(line, /旧消息正文/)
})

test('formats context, decision, response and archive diagnostics as explicit stages', () => {
  const base = { source: 'runtime', timestamp: '2026-11-26T01:00:00.000Z', runId: 'run-flow', requestId: 'request-flow', exchangeId: 'exchange-flow', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.1' }
  const stages = [
    ['agent_context_preparation_started', /开始并行准备/],
    ['agent_relevant_memory_prepared', /Relevant Memory 准备完成/],
    ['agent_decision_model_call', /开始调用 Decision Model/],
    ['agent_decision_validated', /Decision 校验通过/],
    ['agent_direct_response_selected', /不进入 Tool Execution/],
    ['agent_response_quality_checked', /质量门/],
    ['agent_conversation_archived', /Conversation Store/],
    ['agent_post_turn_memory_scheduled', /异步调度/],
  ]
  for (const [stage, expected] of stages) {
    const line = formatCapabilityLogLine({ ...base, stage, passed: true })
    assert.match(line, expected)
  }
})

test('summarizes assembled context without dumping conversation history or full state facts', () => {
  const line = formatCapabilityLogLine({
    source: 'runtime', timestamp: '2026-11-26T01:00:00.000Z', runId: 'run-summary', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.1', stage: 'agent_context_assembly',
    latestMessage: '我很迷茫',
    conversationHistory: [{ role: 'assistant', content: '不应重复写入摘要的长历史回复' }],
    understanding: { scene: 'DAILY_CHAT' }, topic: '当前心情', communicativeAct: 'SHARE_UPDATE',
    playbackState: { status: 'none', availability: 'needs-auth', currentTrack: null, previousTrack: null },
    targetTrack: null, trackResolution: { source: 'NO_REFERENCE', resolved: false },
    conversationState: { facts: [{ subject: '用户', relation: '喜欢', object: '某首歌', evidence: '旧事实正文' }] },
    relevantMemory: { source: 'SERVER_MEMORY', matches: [], tasteProfile: [], associations: [] },
  })
  assert.match(line, /"historyCount":1/)
  assert.match(line, /"scene":"DAILY_CHAT"/)
  assert.match(line, /"matchCount":0/)
  assert.doesNotMatch(line, /不应重复写入摘要/)
  assert.doesNotMatch(line, /旧事实正文/)
})

test('mirrored catalog events show the concrete search or recommendation Tool step', () => {
  const line = formatCapabilityLogLine({
    source: 'runtime', timestamp: '2026-12-21T12:00:00.000Z', runId: 'run-music',
    capability: 'conversation_agent', promptVersion: 'mori-agent-v1.6', stage: 'agent_music_tool_flow',
    tool: 'search_music', actionId: 'action-search', clientEvent: 'music_local_catalog_matched',
    step: '本地候选匹配', details: { inputCount: 30, entityMatchedCount: 2, constraintMatchedCount: 1 }, clientLevel: 'info',
  })
  assert.match(line, /【Music Tool｜search_music｜本地候选匹配】/)
  assert.match(line, /Action action-search/)
  assert.match(line, /"constraintMatchedCount":1/)
})

test('formats router miss, thread id and archive message ids instead of dropping them', () => {
  const base = { source: 'runtime', timestamp: '2026-12-30T05:00:00.000Z', runId: 'run-m0', requestId: 'request-m0', exchangeId: 'exchange-m0', capability: 'conversation_agent', promptVersion: 'mori-agent-v1.6' }
  const miss = formatCapabilityLogLine({ ...base, stage: 'agent_router_miss', matchedRule: null, reason: 'no_rule_matched', hasPendingProposal: false, hasCurrentTrack: true, messageLength: 6 })
  assert.match(miss, /未命中快捷路径/)
  assert.match(miss, /no_rule_matched/)

  const received = formatCapabilityLogLine({ ...base, stage: 'agent_route_received', threadId: 'thread-m0', userMessage: '你好' })
  assert.match(received, /Thread thread-m0/)

  const archived = formatCapabilityLogLine({ ...base, stage: 'agent_conversation_archived', userMessageId: 'user-m0', assistantMessageId: 'assistant-m0', userMessageStatus: 'completed', assistantMessageStatus: 'completed', awaitsClientActionResult: false })
  assert.match(archived, /user-m0/)
  assert.match(archived, /assistant-m0/)
})
