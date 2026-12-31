export { createRuntimeTools } from '../tools/registry.mjs'
/**
 * LangGraph 正式入口与 unified 对照入口共用的无状态运行支持函数。
 * 这些函数只负责依赖装配和结果规范化，不能包含路由或 Conversation 语义判断，
 * 否则两个入口会因为复制业务规则而产生行为差异。
 */
import { createMockMemoryRepository } from '../../memory/repository/mock-repository.mjs'
import { capabilityStage } from '../../infrastructure/logger.mjs'
import { MORI_AGENT_PROMPT_VERSION } from '../../response/generation/prompts.mjs'
import { applyContextGate, applyConversationGate } from '../../memory/retrieval/context-gate.mjs'
import { deriveSceneSignal } from '../../memory/retrieval/scene-signal.mjs'

export function validateRuntimeOptions(options) {
  const musicSearchMode = options.musicSearchMode ?? 'mock'
  if (!['none', 'mock', 'library'].includes(musicSearchMode)) throw new Error(`不支持的 musicSearchMode：${musicSearchMode}`)
  return { musicSearchMode }
}

// 提及冷却进程内记录（userId+memoryId -> 注入时间）：Phase 3 起
// 以 DB last_mentioned_at 为准跨重启持久，本 Map 仅作 DB 写失败时
// 的同进程兜底，见 context-gate 说明。
const mentionedMemoryAt = new Map()

