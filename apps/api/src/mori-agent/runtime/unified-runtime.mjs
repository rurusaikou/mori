/**
 * Mori 默认对话主链：一次 Conversation Model 同时完成理解、表达和 Tool 选择。
 * 读取型 Tool 将真实观察送回模型收尾；Spotify 副作用只生成客户端 Action Plan，
 * 不在没有执行结果时调用第二次模型。所有音乐副作用必须通过当前轮动作授权。
 */
import { randomUUID } from 'node:crypto'
import { END, START, StateGraph, Annotation } from '@langchain/langgraph'
import { agentStep } from '../shared/agent-types.mjs'
import { capabilityObservation, capabilityStage, observabilityMode } from '../shared/logger.mjs'
import { MORI_AGENT_PROMPT_VERSION, UNIFIED_TOOL_PROMPT, UNIFIED_READ_RESPONSE_PROMPT } from '../expression/prompts.mjs'
import {
  stripLegacyMusicDisclaimer, isMusicFactCorrection, musicFactIssue, musicTitleEvidence, playbackFactIssue, safeMusicCorrectionResponse, safeMusicFactResponse,
  safePlaybackFallback,
} from '../expression/response-quality.mjs'
import { buildMoriContext } from '../context/context-builder.mjs'
import { loadMoriPersona } from '../persona/persona-loader.mjs'
import { isMusicSideEffectTool, validateMusicActionPolicy, rejectedMusicActionResponse } from './action-policy.mjs'
import { targetSchema, conditionsSchema, taskSchema, musicQuerySchema, normalizeConditions, recordFeedback } from '../shared/music-request.mjs'
import { createAgentState } from '../perception/state.mjs'
import { clientAction, completeRun, createRuntimeTools, prepareRelevantMemory, safeToolResponse, validateRuntimeOptions } from './runtime-support.mjs'

const value = () => Annotation()
const UnifiedState = Annotation.Root({
  input: value(), runId: value(), started: value(), agentState: value(), context: value(), messages: value(),
  toolDefinitions: value(), firstResponse: value(), toolResult: value(), action: value(), proposal: value(), finalResponse: value(), model: value(), tokenUsage: value(),
  trace: Annotation({ reducer: (current, update) => [...current, ...update], default: () => [] }),
})

const TOOL_PARAMETERS = {
  search_memory: {
    type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false,
  },
  search_music: {
    type: 'object', properties: { query: { type: 'string' }, excludeCurrentTrack: { type: 'boolean' }, target: targetSchema, task: taskSchema, musicQuery: musicQuerySchema },
    required: ['query', 'excludeCurrentTrack', 'target', 'task'], additionalProperties: false,
  },
  recommend_music: {
    type: 'object', properties: { query: { type: 'string' }, excludeCurrentTrack: { type: 'boolean' }, continueSelection: { type: 'boolean' }, authorizationSource: { type: 'string', enum: ['CURRENT_TURN', 'ACCEPTED_PROPOSAL'] }, conditions: conditionsSchema, task: taskSchema, musicQuery: musicQuerySchema },
    required: ['query', 'excludeCurrentTrack', 'continueSelection', 'authorizationSource', 'conditions', 'task'], additionalProperties: false,
  },
  playback_control: {
    type: 'object', properties: {
      command: { type: 'string', enum: ['PAUSE', 'RESUME', 'NEXT', 'PREVIOUS'] },
    }, required: ['command'], additionalProperties: false,
  },
  record_music_feedback: { type: 'object', properties: { reference: { type: 'string', enum: ['CURRENT_TRACK','DISCUSSION_TRACK','LAST_RECOMMENDATION'] }, stance: { type: 'string', enum: ['LIKE','DISLIKE','SKIP'] }, scope: { type: 'string', enum: ['SESSION','LONG_TERM'] }, authorizationQuote: { type: 'string' } }, required: ['reference','stance','scope','authorizationQuote'], additionalProperties: false },
  propose_music: {
    type: 'object', properties: {
      query: { type: 'string' }, response: { type: 'string' }, conditions: conditionsSchema,
    }, required: ['query', 'response', 'conditions'], additionalProperties: false,
  },
}
const COMPACT_MUSIC_TOOL_PARAMETERS = {
  search_music: {
    type: 'object', properties: { musicQuery: musicQuerySchema.anyOf[0] }, required: ['musicQuery'], additionalProperties: false,
  },
  recommend_music: {
    type: 'object', properties: {
      musicQuery: musicQuerySchema.anyOf[0],
      continueSelection: { type: 'boolean' },
      authorizationSource: { type: 'string', enum: ['CURRENT_TURN', 'ACCEPTED_PROPOSAL'] },
    }, required: ['musicQuery', 'continueSelection', 'authorizationSource'], additionalProperties: false,
  },
}
// Model-facing contract: optional user constraints, not internal query defaults.
const PLAY_PARAMETERS = { type: 'object', properties: {
  title: { type: 'string' }, artist: { type: 'string' }, album: { type: 'string' }, version: { type: 'string' },
  playlistName: { type: 'string' }, libraryOnly: { type: 'boolean' },
  releaseFrom: { type: 'string' }, releaseTo: { type: 'string' }, latest: { type: 'boolean' },
  excludeVersion: { type: 'string', enum: ['LIVE','STUDIO','REMASTER'] },
  ...Object.fromEntries(['bpm','energy','danceability','valence','acousticness','instrumentalness'].map(key => [key, { type: 'number' }])),
  excludeCurrentTrack: { type: 'boolean' }, continueSelection: { type: 'boolean' }, acceptProposal: { type: 'boolean' },
}, additionalProperties: false }

