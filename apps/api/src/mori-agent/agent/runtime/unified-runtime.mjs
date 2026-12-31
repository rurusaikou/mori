import { ModelTransportError } from '../../infrastructure/agent-llm.mjs'
import { runUnifiedModelAttempt } from '../../infrastructure/model-attempt.mjs'
import { safePublicReply, emitVerifiedText } from '../../response/delivery/public-response.mjs'
import { TOOL_PARAMETERS, COMPACT_MUSIC_TOOL_PARAMETERS, PLAY_PARAMETERS, adaptPlayMusic } from '../tools/contracts.mjs'
import { expandExperimentalMusicArguments, validateToolArguments, normalizeResponse, decisionResponse, validateDecisionContract, containsProtocolOutput } from '../decision/decision-contract.mjs'
import { recoverMusicGrounding } from '../../response/recovery/grounding-recovery.mjs'
import { deterministicKnowledgeResponse } from '../../response/recovery/knowledge-response.mjs'
import { knowledgeContextRecords, mergeKnowledgeContext } from '../../music/knowledge/knowledge-context.mjs'
/**
 * Mori 默认对话主链：一次 Conversation Model 同时完成理解、表达和 Tool 选择。
 * 读取型 Tool 将真实观察送回模型收尾；Spotify 副作用只生成客户端 Action Plan，
 * 不在没有执行结果时调用第二次模型。所有音乐副作用必须通过当前轮动作授权。
 */
import { randomUUID } from 'node:crypto'
import { END, START, StateGraph, Annotation } from '@langchain/langgraph'
import { agentStep } from '../state/agent-types.mjs'
import { capabilityObservation, capabilityStage, observabilityMode } from '../../infrastructure/logger.mjs'
import { MORI_AGENT_PROMPT_VERSION, UNIFIED_TOOL_PROMPT, UNIFIED_READ_RESPONSE_PROMPT } from '../../response/generation/prompts.mjs'
import {
  claimsPlaybackStarted, isMusicFactCorrection, musicFactIssue, musicTitleEvidence, playbackFactIssue, safeMusicCorrectionResponse, safeMusicFactResponse,
  safePlaybackFallback,
} from '../../response/validation/response-quality.mjs'
import { buildMoriContext } from '../context/context-builder.mjs'
import { deriveContextRequirement } from '../context/context-requirement.mjs'
import { loadMoriPersona } from '../../persona/persona-loader.mjs'
import { explicitlyForbidsMusicAction, isMusicSideEffectTool, validateMusicActionPolicy, rejectedMusicActionResponse } from '../policy/action-policy.mjs'
import { normalizeConditions, recordFeedback } from '../../music/catalog/music-request.mjs'
import { createAgentState } from '../state/state.mjs'
import { clientAction, completeRun, createRuntimeTools, prepareRelevantMemory, safeToolResponse, validateRuntimeOptions } from './runtime-support.mjs'
import { detectSessionScopeSignal, explicitSearchQuery, routeByRules } from './router-rules.mjs'
import { constraintReducer, normalizeSessionConstraints, sessionConstraintsEnabled } from '../state/session-constraints.mjs'

const value = () => Annotation()
const UnifiedState = Annotation.Root({
  input: value(), runId: value(), started: value(), agentState: value(), context: value(), messages: value(),
  toolDefinitions: value(), firstResponse: value(), toolResult: value(), action: value(), proposal: value(), finalResponse: value(), model: value(), tokenUsage: value(), routerDone: value(),
  trace: Annotation({ reducer: (current, update) => [...current, ...update], default: () => [] }),
})

/**
 * 正式 LangGraph Runtime 与 unified 对照入口共用同一组节点实现。
 * 区别只在图的生命周期——正式版在 Agent 创建时编译一次，逐轮依赖
 * （logRun、流式回调、取消信号）经 RunnableConfig.configurable 注入，
 * 不再每轮重建 StateGraph；unified 入口每轮编译，仅用于行为/性能对照。
 *
 * 整轮 deadline 统一 25 秒（2026-12-23 拍板，不区分冷/热启动），
 * 可用 options.deadlineMs 或 MORI_AGENT_DEADLINE_MS 覆盖，设 0 关闭。
 * deadline 信号与调用方信号合并后传给节点，LLM fetch 与后续节点共用。
 */
export const DEFAULT_AGENT_DEADLINE_MS = 25_000

function compileMoriGraph() {
  // 节点是稳定包装器：真实实现逐轮经 configurable.nodes 注入，
  // 因此图拓扑只需编译一次，逐轮状态不进闭包。
  const delegate = (name) => (state, config) => {
    // 不响应取消信号的节点（记忆召回、Tool）靠节点边界检查兜底，
    // 整轮超支最多多跑一个节点，不会无限堆叠。
    if (config.configurable.signal?.aborted) throw config.configurable.signal.reason ?? new Error('aborted')
    return config.configurable.nodes[name](state)
  }
  return new StateGraph(UnifiedState)
    .addNode('router', delegate('router'))
    .addNode('prepare_context', delegate('context'))
    .addNode('agent', delegate('agent'))
    .addNode('tool', delegate('tool'))
    .addNode('final_response', delegate('finalResponse'))
    .addEdge(START, 'router')
    .addConditionalEdges('router', (state) => state.routerDone ? routeAfterAgent(state) : 'prepare_context', ['prepare_context', 'tool', END])
    .addEdge('prepare_context', 'agent')
    .addConditionalEdges('agent', routeAfterAgent, ['tool', END])
    .addConditionalEdges('tool', routeAfterTool, ['final_response', END])
    .addEdge('final_response', END)
    .compile()
}

function resolveDeadlineMs(options) {
  const configured = options.deadlineMs ?? process.env.MORI_AGENT_DEADLINE_MS
  if (configured === undefined || configured === null || configured === '') return DEFAULT_AGENT_DEADLINE_MS
  const value = Number(configured)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_AGENT_DEADLINE_MS
}

export function createLangGraphMoriAgent(agentLlm, options = {}) {
  return createGraphAgent(agentLlm, options, compileMoriGraph())
}

export function createUnifiedMoriAgent(agentLlm, options = {}) {
  // 对照入口：每轮编译，与正式版共用节点；不代表另一套业务决策链。
  return createGraphAgent(agentLlm, options, null)
}

function createGraphAgent(agentLlm, options, precompiledGraph) {
  if (typeof agentLlm !== 'function') throw new Error('Unified Runtime 需要 Agent LLM Transport')
  return {
    async execute(input, correlation = {}) {
      const runId = randomUUID()
      const started = Date.now()
      const logRun = {
        runId, capability: 'conversation_agent', promptVersion: MORI_AGENT_PROMPT_VERSION,
        model: 'unresolved', logSource: options.logSource,
        requestId: correlation.requestId ?? null, exchangeId: correlation.exchangeId ?? null,
        observabilityMode: observabilityMode(options.observabilityMode), timings: {}, musicKnowledgeLookupCount: 0,
      }
      let latest = { input, runId, started, trace: [] }
      const deadlineMs = resolveDeadlineMs(options)
      const deadlineSignal = deadlineMs > 0 ? AbortSignal.timeout(deadlineMs) : null
      const signal = deadlineSignal && correlation.signal
        ? AbortSignal.any([correlation.signal, deadlineSignal])
        : deadlineSignal ?? correlation.signal
      try {
        const nodes = createUnifiedNodes({ agentLlm, options, logRun, onStreamEvent: correlation.onStreamEvent, signal, summary: correlation.summary })
        const graph = precompiledGraph ?? compileMoriGraph()
        for await (const state of await graph.stream(latest, {
          streamMode: 'values',
          configurable: { nodes, signal },
        })) latest = state
        return completeRun(logRun, runId, started, latest.model, latest.tokenUsage, latest.finalResponse, latest.trace, latest.action, latest.context)
      } catch (cause) {
        const deadlineExceeded = deadlineSignal?.aborted && !correlation.signal?.aborted
        const error = deadlineExceeded
          ? `整轮处理超过 ${deadlineMs}ms deadline`
          : cause instanceof Error ? cause.message : String(cause)
        const trace = [...(latest.trace ?? []), agentStep(runId, 'ERROR', { error })]
        const meta = { runId, version: MORI_AGENT_PROMPT_VERSION, model: logRun.model, latency: Date.now() - started, modelCalls: logRun.modelCalls ?? 0 }
        capabilityStage(logRun, 'agent_error', { error })
        capabilityStage(logRun, 'agent_latency_summary', { phases: logRun.timings, totalMs: meta.latency, status: 'FAILED' })
        capabilityStage(logRun, 'failed', { input, latency: meta.latency, error, modelCalls: meta.modelCalls })
        const failure = deadlineExceeded ? { statusCode: 504, errorCode: 'MODEL_TIMEOUT' }
          : cause instanceof ModelTransportError ? { statusCode: cause.statusCode, errorCode: cause.code } : {}
        return { success: false, error, trace, meta, ...failure }
      }
    },
  }
}