export async function prepareRelevantMemory(state, options, focusTrack = state.currentTrack) {
  const usesServerMemory = Boolean(options.memoryRepository?.available && options.memoryUserId)
  const repository = usesServerMemory ? options.memoryRepository : createMockMemoryRepository(state.fakeMemory)
  const query = [state.userMessage, focusTrack?.title, focusTrack?.artist].filter(Boolean).join(' ').trim()
  const sceneSignal = deriveSceneSignal({
    now: options.now ?? Date.now(),
    timeZone: state.worldState?.timeZone ?? state.timeZone ?? 'UTC',
    sessionConstraints: state.conversationState?.sessionConstraints ?? null,
    explicitScene: options.memoryScene ?? null,
  })
  // Phase 4 Context Requirement：无 requirement 的旧调用方保持全子集；
  // 有 requirement 时只检索任务需要的来源，跳过的来源留痕可观测。
  const requirement = options.requirement ?? null
  const enabled = (name) => !requirement || requirement.sources?.[name] !== false
  const skippedSources = requirement
    ? Object.entries(requirement.sources ?? {}).filter(([, on]) => on === false).map(([name]) => name)
    : []
  const limits = requirement?.limits ?? {}
  const empty = {
    query, matches: [], tasteProfile: [], associations: [], recallDecisions: [],
    latestRecommendation: null, conversations: [], conversationDecisions: [],
    summary: null, sceneSignal, requirement: requirement
      ? { task: requirement.task, reason: requirement.reason, matchedRule: requirement.matchedRule ?? null, sources: requirement.sources, limits: requirement.limits }
      : null,
    skippedSources,
  }
  if (!query) return { ...empty, query: '', source: usesServerMemory ? 'SERVER_MEMORY' : 'LOCAL_MEMORY' }
  // 播放控制等任务不检索长期记忆：直接返回空子集，不查 DB。
  if (requirement && !enabled('memory') && !enabled('taste') && !enabled('associations')
    && !enabled('decision') && !enabled('conversations') && !enabled('summary')) {
    return { ...empty, source: usesServerMemory ? 'SERVER_MEMORY' : 'LOCAL_MEMORY' }
  }
  try {
    const [candidateMatches, tasteProfile, trackAssociations, latestRecommendation, conversationCandidates, summary] = usesServerMemory
      ? await Promise.all([(!enabled('memory') ? Promise.resolve([])
          : typeof repository.retrieveRelevant === 'function'
            ? repository.retrieveRelevant({ userId: options.memoryUserId, query, trackUri: focusTrack?.uri ?? null,
                trackTitle: focusTrack?.title ?? null, trackArtist: focusTrack?.artist ?? null, limit: 20 })
            : repository.search({ userId: options.memoryUserId, query, limit: 5 })),
        enabled('taste') && typeof repository.listTasteProfile === 'function'
          ? repository.listTasteProfile({ userId: options.memoryUserId, limit: limits.taste ?? 3 }) : Promise.resolve([]),
        enabled('associations') && typeof repository.retrieveAssociations === 'function'
          ? repository.retrieveAssociations({ userId: options.memoryUserId, trackUri: focusTrack?.uri ?? null, limit: 5 })
          : Promise.resolve([]),
        // Phase 2 推荐解释：当前/讨论歌曲的最近决策记录（按实际记录
        // 解释，不由 LLM 临时编造）。无焦点歌曲时不查，避免拿无关
        // 决策冒充当前歌曲的推荐理由。
        enabled('decision') && focusTrack?.uri && typeof repository.getLatestRecommendationEvent === 'function'
          ? repository.getLatestRecommendationEvent({ userId: options.memoryUserId, trackUri: focusTrack.uri }).catch(() => null)
          : Promise.resolve(null),
        // Phase 3 历史对话按需检索：召回后经相关性门裁决才注入，
        // 检索失败降级为空，不阻断回复。
        enabled('conversations') && typeof repository.searchConversations === 'function'
          ? repository.searchConversations({ userId: options.memoryUserId, query: state.userMessage, limit: 5 }).catch(() => [])
          : Promise.resolve([]),
        // Phase 4 跨会话长期摘要：压缩位使用，失败降级为空。
        enabled('summary') && typeof repository.getLongTermSummary === 'function'
          ? repository.getLongTermSummary({ userId: options.memoryUserId }).catch(() => null)
          : Promise.resolve(null)])
      : [enabled('memory') ? await repository.search(query) : [], [], [], null, [], null]
    let associations = trackAssociations
    // 推荐工具和 Prompt 共用这份 Context，在分流前隔离未确认、已删除及被替代的事实。
    // M5 Context Gate 在 confirmed 隔离之上做阈值/场景/冷却/预算裁决；
    // candidate 不再在进门前被静默过滤掉，而是以 not_confirmed 留痕，
    // 使三重隔离可观测。Phase 4 场景由结构化信号派生（时间段/星期/
    // Session mood/显式），情境偏好只在场景命中时注入。
    let matches = candidateMatches
    let recallDecisions = []
    let conversations = []
    let conversationDecisions = []
    if (usesServerMemory && enabled('memory')) {
      const mentionedAt = new Map()
      for (const item of candidateMatches) {
        const at = mentionedMemoryAt.get(`${options.memoryUserId}\u0000${item.id}`)
        if (at != null) mentionedAt.set(item.id, at)
      }
      const gated = applyContextGate(candidateMatches, {
        scenes: sceneSignal.scenes,
        mentionedAt,
        limit: limits.memory ?? 5, factLimit: limits.fact ?? 2,
        momentLimit: limits.moment ?? 2, profileLimit: limits.profile ?? 1,
      })
      matches = gated.selected
      recallDecisions = gated.decisions
      const now = Date.now()
      for (const item of matches) mentionedMemoryAt.set(`${options.memoryUserId}\u0000${item.id}`, now)
      // Phase 3 提及冷却落 DB（真正注入的 Moment/Profile）；写失败
      // 只降级为进程内兜底，不阻断回复。
      const mentionedIds = matches.filter((item) => ['moment', 'profile_fact'].includes(item.kind)).map((item) => item.id)
      if (mentionedIds.length && typeof repository.markMemoriesMentioned === 'function') {
        await repository.markMemoriesMentioned({ userId: options.memoryUserId, ids: mentionedIds, mentionedAt: new Date(now).toISOString() }).catch(() => {})
      }
      // Phase 3 双向关联：聊经历（已召回 confirmed Moment）召回其
      // 明确关联歌曲，与放歌召回经历合并去重，预算由 Requirement 定。
      if (enabled('associations') && typeof repository.retrieveAssociations === 'function') {
        const momentIds = matches.filter((item) => item.kind === 'moment').slice(0, 2).map((item) => item.id)
        const byMoment = await Promise.all(momentIds.map((memoryId) =>
          repository.retrieveAssociations({ userId: options.memoryUserId, memoryId, limit: 4 }).catch(() => [])))
        const seen = new Set()
        associations = [...associations, ...byMoment.flat()].filter((item) => {
          const key = `${item.memoryId ?? item.source?.key}\u0000${item.target?.key}`
          if (seen.has(key)) return false
          seen.add(key); return true
        }).slice(0, limits.associations ?? 4)
      }
    }
    if (usesServerMemory && enabled('conversations')) {
      const gatedConversations = applyConversationGate(conversationCandidates, {
        historyContents: (state.conversationHistory ?? []).map((message) => message.content),
        limit: limits.conversations ?? 2,
      })
      conversations = gatedConversations.selected
      conversationDecisions = gatedConversations.decisions
    }
    return {
      ...empty, matches, tasteProfile, associations: enabled('associations') ? associations : [],
      recallDecisions, latestRecommendation, conversations, conversationDecisions, summary,
      source: usesServerMemory ? 'SERVER_MEMORY' : 'LOCAL_MEMORY',
    }
  } catch {
    // 相关记忆是增强上下文，不是回复成功条件。检索失败保持空结果，由显式 Tool 在确有
    // 需要时仍可独立尝试，不能让 Memory 可用性阻断当前对话。
    return { ...empty, source: usesServerMemory ? 'SERVER_MEMORY_UNAVAILABLE' : 'LOCAL_MEMORY_UNAVAILABLE' }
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
    return { type: 'playback_control', command: toolResult.command, ...(toolResult.effectiveConstraints ? { effectiveConstraints: toolResult.effectiveConstraints } : {}) }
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
    ...(toolResult.effectiveConstraints ? { effectiveConstraints: toolResult.effectiveConstraints } : {}),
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
