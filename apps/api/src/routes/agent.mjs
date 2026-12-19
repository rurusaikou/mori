/**
 * 作用：统一承载正式 Agent API 与仅开发环境开放的 Playground 页面/API。
 * 输入：POST /agent/run、POST /agent/playground/run 或 GET /agent-playground 资源请求。
 * 输出：Agent 执行结果；正式与调试 Agent 由 composition root 分别注入。
 */
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { json, readRequestJson } from '../http.mjs'
import { capabilityStage } from '../mori-agent/shared/logger.mjs'
import { classifyActionResult, validateActionResult } from './action-result-contract.mjs'

const directory = fileURLToPath(new URL('../mori-agent/playground/', import.meta.url))
const contentTypes = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8' }

export function createAgentRoutes({ productAgent, playgroundAgent, memoryRepository, memoryUserId, postTurnMemoryProcessor }, env = process.env) {
  const playgroundEnabled = env.NODE_ENV !== 'production'
  const pendingActionResults = new Map()
  return async function handleAgentRequest(request, response) {
    if (request.method === 'POST' && request.url === '/agent/run') {
      await runAgent(request, response, productAgent, { memoryRepository, memoryUserId, postTurnMemoryProcessor, pendingActionResults })
      return true
    }
    if (request.method === 'POST' && request.url === '/agent/stream') {
      await runAgent(request, response, productAgent, { memoryRepository, memoryUserId, postTurnMemoryProcessor, pendingActionResults }, { stream: true })
      return true
    }
    if (request.method === 'POST' && request.url === '/agent/action-result') {
      await storeActionResult(request, response, { memoryRepository, memoryUserId, postTurnMemoryProcessor, pendingActionResults })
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
  try {
    input = await readRequestJson(request)
    const requestLogRun = { runId: 'pending', capability: 'conversation_agent', promptVersion: 'unknown', model: 'unknown', requestId, exchangeId }
    capabilityStage(requestLogRun, 'agent_route_received', { requestId, exchangeId, userMessage: input?.userMessage, currentTrack: input?.currentTrack ?? null })
    if (archive) await memory.memoryRepository.appendConversationMessage(conversationRecord(input, memory.memoryUserId, exchangeId, 'user', 'pending', createdAt))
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
      requestId, exchangeId,
      ...(stream ? { signal: abortController.signal, onStreamEvent: emit } : {}),
    })
    const correlatedLogRun = result.meta?.runId ? {
      runId: result.meta.runId, capability: 'conversation_agent', promptVersion: result.meta.version ?? 'unknown', model: result.meta.model ?? 'unknown', requestId, exchangeId,
    } : requestLogRun
    // 未回写的客户端动作会自然过期。每次签发新 Token 前顺手清理，避免只有客户端主动
    // 调用 action-result 时才回收，从而让长期运行的 API 进程积累失效记录。
    if (result.success && result.action && memory.pendingActionResults) pruneExpiredActionResults(memory.pendingActionResults)
    const actionResultToken = result.success && result.action && memory.pendingActionResults && !abortController?.signal.aborted ? randomUUID() : null
    const action = actionResultToken ? dispatchedAction(result.action) : result.action
    if (actionResultToken) {
      capabilityStage(correlatedLogRun, 'agent_action_dispatched', { actionId: action.actionId, actionType: action.actionType, policyStatus: action.policyStatus, lifecycle: action.lifecycle, executeBefore: action.executeBefore, resultTokenExpiresAt: action.expiresAt })
      memory.pendingActionResults.set(actionResultToken, {
        exchangeId,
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
    if (archive) {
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
        exchangeId, userMessageStatus: result.success ? 'completed' : 'failed',
        assistantMessageStatus: assistantMessage?.status ?? null, awaitsClientActionResult: Boolean(result.success && result.action),
      })
      if (result.success && result.action && actionResultToken) {
        Object.assign(memory.pendingActionResults.get(actionResultToken), { input, userMessage: completedUserMessage })
        if (routeLogRun) capabilityStage(routeLogRun, 'agent_post_turn_memory_deferred', { exchangeId, reason: 'awaiting confirmed client action result' })
      } else if (result.success && memory.postTurnMemoryProcessor && assistantMessage) {
        // 只有用户实际收到的最终回复已归档后才处理 Memory。它是派生任务，失败不撤销原始对话。
        if (routeLogRun) capabilityStage(routeLogRun, 'agent_post_turn_memory_scheduled', { exchangeId, trigger: 'direct_response_archived' })
        void memory.postTurnMemoryProcessor.process({ input, userMessage: completedUserMessage, assistantMessage, agentRunId: result.meta?.runId }).catch(() => undefined)
      }
    }
    capabilityStage(correlatedLogRun, result.success ? 'agent_route_completed' : 'agent_route_failed', {
      requestId, exchangeId, runId: result.meta?.runId ?? null, success: result.success,
      actionType: result.action?.type ?? 'direct_response', actionId: action?.actionId ?? null, httpStatus: result.success ? 200 : 400,
      modelCalls: result.meta?.modelCalls ?? null,
      ...(result.error ? { error: result.error } : {}),
    })
    const payload = { ...result, ...(action ? { action } : {}), exchangeId, ...(actionResultToken ? { actionResultToken } : {}) }
    if (stream) {
      if (!response.destroyed && !response.writableEnded && !abortController.signal.aborted) {
        response.write(`data: ${JSON.stringify({ type: 'result', result: payload })}\n\n`)
        response.end()
      } else if (actionResultToken) {
        memory.pendingActionResults.delete(actionResultToken)
        capabilityStage(correlatedLogRun, 'agent_action_cancelled', { actionId: action.actionId, reason: 'client_disconnected_before_dispatch' })
      }
    } else json(request, response, result.success ? 200 : 400, payload)
  } catch (error) {
    if (archive && input) await memory.memoryRepository.appendConversationMessage(conversationRecord(input, memory.memoryUserId, exchangeId, 'user', 'failed', createdAt)).catch(() => undefined)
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
      const assistantMessage = await memory.memoryRepository.appendConversationMessage(conversationRecord({
        userMessage: input.finalResponse.trim(),
        currentTrack: observedTrack,
        timeZone: input.timeZone,
      }, memory.memoryUserId, input.exchangeId, 'assistant', 'completed', new Date().toISOString()))
      if (routeLogRun) capabilityStage(routeLogRun, 'agent_action_result_archived', { exchangeId: input.exchangeId, status: input.status, assistantMessageStatus: 'completed' })
      if (input.outcome === 'SUCCESS' && memory.postTurnMemoryProcessor && pending.input && pending.userMessage) {
        // 用户表达对应请求前的歌曲，assistant 归档才关联执行后的歌曲。
        const completedInput = pending.input
        if (routeLogRun) capabilityStage(routeLogRun, 'agent_post_turn_memory_scheduled', { exchangeId: input.exchangeId, trigger: 'client_action_result_archived' })
        void memory.postTurnMemoryProcessor.process({ input: completedInput, userMessage: pending.userMessage, assistantMessage, agentRunId: pending.runId }).catch(() => undefined)
      }
    }
    // Keep the terminal signature until the result token expires. A network retry can then be
    // acknowledged idempotently without archiving the assistant turn or running Memory twice.
    pending.lifecycle = 'SETTLED'
    pending.resultSignature = disposition.signature
    pending.settledAt = Date.now()
    json(request, response, 200, { success: true })
  } catch (error) {
    if (claimed) claimed.lifecycle = 'DISPATCHED'
    json(request, response, error?.statusCode ?? (claimed ? 503 : 400), { success: false, error: error instanceof Error ? error.message : 'Invalid action result' })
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

function conversationRecord(input, userId, exchangeId, role, status, createdAt) {
  const track = input.currentTrack
    ? { uri: input.currentTrack.uri ?? `local:${input.currentTrack.artist}:${input.currentTrack.title}`, title: input.currentTrack.title, artist: input.currentTrack.artist }
    : null
  return { userId, exchangeId, role, status, content: input.userMessage, track, timeZone: input.timeZone ?? 'UTC', createdAt }
}

function dispatchedAction(action) {
  const common = { ...action, contractVersion: 2, actionId: action.actionId ?? randomUUID(), policyStatus: 'AUTHORIZED', lifecycle: 'DISPATCHED', executeBefore: Date.now() + 2 * 60 * 1000, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }
  if (action.type === 'playback_control') return { ...common, actionType: 'PLAYBACK_CONTROL', parameters: { command: action.command } }
  if (action.intent === 'SEARCH') return { ...common, actionType: 'MUSIC_SEARCH', parameters: { query: action.query, excludeUris: action.excludeUris, ...(action.target ? { target: action.target } : {}), ...(action.task ? { task: action.task } : {}), ...(action.musicQuery ? { musicQuery: action.musicQuery } : {}) } }
  return { ...common, actionType: 'MUSIC_RECOMMEND', parameters: { query: action.query, excludeUris: action.excludeUris, ...(action.conditions ? { conditions: action.conditions } : {}), ...(action.task ? { task: action.task } : {}), ...(action.musicQuery ? { musicQuery: action.musicQuery } : {}), ...(action.preferredUris ? { preferredUris: action.preferredUris } : {}) } }
}
