export { createRuntimeTools } from '../tools/registry.mjs'
/**
 * LangGraph 正式入口与 unified 对照入口共用的无状态运行支持函数。
 * 这些函数只负责依赖装配和结果规范化，不能包含路由或 Conversation 语义判断，
 * 否则两个入口会因为复制业务规则而产生行为差异。
 */
import { createMockMemoryRepository } from '../../memory/repository/mock-repository.mjs'
import { capabilityStage } from '../../infrastructure/logger.mjs'
import { MORI_AGENT_PROMPT_VERSION } from '../../response/generation/prompts.mjs'
import { composeRelevantMemory } from '../../memory/retrieval/recall-composer.mjs'

export function validateRuntimeOptions(options) {
  const musicSearchMode = options.musicSearchMode ?? 'mock'
  if (!['none', 'mock', 'library'].includes(musicSearchMode)) throw new Error(`不支持的 musicSearchMode：${musicSearchMode}`)
  return { musicSearchMode }
}

export async function prepareRelevantMemory(state, options, focusTrack = state.currentTrack) {
  const usesServerMemory = Boolean(options.memoryRepository?.available && options.memoryUserId)
  const repository = usesServerMemory ? options.memoryRepository : createMockMemoryRepository(state.fakeMemory)
  const query = [state.userMessage, focusTrack?.title, focusTrack?.artist].filter(Boolean).join(' ').trim()
  if (!query) return { query: '', matches: [], source: usesServerMemory ? 'SERVER_MEMORY' : 'LOCAL_MEMORY' }
  try {
    const [candidateMatches, tasteProfile, associations] = usesServerMemory
      ? await Promise.all([(typeof repository.retrieveRelevant === 'function'
          ? repository.retrieveRelevant({ userId: options.memoryUserId, query, trackUri: focusTrack?.uri ?? null,
              trackTitle: focusTrack?.title ?? null, trackArtist: focusTrack?.artist ?? null, limit: 20 })
          : repository.search({ userId: options.memoryUserId, query, limit: 5 })),
        typeof repository.listTasteProfile === 'function' ? repository.listTasteProfile({ userId: options.memoryUserId, limit: 3 }) : Promise.resolve([]),
        typeof repository.retrieveAssociations === 'function'
          ? repository.retrieveAssociations({ userId: options.memoryUserId, trackUri: focusTrack?.uri ?? null, limit: 5 })
          : Promise.resolve([])])
      : [await repository.search(query), [], []]
    // 推荐工具和 Prompt 共用这份 Context，在分流前隔离未确认、已删除及被替代的事实。
    const matches = usesServerMemory
      ? composeRelevantMemory(candidateMatches.filter(item => item.status?.toLowerCase() === 'confirmed'), { limit: 5, factLimit: 2, momentLimit: 2 })
      : candidateMatches
    return { query, matches, tasteProfile, associations, source: usesServerMemory ? 'SERVER_MEMORY' : 'LOCAL_MEMORY' }
  } catch {
    // 相关记忆是增强上下文，不是回复成功条件。检索失败保持空结果，由显式 Tool 在确有
    // 需要时仍可独立尝试，不能让 Memory 可用性阻断当前对话。
    return { query, matches: [], tasteProfile: [], associations: [], source: usesServerMemory ? 'SERVER_MEMORY_UNAVAILABLE' : 'LOCAL_MEMORY_UNAVAILABLE' }
  }
}

