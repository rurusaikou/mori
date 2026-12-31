import { conversationRecord } from '../mori-agent/memory/archive/conversation-record.mjs'
/**
 * 作用：统一承载正式 Agent API 与仅开发环境开放的 Playground 页面/API。
 * 输入：POST /agent/run、POST /agent/playground/run 或 GET /agent-playground 资源请求。
 * 输出：Agent 执行结果；正式与调试 Agent 由 composition root 分别注入。
 */
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { json, readRequestJson } from '../http.mjs'
import { capabilityStage } from '../mori-agent/infrastructure/logger.mjs'
import { classifyActionResult, validateActionResult } from './action-result-contract.mjs'
import { normalizeMusicAction } from '../mori-agent/agent/state/state.mjs'
import { sessionConstraintsEnabled } from '../mori-agent/agent/state/session-constraints.mjs'
import { loadRecommendationContext, recommendationContextEnabled } from '../mori-agent/music/recommendation/recommendation-context.mjs'

const directory = fileURLToPath(new URL('../mori-agent/playground/', import.meta.url))
const contentTypes = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8' }

export function createAgentRoutes({ productAgent, playgroundAgent, memoryRepository, memoryUserId, postTurnMemoryProcessor, threads, musicKnowledgeLookup, featureStore = null }, env = process.env) {
  const playgroundEnabled = env.NODE_ENV !== 'production'
  const pendingActionResults = new Map()
  const memory = { memoryRepository, memoryUserId, postTurnMemoryProcessor, pendingActionResults, threads, musicKnowledgeLookup, featureStore, env }
  return async function handleAgentRequest(request, response) {
    if (request.method === 'POST' && request.url === '/agent/run') {
      await runAgent(request, response, productAgent, memory)
      return true
    }
    if (request.method === 'POST' && request.url === '/agent/stream') {
      await runAgent(request, response, productAgent, memory, { stream: true })
      return true
    }
    if (request.method === 'POST' && request.url === '/agent/action-result') {
      await storeActionResult(request, response, memory)
      return true
    }
    if (!playgroundEnabled) return false
    if (request.method === 'POST' && request.url === '/agent/playground/run') {
      await runAgent(request, response, playgroundAgent)
      return true
    }
    const files = { '/agent-playground': 'index.html', '/agent-playground/': 'index.html', '/agent-playground/playground.css': 'playground.css', '/agent-playground/playground.js': 'playground.js' }
    const file = files[request.url]
    if (request.method === 'GET' && file) {
      response.writeHead(200, { 'Content-Type': contentTypes[file.split('.').at(-1)], 'Cache-Control': 'no-store' })
      response.end(await readFile(`${directory}${file}`, 'utf8'))
      return true
    }
    return false
  }
}