export function adaptPlayMusic(args, state) {
  const entity = Object.fromEntries(['title','artist','album','version'].map(key => [key, args[key]?.trim() || null]))
  const name = entity.title && !args.acceptProposal && !args.continueSelection ? 'search_music' : 'recommend_music'
  const filters = []
  if (args.releaseFrom || args.releaseTo) filters.push({ field: 'RELEASE_DATE', operator: 'BETWEEN', value: [args.releaseFrom ?? '0001-01-01', args.releaseTo ?? '9999-12-31'] })
  if (args.excludeVersion) filters.push({ field: 'VERSION', operator: 'NEQ', value: args.excludeVersion })
  const preferences = Object.fromEntries(['bpm','energy','danceability','valence','acousticness','instrumentalness'].map(key => [key, args[key] ?? null]))
  const musicQuery = { entity, scope: { type: args.playlistName ? 'PLAYLIST' : args.libraryOnly ? 'USER_LIBRARY' : 'ALL_ACCESSIBLE', playlistId: null, playlistName: args.playlistName ?? null }, filters, preferences, sort: args.latest ? [{field:'RELEASE_DATE',direction:'DESC'}] : [], exclusions: {uris:[]}, limit: 1 }
  const query = Object.values(entity).filter(Boolean).join(' ') || state.userMessage.trim()
  const common = { query, excludeCurrentTrack: args.excludeCurrentTrack === true, task: null, musicQuery }
  return { name, arguments: name === 'search_music' ? {...common, target: entity} : {...common, conditions: {target: entity, features: preferences}, continueSelection: args.continueSelection === true, authorizationSource: args.acceptProposal ? 'ACCEPTED_PROPOSAL' : 'CURRENT_TURN', musicQuery: args.acceptProposal ? null : musicQuery} }
}

// Tool 名称白名单与 JSON Schema 是两种职责。get_track_insight 的 Schema 由实际
// Provider/Evidence 能力动态生成，因此只进入名称白名单，不再保留第二份静态 Schema。
const KNOWN_TOOL_NAMES = new Set([...Object.keys(TOOL_PARAMETERS), 'get_track_insight', 'play_music'])

export function createUnifiedMoriAgent(agentLlm, options = {}) {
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
      try {
        const nodes = createUnifiedNodes({ agentLlm, options, logRun, onStreamEvent: correlation.onStreamEvent, signal: correlation.signal })
        const graph = new StateGraph(UnifiedState)
          .addNode('prepare_context', nodes.context)
          .addNode('agent', nodes.agent)
          .addNode('tool', nodes.tool)
          .addNode('final_response', nodes.finalResponse)
          .addEdge(START, 'prepare_context')
          .addEdge('prepare_context', 'agent')
          .addConditionalEdges('agent', routeAfterAgent, ['tool', END])
          .addConditionalEdges('tool', routeAfterTool, ['final_response', END])
          .addEdge('final_response', END)
          .compile()
        for await (const state of await graph.stream(latest, { streamMode: 'values' })) latest = state
        return completeRun(logRun, runId, started, latest.model, latest.tokenUsage, latest.finalResponse, latest.trace, latest.action, latest.context)
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause)
        const trace = [...(latest.trace ?? []), agentStep(runId, 'ERROR', { error })]
        const meta = { runId, version: MORI_AGENT_PROMPT_VERSION, model: logRun.model, latency: Date.now() - started, modelCalls: logRun.modelCalls ?? 0 }
        capabilityStage(logRun, 'agent_error', { error })
        capabilityStage(logRun, 'agent_latency_summary', { phases: logRun.timings, totalMs: meta.latency, status: 'FAILED' })
        capabilityStage(logRun, 'failed', { input, latency: meta.latency, error, modelCalls: meta.modelCalls })
        return { success: false, error, trace, meta }
      }
    },
  }
}