export function completeRun(logRun, runId, started, model, tokenUsage, finalResponse, trace, action, context = null) {
  const meta = { ...(logRun.feedbackOutcome ? { feedbackOutcome: logRun.feedbackOutcome } : {}), runId, version: MORI_AGENT_PROMPT_VERSION, model, latency: Date.now() - started, tokenUsage, ...(Number.isInteger(logRun.modelCalls) ? { modelCalls: logRun.modelCalls } : {}) }
  capabilityStage(logRun, 'agent_latency_summary', {
    phases: logRun.timings ?? {}, totalMs: meta.latency, modelCalls: logRun.modelCalls ?? 0,
    musicKnowledgeLookupInvoked: (logRun.musicKnowledgeLookupCount ?? 0) > 0,
    musicKnowledgeLookupCount: logRun.musicKnowledgeLookupCount ?? 0,
    unaccountedMs: Math.max(0, meta.latency - Object.values(logRun.timings ?? {}).reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)),
    status: 'SUCCESS',
  })
  // client action 只代表服务端规划结果。把它写进 completed 日志，使日志不会把
  // Agent Run 完成误读为 Spotify 已经完成播放副作用。
  capabilityStage(logRun, 'completed', {
    output: action ? { plannedResponse: finalResponse, plannedAction: action } : { finalResponse },
    latency: meta.latency,
    tokenUsage,
    ...(Number.isInteger(logRun.modelCalls) ? { modelCalls: logRun.modelCalls } : {}),
  })
  const conversationContext = context ? {
    targetTrack: context.targetTrack ?? null,
    resolution: context.trackResolution ?? null,
    conversationState: context.conversationState ?? null,
  } : undefined
  return { success: true, finalResponse, ...(action ? { action } : {}), ...(conversationContext ? { conversationContext } : {}), trace, meta }
}

export function clientAction(toolResult, toolName) {
  if (toolName === 'playback_control' && toolResult?.operation === 'playback_control') {
    return { type: 'playback_control', command: toolResult.command }
  }
  if (!['search_music', 'recommend_music'].includes(toolName)) return null
  if (!['search_music', 'recommend_music'].includes(toolResult?.operation)) return null
  return {
    type: 'music_request',
    intent: toolName === 'recommend_music' ? 'RECOMMEND' : 'SEARCH',
    query: toolResult.query ?? '',
    excludeUris: toolResult.excludeUris ?? [],
    ...(toolResult.target ? { target: toolResult.target } : {}),
    ...(toolResult.conditions ? { conditions: toolResult.conditions } : {}),
    ...(toolResult.task ? { task: toolResult.task } : {}),
    ...(toolResult.musicQuery ? { musicQuery: toolResult.musicQuery } : {}),
    ...(toolResult.preferredUris?.length ? { preferredUris: toolResult.preferredUris } : {}),
  }
}

export function safeToolResponse(toolResult, modelResponse) {
  const knowledge = toolResult?.knowledge
  if (toolResult?.available === false && toolResult.reason) return '这部分音乐资料暂时没有可靠依据，我先不乱说。'
  // 非成功知识结果的事实强度由代码决定。模型仍可自然承认错误或承接用户，但不能把
  // “当前来源未找到/不可用”改写成“确定不存在”或继续补造资料。
  if (knowledge && (knowledge.outcome !== 'found' || knowledge.requestedFact?.supported === false)) {
    const constraint = knowledge.responseConstraint?.trim()
    return constraint || '这部分音乐资料暂时没有可靠依据，我先不乱说。'
  }
  // 音乐请求的真实结果要等 Extension 执行后才能确定；服务端不能提前声称找到或播放。
  if (toolResult?.status === 'PENDING' && ['search_music', 'recommend_music'].includes(toolResult?.operation)) {
    return '我先把这个选歌请求交给播放器，等实际找到后再告诉你具体是哪一首。'
  }
  // 播放控制同样只是计划。这里使用命令对应的自然过渡语，而不是相信模型对“正在/已经”
  // 的措辞判断；真正完成文案只允许由 Extension 在 Spotify 状态确认后生成并回写。
  if (toolResult?.status === 'PENDING' && toolResult?.operation === 'playback_control') {
    return {
      PAUSE: '好，我先试着暂停，等播放器确认一下。',
      RESUME: '好，我先试着继续播放，等播放器确认一下。',
      NEXT: '好，我先试着切到下一首，等播放器确认一下。',
      PREVIOUS: '好，我先试着回到上一首，等播放器确认一下。',
    }[toolResult.command] ?? modelResponse
  }
  return modelResponse
}