function createUnifiedNodes({ agentLlm, options, logRun, onStreamEvent, signal, summary }) {
  const { musicSearchMode } = validateRuntimeOptions(options)
  // Tool 定型：默认 flat（play_music 统一入口）；compact/legacy 仅供评估对照。
  const musicToolSchemaMode = ['compact','legacy'].includes(options.musicToolSchemaMode) ? options.musicToolSchemaMode : 'flat'
  let safeTools = {}
  // Trace is returned for programmatic diagnosis. Capability logs already have explicit,
  // summarized stages for these nodes; mirroring every Trace step produced duplicate empty-looking
  // lines such as context_ready/context and model_response/agent_response.
  const traceStep = (state, type, data) => agentStep(state.runId, type, data)

  function logInput(agentState) {
    capabilityStage(logRun, 'agent_flow_input', {
      userMessage: agentState.userMessage,
      playbackState: agentState.playbackState,
      currentTrack: agentState.currentTrack,
      historyCount: agentState.conversationHistory.length,
      hasPendingProposal: Boolean(agentState.conversationState.pendingProposal),
    })
  }

  // M1：约束在请求轮更新（不等待播放确认，失败不回滚意图）；每轮只应用一次，
  // router 直达与 context 两条路径互斥。关开关恢复原链路（不改状态不打日志）。
  function applySessionScope(agentState) {
    if (!sessionConstraintsEnabled()) return agentState
    const constraintsBefore = normalizeSessionConstraints(agentState.conversationState.sessionConstraints)
    const signal = detectSessionScopeSignal(agentState.userMessage)
    const constraintsAfter = constraintReducer(constraintsBefore, signal)
    capabilityStage(logRun, 'agent_session_constraints', {
      constraintsBefore, constraintsAfter,
      constraintSource: signal?.source ?? 'none',
      lastMusicRequest: agentState.conversationState.activeMusicRequest ?? null,
    })
    return { ...agentState, conversationState: { ...agentState.conversationState, sessionConstraints: constraintsAfter } }
  }

  function logDecision(response, agentState, source) {
    const view = describeUnifiedDecision(response, agentState)
    capabilityStage(logRun, 'agent_flow_intent', view.intent)
    capabilityStage(logRun, 'agent_flow_analysis', { ...view.analysis, decisionSource: source,
      modelReturnedText: source === 'MODEL' && Boolean(response.content.trim()) })
    capabilityStage(logRun, 'agent_flow_decision', { ...view.decision, decisionSource: source })
  }

  function availableTools(agentState, context) {
    const tools = createRuntimeTools(agentState, { ...options, trackInsightMode: 'evidence' }, musicSearchMode, context)
    if (agentState.playbackState.status === 'none' || !agentState.currentTrack) delete tools.playback_control
    return tools
  }

  return {
    async router(state) {
      const routed = routeByRules(state.input)
      // Mock 搜索生成的是候选数据，需要正常的上下文和收尾模型，不能下发播放计划。
      if (!routed || (routed.kind === 'explicit_search' && musicSearchMode === 'mock')) {
        // Phase 0（M0）只观测：每轮不是 direct 就是 miss，日志才能算出规则覆盖率。
        capabilityStage(logRun, 'agent_router_miss', {
          matchedRule: routed?.matchedRule ?? null,
          reason: routed ? 'explicit_search_mock_fallback' : 'no_rule_matched',
          hasPendingProposal: Boolean(state.input?.conversationState?.pendingProposal),
          hasCurrentTrack: Boolean(state.input?.currentTrack ?? state.input?.playbackState?.currentTrack),
          messageLength: String(state.input?.userMessage ?? '').trim().length,
        })
        return { routerDone: false }
      }
      const agentState = applySessionScope(createAgentState(state.input))
      const { action, kind } = routed
      logRun.model = 'router-rules'
      logRun.modelCalls = 0
      logInput(agentState)
      // Phase 4 Context Requirement：直达路径同样定任务子集——播放
      // 控制/拒绝提议不检索长期记忆，接受提议按推荐子集取记忆供
      // recommend 工具消费；指定歌曲直达无 LLM Context 消费者，
      // 只靠 Session 约束与当前指令（当前指令优先），不白查 DB。
      const requirement = deriveContextRequirement({
        matchedRule: routed.matchedRule ?? null, kind,
        userMessage: agentState.userMessage,
        sessionConstraints: agentState.conversationState.sessionConstraints,
        hasCurrentTrack: Boolean(agentState.currentTrack),
        hasPendingProposal: Boolean(agentState.conversationState.pendingProposal),
        hasActiveMusicRequest: Boolean(agentState.conversationState.activeMusicRequest),
      })
      capabilityStage(logRun, 'agent_router_direct', { kind, matchedRule: routed.matchedRule ?? null, actionType: action?.type ?? 'direct_response', contextRequirement: { task: requirement.task, reason: requirement.reason, sources: requirement.sources } })
      const targetTrack = agentState.conversationFocus ?? agentState.currentTrack
      const context = {
        targetTrack,
        trackResolution: { source: 'ROUTER', confidence: targetTrack ? 1 : 0, resolved: Boolean(targetTrack), referenceType: null },
        playbackState: agentState.playbackState,
        conversationState: { ...agentState.conversationState, pendingProposal: null },
        relevantMemory: kind === 'proposal_accept' ? await prepareRelevantMemory(agentState, { ...options, requirement })
          : { query: '', matches: [], source: 'ROUTER', requirement: { task: requirement.task, reason: requirement.reason, matchedRule: requirement.matchedRule, sources: requirement.sources, limits: requirement.limits }, skippedSources: Object.entries(requirement.sources).filter(([, on]) => !on).map(([name]) => name) },
      }
      // 保留输入中的提议供 Policy 校验。输出立即消费这次确认机会，后续回合不可重放。
      // 快捷路径仅跳过模型，和正常决策共用 tool 节点、Action ID、拒绝处理及结果日志。
      const toolCalls = []
      if (action) {
        safeTools = availableTools(agentState, context)
        const call = kind === 'playback_control'
          ? { name: 'playback_control', arguments: { command: action.command } }
          : kind === 'proposal_accept'
            ? { name: 'recommend_music', arguments: { query: agentState.conversationState.pendingProposal?.query ?? '', excludeCurrentTrack: false, authorizationSource: 'ACCEPTED_PROPOSAL' } }
            : { name: 'search_music', arguments: { query: action.query, target: action.target, excludeCurrentTrack: false } }
        toolCalls.push({ id: randomUUID(), ...call })
      } else {
        onStreamEvent?.({ type: 'delta', text: routed.finalResponse })
      }
      const firstResponse = decisionResponse({ content: routed.finalResponse ?? '', toolCalls })
      logDecision(firstResponse, agentState, 'ROUTER')
      if (!action) capabilityStage(logRun, 'agent_flow_result', { status: 'DIRECT_RESPONSE', response: routed.finalResponse })
      return {
        routerDone: true, agentState, firstResponse, context, messages: [],
        finalResponse: routed.finalResponse ?? null, model: logRun.model, tokenUsage: null,
        trace: [traceStep(state, 'ROUTER_DIRECT', { kind, matchedRule: routed.matchedRule ?? null })],
      }
    },

    async context(state) {
      const contextStartedAt = Date.now()
      const agentState = applySessionScope(createAgentState(state.input))
      // Phase 4：Requirement 由 router matchedRule（mock 显式搜索
      // 回落时仍有规则命中）+ Session State 确定性决定检索子集。
      const routed = routeByRules(state.input)
      const requirement = deriveContextRequirement({
        matchedRule: routed?.matchedRule ?? null, kind: routed?.kind ?? null,
        userMessage: agentState.userMessage,
        sessionConstraints: agentState.conversationState.sessionConstraints,
        hasCurrentTrack: Boolean(agentState.currentTrack),
        hasPendingProposal: Boolean(agentState.conversationState.pendingProposal),
        hasActiveMusicRequest: Boolean(agentState.conversationState.activeMusicRequest),
        hasLastSelection: Boolean(agentState.conversationState.lastMusicSelection),
      })
      const sourceTimings = {}
      const [relevantMemory, persona] = await Promise.all([
        timedSource(() => prepareRelevantMemory(agentState, { ...options, requirement }), (duration) => { sourceTimings.memoryMs = duration }),
        timedSource(() => options.persona ? Promise.resolve(options.persona) : loadMoriPersona(), (duration) => { sourceTimings.personaMs = duration }),
      ])
      const targetTrack = agentState.conversationFocus ?? agentState.currentTrack
      const trackResolution = agentState.conversationFocus
        ? { source: 'CONVERSATION_FOCUS', confidence: 0.9, resolved: true, referenceType: 'CONVERSATION_TRACK' }
        : agentState.currentTrack
          ? { source: 'PLAYBACK_STATE', confidence: 0.8, resolved: true, referenceType: 'CURRENT_TRACK' }
          : { source: 'NO_TRACK_CONTEXT', confidence: 0, resolved: false, referenceType: null }
      const context = {
        targetTrack,
        trackResolution,
        playbackState: agentState.playbackState,
        conversationState: agentState.conversationState,
        relevantMemory,
      }
      logInput(agentState)
      // 正式主链只消费已经取得的歌曲 Evidence；不能在 Context 阶段隐式触发
      // 额外 Song Understanding LLM。legacy 模式只留给隔离测试/显式调用。
      safeTools = availableTools(agentState, context)
      const tools = Object.values(safeTools)
      const toolDefinitions = tools.filter(tool => musicToolSchemaMode !== 'flat' || !['search_music','recommend_music'].includes(tool.name)).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: COMPACT_MUSIC_TOOL_PARAMETERS[tool.name] && musicToolSchemaMode === 'compact'
          ? COMPACT_MUSIC_TOOL_PARAMETERS[tool.name]
          : tool.parameters ?? TOOL_PARAMETERS[tool.name],
      }))
      if (musicToolSchemaMode === 'flat' && safeTools.search_music && safeTools.recommend_music) toolDefinitions.push({name:'play_music', description:'播放用户指定的歌曲或按用户要求选歌。只填写明确条件；日期用 YYYY-MM-DD。', parameters: PLAY_PARAMETERS, strict: false})
      toolDefinitions.push({ name: 'propose_music', description: '提出一个尚未执行的音乐建议，保存为待确认状态；不搜索、不播放', parameters: musicToolSchemaMode === 'flat'
        ? { type: 'object', properties: { query: { type: 'string' }, response: { type: 'string' }, artist: { type: 'string' }, title: { type: 'string' } }, required: ['query', 'response'], additionalProperties: false }
        : TOOL_PARAMETERS.propose_music })
      toolDefinitions.push({ name: 'record_music_feedback', description: '记录用户明确表达的歌曲偏好，不执行播放。response 是自然交流文案，不宣称偏好已持久化。', parameters: TOOL_PARAMETERS.record_music_feedback })
      // Context 只读已核实的缓存。预取尚未完成时不等待网络，也不把搜索摘要当成作品事实。
      const material = knowledgeContextRecords(options.musicKnowledgeLookup?.cachedBackground?.(agentState.currentTrack))
      const contextState = material.length ? {
        ...agentState,
        conversationState: { ...agentState.conversationState,
          musicKnowledge: mergeKnowledgeContext(agentState.conversationState.musicKnowledge, material) },
      } : agentState
      const built = buildMoriContext({ persona, state: contextState, relevantMemory, summary, knowledgeAvailability: options.musicKnowledgeLookup?.availability, timePlacement: options.timePlacement, requirement })
      const effectiveToolPrompt = musicToolSchemaMode === 'flat' ? UNIFIED_TOOL_PROMPT.replace(/- 指定唯一歌曲[^\n]*\n- 用户委托 Mori 选歌[^\n]*/u, '- 用户要求播放指定歌曲或委托选歌：play_music。').replace(/【音乐操作参数】[\s\S]*?(?=【信息与证据】)/u, '【音乐操作参数】\nplay_music 只填写用户明确指定的条件；接受待确认提议用 acceptProposal，延续范围用 continueSelection，换歌用 excludeCurrentTrack。用户分享消息（如“某歌手出新歌了”）不是播放授权，先自然承接或提议，不要直接播放。title 只能填用户或 Context 中出现过的歌名，绝不凭印象编造；用户说新歌/最新但没给歌名时用 artist + latest，不填 title。否定和不爱听是反馈，先承接并询问方向，不要立刻随机放一首具体的歌。\n\n') : musicToolSchemaMode === 'compact'
        ? UNIFIED_TOOL_PROMPT.replace(/【音乐操作参数】[\s\S]*?(?=【信息与证据】)/u, `【音乐操作参数】
search_music 只提交 musicQuery；recommend_music 另提交 continueSelection、authorizationSource。entity 填用户指定的歌手、歌曲、专辑或版本；scope 填目录范围；filters 填硬条件；preferences 填软偏好；sort 填排序；exclusions 填明确排除的 URI；limit 通常为 1。未指定的条件使用空值或空数组，不猜测。换歌时排除当前歌曲 URI（${agentState.playbackState.currentTrack?.uri ?? agentState.currentTrack?.uri ?? '无'}）。接受有效提议使用 ACCEPTED_PROPOSAL，否则 CURRENT_TURN。延续上次范围才使用 continueSelection=true。\n\n`)
        : UNIFIED_TOOL_PROMPT
      const timeSuffix = options.timePlacement === 'tail' ? `\n\n当前时间：${new Date().toISOString()}` : ''
      const messages = [
        { role: 'system', content: `${effectiveToolPrompt}\n\n${built.system}${timeSuffix}` },
        ...built.messages.slice(1),
      ]
      const contextPreparationMs = Date.now() - contextStartedAt
      logRun.timings.contextPreparationMs = contextPreparationMs
      const traceEnabled = logRun.observabilityMode === 'TRACE'
      capabilityObservation(logRun, 'DEBUG', 'agent_context_sources_collected', {
        sources: {
          persona: { status: persona ? 'COLLECTED' : 'EMPTY', source: options.persona ? 'runtime_option' : 'persona/mori-persona.md', chars: persona.length, durationMs: sourceTimings.personaMs, ...(traceEnabled ? { rawContent: persona } : {}) },
          conversationHistory: { status: agentState.conversationHistory.length ? 'COLLECTED' : 'NO_RESULT', count: agentState.conversationHistory.length, durationMs: 0, ...(traceEnabled ? { rawContent: agentState.conversationHistory } : {}) },
          playback: { status: 'COLLECTED', durationMs: 0, value: agentState.playbackState },
          conversationState: { status: 'COLLECTED', durationMs: 0, ...(traceEnabled ? { rawContent: agentState.conversationState } : {}) },
          memory: { status: relevantMemory.source.endsWith('_UNAVAILABLE') ? 'PROVIDER_UNAVAILABLE'
            : relevantMemory.matches.length || relevantMemory.tasteProfile?.length || relevantMemory.associations?.length ? 'COLLECTED' : 'NO_RESULT',
            source: relevantMemory.source, durationMs: sourceTimings.memoryMs, matchCount: relevantMemory.matches.length, recallDecisions: relevantMemory.recallDecisions ?? [],
            tasteProfileCount: relevantMemory.tasteProfile?.length ?? 0, associationCount: relevantMemory.associations?.length ?? 0, latestRecommendationId: relevantMemory.latestRecommendation?.recommendationId ?? null, conversationCount: relevantMemory.conversations?.length ?? 0, conversationDecisions: relevantMemory.conversationDecisions ?? [],
            contextRequirement: relevantMemory.requirement ?? null, skippedSources: relevantMemory.skippedSources ?? [], sceneSignal: relevantMemory.sceneSignal ?? null, summaryId: relevantMemory.summary?.id ?? null,
            ...(traceEnabled ? { rawContent: relevantMemory } : {}) },
          musicKnowledge: { status: options.musicKnowledgeLookup?.availability?.available === false ? 'PROVIDER_UNAVAILABLE' : (agentState.conversationState.musicKnowledge?.length ?? 0) ? 'CACHED_CONTEXT_COLLECTED' : 'NOT_RETRIEVED', durationMs: 0, cachedCount: agentState.conversationState.musicKnowledge?.length ?? 0, providerAvailability: options.musicKnowledgeLookup?.availability ?? null },
        },
        collectionMs: contextPreparationMs,
      })
      capabilityObservation(logRun, 'DEBUG', 'agent_context_selection_completed', {
        contextRequirement: built.observability.requirement, trimLog: built.observability.trimLog, summary: built.observability.summary,
        history: built.observability.history, latestMessage: built.observability.latestMessage,
        operations: { summarized: false, deduplicated: false, retractedAssistantFactsFiltered: agentState.conversationState.retractedFacts?.length > 0, budgetClippingApplied: built.observability.promptModules.some((module) => module.truncated) },
        ...(traceEnabled ? { selectedMessages: built.messages.slice(1) } : {}),
      })
      const assembledModules = [{ name: 'tool_instructions', source: 'expression/prompts.mjs#UNIFIED_TOOL_PROMPT', rawChars: effectiveToolPrompt.length, injectedChars: effectiveToolPrompt.length, truncated: false, content: effectiveToolPrompt }, ...built.observability.promptModules]
      capabilityObservation(logRun, 'DEBUG', 'agent_prompt_assembled', {
        promptVersion: MORI_AGENT_PROMPT_VERSION, order: assembledModules.map((module) => module.name),
        modules: assembledModules.map((module) => ({ name: module.name, source: module.source, rawChars: module.rawChars, injectedChars: module.injectedChars, truncated: module.truncated, ...(traceEnabled ? { content: module.content } : {}) })),
        messageRoles: messages.map((message) => message.role), messageCount: messages.length,
        ...(traceEnabled ? { completeMessages: messages } : {}),
      })
      capabilityObservation(logRun, 'DEBUG', 'agent_context_budget_summary', {
        contextRequirement: built.observability.requirement, sections: built.observability.sections, trimLog: built.observability.trimLog,
        modules: assembledModules.map((module) => ({ name: module.name, chars: module.injectedChars, estimatedTokens: estimateTokens(module.injectedChars), injected: module.injectedChars > 0, truncated: module.truncated })),
        history: built.observability.history, actual: built.budget,
        totalPromptChars: promptChars(messages), toolSchemaChars: JSON.stringify(toolDefinitions).length,
        estimatedTokens: estimateTokens(promptChars(messages) + JSON.stringify(toolDefinitions).length),
      })
      capabilityStage(logRun, 'agent_unified_context_ready', {
        messageCount: messages.length, activeTopic: agentState.conversationState.activeTopic,
        currentTrack: agentState.currentTrack, previousTrack: agentState.playbackState.previousTrack,
        relevantMemoryCount: relevantMemory.matches.length, recallDecisions: relevantMemory.recallDecisions ?? [], conversationCount: relevantMemory.conversations?.length ?? 0, conversationDecisions: relevantMemory.conversationDecisions ?? [], contextRequirement: built.observability.requirement, skippedSources: relevantMemory.skippedSources ?? [], sceneSignal: relevantMemory.sceneSignal ?? null, trimLog: built.observability.trimLog, summary: built.observability.summary, tools: toolDefinitions.map((tool) => tool.name),
        contextBudget: built.budget,
        contextPreparationMs,
      })
      return {
        // Prompt messages 和预算是本次模型调用资料，不是产品 Conversation Context。
        // 分开保存可避免动作回写和客户端状态携带一份重复 Prompt。
        agentState, context, messages, toolDefinitions,
        trace: [traceStep(state, 'UNIFIED_CONTEXT', {
          messageRoles: messages.map(({ role }) => role), topic: agentState.conversationState.activeTopic,
          currentTrack: agentState.currentTrack, toolNames: toolDefinitions.map((tool) => tool.name),
        })],
      }
    },

    async agent(state) {
      const initialRequest = { messages: state.messages, tools: state.toolDefinitions, toolChoice: 'auto', maxTokens: 500, signal }
      const attemptDecision = async (request, phase) => {
        // 原生 tool calling：模型直接回复或发 Tool Call，不再有结构化决策 JSON。
        return runUnifiedModelAttempt({ agentLlm, request, onStreamEvent, logRun, phase,
          validateText: (text) => containsProtocolOutput(text) || playbackFactIssue(text, state.agentState) || musicFactIssue(text, state.agentState) })
      }
      const initialAttempt = await attemptDecision(initialRequest, 'initial')

      let selectedAttempt = initialAttempt
      let firstResponse = initialAttempt.transportError ? null : decisionResponse(initialAttempt.response)
      let contract = initialAttempt.transportError
        ? { valid: false, reason: initialAttempt.transportError }
        : validateDecisionContract(firstResponse, initialAttempt.response.completion, state.toolDefinitions, musicToolSchemaMode)
      const attempts = [attemptLogData(initialAttempt, contract)]

      // 只有完全没有 Action 候选时才允许重试。Schema 非法的 Tool Call 虽未执行，
      // 但已经是一个动作候选；再次让模型决策可能产生第二个副作用意图，必须失败关闭。
      if (!contract.valid && !firstResponse?.toolCalls.length) {
        const protocolFailure = contract.reason === 'PUBLIC_PROTOCOL_OUTPUT'
        // 上游传输失败时原样重发，保留用户偏好与紧邻的提议，避免短答失去指代。
        const retryMessages = initialAttempt.transportError ? state.messages : protocolFailure
          ? [{ ...state.messages[0], content: `${state.messages[0].content}\n\n上次输出协议无效。需要操作时只通过原生 Tool Call 提交参数，不在正文写 JSON。` }, ...state.messages.slice(1)]
          : compactRetryMessages(state.messages)
        capabilityStage(logRun, 'agent_decision_retry_started', {
          reason: contract.reason, noActionCreated: true,
          initialCompletion: initialAttempt.response?.completion ?? null,
          initialMessageCount: state.messages.length,
          retryMessageCount: retryMessages.length,
          initialPromptChars: promptChars(state.messages), retryPromptChars: promptChars(retryMessages),
        })
        const retryRequest = { ...initialRequest, messages: retryMessages }
        // 重试会生成一份独立回复，先撤回前一次已转发的片段，避免两份回答拼接。
        if (initialAttempt.forwardedChunks?.length) onStreamEvent?.({ type: 'reset' })
        const retryAttempt = await attemptDecision(retryRequest, 'decision_retry')
        const retryResponse = decisionResponse(retryAttempt.response)
        const retryContract = validateDecisionContract(retryResponse, retryAttempt.response.completion, state.toolDefinitions, musicToolSchemaMode)
        attempts.push(attemptLogData(retryAttempt, retryContract))
        capabilityStage(logRun, 'agent_decision_retry_completed', {
          valid: retryContract.valid, decisionType: retryResponse.decisionType,
          completion: retryAttempt.response.completion ?? null,
          contentLength: retryResponse.content.length, toolCallCount: retryResponse.toolCalls.length,
        })
        selectedAttempt = retryAttempt
        firstResponse = retryResponse
        contract = retryContract
      }

      // 仅复核上一轮未落实的明确点播。不能把知识缺失或模型自拟的歌名当作授权。
      const playTool = state.toolDefinitions.find(tool => tool.name === 'play_music')
      const { conversationHistory, playbackState, userMessage } = state.agentState
      const previousUser = conversationHistory.at(-2)
      const lastReply = conversationHistory.at(-1)
      if (playTool && contract.valid && attempts.length === 1 && !firstResponse.toolCalls.length
        && process.env.MORI_ACTION_REPAIR !== 'off' && playbackState.status === 'none' && playbackState.availability === 'ready'
        && previousUser?.role === 'user' && lastReply?.role === 'assistant' && !lastReply.musicAction
        && claimsPlaybackStarted(firstResponse.content) && !isMusicFactCorrection(userMessage)
        && !explicitlyForbidsMusicAction(userMessage, 'search_music')) {
        const [target, other] = musicTitleEvidence(firstResponse.content, state.agentState)
        if (target && !other && explicitSearchQuery(previousUser.content, target.title) === target.title) {
          // 使用原始用户消息重新决策，允许直接回答。只有同一首歌能进入下游通用授权流程。
          const retry = await attemptDecision({
            ...initialRequest, tools: [playTool],
            messages: [{ ...state.messages[0], content: state.messages[0].content + '\n上一轮点播没有播放确认。根据最新用户消息决定是否仍需点播，意图不明时只回复。' }, ...state.messages.slice(1)],
          }, 'action_repair')
          const response = decisionResponse(retry.response)
          const checked = validateDecisionContract(response, retry.response.completion, [playTool], musicToolSchemaMode)
          attempts.push(attemptLogData(retry, checked))
          const call = response.toolCalls[0]
          if (checked.valid && (!call || (call.name === 'play_music' && call.arguments?.title === target.title))) {
            if (initialAttempt.forwardedChunks.length) onStreamEvent?.({ type: 'reset' })
            selectedAttempt = retry
            firstResponse = response
          }
        }
      }
      logRun.model = selectedAttempt.response.model
      if (!contract.valid) {
        capabilityStage(logRun, 'agent_unified_model_invalid', {
          reason: contract.reason, attempts,
          actionCandidateCreated: firstResponse.toolCalls.length > 0,
          fallback: 'DIRECT_RESPONSE_NO_ACTION', modelCalls: logRun.modelCalls,
        })
        firstResponse = {
          content: contract.reason === 'PUBLIC_PROTOCOL_OUTPUT' || attempts[0].reason === 'PUBLIC_PROTOCOL_OUTPUT' ? '刚才没能完成你的请求。' : '我这次没有整理好怎么回应。你可以再说一次吗？',
          toolCalls: [], decisionType: 'SAFE_FALLBACK',
        }
      }
      if (firstResponse.toolCalls[0]?.name === 'play_music') {
        const original = firstResponse.toolCalls[0]
        const adapted = adaptPlayMusic(original.arguments, state.agentState)
        capabilityObservation(logRun, 'DEBUG', 'agent_tool_arguments_adapted', { original, adapted })
        firstResponse = { ...firstResponse, toolCalls: [{ ...original, ...adapted }] }
      }
      logDecision(firstResponse, state.agentState, 'MODEL')
      const previousAssistant = state.agentState.conversationHistory.findLast((message) => message.role === 'assistant')?.content ?? null
      const postprocessingStartedAt = Date.now()
      const correction = Boolean(previousAssistant && isMusicFactCorrection(state.agentState.userMessage))
      const playbackIssue = firstResponse.toolCalls.length ? null : playbackFactIssue(firstResponse.content, state.agentState)
      const knowledgeIssue = firstResponse.toolCalls.length ? null : musicFactIssue(firstResponse.content, state.agentState)
      if (!firstResponse.toolCalls.length) capabilityObservation(logRun, 'DEBUG', 'agent_music_fact_validation', { phase: 'direct_response', evidence: musicTitleEvidence(firstResponse.content, state.agentState), issue: knowledgeIssue, checkedFallback: firstResponse.decisionType === 'SAFE_FALLBACK' })
      // 事实检查只能修正文案。模型提到歌名或错误声称已播放，都不能代替用户授权。
      const recovered = !playbackIssue && !correction && knowledgeIssue ? await recoverMusicGrounding({ issue: knowledgeIssue, state: state.agentState, lookup: options.musicKnowledgeLookup, onLookup: () => { logRun.musicKnowledgeLookupCount += 1 } }) : null
      if (recovered) capabilityStage(logRun, 'agent_music_grounding_recovered', { response: recovered })
      // 重写可能无法交付可用文本，保留同一份确定性结果作为最终兜底。
      const factFallback = !playbackIssue && knowledgeIssue && !recovered
        ? safeMusicFactResponse(firstResponse.content, knowledgeIssue, state.agentState)
        : null
      // 事实修复环节：事实门触发且知识恢复失败时，给模型一次重写机会。
      // 只在最差情况付延迟；重写仍不干净则落回分级兜底。MORI_FACT_REPAIR=off 关闭。
      let repaired = null
      if (!playbackIssue && !correction && knowledgeIssue && !recovered && process.env.MORI_FACT_REPAIR !== 'off') {
        const salvageIsFallback = factFallback.startsWith('这首我还没确认') || factFallback.startsWith('这个消息我还不清楚') || factFallback.startsWith('这首歌我还不太确定')
        if (salvageIsFallback) {
          capabilityStage(logRun, 'agent_fact_repair_started', { issue: knowledgeIssue.type })
          const repairAttempt = await attemptDecision({
            messages: [...state.messages,
              { role: 'assistant', content: firstResponse.content },
              { role: 'user', content: '你刚才的回复提到了未经核实的音乐信息。请重写：保留原本的情绪承接和对话意图，不提任何具体歌名、歌手作品或发行信息，不道歉，不解释。只输出重写后的回复。' }],
            tools: [], toolChoice: 'none', maxTokens: 300, signal,
          }, 'fact_repair')
          const candidate = repairAttempt.response.content?.trim()
          if (candidate && !repairAttempt.response.toolCalls?.length
            && !musicFactIssue(candidate, state.agentState) && !playbackFactIssue(candidate, state.agentState)
            && !containsProtocolOutput(candidate)) repaired = candidate
          capabilityStage(logRun, 'agent_fact_repair_completed', { repaired: Boolean(repaired) })
        }
      }
      const groundedDirectResponse = playbackIssue ? safePlaybackFallback(playbackIssue)
        : knowledgeIssue ? (recovered ?? repaired ?? factFallback)
          : correction && !firstResponse.content.trim() ? safeMusicCorrectionResponse()
            : firstResponse.content
      const directResponse = safePublicReply(groundedDirectResponse)
      const postprocessingMs = Date.now() - postprocessingStartedAt
      logRun.timings.responsePostprocessingMs = (logRun.timings.responsePostprocessingMs ?? 0) + postprocessingMs
      capabilityObservation(logRun, 'DEBUG', 'agent_response_postprocessing', {
        phase: 'direct_response', changed: directResponse !== firstResponse.content,
        processors: [
          { name: 'playbackFactIssue', triggered: Boolean(playbackIssue), reason: playbackIssue ?? null },
          { name: 'musicFactIssue', triggered: Boolean(knowledgeIssue), reason: knowledgeIssue ?? null },
          { name: 'musicCorrectionFallback', triggered: Boolean(correction && !firstResponse.content.trim()), reason: correction && !firstResponse.content.trim() ? 'EMPTY_CORRECTION_RESPONSE' : null },
          { name: 'safePublicReply', triggered: directResponse !== groundedDirectResponse, reason: directResponse !== groundedDirectResponse ? 'PUBLIC_TEXT_SANITIZATION' : null },
        ],
        durationMs: postprocessingMs,
        ...(logRun.observabilityMode === 'TRACE' ? { before: firstResponse.content, after: directResponse } : { beforeChars: firstResponse.content.length, afterChars: directResponse.length }),
      })
      const directRetraction = correction ? {
        statement: previousAssistant, reason: 'user_correction', lookupId: `correction_${randomUUID()}`, retractedAt: new Date().toISOString(),
      } : null
      if (directRetraction) capabilityStage(logRun, 'agent_music_fact_retracted', directRetraction)
      if (knowledgeIssue) capabilityStage(logRun, 'agent_music_grounding_failed', {
        issue: knowledgeIssue, lookupInvoked: logRun.musicKnowledgeLookupCount > 0,
        lookupCount: logRun.musicKnowledgeLookupCount,
        providerAvailability: options.musicKnowledgeLookup?.availability ?? null,
      })
      if (!firstResponse.toolCalls.length) emitVerifiedText(onStreamEvent, selectedAttempt.forwardedChunks ?? [], directResponse)
      if (!firstResponse.toolCalls.length) capabilityStage(logRun, 'agent_flow_result', {
        status: firstResponse.decisionType === 'SAFE_FALLBACK' ? 'SAFE_FALLBACK' : 'DIRECT_RESPONSE', response: directResponse,
      })
      capabilityStage(logRun, 'agent_unified_model_response', {
        runtimeStatus: 'SUCCESS',
        decisionType: firstResponse.decisionType,
        selectedTool: firstResponse.toolCalls[0]?.name ?? null,
        actionStatus: firstResponse.toolCalls.length ? 'DECIDED' : 'NOT_REQUESTED',
        userTaskStatus: !contract.valid || playbackIssue ? 'FAILED' : firstResponse.toolCalls.length ? 'PENDING' : 'NOT_APPLICABLE',
        knowledgeProviderAvailable: options.musicKnowledgeLookup?.availability?.available ?? null,
        fallbackApplied: firstResponse.decisionType === 'SAFE_FALLBACK' || Boolean(correction || playbackIssue || knowledgeIssue),
        contentLength: firstResponse.content.length,
        toolCallCount: firstResponse.toolCalls.length,
        playbackFactIssue: playbackIssue, musicFactIssue: knowledgeIssue,
        completion: selectedAttempt.response.completion ?? null,
        tokenUsage: decisionTokenUsage(attempts), modelCalls: logRun.modelCalls,
        tokenAccounting: tokenAccounting(attempts),
        musicKnowledgeLookupInvoked: logRun.musicKnowledgeLookupCount > 0,
        musicKnowledgeLookupCount: logRun.musicKnowledgeLookupCount,
        modelLatencyMs: attempts.reduce((total, attempt) => total + attempt.modelLatencyMs, 0),
        ttftMs: selectedAttempt.ttftMs,
        streamed: selectedAttempt.streaming,
        userVisibleStreamedChars: selectedAttempt.userVisibleStreamedChars,
        streamHeld: selectedAttempt.streamHeld,
        streamHoldReason: selectedAttempt.streamHoldReason,
      })
      return {
        firstResponse, model: selectedAttempt.response.model, tokenUsage: decisionTokenUsage(attempts),
        finalResponse: firstResponse.toolCalls.length ? null : directResponse,
        messages: [...state.messages, assistantMessage(firstResponse)],
        // pendingProposal 只对紧邻的下一条用户回复有效。如果该轮直接回答而没有
        // 接受提议或创建新提议，必须消耗并清除旧提议，避免后续“嗯/好”误触发。
        context: directRetraction
          ? { ...state.context, conversationState: {
              ...state.context.conversationState, pendingProposal: null,
              retractedFacts: [...(state.context.conversationState.retractedFacts ?? []), directRetraction].slice(-8),
            } }
          : firstResponse.toolCalls.length || !state.context.conversationState.pendingProposal
            ? state.context
            : { ...state.context, conversationState: { ...state.context.conversationState, pendingProposal: null } },
        trace: [traceStep(state, 'UNIFIED_AGENT_RESPONSE', { content: firstResponse.content, toolCalls: firstResponse.toolCalls })],
      }
    },

    async tool(state) {
      const toolStartedAt = Date.now()
      const calls = state.firstResponse.toolCalls
      onStreamEvent?.({ type: 'tool_start', name: calls[0]?.name ?? 'tool' })
      const observations = []
      let action = null
      let proposal = null
      let proposalReply = null
      let actionRejection = null
      let musicFeedback = null
      let feedbackResponse = null
      let evidenceScopedResponse = false
      let activeMusicRequest = null
      let retractedFact = null
      const previousAssistant = state.agentState.conversationHistory.findLast((message) => message.role === 'assistant')?.content ?? null
      const correction = Boolean(previousAssistant && isMusicFactCorrection(state.agentState.userMessage))
      if (correction) retractedFact = {
        statement: previousAssistant, reason: 'user_correction', lookupId: `correction_${randomUUID()}`, retractedAt: new Date().toISOString(),
      }
      for (const call of calls) {
        const actionCandidateId = isMusicSideEffectTool(call.name) ? randomUUID() : null
        let authorizedActionId = null
        capabilityStage(logRun, 'agent_flow_tool_call', {
          tool: call.name, actionId: actionCandidateId, arguments: call.arguments,
        })
        const tool = safeTools[call.name]
        let args = expandExperimentalMusicArguments(call.name, call.arguments, state.agentState, musicToolSchemaMode)
        let validationError = isMusicSideEffectTool(call.name) ? null : validateToolArguments(call.name, args, tool)
        let observation
        // 音乐事实纠错只撤回旧 Claim，不拥有阻断本轮合法动作的权限。用户可以在指出
        // 错误的同时要求换歌或暂停；动作仍由原有 Action Policy 独立校验。
        if (call.name === 'record_music_feedback') {
          const result = validationError ? { ok: false, status: 'REJECTED', errorCode: 'INVALID_ARGUMENTS' } : recordFeedback(args, state.agentState, logRun.exchangeId)
          musicFeedback = result.ok ? result.records : null
          observation = { ok: result.ok, status: result.status, errorCode: result.errorCode ?? null, result: result.ok ? { status: result.status, feedback: result.feedback } : null }
          // The response is authored by the same semantic decision, not by storage.
          const candidate = typeof args?.response === 'string' ? args.response.trim() : ''
          const issue = candidate && playbackFactIssue(candidate, state.agentState)
          feedbackResponse = !validationError && candidate && !issue ? candidate : null
          logRun.feedbackOutcome = result.ok ? 'PREPARED' : result.errorCode
          capabilityStage(logRun, 'agent_feedback_prepared', { status: result.status, errorCode: result.errorCode ?? null, scope: result.feedback?.scope ?? null, trackUri: result.feedback?.track.uri ?? null })
        }
        else if (call.name === 'propose_music') {
          const query = validationError ? '' : args.query.trim()
          const response = validationError ? '' : args.response.trim()
          const responseIssue = validationError ? null : playbackFactIssue(response, state.agentState)
          const proposalFactIssue = validationError ? null : musicFactIssue(response, state.agentState)
          if (validationError) observation = { ok: false, error: validationError }
          else if (!proposalFactIssue && !/[?？]/u.test(response)) observation = { ok: false, error: 'propose_music.response 必须是等待用户确认的问句' }
          else if (safePublicReply(response) !== response) observation = { ok: false, error: '建议回复含内部上下文标记' }
          else if (responseIssue) observation = { ok: false, error: `propose_music.response 不能声称未执行的播放事实：${responseIssue}` }
          else {
            const conditions = normalizeConditions(args.conditions ?? ((args.artist || args.title) ? { target: { title: args.title ?? null, artist: args.artist ?? null, album: null, version: null }, features: null } : null))
            proposal = { type: 'RECOMMEND', query, status: 'AWAITING_CONFIRMATION', ...(conditions ? { conditions } : {}) }
            // 提案条件是业务决策，response 只是表达。未经验证的作品名只替换文案，
            // 不能取消一个结构合法、没有副作用的提案。
            proposalReply = proposalFactIssue ? safeProposalConfirmation(proposal, state.agentState.userMessage) : response
            if (proposalFactIssue) capabilityStage(logRun, 'agent_music_grounding_failed', {
              issue: proposalFactIssue, path: 'proposal', fallbackApplied: true,
              providerAvailability: options.musicKnowledgeLookup?.availability ?? null,
            })
            observation = { ok: true, result: { status: 'PROPOSED', proposal, responseAdjusted: Boolean(proposalFactIssue) } }
          }
        }
        else if (!tool && isMusicSideEffectTool(call.name)) {
          const policy = call.name === 'playback_control'
            ? validateMusicActionPolicy(call, state.agentState, { musicSearchMode, enabled: true })
            : validateMusicActionPolicy(call, state.agentState, { musicSearchMode, enabled: false })
          validationError = policy.reason
          actionRejection = { ...policy, actionId: actionCandidateId }
          observation = { ok: false, error: policy.reason, policyStatus: policy.status, errorCode: policy.code }
        }
        else if (!tool) observation = { ok: false, error: '该 Tool 未在 Unified Runtime 中开放' }
        else {
          if (isMusicSideEffectTool(call.name)) {
            const policy = validateMusicActionPolicy({ ...call, arguments: args }, state.agentState, { musicSearchMode })
            if (policy.status === 'AUTHORIZED') {
              authorizedActionId = actionCandidateId
              args = policy.parameters
              // Evidence only proves that the action is grounded in an allowed source. Keep it
              // separate from policy authorization so logs never imply a second semantic vote.
              capabilityStage(logRun, 'agent_action_evidence_validated', {
                tool: call.name, source: policy.source, authorizationQuote: policy.evidence,
              })
              if (call.name === 'recommend_music') {
                // Durable, confirmed track-specific memories only; no inference from one skip.
                const facts = state.context.relevantMemory?.matches ?? []
                const trackFacts = facts.filter((v) => ['confirmed','CONFIRMED'].includes(v.status) && v.track?.uri && v.tags?.includes('dimension:track'))
                const dislikes = trackFacts.filter((v) => v.tags.includes('dislike')).map((v) => v.track.uri)
                const likes = trackFacts.filter((v) => v.tags.includes('preference')).map((v) => v.track.uri)
                const explicit = new Set((state.agentState.conversationState.musicFeedback ?? []).map((v) => v.track.uri))
                // Extension 按 musicQuery 过滤，结果验收使用 excludeUris。两处必须包含同一批排除项。
                const excludeUris = [...new Set([...args.excludeUris, ...dislikes.filter(uri => !explicit.has(uri))])]
                args = {
                  ...args, excludeUris,
                  musicQuery: { ...args.musicQuery, exclusions: { uris: excludeUris } },
                  preferredUris: [...new Set([...(args.preferredUris ?? []), ...likes.filter(uri => !explicit.has(uri))])]
                    .filter(uri => !excludeUris.includes(uri)),
                }
                // Changing tracks is navigation, not evidence of dislike or a SKIP preference.
                // Persist feedback only for an explicit record_music_feedback decision.
              }
              capabilityStage(logRun, 'agent_action_authorized', {
                tool: call.name, source: policy.source, authorizationQuote: policy.evidence,
                normalizedArguments: args, modelCalls: logRun.modelCalls,
              })
            } else {
              validationError = policy.reason
              actionRejection = { ...policy, actionId: actionCandidateId }
            }
          }
          if (validationError) observation = { ok: false, error: validationError }
          else {
            try {
              if (call.name === 'get_track_insight' && args.entity) capabilityStage(logRun, 'agent_music_knowledge_started', {
                entity: args.entity, aspect: args.aspect ?? 'facts', refresh: args.refresh === true,
              })
              if (call.name === 'get_track_insight') logRun.musicKnowledgeLookupCount += 1
              const result = await tool.execute(args)
              observation = { ok: true, result }
              if (call.name === 'get_track_insight' && result.knowledge) capabilityStage(logRun, 'agent_music_knowledge_completed', {
                lookupId: result.knowledge.lookupId, aspect: args.aspect ?? 'facts', cacheHit: result.knowledge.cacheHit,
                outcome: result.knowledge.outcome, assessment: result.knowledge.assessment,
                unavailableReason: result.knowledge.unavailableReason ?? null,
                providersChecked: result.knowledge.providersChecked, factCount: result.knowledge.facts.length,
                retrievalLatencyMs: result.knowledge.retrievalLatencyMs ?? 0, modelCalls: logRun.modelCalls,
              })
              // 无证据、无歧义消解空间的确定性结果无需再调用一次 LLM。这里直接使用
              // Lookup 的范围化约束，只说明缺失的知识维度，不扩展新实体。
              if (call.name === 'get_track_insight' && result.knowledge
                && (['unavailable', 'not_found', 'ambiguous'].includes(result.knowledge.outcome)
                  || result.knowledge.requestedFact?.supported === false)) {
                feedbackResponse = deterministicKnowledgeResponse(result.knowledge, state.agentState.playbackState)
                evidenceScopedResponse = true
              }
              if (call.name === 'get_track_insight' && args.refresh === true && result.knowledge
                && ['not_found', 'ambiguous'].includes(result.knowledge.outcome)) {
                const statement = state.agentState.conversationState.lastAssistantMessage
                  ?? state.agentState.conversationHistory.findLast((message) => message.role === 'assistant')?.content
                if (statement) {
                  retractedFact = {
                    statement, reason: result.knowledge.outcome === 'not_found' ? 'insufficient_evidence' : 'ambiguous_entity',
                    lookupId: result.knowledge.lookupId, retractedAt: new Date().toISOString(),
                  }
                  capabilityStage(logRun, 'agent_music_fact_retracted', retractedFact)
                }
              }
              action = clientAction(result, tool.name)
              if (action && authorizedActionId) {
                action.actionId = authorizedActionId
                if (action.type === 'music_request') activeMusicRequest = {
                  intent: action.intent, query: action.query,
                  ...(action.target ? { target: action.target } : {}),
                  ...(action.conditions ? { conditions: action.conditions } : {}),
                  ...(action.task ? { task: action.task } : {}),
                  ...(action.musicQuery ? { musicQuery: action.musicQuery } : {}),
                }
              }
            } catch (cause) {
              observation = { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
              if (call.name === 'get_track_insight') capabilityStage(logRun, 'agent_music_knowledge_failed', {
                entity: args.entity ?? null, aspect: args.aspect ?? null, error: observation.error,
              })
            }
          }
        }
        if (isMusicSideEffectTool(call.name) && !observation.ok) {
          actionRejection ??= { status: 'REJECTED', code: 'ACTION_NOT_CREATED', reason: observation.error, actionId: actionCandidateId }
          observation = { ...observation, policyStatus: actionRejection.status, errorCode: actionRejection.code }
          capabilityStage(logRun, 'agent_action_authorization_rejected', {
            tool: call.name, actionId: actionRejection.actionId ?? actionCandidateId, reason: actionRejection.reason, errorCode: actionRejection.code, modelCalls: logRun.modelCalls,
          })
        }
        observations.push({ call, observation })
      }
      const toolResult = { observations }
      capabilityStage(logRun, 'agent_flow_tool_result', {
        musicKnowledgeLookupInvoked: logRun.musicKnowledgeLookupCount > 0,
        musicKnowledgeLookupCount: logRun.musicKnowledgeLookupCount,
        results: observations.map(({ call, observation }) => ({
          tool: call.name, ok: observation.ok,
          status: observation.result?.status ?? null,
          businessOutcome: observation.result?.knowledge?.outcome ?? null,
          requestedFactSupported: observation.result?.knowledge?.requestedFact?.supported ?? null,
          errorCode: observation.errorCode ?? null,
          error: observation.error ?? null,
          result: observation.result ?? null,
        })),
      })
      const messages = [
        ...state.messages,
        ...observations.map(({ call, observation }) => ({ role: 'tool', toolCallId: call.id, content: JSON.stringify(observation) })),
      ]
      // 客户端音乐动作此时只是 PENDING 计划，没有可供第二次模型总结的真实结果。
      // 直接使用确定性过渡文案结束服务端 Run，真正完成文案由 Extension
      // 确认 Spotify 状态后回写；读取型 Tool 仍进入 final_response 让 Agent 基于观察回答。
      const actionResult = action ? observations.findLast(({ observation }) => observation.ok)?.observation?.result : null
      const plannedResponse = action ? safeToolResponse(actionResult, '') : null
      const proposalResponse = proposal ? proposalReply : null
      // 拒绝的副作用不进入自由收尾模型，避免用语言承诺一个不存在的客户端动作。
      const correctionWasVerified = correction && observations.some(({ call, observation }) =>
        call.name === 'get_track_insight' && call.arguments?.refresh === true && observation.ok)
      const immediateCandidate = plannedResponse
        ?? (proposalResponse ? safePublicReply(proposalResponse) : null)
        ?? feedbackResponse
        ?? (actionRejection ? rejectedMusicActionResponse(actionRejection.code) : null)
        ?? (correction && !correctionWasVerified ? safeMusicCorrectionResponse(previousAssistant) : null)
      const immediateIssue = correction || evidenceScopedResponse ? null : musicFactIssue(immediateCandidate ?? '', { ...state.agentState, toolResult })
      const immediateResponse = immediateCandidate == null ? null : safePublicReply(immediateIssue ? safeMusicFactResponse(immediateCandidate, immediateIssue, { ...state.agentState, toolResult }) : immediateCandidate)
      capabilityObservation(logRun, 'DEBUG', 'agent_response_postprocessing', {
        phase: 'tool_immediate_response', changed: immediateResponse !== immediateCandidate,
        processors: [
          { name: 'safeToolResponse', triggered: Boolean(action), reason: action ? 'SIDE_EFFECT_PENDING_FACT_BOUNDARY' : null },
          { name: 'deterministicKnowledgeResponse', triggered: evidenceScopedResponse, reason: evidenceScopedResponse ? 'KNOWLEDGE_RESULT_SCOPED_BY_CODE' : null },
          { name: 'musicCorrectionFallback', triggered: correction && !correctionWasVerified, reason: correction && !correctionWasVerified ? 'UNVERIFIED_CORRECTION' : null },
          { name: 'musicFactIssue', triggered: Boolean(immediateIssue), reason: immediateIssue ?? null },
        ],
        ...(logRun.observabilityMode === 'TRACE' ? { before: immediateCandidate, after: immediateResponse } : { beforeChars: immediateCandidate?.length ?? 0, afterChars: immediateResponse?.length ?? 0 }),
      })
      // A side-effect plan is an internal hand-off, not a user-visible response. Keep the Tool
      // status on screen until Extension execution produces the confirmed final message.
      if (immediateResponse && !action) onStreamEvent?.({ type: 'delta', text: immediateResponse })
      if (immediateResponse) capabilityStage(logRun, 'agent_flow_result', {
        status: correction ? 'MUSIC_FACT_CORRECTION_ACKNOWLEDGED' : action ? 'ACTION_PLANNED' : proposal ? 'PROPOSAL_CREATED' : actionRejection ? 'ACTION_REJECTED' : logRun.feedbackOutcome ? (logRun.feedbackOutcome === 'PREPARED' ? 'FEEDBACK_PREPARED' : 'FEEDBACK_REJECTED') : 'TOOL_COMPLETED',
        response: immediateResponse, action: action ?? null,
      })
      if (action) capabilityStage(logRun, 'agent_planned_response', { response: plannedResponse, plannedAction: action })
      let nextConversationState = retractedFact
        ? { ...state.context.conversationState, retractedFacts: [...(state.context.conversationState.retractedFacts ?? []), retractedFact].slice(-8) }
        : state.context.conversationState
      const verifiedKnowledge = observations.flatMap(({ observation }) => knowledgeContextRecords(observation.result?.knowledge))
      if (verifiedKnowledge.length) nextConversationState = {
        ...nextConversationState,
        musicKnowledge: mergeKnowledgeContext(nextConversationState.musicKnowledge, verifiedKnowledge),
      }
      const lastActionResult = actionRejection ? {
        actionId: actionRejection.actionId ?? null,
        tool: observations.find(({ observation }) => observation.errorCode === actionRejection.code)?.call.name ?? calls[0]?.name,
        status: 'REJECTED',
        errorCode: actionRejection.code,
        userVisibleReason: immediateResponse ?? rejectedMusicActionResponse(actionRejection.code),
        observedAt: Date.now(),
      } : null
      logRun.timings.toolExecutionMs = (logRun.timings.toolExecutionMs ?? 0) + Date.now() - toolStartedAt
      return {
        toolResult, messages, action, proposal, finalResponse: immediateResponse,
        context: (action || proposal || actionRejection || musicFeedback || feedbackResponse || verifiedKnowledge.length) ? {
          ...state.context,
          conversationState: { ...nextConversationState, ...(calls.some(call => isMusicSideEffectTool(call.name)) && nextConversationState.musicTask ? {musicTask:{...nextConversationState.musicTask,status:action ? 'ACTION_CREATED' : 'UNRESOLVED'}} : {}), pendingProposal: proposal, ...(activeMusicRequest ? { activeMusicRequest } : {}), ...(musicFeedback ? { musicFeedback } : {}), ...(lastActionResult ? { lastActionResult } : {}) },
        } : retractedFact ? { ...state.context, conversationState: nextConversationState } : state.context,
        trace: [agentStep(state.runId, 'UNIFIED_TOOL_RESULT', { observations })],
      }
    },

    async finalResponse(state) {
      const request = { messages: [{ ...state.messages[0], content: `${state.messages[0].content}\n\n${UNIFIED_READ_RESPONSE_PROMPT}` }, ...state.messages.slice(1)], tools: [], toolChoice: 'none', maxTokens: 500, signal }
      const { response, streaming, modelLatencyMs: finalModelLatencyMs, ttftMs, forwardedChunks: forwardedFinalChunks } =
        await runUnifiedModelAttempt({ agentLlm, request, onStreamEvent, logRun, phase: 'read_only_tool_final_response' })
      logRun.model = response.model
      const final = normalizeResponse(response)
      // Read-only completion must never dispatch a second tool.
      const finalIncomplete = final.toolCalls.length > 0 || containsProtocolOutput(final.content) || ['incomplete', 'failed'].includes(response.completion?.status)
      if (finalIncomplete) capabilityStage(logRun, 'agent_unified_model_invalid', {
        phase: 'read_only_tool_final_response', reason: `FINAL_RESPONSE_${response.completion?.status?.toUpperCase() ?? 'INVALID'}`,
        completion: response.completion, tokenUsage: response.tokenUsage,
        actionCandidateCreated: false, fallback: 'READ_TOOL_SAFE_FALLBACK', modelCalls: logRun.modelCalls,
      })
      const postprocessingStartedAt = Date.now()
      const candidate = !finalIncomplete && final.content.trim()
        ? final.content.trim()
        : '我拿到的信息还没有整理成可靠的回答。你可以再问我一次。'
      const previousAssistant = state.agentState.conversationHistory.findLast((message) => message.role === 'assistant')?.content ?? null
      const hasVerifiedCorrectionLookup = state.toolResult?.observations?.some(({ call, observation }) =>
        call.name === 'get_track_insight' && call.arguments?.refresh === true && observation.ok)
      // 成功刷新查询后应基于真实 Observation 回答；只有没有核实结果的纯纠错轮次
      // 才使用确定性承认文案，避免再次扩写未经验证的音乐事实。
      const correction = Boolean(previousAssistant && isMusicFactCorrection(state.agentState.userMessage) && !hasVerifiedCorrectionLookup)
      const playbackIssue = playbackFactIssue(candidate, state.agentState)
      const knowledgeIssue = correction ? null : musicFactIssue(candidate, { ...state.agentState, toolResult: state.toolResult })
      capabilityObservation(logRun, 'DEBUG', 'agent_music_fact_validation', { phase: 'read_response', evidence: musicTitleEvidence(candidate, { ...state.agentState, toolResult: state.toolResult }), issue: knowledgeIssue, skipped: correction })
      const recoveredRead = !correction && !playbackIssue && knowledgeIssue && logRun.musicKnowledgeLookupCount < 2 ? await recoverMusicGrounding({ issue: knowledgeIssue, state: state.agentState, lookup: options.musicKnowledgeLookup, onLookup: () => { logRun.musicKnowledgeLookupCount += 1 } }) : null
      const modelFinalResponse = correction ? safeMusicCorrectionResponse(previousAssistant)
        : playbackIssue ? safePlaybackFallback(playbackIssue)
          : knowledgeIssue ? (recoveredRead ?? safeMusicFactResponse(candidate, knowledgeIssue, { ...state.agentState, toolResult: state.toolResult }))
            : candidate
      const finalResponse = safePublicReply(safeToolResponse(state.toolResult?.observations?.at(-1)?.observation?.result, modelFinalResponse))
      const postprocessingMs = Date.now() - postprocessingStartedAt
      logRun.timings.responsePostprocessingMs = (logRun.timings.responsePostprocessingMs ?? 0) + postprocessingMs
      capabilityObservation(logRun, 'DEBUG', 'agent_response_postprocessing', {
        phase: 'read_only_tool_final_response', changed: finalResponse !== final.content,
        processors: [
          { name: 'incompleteFallback', triggered: finalIncomplete, reason: finalIncomplete ? response.completion?.status : null },
          { name: 'musicCorrectionFallback', triggered: correction, reason: correction ? 'UNVERIFIED_CORRECTION' : null },
          { name: 'playbackFactIssue', triggered: Boolean(playbackIssue), reason: playbackIssue ?? null },
          { name: 'musicFactIssue', triggered: Boolean(knowledgeIssue), reason: knowledgeIssue ?? null },
          { name: 'safeToolResponse', triggered: finalResponse !== modelFinalResponse, reason: 'TOOL_RESULT_FACT_BOUNDARY_OR_PUBLIC_SANITIZATION' },
        ],
        durationMs: postprocessingMs,
        ...(logRun.observabilityMode === 'TRACE' ? { before: final.content, after: finalResponse } : { beforeChars: final.content.length, afterChars: finalResponse.length }),
      })
      // 事实门校验后的收尾：与已转发文本一致则什么都不发，改写过才 reset 纠正。
      emitVerifiedText(onStreamEvent, forwardedFinalChunks, finalResponse)
      capabilityStage(logRun, 'agent_flow_result', { status: 'READ_TOOL_COMPLETED', response: finalResponse })
      const tokenUsage = mergeAgentUsage(state.tokenUsage, response.tokenUsage)
      capabilityStage(logRun, 'agent_unified_final_response', {
        response: finalResponse,
        tools: state.toolResult?.observations?.map(({ call }) => call.name) ?? [],
        playbackFactIssue: playbackIssue, musicFactIssue: knowledgeIssue, modelCalls: logRun.modelCalls,
        modelLatencyMs: finalModelLatencyMs,
        ttftMs, streamed: streaming,
        musicKnowledgeLookupInvoked: logRun.musicKnowledgeLookupCount > 0,
        musicKnowledgeLookupCount: logRun.musicKnowledgeLookupCount,
      })
      if (state.action) capabilityStage(logRun, 'agent_planned_response', { response: finalResponse, plannedAction: state.action })
      return {
        finalResponse, model: response.model, tokenUsage,
        action: state.action ?? null,
        // 读取型 Tool 或被拒绝的 Tool Call 已经消耗了当前轮次；旧提议不能
        // 穿过这一轮继续等待之后的短回复。
        context: state.context.conversationState.pendingProposal
          ? { ...state.context, conversationState: { ...state.context.conversationState, pendingProposal: null } }
          : state.context,
        trace: [traceStep(state, 'UNIFIED_FINAL_RESPONSE', { response: finalResponse })],
      }
    },
  }
}