async function runAgent(request, response, agent, memory = {}, { stream = false } = {}) {
  let input
  const exchangeId = randomUUID()
  const requestId = typeof request.headers['x-mori-request-id'] === 'string' && request.headers['x-mori-request-id'].trim()
    ? request.headers['x-mori-request-id'].trim()
    : null
  const createdAt = new Date().toISOString()
  const archive = memory.memoryRepository?.available && memory.memoryUserId
  let pendingWrite
  try {
    input = await readRequestJson(request)
    const threadId = input?.threadId
    if (threadId !== undefined && (typeof threadId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(threadId))) throw new Error('Invalid threadId')
    if (threadId) delete input.threadId
    const key = threadId && memory.threads ? JSON.stringify([memory.memoryUserId ?? null, threadId]) : null
    let summary = ''
    let seed = []
    let proposalVersion
    if (key) {
      const snapshot = await memory.threads.read(key).catch(() => null)
      if (snapshot?.history.length) {
        // 保留客户端独有的歌曲快照，仅合并同位置、同角色、同正文的消息。
        const recent = snapshot.history.slice(-12)
        input.conversationHistory = recent.map((turn, index) => {
          const local = input.conversationHistory?.at?.(index - recent.length)
          if (local?.role !== turn.role || local.content !== turn.content) return turn
          // 客户端补充讨论焦点。已验收的终态优先于刷新前的本地快照。
          return turn.musicAction ? { ...local, musicAction: turn.musicAction } : local
        })
        summary = snapshot.summary
        proposalVersion = snapshot.proposalVersion
        // 缺失时恢复服务端提议。明确取消优先，刷新前的旧客户端状态也不能复活已消费提议。
        if (input.conversationState === undefined && snapshot.pendingProposal) {
          input.conversationState = { pendingProposal: snapshot.pendingProposal }
        } else if (input.conversationState?.pendingProposal && snapshot.pendingProposal === null) {
          input.conversationState = { ...input.conversationState, pendingProposal: null }
        }
      } else if (Array.isArray(input.conversationHistory)) seed = input.conversationHistory
      // Session 约束以服务端 checkpoint 为准无条件注入：客户端旧状态不能复活
      // 已清除的约束；checkpoint 还没有该 channel（升级前）时才保留客户端值。
      if (sessionConstraintsEnabled(memory.env) && snapshot && snapshot.sessionConstraints !== undefined) {
        input.conversationState = { ...(input.conversationState ?? {}), sessionConstraints: snapshot.sessionConstraints }
      }
    }
    const requestLogRun = { runId: 'pending', capability: 'conversation_agent', promptVersion: 'unknown', model: 'unknown', requestId, exchangeId }
    capabilityStage(requestLogRun, 'agent_route_received', { requestId, exchangeId, threadId: threadId ?? null, userMessage: input?.userMessage, currentTrack: input?.currentTrack ?? null })
    if (archive) pendingWrite = memory.memoryRepository.appendConversationMessage(conversationRecord(input, memory.memoryUserId, exchangeId, 'user', 'pending', createdAt))
      .catch(() => capabilityStage(requestLogRun, 'agent_archive_pending_failed', { exchangeId }))
    const abortController = stream ? new AbortController() : null
    if (stream) {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      response.flushHeaders?.()
      response.write(`data: ${JSON.stringify({ type: 'started', requestId, exchangeId })}\n\n`)
      response.on('close', () => { if (!response.writableEnded) abortController.abort() })
    }
    const emit = (event) => {
      if (stream && !response.destroyed && !response.writableEnded) response.write(`data: ${JSON.stringify({ type: 'progress', event })}\n\n`)
    }
    const result = await agent.execute(input, {
      summary,
      requestId, exchangeId,
      ...(stream ? { signal: abortController.signal, onStreamEvent: emit } : {}),
    })
    const correlatedLogRun = result.meta?.runId ? {
      runId: result.meta.runId, capability: 'conversation_agent', promptVersion: result.meta.version ?? 'unknown', model: result.meta.model ?? 'unknown', requestId, exchangeId,
    } : requestLogRun
    // 未回写的客户端动作会自然过期。每次签发新 Token 前顺手清理，避免只有客户端主动
    // 调用 action-result 时才回收，从而让长期运行的 API 进程积累失效记录。
    if (result.success && result.action && proposalVersion && !abortController?.signal.aborted) {
      const consumed = await memory.threads.consumeProposal(key, proposalVersion)
      if (!consumed) {
        capabilityStage(correlatedLogRun, 'agent_action_cancelled', { actionId: result.action.actionId, reason: 'proposal_version_changed' })
        throw Object.assign(new Error('这条听歌建议已经处理过了。'), { statusCode: 409 })
      }
    }
    // Phase 2 Recommendation Context：只给 RECOMMEND 下发结构化上下文
    // （SEARCH 是用户明确点播，不被偏好/负向过滤改写）。组装失败不
    // 阻断播放，Extension 无 context 时走原排序。
    let recommendationProfileVersion = null
    if (result.success && result.action?.type === 'music_request' && result.action.intent === 'RECOMMEND'
      && memory.memoryRepository?.available && memory.memoryUserId && recommendationContextEnabled(memory.env)) {
      try {
        // 探索 seed 必须等于最终 actionId（决策记录以此关联），
        // dispatchedAction 生成 id 之前先在此定死。
        const actionId = result.action.actionId ?? randomUUID()
        const loaded = await loadRecommendationContext({
          repository: memory.memoryRepository, userId: memory.memoryUserId,
          constraints: result.action.effectiveConstraints ?? null,
          seed: actionId,
          featureStore: memory.featureStore,
          // Phase 4 场景派生用用户时区（结构化信号，非文本猜测）。
          timeZone: typeof input.timeZone === 'string' && input.timeZone ? input.timeZone : 'UTC',
        })
        result.action = { ...result.action, actionId, recommendationContext: loaded.context, profileVersion: loaded.profileVersion }
        recommendationProfileVersion = loaded.profileVersion
        capabilityStage(correlatedLogRun, 'agent_recommendation_context_attached', { exchangeId, profileVersion: loaded.profileVersion, ...loaded.summary })
      } catch (error) {
        capabilityStage(correlatedLogRun, 'agent_recommendation_context_failed', { exchangeId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (result.success && result.action && memory.pendingActionResults) pruneExpiredActionResults(memory.pendingActionResults)
    const actionResultToken = result.success && result.action && memory.pendingActionResults && !abortController?.signal.aborted ? randomUUID() : null
    const action = actionResultToken ? dispatchedAction(result.action) : result.action
    if (actionResultToken) {
      capabilityStage(correlatedLogRun, 'agent_action_dispatched', { actionId: action.actionId, actionType: action.actionType, policyStatus: action.policyStatus, lifecycle: action.lifecycle, executeBefore: action.executeBefore, resultTokenExpiresAt: action.expiresAt, effectiveConstraints: action.parameters?.effectiveConstraints ?? null, constraintsAfter: result.conversationContext?.conversationState?.sessionConstraints ?? null })
      memory.pendingActionResults.set(actionResultToken, {
        key, createdAt, seed,
        exchangeId,
        // 约束请求轮更新：action-result 只确认播放，不回滚也不重算约束。
        sessionConstraints: sessionConstraintsEnabled(memory.env) ? result.conversationContext?.conversationState?.sessionConstraints : undefined,
        profileVersion: recommendationProfileVersion,
        action,
        lifecycle: 'DISPATCHED',
        issuedAt: Date.now(),
        input,
        runId: result.meta?.runId ?? null,
        promptVersion: result.meta?.version ?? 'unknown',
        model: result.meta?.model ?? 'unknown',
        requestId,
        expiresAt: action.expiresAt,
        purgeAt: action.expiresAt + 24 * 60 * 60 * 1000,
      })
    }
    async function archiveTurn() {
      await pendingWrite
      // pending 先保证用户输入可恢复；同一 exchange/role 使用 upsert 收敛为 completed/failed，
      // 避免请求重试制造同一轮的重复对话记录。
      const completedUserMessage = await memory.memoryRepository.appendConversationMessage(conversationRecord(input, memory.memoryUserId, exchangeId, 'user', result.success ? 'completed' : 'failed', createdAt))
      // 有客户端动作时，服务端回复只是 planned 文案。先保存 pending，等 Extension
      // 以同一 exchangeId 回写用户真正看到的最终回复和确认后的歌曲。
      const assistantMessage = result.success && !abortController?.signal.aborted
        ? await memory.memoryRepository.appendConversationMessage(conversationRecord({ ...input, userMessage: result.finalResponse }, memory.memoryUserId, exchangeId, 'assistant', result.action ? 'pending' : 'completed', new Date().toISOString()))
        : null
      const routeLogRun = result.meta?.runId ? correlatedLogRun : null
      if (routeLogRun) capabilityStage(routeLogRun, 'agent_conversation_archived', {
        exchangeId, userMessageId: completedUserMessage?.id ?? null, assistantMessageId: assistantMessage?.id ?? null,
        userMessageStatus: result.success ? 'completed' : 'failed',
        assistantMessageStatus: assistantMessage?.status ?? null, awaitsClientActionResult: Boolean(result.success && result.action),
      })
      if (result.success && result.action && actionResultToken) {
        if (routeLogRun) capabilityStage(routeLogRun, 'agent_post_turn_memory_deferred', { exchangeId, reason: 'awaiting confirmed client action result' })
        return completedUserMessage
      } else if (result.success && memory.postTurnMemoryProcessor && assistantMessage) {
        // 只有用户实际收到的最终回复已归档后才处理 Memory。它是派生任务，失败不撤销原始对话。
        if (routeLogRun) capabilityStage(routeLogRun, 'agent_post_turn_memory_scheduled', { exchangeId, trigger: 'direct_response_archived' })
        const feedback = result.meta?.feedbackOutcome === 'PREPARED' ? result.conversationContext?.conversationState?.musicFeedback?.find(item => item.exchangeId === exchangeId) : null
        void memory.postTurnMemoryProcessor.process({ input, userMessage: completedUserMessage, assistantMessage, agentRunId: result.meta?.runId, feedback }).catch(() => undefined)
      }
    }
    if (archive) {
      // 不阻塞回复。客户端回写须等 planned 落库，以免迟到的 pending 覆盖终态。
      const writing = archiveTurn().catch(() => {
        capabilityStage(correlatedLogRun, 'agent_archive_failed', { exchangeId })
        return null
      })
      if (actionResultToken) memory.pendingActionResults.get(actionResultToken).writing = writing
    }
    // SSE 已发送 200；业务失败通过末帧传递，不能把上游错误记成用户请求错误。
    const statusCode = result.success ? 200 : result.statusCode ?? 400
    capabilityStage(correlatedLogRun, result.success ? 'agent_route_completed' : 'agent_route_failed', {
      requestId, exchangeId, runId: result.meta?.runId ?? null, success: result.success,
      actionType: result.action?.type ?? 'direct_response', actionId: action?.actionId ?? null, httpStatus: stream ? 200 : statusCode,
      resultStatus: statusCode, errorCode: result.errorCode ?? null,
      hasPendingProposal: Boolean(result.conversationContext?.conversationState?.pendingProposal),
      modelCalls: result.meta?.modelCalls ?? null,
      ...(result.error ? { error: result.error } : {}),
    })
    const payload = { ...result, ...(action ? { action } : {}), exchangeId, ...(actionResultToken ? { actionResultToken } : {}) }
    if (key && result.success && !action && !abortController?.signal.aborted) {
      void memory.threads.save(key, input.userMessage, result.finalResponse, createdAt, seed,
        input.playbackState, result.conversationContext?.conversationState?.pendingProposal ?? null, null,
        sessionConstraintsEnabled(memory.env) ? result.conversationContext?.conversationState?.sessionConstraints : undefined)
        .catch(() => capabilityStage(correlatedLogRun, 'agent_history_write_failed', { exchangeId }))
    }
    if (stream) {
      if (!response.destroyed && !response.writableEnded && !abortController.signal.aborted) {
        response.write(`data: ${JSON.stringify({ type: 'result', result: payload })}\n\n`)
        response.end()
      } else if (actionResultToken) {
        memory.pendingActionResults.delete(actionResultToken)
        capabilityStage(correlatedLogRun, 'agent_action_cancelled', { actionId: action.actionId, reason: 'client_disconnected_before_dispatch' })
      }
    } else json(request, response, statusCode, payload)
  } catch (error) {
    if (pendingWrite) void pendingWrite.then(() => memory.memoryRepository.appendConversationMessage(conversationRecord(input, memory.memoryUserId, exchangeId, 'user', 'failed', createdAt))).catch(() => undefined)
    capabilityStage({ runId: 'pending', capability: 'conversation_agent', promptVersion: 'unknown', model: 'unknown', requestId, exchangeId }, 'agent_route_failed', { requestId, exchangeId, success: false, httpStatus: error?.statusCode ?? 400, error: error instanceof Error ? error.message : String(error) })
    const payload = { success: false, error: error instanceof Error ? error.message : 'Invalid request' }
    if (stream && response.headersSent) {
      if (!response.destroyed && !response.writableEnded) {
        response.write(`data: ${JSON.stringify({ type: 'error', ...payload })}\n\n`)
        response.end()
      }
    } else json(request, response, error?.statusCode ?? 400, payload)
  }
}

async function storeActionResult(request, response, memory) {
  let claimed = null
  try {
    const input = await readRequestJson(request)
    const pending = typeof input?.actionResultToken === 'string' ? memory.pendingActionResults.get(input.actionResultToken) : null
    const disposition = classifyActionResult(input, pending)
    if (disposition.kind === 'DUPLICATE') {
      json(request, response, 200, { success: true, duplicate: true }); return
    }
    if (disposition.kind !== 'ACCEPT') {
      if (disposition.kind === 'EXPIRED' && pending) pending.lifecycle = 'EXPIRED'
      json(request, response, disposition.statusCode, { success: false, error: disposition.error }); return
    }
    const issue = validateActionResult(input, pending)
    if (issue) { json(request, response, 400, { success: false, error: issue }); return }
    // 在任何 await 之前认领回写；同一 token 的并发请求不能重复写入归档或触发 Memory。
    pending.lifecycle = 'PROCESSING_RESULT'
    claimed = pending
    const observedTrack = input.observedPlayback?.track ?? null
    // 回写属于原 Agent Run 的后半段，必须沿用签发动作时的版本与关联 ID；即使没有配置
    // Memory Repository，也要记录用户最终看到的文案，才能与 planned response 正确对照。
    const routeLogRun = pending.runId ? {
      runId: pending.runId,
      capability: 'conversation_agent',
      promptVersion: pending.promptVersion,
      model: pending.model,
      requestId: pending.requestId,
      exchangeId: pending.exchangeId,
    } : null
    if (routeLogRun) {
      capabilityStage(routeLogRun, 'agent_action_result_received', { exchangeId: input.exchangeId, actionId: input.actionId, lifecycle: input.lifecycle, outcome: input.outcome, status: input.status, selectedTrack: input.selectedTrack, recommendationEvidence: input.recommendationEvidence ?? null, queryResult: input.queryResult ?? null, currentTrack: observedTrack, observedPlayback: input.observedPlayback, errorCode: input.errorCode ?? null, failedStage: input.failedStage ?? null, diagnostics: input.diagnostics ?? null })
      capabilityStage(routeLogRun, 'agent_user_visible_response', { exchangeId: input.exchangeId, actionId: input.actionId, lifecycle: input.lifecycle, outcome: input.outcome, response: input.finalResponse.trim(), currentTrack: observedTrack })
    }
    if (memory.memoryRepository?.available && memory.memoryUserId) {
      const userMessage = await pending.writing
      const assistantMessage = await memory.memoryRepository.appendConversationMessage(conversationRecord({
        userMessage: input.finalResponse.trim(),
        currentTrack: observedTrack,
        timeZone: input.timeZone,
      }, memory.memoryUserId, input.exchangeId, 'assistant', 'completed', new Date().toISOString()))
      if (routeLogRun) capabilityStage(routeLogRun, 'agent_action_result_archived', { exchangeId: input.exchangeId, userMessageId: userMessage?.id ?? null, assistantMessageId: assistantMessage?.id ?? null, status: input.status, assistantMessageStatus: 'completed' })
      // Phase 2 推荐闭环：决策记录与播放行为事件在终态确认后落库。
      // 失败只记日志不回滚已归档对话（派生数据可由日志对账），重复
      // action-result 已在 classify 阶段短路，表级唯一约束再兜底。
      await recordRecommendationOutcome(memory, pending, input).catch((error) => {
        if (routeLogRun) capabilityStage(routeLogRun, 'agent_recommendation_event_failed', { exchangeId: input.exchangeId, actionId: input.actionId, error: error instanceof Error ? error.message : String(error) })
      })
      if (input.outcome === 'SUCCESS' && memory.postTurnMemoryProcessor && pending.input && userMessage) {
        // 用户表达对应请求前的歌曲，assistant 归档才关联执行后的歌曲。
        const completedInput = pending.input
        if (routeLogRun) capabilityStage(routeLogRun, 'agent_post_turn_memory_scheduled', { exchangeId: input.exchangeId, trigger: 'client_action_result_archived' })
        void memory.postTurnMemoryProcessor.process({ input: completedInput, userMessage, assistantMessage, agentRunId: pending.runId }).catch(() => undefined)
      }
    }
    // Keep the terminal signature until the result token expires. A network retry can then be
    // acknowledged idempotently without archiving the assistant turn or running Memory twice.
    pending.lifecycle = 'SETTLED'
    // 终态已通过幂等校验。暂停、未确认播放和仅选中的候选都不应触发外部查询。
    if (input.outcome === 'SUCCESS' && input.observedPlayback?.isPlaying && observedTrack) {
      void memory.musicKnowledgeLookup?.prefetchBackground?.(observedTrack)
    }
    if (pending.key) {
      // 请求身份与选歌条件来自 token 绑定的计划。只有通过终态校验的客户端观察能说明实际结果。
      const musicAction = normalizeMusicAction({
        ...pending.action, outcome: input.outcome, errorCode: input.errorCode,
        lifecycle: input.outcome === 'TIMEOUT' ? 'TIMED_OUT' : input.outcome === 'CANCELLED' ? 'CANCELLED' : 'SETTLED',
        selectedTrack: input.selectedTrack, observedPlayback: input.observedPlayback,
        recommendationEvidence: input.recommendationEvidence, queryResult: input.queryResult,
        userVisibleReason: input.finalResponse,
      })
      void memory.threads.save(pending.key, pending.input.userMessage, input.finalResponse.trim(), pending.createdAt,
        pending.seed, input.observedPlayback, null, musicAction, pending.sessionConstraints)
        .catch(() => capabilityStage(routeLogRun, 'agent_history_write_failed', { exchangeId: input.exchangeId }))
    }
    pending.resultSignature = disposition.signature
    pending.settledAt = Date.now()
    json(request, response, 200, { success: true })
  } catch (error) {
    if (claimed) claimed.lifecycle = 'DISPATCHED'
    json(request, response, error?.statusCode ?? (claimed ? 503 : 400), { success: false, error: error instanceof Error ? error.message : 'Invalid action result' })
  }
}

/**
 * Phase 2：action-result 终态 -> recommendation_events（系统决策）+
 * listening_events started（实际发生的播放行为），以 recommendation_id
 * (= actionId) 关联。来源区分只用现有确定信号：SEARCH 成功是用户明确
 * 点播（user_search_play），RECOMMEND 成功只是曝光
 * （recommendation_started，权重 0，完整播放由 Extension 跃迁事件
 * 以 agent_selected completed 计 +0.5）；playback_control 不产生
 * 推荐决策，暂停/跳过由 Extension 跃迁事件记录，不在此编造。
 */
async function recordRecommendationOutcome(memory, pending, input) {
  const repository = memory.memoryRepository
  if (pending.action.type !== 'music_request' || typeof repository.recordRecommendationEvent !== 'function') return
  const evidence = input.recommendationEvidence ?? null
  const sessionId = (() => { try { return JSON.parse(pending.key)?.[1] ?? null } catch { return null } })()
  await repository.recordRecommendationEvent({
    recommendationId: input.actionId,
    userId: memory.memoryUserId,
    actionId: input.actionId,
    exchangeId: input.exchangeId,
    sessionId,
    intent: pending.action.intent === 'SEARCH' ? 'SEARCH' : 'RECOMMEND',
    query: pending.action.query ?? '',
    effectiveConstraints: pending.action.parameters?.effectiveConstraints ?? pending.action.effectiveConstraints ?? null,
    profileVersion: pending.profileVersion ?? null,
    candidateCount: evidence?.candidateCount ?? input.diagnostics?.candidateCount ?? null,
    scoringDetails: {
      evidence,
      diagnostics: input.diagnostics ?? null,
      queryResult: input.queryResult ?? null,
      musicQuery: pending.action.parameters?.musicQuery ?? pending.action.musicQuery ?? null,
    },
    selectedTrack: input.selectedTrack ?? null,
    executionResult: {
      outcome: input.outcome,
      errorCode: input.errorCode ?? null,
      failedStage: input.failedStage ?? null,
      observedTrackUri: input.observedPlayback?.track?.uri ?? null,
      isPlaying: input.observedPlayback?.isPlaying ?? null,
    },
    occurredAt: new Date(Number.isFinite(input.settledAt) ? input.settledAt : Date.now()).toISOString(),
  })
  if (input.outcome === 'SUCCESS' && input.selectedTrack && typeof repository.appendListeningEvent === 'function') {
    await repository.appendListeningEvent({
      eventId: randomUUID(),
      userId: memory.memoryUserId,
      type: 'started',
      source: 'agent_selected',
      behaviorKind: pending.action.intent === 'SEARCH' ? 'user_search_play' : 'recommendation_started',
      recommendationId: input.actionId,
      actionId: input.actionId,
      idempotencyKey: `action:${input.actionId}:started`,
      track: input.selectedTrack,
      positionMs: 0,
      durationMs: 0,
      timeZone: typeof input.timeZone === 'string' && input.timeZone ? input.timeZone : 'UTC',
      occurredAt: new Date(Number.isFinite(input.settledAt) ? input.settledAt : Date.now()).toISOString(),
    })
  }
}

function pruneExpiredActionResults(values) {
  for (const [token, value] of values) {
    const now = Date.now()
    if (value.lifecycle === 'PROCESSING_RESULT') continue
    if ((value.purgeAt ?? value.expiresAt) <= now) { values.delete(token); continue }
    if (value.expiresAt <= now && !['SETTLED', 'EXPIRED', 'CANCELLED', 'TIMED_OUT'].includes(value.lifecycle)) {
      value.lifecycle = 'EXPIRED'
      capabilityStage({ runId: value.runId, capability: 'conversation_agent', promptVersion: value.promptVersion, model: value.model, requestId: value.requestId, exchangeId: value.exchangeId }, 'agent_action_expired', { actionId: value.action.actionId, lifecycle: 'EXPIRED', reason: 'result_token_expired_without_terminal_result' })
    }
  }
}

function dispatchedAction(action) {
  const common = { ...action, contractVersion: 2, actionId: action.actionId ?? randomUUID(), policyStatus: 'AUTHORIZED', lifecycle: 'DISPATCHED', executeBefore: Date.now() + 2 * 60 * 1000, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }
  if (action.type === 'playback_control') return { ...common, actionType: 'PLAYBACK_CONTROL', parameters: { command: action.command, ...(action.effectiveConstraints ? { effectiveConstraints: action.effectiveConstraints } : {}) } }
  if (action.intent === 'SEARCH') return { ...common, actionType: 'MUSIC_SEARCH', parameters: { query: action.query, excludeUris: action.excludeUris, ...(action.target ? { target: action.target } : {}), ...(action.task ? { task: action.task } : {}), ...(action.musicQuery ? { musicQuery: action.musicQuery } : {}), ...(action.effectiveConstraints ? { effectiveConstraints: action.effectiveConstraints } : {}) } }
  return { ...common, actionType: 'MUSIC_RECOMMEND', parameters: { query: action.query, excludeUris: action.excludeUris, ...(action.conditions ? { conditions: action.conditions } : {}), ...(action.task ? { task: action.task } : {}), ...(action.musicQuery ? { musicQuery: action.musicQuery } : {}), ...(action.preferredUris ? { preferredUris: action.preferredUris } : {}), ...(action.effectiveConstraints ? { effectiveConstraints: action.effectiveConstraints } : {}), ...(action.recommendationContext ? { recommendationContext: action.recommendationContext, profileVersion: action.profileVersion ?? null } : {}) } }
}