function createUnifiedNodes({ agentLlm, options, logRun, onStreamEvent, signal }) {
  const { musicSearchMode } = validateRuntimeOptions(options)
  const musicToolSchemaMode = ['flat','compact'].includes(options.musicToolSchemaMode) ? options.musicToolSchemaMode : 'legacy'
  let safeTools = {}
  // Trace is returned for programmatic diagnosis. Capability logs already have explicit,
  // summarized stages for these nodes; mirroring every Trace step produced duplicate empty-looking
  // lines such as context_ready/context and model_response/agent_response.
  const traceStep = (state, type, data) => agentStep(state.runId, type, data)

  return {
    async context(state) {
      const contextStartedAt = Date.now()
      const agentState = createAgentState(state.input)
      const sourceTimings = {}
      const [relevantMemory, persona] = await Promise.all([
        timedSource(() => prepareRelevantMemory(agentState, options), (duration) => { sourceTimings.memoryMs = duration }),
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
      capabilityStage(logRun, 'agent_flow_input', {
        userMessage: agentState.userMessage,
        playbackState: agentState.playbackState,
        currentTrack: agentState.currentTrack,
        historyCount: agentState.conversationHistory.length,
      })
      // Unified 只消费已经取得的歌曲 Evidence；Graph/Legacy 的分析兼容路径由共享
      // Tool 工厂的 legacy 模式保留，不能在这里隐式触发额外 Song Understanding LLM。
      const runtimeTools = createRuntimeTools(agentState, { ...options, trackInsightMode: 'evidence' }, musicSearchMode, context)
      const hasCurrentTrack = agentState.playbackState.status !== 'none'
        && Boolean(agentState.playbackState.currentTrack ?? agentState.currentTrack)
      const tools = Object.values(runtimeTools).filter((tool) => tool.name !== 'get_music_context' && (tool.name !== 'playback_control' || hasCurrentTrack))
      safeTools = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
      const toolDefinitions = tools.filter(tool => musicToolSchemaMode !== 'flat' || !['search_music','recommend_music'].includes(tool.name)).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: COMPACT_MUSIC_TOOL_PARAMETERS[tool.name] && musicToolSchemaMode === 'compact'
          ? COMPACT_MUSIC_TOOL_PARAMETERS[tool.name]
          : tool.parameters ?? TOOL_PARAMETERS[tool.name],
      }))
      if (musicToolSchemaMode === 'flat' && safeTools.search_music && safeTools.recommend_music) toolDefinitions.push({name:'play_music', description:'播放用户指定的歌曲或按用户要求选歌。只填写明确条件；日期用 YYYY-MM-DD。', parameters: PLAY_PARAMETERS, strict: false})
      toolDefinitions.push({ name: 'propose_music', description: '提出一个尚未执行的音乐建议，保存为待确认状态；不搜索、不播放', parameters: TOOL_PARAMETERS.propose_music })
      toolDefinitions.push({ name: 'record_music_feedback', description: '记录用户明确表达的歌曲偏好，不执行播放。', parameters: TOOL_PARAMETERS.record_music_feedback })
      const built = buildMoriContext({ persona, state: agentState, relevantMemory, knowledgeAvailability: options.musicKnowledgeLookup?.availability, timePlacement: options.timePlacement })
      const effectiveToolPrompt = musicToolSchemaMode === 'flat' ? UNIFIED_TOOL_PROMPT.replace(/- 指定唯一歌曲[^\n]*\n- 用户委托 Mori 选歌[^\n]*/u, '- 用户要求播放指定歌曲或委托选歌：play_music。').replace(/【音乐操作参数】[\s\S]*?(?=【信息与证据】)/u, '【音乐操作参数】\nplay_music 只填写用户明确指定的条件；接受待确认提议用 acceptProposal，延续范围用 continueSelection，换歌用 excludeCurrentTrack。\n\n') : musicToolSchemaMode === 'compact'
        ? UNIFIED_TOOL_PROMPT.replace(/【音乐操作参数】[\s\S]*?(?=【信息与证据】)/u, `【音乐操作参数】
search_music 只提交 musicQuery；recommend_music 另提交 continueSelection、authorizationSource。entity 填用户指定的歌手、歌曲、专辑或版本；scope 填目录范围；filters 填硬条件；preferences 填软偏好；sort 填排序；exclusions 填明确排除的 URI；limit 通常为 1。未指定的条件使用空值或空数组，不猜测。换歌时排除当前歌曲 URI（${agentState.playbackState.currentTrack?.uri ?? agentState.currentTrack?.uri ?? '无'}）。接受有效提议使用 ACCEPTED_PROPOSAL，否则 CURRENT_TURN。延续上次范围才使用 continueSelection=true。\n\n`)
        : UNIFIED_TOOL_PROMPT
      const timeSuffix = options.timePlacement === 'tail' ? `\n\n当前时间：${new Date().toISOString()}` : ''
      const messages = [
        { role: 'system', content: `${built.system}\n\n${effectiveToolPrompt}${timeSuffix}` },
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
          memory: { status: relevantMemory.source.endsWith('_UNAVAILABLE') ? 'PROVIDER_UNAVAILABLE' : relevantMemory.matches.length ? 'COLLECTED' : 'NO_RESULT', source: relevantMemory.source, durationMs: sourceTimings.memoryMs, matchCount: relevantMemory.matches.length, tasteProfileCount: relevantMemory.tasteProfile?.length ?? 0, associationCount: relevantMemory.associations?.length ?? 0, ...(traceEnabled ? { rawContent: relevantMemory } : {}) },
          musicKnowledge: { status: options.musicKnowledgeLookup?.availability?.available === false ? 'PROVIDER_UNAVAILABLE' : (agentState.conversationState.musicKnowledge?.length ?? 0) ? 'CACHED_CONTEXT_COLLECTED' : 'NOT_RETRIEVED', durationMs: 0, cachedCount: agentState.conversationState.musicKnowledge?.length ?? 0, providerAvailability: options.musicKnowledgeLookup?.availability ?? null },
        },
        collectionMs: contextPreparationMs,
      })
      capabilityObservation(logRun, 'DEBUG', 'agent_context_selection_completed', {
        history: built.observability.history, latestMessage: built.observability.latestMessage,
        operations: { summarized: false, deduplicated: false, retractedAssistantFactsFiltered: agentState.conversationState.retractedFacts?.length > 0, budgetClippingApplied: built.observability.promptModules.some((module) => module.truncated) },
        ...(traceEnabled ? { selectedMessages: built.messages.slice(1) } : {}),
      })
      const assembledModules = [...built.observability.promptModules, { name: 'tool_instructions', source: 'expression/prompts.mjs#UNIFIED_TOOL_PROMPT', rawChars: effectiveToolPrompt.length, injectedChars: effectiveToolPrompt.length, truncated: false, content: effectiveToolPrompt }]
      capabilityObservation(logRun, 'DEBUG', 'agent_prompt_assembled', {
        promptVersion: MORI_AGENT_PROMPT_VERSION, order: assembledModules.map((module) => module.name),
        modules: assembledModules.map((module) => ({ name: module.name, source: module.source, rawChars: module.rawChars, injectedChars: module.injectedChars, truncated: module.truncated, ...(traceEnabled ? { content: module.content } : {}) })),
        messageRoles: messages.map((message) => message.role), messageCount: messages.length,
        ...(traceEnabled ? { completeMessages: messages } : {}),
      })
      capabilityObservation(logRun, 'DEBUG', 'agent_context_budget_summary', {
        modules: assembledModules.map((module) => ({ name: module.name, chars: module.injectedChars, estimatedTokens: estimateTokens(module.injectedChars), injected: module.injectedChars > 0, truncated: module.truncated })),
        history: built.observability.history, actual: built.budget,
        totalPromptChars: promptChars(messages), toolSchemaChars: JSON.stringify(toolDefinitions).length,
        estimatedTokens: estimateTokens(promptChars(messages) + JSON.stringify(toolDefinitions).length),
      })
      capabilityStage(logRun, 'agent_unified_context_ready', {
        messageCount: messages.length, activeTopic: agentState.conversationState.activeTopic,
        currentTrack: agentState.currentTrack, previousTrack: agentState.playbackState.previousTrack,
        relevantMemoryCount: relevantMemory.matches.length, tools: toolDefinitions.map((tool) => tool.name),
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
      const initialAttempt = await runUnifiedModelAttempt({
        agentLlm, request: initialRequest, onStreamEvent, logRun, phase: 'initial',
      })
      let selectedAttempt = initialAttempt
      let firstResponse = decisionResponse(initialAttempt.response)
      let contract = validateDecisionContract(firstResponse, initialAttempt.response.completion, state.toolDefinitions, musicToolSchemaMode)
      const attempts = [attemptLogData(initialAttempt, contract)]

      // Schema 拒绝发生在执行之前，可以安全重试一次；不重试不完整的动作候选。
      if (!contract.valid && (firstResponse.toolCalls.length === 0 || contract.reason === 'INVALID_TOOL_SCHEMA')) {
        const protocolFailure = contract.reason === 'PUBLIC_PROTOCOL_OUTPUT'
        const retryMessages = protocolFailure || contract.reason === 'INVALID_TOOL_SCHEMA'
          ? [{ ...state.messages[0], content: `${state.messages[0].content}\n\n上次输出协议无效。需要操作时只通过原生 Tool Call 提交参数，不在正文写 JSON。` }, ...state.messages.slice(1)]
          : compactRetryMessages(state.messages)
        capabilityStage(logRun, 'agent_decision_retry_started', {
          reason: contract.reason, noActionCreated: true,
          initialCompletion: initialAttempt.response.completion ?? null,
          initialMessageCount: state.messages.length,
          retryMessageCount: retryMessages.length,
          initialPromptChars: promptChars(state.messages), retryPromptChars: promptChars(retryMessages),
        })
        const retryRequest = { ...initialRequest, messages: retryMessages }
        const retryAttempt = await runUnifiedModelAttempt({
          agentLlm, request: retryRequest, onStreamEvent, logRun, phase: protocolFailure ? 'protocol_retry' : 'empty_decision_retry',
        })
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
      const decisionView = describeUnifiedDecision(firstResponse, state.agentState)
      capabilityStage(logRun, 'agent_flow_intent', decisionView.intent)
      capabilityStage(logRun, 'agent_flow_analysis', decisionView.analysis)
      capabilityStage(logRun, 'agent_flow_decision', decisionView.decision)
      const previousAssistant = state.agentState.conversationHistory.findLast((message) => message.role === 'assistant')?.content ?? null
      const postprocessingStartedAt = Date.now()
      const correction = Boolean(previousAssistant && isMusicFactCorrection(state.agentState.userMessage))
      const playbackIssue = firstResponse.toolCalls.length ? null : playbackFactIssue(firstResponse.content, state.agentState)
      const knowledgeIssue = firstResponse.toolCalls.length ? null : musicFactIssue(firstResponse.content, state.agentState)
      if (!firstResponse.toolCalls.length) capabilityObservation(logRun, 'DEBUG', 'agent_music_fact_validation', { phase: 'direct_response', evidence: musicTitleEvidence(firstResponse.content, state.agentState), issue: knowledgeIssue, checkedFallback: firstResponse.decisionType === 'SAFE_FALLBACK' })
      const groundedDirectResponse = playbackIssue ? safePlaybackFallback(playbackIssue)
        : knowledgeIssue ? safeMusicFactResponse(firstResponse.content, knowledgeIssue, state.agentState, options.musicKnowledgeLookup?.availability)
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
        userTaskStatus: 'UNKNOWN',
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
        streamed: selectedAttempt.ttftMs !== null,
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
      onStreamEvent?.({ type: 'reset' })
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
          musicFeedback = recordFeedback(args, state.agentState)
          feedbackResponse = musicFeedback ? '记住了，这首歌的反馈会用于接下来的选歌。' : '你说的是哪一首歌？'
          observation = musicFeedback ? { ok: true, result: { status: 'RECORDED' } } : { ok: false, error: '缺少有效歌曲或原文证据' }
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
            const conditions = normalizeConditions(args.conditions)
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
                args = { ...args, excludeUris: [...new Set([...args.excludeUris, ...dislikes.filter((uri) => !explicit.has(uri))])], preferredUris: [...new Set([...(args.preferredUris ?? []), ...likes.filter((uri) => !explicit.has(uri))])] }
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
      const immediateResponse = immediateCandidate == null ? null : safePublicReply(immediateIssue ? safeMusicFactResponse(immediateCandidate, immediateIssue, { ...state.agentState, toolResult }, options.musicKnowledgeLookup?.availability) : immediateCandidate)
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
        status: correction ? 'MUSIC_FACT_CORRECTION_ACKNOWLEDGED' : action ? 'ACTION_PLANNED' : proposal ? 'PROPOSAL_CREATED' : actionRejection ? 'ACTION_REJECTED' : 'TOOL_COMPLETED',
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
        context: (action || proposal || actionRejection || feedbackResponse || verifiedKnowledge.length) ? {
          ...state.context,
          conversationState: { ...nextConversationState, pendingProposal: proposal, ...(activeMusicRequest ? { activeMusicRequest } : {}), ...(musicFeedback ? { musicFeedback } : {}), ...(lastActionResult ? { lastActionResult } : {}) },
        } : retractedFact ? { ...state.context, conversationState: nextConversationState } : state.context,
        trace: [agentStep(state.runId, 'UNIFIED_TOOL_RESULT', { observations })],
      }
    },

    async finalResponse(state) {
      logRun.modelCalls = (logRun.modelCalls ?? 0) + 1
      const modelStartedAt = Date.now()
      let firstDeltaAt = null
      const request = { messages: [{ ...state.messages[0], content: `${state.messages[0].content}\n\n${UNIFIED_READ_RESPONSE_PROMPT}` }, ...state.messages.slice(1)], tools: [], toolChoice: 'none', maxTokens: 500, signal }
      capabilityStage(logRun, 'agent_unified_model_started', {
        phase: 'read_only_tool_final_response', modelCalls: logRun.modelCalls,
        messageCount: state.messages.length, maxTokens: request.maxTokens,
      })
      if (logRun.observabilityMode === 'TRACE') {
        const requestSnapshot = typeof agentLlm.requestSnapshot === 'function'
          ? agentLlm.requestSnapshot(request)
          : { apiStyle: 'injected_transport', endpoint: null, body: { messages: request.messages, tools: [], toolChoice: request.toolChoice, maxTokens: request.maxTokens } }
        capabilityObservation(logRun, 'TRACE', 'agent_model_request_snapshot', { phase: 'read_only_tool_final_response', modelCall: logRun.modelCalls, request: requestSnapshot })
      }
      // 读取结果可能包含外部音乐事实，必须等完整回复通过事实门后再一次性发出；
      // 这里仍记录真实 TTFT，但不把未经校验的 delta 提前展示给用户。
      const response = typeof agentLlm.stream === 'function' && onStreamEvent
        ? await agentLlm.stream(request, (event) => {
          if (event.type === 'text_delta') {
            if (firstDeltaAt === null) {
              firstDeltaAt = Date.now()
              capabilityStage(logRun, 'agent_unified_first_delta', {
                phase: 'read_only_tool_final_response', ttftMs: firstDeltaAt - modelStartedAt,
              })
            }
          }
        })
        : await agentLlm(request)
      logRun.model = response.model
      const finalModelLatencyMs = Date.now() - modelStartedAt
      logRun.timings.modelMs = (logRun.timings.modelMs ?? 0) + finalModelLatencyMs
      capabilityObservation(logRun, 'TRACE', 'agent_model_raw_output', {
        phase: 'read_only_tool_final_response', modelCall: logRun.modelCalls,
        raw: { providerToolArguments: response.rawToolArguments ?? null, content: response.content ?? '', toolCalls: response.toolCalls ?? [], completion: response.completion ?? null, tokenUsage: response.tokenUsage ?? null, model: response.model ?? null },
      })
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
      const modelFinalResponse = correction ? safeMusicCorrectionResponse(previousAssistant)
        : playbackIssue ? safePlaybackFallback(playbackIssue)
          : knowledgeIssue ? safeMusicFactResponse(candidate, knowledgeIssue, { ...state.agentState, toolResult: state.toolResult }, options.musicKnowledgeLookup?.availability)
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
      // 读取型 Tool 的收尾文本可能重新引入 Tool Result 不支持的音乐事实。先完整校验，
      // 再一次性发出，避免用户先看到错误内容、随后又被 reset。
      emitVerifiedText(onStreamEvent, [], finalResponse)
      capabilityStage(logRun, 'agent_flow_result', { status: 'READ_TOOL_COMPLETED', response: finalResponse })
      const tokenUsage = mergeAgentUsage(state.tokenUsage, response.tokenUsage)
      capabilityStage(logRun, 'agent_unified_final_response', {
        response: finalResponse,
        tools: state.toolResult?.observations?.map(({ call }) => call.name) ?? [],
        playbackFactIssue: playbackIssue, musicFactIssue: knowledgeIssue, modelCalls: logRun.modelCalls,
        modelLatencyMs: finalModelLatencyMs,
        ttftMs: firstDeltaAt === null ? null : firstDeltaAt - modelStartedAt,
        streamed: firstDeltaAt !== null,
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

function deterministicKnowledgeResponse(knowledge, playbackState) {
  const current = playbackState?.currentTrack
  const playbackFact = current?.title
    ? `当前播放器显示的是${current.artist ? `${current.artist}的` : ''}《${current.title}》。`
    : ''
  if (typeof knowledge?.responseConstraint === 'string' && knowledge.responseConstraint.trim()) {
    return [playbackFact, knowledge.responseConstraint.trim()].filter(Boolean).join('')
  }
  if (knowledge?.outcome === 'ambiguous') return `${playbackFact}我查到多个可能对应的扩展资料，现在还不能唯一确定。`
  if (knowledge?.outcome === 'not_found') return `${playbackFact}我在当前可用资料里没有查到对应扩展信息，但这不能证明它不存在。`
  return `${playbackFact}这部分扩展音乐资料目前不可用，我先不凭印象补充。`
}

function knowledgeContextRecords(knowledge) {
  if (knowledge?.outcome !== 'found' || knowledge.requestedFact?.supported !== true || !knowledge.entity) return []
  const allowedFactIds = new Set(knowledge.requestedFact.factIds ?? [])
  const facts = (knowledge.facts ?? []).filter((fact) => allowedFactIds.has(fact.id)).slice(0, 12)
  const content = knowledge.requestedFact.aspect === 'background' ? (knowledge.content ?? []).slice(0, 2) : []
  if (!facts.length && !content.length) return []
  return [{
    lookupId: knowledge.lookupId,
    entity: knowledge.entity,
    aspect: knowledge.requestedFact.aspect,
    facts,
    content,
    providersChecked: knowledge.providersChecked ?? [],
    retrievedAt: knowledge.retrievedAt,
    expiresAt: knowledge.expiresAt ?? null,
  }]
}

function mergeKnowledgeContext(existing = [], incoming = []) {
  const keyed = new Map()
  for (const item of [...existing, ...incoming]) {
    const key = [item.entity?.type, item.entity?.name, item.entity?.artist, item.aspect].join(':').normalize('NFKC').toLocaleLowerCase('zh-CN')
    keyed.set(key, item)
  }
  return [...keyed.values()].slice(-8)
}

function expandExperimentalMusicArguments(name, args, state, mode) {
  if (mode !== 'compact' || !['search_music', 'recommend_music'].includes(name) || !args?.musicQuery) return args
  const entity = args.musicQuery.entity
  const query = [entity?.artist, entity?.title, entity?.album, entity?.version].filter(Boolean).join(' ') || state.userMessage.trim()
  const currentUri = state.playbackState?.currentTrack?.uri ?? state.currentTrack?.uri
  const exclusions = args.musicQuery.exclusions?.uris ?? []
  const excludeCurrentTrack = Boolean(currentUri && exclusions.includes(currentUri))
  if (name === 'search_music') return {
    query, excludeCurrentTrack, target: entity ?? null, task: null, musicQuery: args.musicQuery,
  }
  return {
    query, excludeCurrentTrack,
    continueSelection: args.continueSelection === true,
    authorizationSource: args.authorizationSource ?? 'CURRENT_TURN',
    conditions: entity || args.musicQuery.preferences ? { target: entity ?? null, features: args.musicQuery.preferences ?? null } : null,
    task: null, musicQuery: args.authorizationSource === 'ACCEPTED_PROPOSAL' ? null : args.musicQuery,
  }
}

function validateToolArguments(name, args, tool = null) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Tool 参数必须是 JSON 对象'
  if (name === 'search_memory') return typeof args.query === 'string' && args.query.trim() && Object.keys(args).every((key) => key === 'query') ? null : 'search_memory 只接受非空 query'
  if (name === 'get_track_insight') {
    if (tool?.supportsEntityLookup === false) return Object.keys(args).length ? '当前歌曲证据读取不接受实体查询参数' : null
    if (!Object.keys(args).length) return null
    if (Object.keys(args).some((key) => !['entity', 'aspect', 'refresh'].includes(key))) return 'get_track_insight 包含未知参数'
    if (!args.entity || typeof args.entity !== 'object' || Array.isArray(args.entity)) return 'get_track_insight.entity 必须是对象'
    if (!['artist', 'track', 'album'].includes(args.entity.type) || typeof args.entity.name !== 'string' || !args.entity.name.trim()) return 'get_track_insight.entity 无效'
    if (args.aspect !== undefined && !(tool?.supportedAspects ?? ['facts', 'background']).includes(args.aspect)) return 'get_track_insight.aspect 当前不受已启用 Provider 支持'
    if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return 'get_track_insight.refresh 无效'
    return null
  }
  if (name === 'propose_music') { try { normalizeConditions(args.conditions) } catch (error) { return error.message } }
  if (name === 'propose_music') return typeof args.query === 'string' && args.query.trim() && typeof args.response === 'string' && args.response.trim()
    ? null : 'propose_music 参数结构无效'
  return 'Tool 未授权'
}

function normalizeResponse(response) {
  return {
    content: typeof response.content === 'string' ? response.content : '',
    toolCalls: Array.isArray(response.toolCalls) ? response.toolCalls.map((call) => ({
      id: call.id || randomUUID(), name: call.name, arguments: call.arguments,
    })) : [],
  }
}

function decisionResponse(response) {
  const normalized = normalizeResponse(response)
  return {
    ...normalized,
    decisionType: normalized.toolCalls.length ? 'TOOL_DECISION' : normalized.content.trim() ? 'DIRECT_RESPONSE' : 'INVALID',
  }
}

function validateDecisionContract(response, completion = null, definitions = [], mode = 'legacy') {
  if (!response.toolCalls.length && containsProtocolOutput(response.content)) return { valid: false, reason: 'PUBLIC_PROTOCOL_OUTPUT' }
  if (completion?.status === 'failed') return { valid: false, reason: 'MODEL_FAILED' }
  if (completion?.status === 'incomplete') return { valid: false, reason: `MODEL_INCOMPLETE:${completion.finishReason ?? 'unknown'}` }
  if (response.decisionType === 'TOOL_DECISION') {
    // Contract validation protects the execution boundary only. It checks that the model made one
    // executable choice, but deliberately does not re-classify the user's natural-language intent.
    if (response.toolCalls.length !== 1) return { valid: false, reason: 'TOOL_CALL_COUNT' }
    const [call] = response.toolCalls
    // A known but dynamically hidden Tool still reaches Policy for a precise state error
    // (for example NO_CURRENT_TRACK); only names outside the Runtime contract are unknown.
    if (!KNOWN_TOOL_NAMES.has(call.name)) return { valid: false, reason: 'UNKNOWN_TOOL' }
    if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) return { valid: false, reason: 'INVALID_TOOL_ARGUMENTS' }
    const definition = definitions.find((tool) => tool.name === call.name)
    if (mode !== 'legacy' && (!definition || !matchesSchema(call.arguments, definition.parameters))) return { valid: false, reason: 'INVALID_TOOL_SCHEMA', details: { tool: call.name, arguments: call.arguments, errors: schemaErrors(call.arguments, definition?.parameters) } }
    return { valid: true, reason: null }
  }
  if (response.decisionType === 'DIRECT_RESPONSE') return { valid: true, reason: null }
  return { valid: false, reason: 'EMPTY_DECISION' }
}

function schemaErrors(value, schema, path = '') {
  if (!schema) return [{path, reason:'TOOL_NOT_EXPOSED'}]
  if (matchesSchema(value, schema)) return []
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    return [...(schema.required ?? []).filter(key => !Object.hasOwn(value,key)).map(key => ({path: `${path}/${key}`, reason:'REQUIRED'})), ...Object.entries(value).flatMap(([key,item]) => Object.hasOwn(schema.properties ?? {},key) ? schemaErrors(item,schema.properties[key],`${path}/${key}`) : schema.additionalProperties === false ? [{path:`${path}/${key}`,reason:'ADDITIONAL_PROPERTY'}] : [])]
  }
  return [{path, reason:'SCHEMA_MISMATCH', expected:schema, actualType:Array.isArray(value)?'array':value===null?'null':typeof value}]
}

// Validate the existing advertised schema, not a second set of semantic rules.
function matchesSchema(value, schema) {
  if (!schema) return true
  if (schema.anyOf) return schema.anyOf.some((branch) => matchesSchema(value, branch))
  if (schema.enum && !schema.enum.includes(value)) return false
  if (schema.type === 'null') return value === null
  if (schema.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (schema.required ?? []).every((key) => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties ?? {}, key)
      ? matchesSchema(item, schema.properties[key]) : schema.additionalProperties !== false)
  if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems ?? 0)
    && value.length <= (schema.maxItems ?? Infinity) && value.every((item) => matchesSchema(item, schema.items))
  if (schema.type === 'integer' || schema.type === 'number') return Number.isFinite(value)
    && (schema.type !== 'integer' || Number.isInteger(value)) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity)
  return typeof value === schema.type
}