function routeAfterAgent(state) {
  return state.firstResponse.toolCalls.length ? 'tool' : END
}

function routeAfterTool(state) {
  return state.finalResponse !== null && state.finalResponse !== undefined ? END : 'final_response'
}

function compactRetryMessages(messages) {
  const system = messages.find((message) => message.role === 'system')
  const latestUser = messages.findLast((message) => message.role === 'user')
  return [system, latestUser].filter(Boolean)
}

function promptChars(messages) {
  return messages.reduce((sum, message) => sum + String(message.content ?? '').length, 0)
}

function estimateTokens(chars) { return Math.ceil(Number(chars || 0) / 4) }

async function timedSource(load, record) {
  const startedAt = Date.now()
  try { return await load() } finally { record(Date.now() - startedAt) }
}

function attemptLogData(attempt, contract) {
  const normalized = attempt.response && decisionResponse(attempt.response)
  return {
    phase: attempt.phase, valid: contract.valid, reason: contract.reason, details: contract.details ?? null,
    decisionType: normalized?.decisionType ?? null, contentLength: normalized?.content.length ?? 0,
    toolCallCount: normalized?.toolCalls.length ?? 0, completion: attempt.response?.completion ?? null,
    tokenUsage: attempt.response?.tokenUsage ?? null,
    promptChars: attempt.requestPromptChars,
    toolSchemaChars: attempt.toolSchemaChars,
    estimatedPromptTokens: estimateTokens(attempt.requestPromptChars + attempt.toolSchemaChars),
    modelLatencyMs: attempt.modelLatencyMs, ttftMs: attempt.ttftMs,
  }
}

function tokenAccounting(attempts) {
  const estimatedPromptTokens = attempts.reduce((sum, attempt) => sum + (attempt.estimatedPromptTokens ?? 0), 0)
  const actualPromptTokens = attempts.reduce((sum, attempt) => sum + promptTokens(attempt.tokenUsage), 0)
  return {
    estimatedPromptTokens,
    actualPromptTokens: actualPromptTokens || null,
    ...(actualPromptTokens ? {
      estimateDelta: actualPromptTokens - estimatedPromptTokens,
      actualToEstimateRatio: Number((actualPromptTokens / Math.max(1, estimatedPromptTokens)).toFixed(2)),
    } : {}),
  }
}

function promptTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  return Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? 0) || 0
}

function decisionTokenUsage(attempts) {
  if (attempts.length === 1) return attempts[0].tokenUsage
  return { initialCall: attempts[0].tokenUsage, retryCall: attempts[1].tokenUsage }
}

/**
 * 将同一次 Unified 模型输出整理成面向排障的摘要视图。
 * Intent 来自实际 Tool/直接回复选择，Analysis 只复述模型当时可见的输入事实；
 * 这里不做第二次语义判断，也不把这些字段描述成模型的隐藏推理过程。
 */
function describeUnifiedDecision(response, agentState) {
  const call = response.toolCalls[0] ?? null
  const intentByTool = {
    search_memory: 'MEMORY_LOOKUP',
    get_track_insight: 'TRACK_INSIGHT', search_music: 'MUSIC_SEARCH',
    recommend_music: 'MUSIC_RECOMMEND', playback_control: 'PLAYBACK_CONTROL',
    propose_music: 'MUSIC_PROPOSAL', record_music_feedback: 'MUSIC_FEEDBACK',
  }
  const intent = {
    // 无 Tool 时只能确认模型选择了直接回复；不能从自由文本再伪造更细的意图分类。
    type: call ? (intentByTool[call.name] ?? 'UNKNOWN_TOOL') : response.decisionType === 'SAFE_FALLBACK' ? 'UNRESOLVED' : 'DIRECT_RESPONSE',
    tool: call?.name ?? null,
    command: call?.arguments?.command ?? null,
    query: call?.arguments?.query ?? null,
    target: call?.arguments?.target ?? null,
  }
  const quote = call?.arguments?.authorizationQuote ?? (isMusicSideEffectTool(call?.name) || call?.name === 'record_music_feedback' ? agentState.userMessage : null)
  const analysis = {
    // 这里只记录模型决策时可见、可复核的事实，不声称这是模型隐藏思维过程。
    latestMessage: agentState.userMessage,
    playbackStatus: agentState.playbackState.status,
    playbackAvailability: agentState.playbackState.availability ?? null,
    currentTrack: agentState.currentTrack,
    pendingProposal: agentState.conversationState.pendingProposal ?? null,
    selectedTool: call?.name ?? null,
    authorizationQuote: quote ?? null,
    authorizationQuoteInLatestMessage: typeof quote === 'string' ? agentState.userMessage.includes(quote.trim()) : null,
    toolCallCount: response.toolCalls.length,
  }
  const decision = call
    ? { route: 'TOOL', tool: call.name, arguments: call.arguments, provisionalResponse: response.content || null }
    : { route: response.decisionType === 'SAFE_FALLBACK' ? 'SAFE_FALLBACK' : 'DIRECT_RESPONSE', tool: null, arguments: null, response: response.content }
  return { intent, analysis, decision }
}

function assistantMessage(response) {
  return { role: 'assistant', content: response.content, ...(response.toolCalls.length ? { toolCalls: response.toolCalls } : {}) }
}

function mergeAgentUsage(first, second) {
  return { agentCall: first ?? null, observationCall: second ?? null }
}

function safeProposalConfirmation(proposal, userMessage) {
  const artist = proposal.conditions?.target?.artist
  const album = proposal.conditions?.target?.album
  const source = String(userMessage ?? '')
  // Only repeat a catalog scope that came from the current user message. Conditions are model
  // output and cannot by themselves prove that an artist or album is real or user-authorized.
  if (artist && album && source.includes(artist) && source.includes(album)) return `要不要从${artist}的《${album}》里选一首？`
  if (artist && source.includes(artist)) return `要不要再听一首${artist}的歌？`
  if (album && source.includes(album)) return `要不要从《${album}》里选一首？`
  return '要不要让我选一首歌陪你？'
}