// Mori's public conversation is prose, not serialized protocol. Reject the whole
// candidate, including truncated objects, rather than stripping a suffix.
function containsProtocolOutput(text) {
  return /[{}]|```|<\/?(?:tool_call|function_call)\b/iu.test(String(text ?? ''))
}

async function runUnifiedModelAttempt({ agentLlm, request, onStreamEvent, logRun, phase }) {
  logRun.modelCalls = (logRun.modelCalls ?? 0) + 1
  const startedAt = Date.now()
  let firstDeltaAt = null
  const chunks = []
  const forwardedChunks = []
  const holdForMusicFactCheck = true
  const streamHoldReason = 'PUBLIC_OUTPUT_VALIDATION'
  const requestPromptChars = promptChars(request.messages)
  const toolSchemaChars = JSON.stringify(request.tools).length
  capabilityStage(logRun, 'agent_unified_model_started', {
    phase, modelCalls: logRun.modelCalls, messageCount: request.messages.length,
    promptChars: requestPromptChars, toolSchemaChars, estimatedPromptTokens: estimateTokens(requestPromptChars + toolSchemaChars),
    toolCount: request.tools.length, maxTokens: request.maxTokens,
  })
  if (logRun.observabilityMode === 'TRACE') {
    const requestSnapshot = typeof agentLlm.requestSnapshot === 'function'
      ? agentLlm.requestSnapshot(request)
      : { apiStyle: 'injected_transport', endpoint: null, body: { messages: request.messages, tools: request.tools, toolChoice: request.toolChoice, maxTokens: request.maxTokens } }
    capabilityObservation(logRun, 'TRACE', 'agent_model_request_snapshot', { phase, modelCall: logRun.modelCalls, request: requestSnapshot })
  }
  let response
  try {
    response = typeof agentLlm.stream === 'function' && onStreamEvent
      ? await agentLlm.stream(request, (event) => {
        if (event.type !== 'text_delta') return
        // 空白增量不是用户可见首字，不能用于 TTFT；仍保留在累计内容中，
        // 让最终 Decision Contract 判断它是否只是一个空回复。
        if (firstDeltaAt === null && event.delta.trim()) {
          firstDeltaAt = Date.now()
          capabilityStage(logRun, 'agent_unified_first_delta', { phase, ttftMs: firstDeltaAt - startedAt })
        }
        chunks.push(event.delta)

      })
      : await agentLlm(request)
  } catch (cause) {
    capabilityStage(logRun, 'agent_unified_transport_failed', {
      phase, error: cause instanceof Error ? cause.message : String(cause),
      modelCalls: logRun.modelCalls, messageCount: request.messages.length,
      promptChars: requestPromptChars, toolSchemaChars, estimatedPromptTokens: estimateTokens(requestPromptChars + toolSchemaChars), toolCount: request.tools.length,
      maxTokens: request.maxTokens, modelLatencyMs: Date.now() - startedAt,
      receivedTextLength: chunks.join('').length,
    })
    throw cause
  }
  const modelLatencyMs = Date.now() - startedAt
  logRun.timings.modelMs = (logRun.timings.modelMs ?? 0) + modelLatencyMs
  capabilityObservation(logRun, 'TRACE', 'agent_model_raw_output', {
    phase, modelCall: logRun.modelCalls,
    raw: { providerToolArguments: response.rawToolArguments ?? null, content: response.content ?? '', toolCalls: response.toolCalls ?? [], completion: response.completion ?? null, tokenUsage: response.tokenUsage ?? null, model: response.model ?? null },
    stream: { chunkCount: chunks.length, receivedChars: chunks.join('').length, forwardedChars: forwardedChunks.reduce((sum, chunk) => sum + chunk.length, 0), held: holdForMusicFactCheck, holdReason: streamHoldReason },
  })
  return {
    phase, response, chunks, forwardedChunks,
    userVisibleStreamedChars: forwardedChunks.reduce((sum, chunk) => sum + chunk.length, 0),
    streamHeld: holdForMusicFactCheck,
    streamHoldReason,
    requestPromptChars, toolSchemaChars,
    modelLatencyMs,
    ttftMs: firstDeltaAt === null ? null : firstDeltaAt - startedAt,
  }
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
  const normalized = decisionResponse(attempt.response)
  return {
    phase: attempt.phase, valid: contract.valid, reason: contract.reason, details: contract.details ?? null,
    decisionType: normalized.decisionType, contentLength: normalized.content.length,
    toolCallCount: normalized.toolCalls.length, completion: attempt.response.completion ?? null,
    tokenUsage: attempt.response.tokenUsage ?? null,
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
    search_memory: 'MEMORY_LOOKUP', get_music_context: 'MUSIC_CONTEXT_READ',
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
  const quote = call?.arguments?.authorizationQuote ?? (isMusicSideEffectTool(call?.name) ? agentState.userMessage : null)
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
    modelReturnedText: Boolean(response.content.trim()),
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

function safePublicReply(text) {
  text = stripLegacyMusicDisclaimer(text)
  if (containsProtocolOutput(text)) return '刚才没能完成你的请求。'
  if (['[音乐上下文快照', '【历史音乐事实】', '【当前运行环境】', '【相关记忆', '【动作执行事实】'].some((marker) => text.includes(marker))) return '刚才的回复没有整理好。我们继续聊音乐吧。'
  return text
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
function emitVerifiedText(callback, chunks, text) {
  if (!callback) return
  if (chunks.length && chunks.join('') === text) return
  if (chunks.length) callback({ type: 'reset' })
  if (text) callback({ type: 'delta', text })
}
