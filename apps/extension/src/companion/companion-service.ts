/**
 * 作用：连接 Mori Agent 对话服务，并提供断网 fallback 和音乐瞬间持久化逻辑。
 * 输入：用户文本、当前 PlaybackState，以及 ExtensionStorage 中的历史数据。
 * 输出：更新后的 ConversationMessage 或 MusicMemory 列表，并写入本地存储。
 */
import { EMPTY_CONVERSATION_STATE, type ConversationMessage, type ConversationState, type MusicMemory, type MusicActionExecution, type MusicSearchTarget, type MusicRecommendationConditions, type MusicQuery, type MusicTask, type MusicMomentInput, type MusicTrack, type PlaybackState, type RecommendationContext, type SessionConstraints } from '@mori/domain'
import { extensionStorage } from '../storage/extension-storage'
import type { PendingAgentActionResult } from '../storage/extension-storage'
import { syncMoment } from './memory-client'
import { logError, logInfo } from '../background/logger'
import { completedActionResponse, failedActionResponse } from './action-response.mjs'

const musicMoods = new Set(['calm', 'happy', 'healing', 'moved', 'nostalgic', 'low'])

const GREETING_ID = 'mori-welcome'

export async function getCompanionData() {
  await flushPendingAgentActionResults()
  const now = new Date()
  const [storedMessages, memories, storedState] = await Promise.all([extensionStorage.getConversation(), extensionStorage.getMemories(), extensionStorage.getConversationState()])
  const messages = storedMessages.filter((message) => message.text?.trim() && isSameLocalDay(message.createdAt, now))
  // 浏览器只缓存当天会话。历史事实已经由服务端按自然日归档，不再回填聊天窗口。
  // 没有 createdAt 的旧版消息无法可靠判断日期，因此升级后也按历史消息清理。
  if (messages.length !== storedMessages.length) await extensionStorage.setConversation(messages)
  const localDate = localDateKey(now)
  // 本地反馈仅供本会话选歌。跨日偏好必须经过服务端确认，不能从旧状态直接带入。
  const newDayState = { ...EMPTY_CONVERSATION_STATE }
  const conversationState = storedState?.localDate === localDate ? storedState.state : newDayState
  if (storedState && storedState.localDate !== localDate) await extensionStorage.setConversationState({ localDate, state: newDayState })
  return { messages: messages.length ? messages : [greeting(now)], memories, conversationState, localDate,
    threadId: storedState?.localDate === localDate ? storedState.threadId : undefined }
}

export async function sendCompanionMessage(
  text: string,
  playback: PlaybackState,
  executeAction?: (request: AgentClientAction) => Promise<MusicActionExecution>,
  onUserStored?: (messages: ConversationMessage[]) => Promise<void>,
  requestId?: string,
  onStreamEvent?: (event: AgentStreamEvent) => void,
) {
  const value = text.trim()
  if (!value) throw new Error('请输入想和 Mori 说的话')
  const { messages, memories, conversationState, localDate, threadId = crypto.randomUUID() } = await getCompanionData()
  await extensionStorage.setConversationState({ localDate, threadId, state: conversationState })
  const userMessage: ConversationMessage = { id: crypto.randomUUID(), role: 'user', text: value, createdAt: new Date().toISOString(), playbackTrack: playback.track }
  // Persist the user's turn before waiting for a potentially slow local model. This makes the
  // message survive chat-tab unmounts, page navigation and service-worker suspension.
  const messagesWithUser = [...messages, userMessage].slice(-100)
  await extensionStorage.setConversation(messagesWithUser)
  await onUserStored?.(messagesWithUser)
  logInfo('conversation', 'conversation_user_message_stored', { requestId: requestId ?? null, userMessageId: userMessage.id, text: value })

  const agentResult = await requestAgentReply(value, playback, messages, memories, conversationState, threadId, requestId, onStreamEvent)
  let reply = agentResult.reply
  let replyTrack = playback.track
  let execution: MusicActionExecution | null = null
  if (agentResult.action) {
    try {
      if (!executeAction) throw new Error('客户端未提供动作执行能力')
      validateV2Action(agentResult.action)
      if (Date.now() >= (agentResult.action.executeBefore ?? 0)) {
        execution = { outcome: 'TIMEOUT', selectedTrack: null, observedPlayback: null, errorCode: 'ACTION_EXPIRED', failedStage: 'AUTHORIZATION', diagnostics: { retryable: false } }
      } else if (agentResult.action.type === 'music_request' && agentResult.action.intent === 'RECOMMEND') {
        // 本会话最近成功的选歌才用于降权。task 只描述检索范围，不能证明播放成功。
        const recentUris = messages.slice().reverse().flatMap(({ musicAction }) =>
          musicAction?.outcome === 'SUCCESS' && musicAction.selectedTrack?.uri ? [musicAction.selectedTrack.uri] : [])
        execution = await executeAction({ ...agentResult.action, recentUris })
      } else execution = await executeAction(agentResult.action)
    } catch (error) {
      execution = { outcome: 'EXECUTION_FAILED', selectedTrack: null, observedPlayback: null, errorCode: 'CLIENT_EXECUTION_FAILED', failedStage: 'AUTHORIZATION', diagnostics: { retryable: false } }
      logError('conversation', 'agent_action_execution_failed', error, { requestId: requestId ?? null, actionId: agentResult.action.actionId ?? null })
    }
    // 缺少新观察时保留 unknown，而不是将请求前的歌曲伪装成本轮已确认结果。
    replyTrack = execution.observedPlayback?.track ?? null
    reply = execution.outcome === 'SUCCESS' || execution.outcome === 'NO_MATCH'
      ? completedActionResponse(agentResult.action, execution.outcome === 'SUCCESS' ? replyTrack : null, execution)
      : failedActionResponse(agentResult.action, execution)
    logInfo('conversation', 'agent_action_execution_result', { effectiveConstraints: agentResult.action.effectiveConstraints ?? null, actionId: agentResult.action.actionId ?? null, agentRunId: agentResult.action.agentRunId ?? null, outcome: execution.outcome, selectedTrack: execution.selectedTrack, observedPlayback: execution.observedPlayback, queryResult: execution.queryResult ?? null, errorCode: execution.errorCode ?? null, failedStage: execution.failedStage ?? null, diagnostics: execution.diagnostics ?? null })
  }
  const changedMusic = execution?.outcome === 'SUCCESS' && agentResult.action && (agentResult.action.type === 'music_request' || ['NEXT', 'PREVIOUS'].includes(agentResult.action.command))
  const discussionTrack = changedMusic ? replyTrack : agentResult.conversationContext?.targetTrack ?? null
  const moriMessage: ConversationMessage = { id: crypto.randomUUID(), role: 'mori', text: reply, createdAt: new Date().toISOString(), playbackTrack: replyTrack, discussionTrack }
  if (execution && agentResult.action?.actionId) {
    const action = agentResult.action
    moriMessage.musicAction = {
      actionId: action.actionId!, type: action.type, policyStatus: 'AUTHORIZED',
      lifecycle: execution.outcome === 'TIMEOUT' ? 'TIMED_OUT' : execution.outcome === 'CANCELLED' ? 'CANCELLED' : 'SETTLED',
      ...(action.type === 'music_request' ? { intent: action.intent, query: action.query, ...(action.task ? { task: action.task } : {}) } : { command: action.command }),
      outcome: execution.outcome, errorCode: execution.errorCode, userVisibleReason: reply,
      failedStage: execution.failedStage,
      selectedTrack: execution.selectedTrack, observedPlayback: execution.observedPlayback,
      recommendationEvidence: execution.recommendationEvidence,
      ...(action.type === 'music_request' && action.musicQuery ? { musicQuery: action.musicQuery } : {}),
      ...(execution.queryResult ? { queryResult: execution.queryResult } : {}),
    }
  }
  // Bound local history so long-lived profiles do not grow chrome.storage indefinitely before a
  // server-side conversation store exists.
  const next = [...messagesWithUser, moriMessage].slice(-100)
  await extensionStorage.setConversation(next)
  const nextConversationState: ConversationState = {
    ...(agentResult.conversationContext?.conversationState ?? conversationState),
    sessionConstraints: agentResult.conversationContext?.conversationState && 'sessionConstraints' in agentResult.conversationContext.conversationState
      ? agentResult.conversationContext.conversationState.sessionConstraints
      : conversationState.sessionConstraints ?? null,
    lastUserMessage: value,
    lastAssistantMessage: reply,
    ...(moriMessage.musicAction?.type === 'music_request' && moriMessage.musicAction.selectedTrack ? { lastMusicSelection: moriMessage.musicAction } : {}),
    ...(execution && agentResult.action ? { lastActionResult: {
      actionId: agentResult.action.actionId ?? null,
      tool: agentResult.action.type === 'playback_control' ? 'playback_control' : agentResult.action.intent === 'SEARCH' ? 'search_music' : 'recommend_music',
      status: ['SUCCESS', 'NO_MATCH'].includes(execution.outcome) ? 'SUCCEEDED' : 'FAILED',
      outcome: execution.outcome, ...(execution.errorCode ? { errorCode: execution.errorCode } : {}),
      ...(execution.failedStage ? { failedStage: execution.failedStage } : {}),
      userVisibleReason: reply, observedAt: Date.now(),
    } } : {}),
  }
  if (execution && agentResult.action && nextConversationState.musicTask?.status === 'ACTION_CREATED') {
    nextConversationState.musicTask = {...nextConversationState.musicTask, status: execution.outcome === 'SUCCESS' ? 'COMPLETED' : execution.outcome === 'CANCELLED' ? 'CANCELLED' : 'FAILED'}
  }
  if (execution && agentResult.action?.type === 'music_request' && agentResult.action.musicQuery) {
    const previous = agentResult.conversationContext?.conversationState?.activeMusicRequest && 'taskId' in agentResult.conversationContext.conversationState.activeMusicRequest ? agentResult.conversationContext.conversationState.activeMusicRequest : null
    nextConversationState.activeMusicRequest = {
      taskId: previous?.taskId ?? agentResult.action.actionId ?? crypto.randomUUID(),
      intent: agentResult.action.intent,
      queryText: agentResult.action.query,
      query: agentResult.action.musicQuery,
      selectedUris: [...new Set([...(previous?.selectedUris ?? []), ...(execution.selectedTrack?.uri ? [execution.selectedTrack.uri] : [])])].slice(-100),
      rejectedUris: [...new Set([...(previous?.rejectedUris ?? []), ...agentResult.action.musicQuery.exclusions.uris])].slice(-100),
      lastResult: execution.queryResult ?? null,
      status: execution.queryResult?.satisfaction === 'SATISFIED' && execution.outcome === 'SUCCESS' ? 'SATISFIED'
        : ['UNSATISFIED','UNVERIFIABLE'].includes(execution.queryResult?.satisfaction ?? '') ? 'UNSATISFIED' : 'ACTIVE',
      updatedAt: Date.now(),
    }
  }
  await extensionStorage.setConversationState({ localDate, threadId, state: nextConversationState })
  if (agentResult.action?.actionId && agentResult.exchangeId && execution) {
    await reportAgentActionResult({
      exchangeId: agentResult.exchangeId,
      runId: agentResult.action.agentRunId ?? '',
      actionResultToken: agentResult.actionResultToken ?? '',
      finalResponse: reply,
      actionId: agentResult.action.actionId,
      resultVersion: 1,
      lifecycle: execution.outcome === 'TIMEOUT' ? 'TIMED_OUT' : execution.outcome === 'CANCELLED' ? 'CANCELLED' : 'SETTLED',
      settledAt: Date.now(),
      ...execution,
      currentTrack: execution.observedPlayback?.track ?? null,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    })
  }
  return next
}

export async function saveMusicMemory(playback: PlaybackState, input: MusicMomentInput) {
  // Runtime messages can be forged or originate from an older content bundle. Enforce the
  // persistence invariant here as well as in the UI so a Moment can never store an unknown mood.
  if (!input || !musicMoods.has(input.mood)) throw new Error('请选择此刻的心情')
  const memories = await extensionStorage.getMemories()
  const note = input.note?.trim().slice(0, 80)
  const memory: MusicMemory = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    note: note || (playback.track ? `记住和 Mori 一起听《${playback.track.title}》的这一刻。` : '记住这一刻。'),
    mood: input.mood,
    track: playback.track,
  }
  // Memories are user-triggered but still bounded locally; future export/sync can replace this
  // limit without changing the UI contract.
  const next = [memory, ...memories].slice(0, 200)
  await extensionStorage.setMemories(next)
  // 本地写入保证即时 UI；服务端是长期 Memory 事实库。网络失败不应让“记录瞬间”看起来失败。
  void syncMoment(memory).catch((error) => logError('memory', 'moment_sync_failed', error, { id: memory.id }))
  return next
}

async function requestAgentReply(
  userMessage: string,
  playback: PlaybackState,
  messages: ConversationMessage[],
  memories: MusicMemory[],
  conversationState: ConversationState,
  threadId: string,
  requestId?: string,
  onStreamEvent?: (event: AgentStreamEvent) => void,
) {
  const apiBaseUrl = (await extensionStorage.getApiBaseUrl()).replace(/\/$/, '')
  try {
    logInfo('conversation', 'agent_http_request_started', {
      requestId: requestId ?? null, text: userMessage, topic: conversationState.activeTopic,
      entityCount: conversationState.entities.length, factCount: conversationState.facts.length,
      unresolvedContext: conversationState.unresolvedContext,
    })
    const requestBody = JSON.stringify({
        threadId,
        userMessage,
        // Only the fields needed for conversation are sent. Spotify identifiers and artwork stay
        // inside the extension because the Agent has no reason to receive them.
        currentTrack: playback.track ? { uri: playback.track.uri, isrc: playback.track.isrc, title: playback.track.title, artist: playback.track.artist } : null,
        playbackState: {
          status: playback.track ? (playback.isPlaying ? 'playing' : 'paused') : 'none',
          currentTrack: playback.track ? { uri: playback.track.uri, isrc: playback.track.isrc, title: playback.track.title, artist: playback.track.artist } : null,
          previousTrack: compactTrack(playback.previousTrack),
          availability: playback.availability,
        },
        worldState: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' },
        conversationHistory: messages
          .filter((message) => message.id !== GREETING_ID && message.text?.trim())
          .slice(-12)
          .map((message) => ({
            role: message.role === 'mori' ? 'assistant' : 'user',
            content: message.text.trim(),
            playbackTrack: compactTrack(message.playbackTrack ?? message.track),
            discussionTrack: compactTrack(message.discussionTrack),
            ...(message.musicAction ? { musicAction: message.musicAction } : {}),
          })),
        // Late confirmation of Mori's chosen URI can advance playback focus, but a general
        // playback change must not erase an explicitly discussed older song.
        conversationFocus: compactTrack((() => {
          const last = messages.findLast((message) => message.role === 'mori')
          const selection = conversationState.lastMusicSelection
          if (selection?.outcome === 'TIMEOUT' && selection.selectedTrack?.uri === playback.track?.uri && playback.isPlaying
            && (!last?.discussionTrack || last.discussionTrack.uri === last.playbackTrack?.uri)) return playback.track
          return last?.discussionTrack
        })()),
        conversationState,
        // Moment remains user-created product data, never an Agent action. The Agent receives only
        // short searchable summaries, not the complete stored track object.
        fakeMemory: memories.slice(0, 50).map((memory) => ({
          id: memory.id,
          content: memory.note,
          context: memory.track ? `${memory.track.title} · ${memory.track.artist}` : memory.createdAt,
        })),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      })
    const requestHeaders = { 'Content-Type': 'application/json', 'X-Mori-Request-ID': requestId ?? '' }
    let response = await fetch(`${apiBaseUrl}/agent/stream`, {
      method: 'POST',
      headers: { ...requestHeaders, 'Accept': 'text/event-stream' },
      body: requestBody,
    })
    if (response.status === 404) {
      response = await fetch(`${apiBaseUrl}/agent/run`, {
        method: 'POST', headers: requestHeaders, body: requestBody,
      })
    }
    let result: AgentRunResponse
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      onStreamEvent?.({ phase: 'started' })
      result = await readAgentEventStream(response, onStreamEvent)
    } else result = await response.json() as AgentRunResponse
    if (!result.success && (result.statusCode === 502 || result.statusCode === 504)) {
      logError('conversation', 'agent_http_request_failed', new Error(result.errorCode), { requestId, statusCode: result.statusCode })
      return { reply: '刚才那条我没能回完，你愿意再试一次吗？' }
    }
    if (!response.ok || !result.success || !result.finalResponse?.trim()) throw new Error(result.error || `Agent HTTP ${response.status}`)
    if (result.action && (!result.action.actionId || !result.actionResultToken || !result.exchangeId || !result.meta?.runId || !Number.isFinite(result.action.executeBefore))) throw new Error('Agent Action Contract 不完整，请同步升级 API 与 Extension')
    logInfo('conversation', 'agent_http_request_completed', { requestId: requestId ?? null, exchangeId: result.exchangeId ?? null, agentRunId: result.meta?.runId ?? null, httpStatus: response.status, actionType: result.action?.type ?? 'direct_response' })
    return {
      reply: result.finalResponse.trim(),
      action: result.action ? { ...result.action, agentRunId: result.meta?.runId, promptVersion: result.meta?.version } : undefined,
      conversationContext: result.conversationContext,
      exchangeId: result.exchangeId,
      actionResultToken: result.actionResultToken,
    }
  } catch (error) {
    logError('conversation', 'agent_http_request_failed', error, { requestId: requestId ?? null })
    // Do not imitate an intelligent answer after an outage: a transparent, track-aware fallback
    // avoids the repetitive canned question that previously confused users.
    const modelDidNotFinish = error instanceof Error && /Structured Output|输出额度|响应未完成/.test(error.message)
    if (modelDidNotFinish) return { reply: '本地模型这次没有完成回复。你可以再试一次，或在设置中换用更快的模型。' }
    return { reply: playback.track
      ? `我暂时连不上理解服务，但还在陪你听《${playback.track.title}》。连接恢复后，我再认真回答你。`
      : '我暂时连不上理解服务，但我还在。连接恢复后，我们再继续聊。' }
  }
}

async function readAgentEventStream(response: Response, onStreamEvent?: (event: AgentStreamEvent) => void): Promise<AgentRunResponse> {
  if (!response.body) throw new Error('Agent 流响应没有 Body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let result: AgentRunResponse | null = null
  const consume = (block: string) => {
    const data = block.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
    if (!data) return
    const event = JSON.parse(data) as { type: string; event?: AgentStreamProgress; result?: AgentRunResponse; error?: string }
    if (event.type === 'started') onStreamEvent?.({ phase: 'started' })
    if (event.type === 'progress' && event.event) {
      const progress = event.event as { type: 'delta' | 'reset' | 'tool_start'; text?: string; name?: string }
      onStreamEvent?.({ phase: progress.type, text: progress.text, toolName: progress.name })
    }
    if (event.type === 'result' && event.result) result = event.result
    if (event.type === 'error') throw new Error(event.error || 'Agent 流请求失败')
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done })
      let boundary
      while ((boundary = buffer.search(/\r?\n\r?\n/u)) !== -1) {
        consume(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/u, '')
      }
      if (done) break
    }
    if (buffer.trim()) consume(buffer)
  } finally {
    reader.releaseLock()
  }
  if (!result) throw new Error('Agent 流结束时没有最终结果')
  return result
}

async function reportAgentActionResult(input: PendingAgentActionResult) {
  if (!input.runId || !input.actionResultToken) return
  const result = await sendAgentActionResult(input)
  if (result !== 'retry') return
  const pending = await extensionStorage.getPendingAgentActionResults()
  await extensionStorage.setPendingAgentActionResults([input, ...pending.filter((item) => item.exchangeId !== input.exchangeId)].slice(0, 20))
}

async function flushPendingAgentActionResults() {
  const pending = await extensionStorage.getPendingAgentActionResults()
  if (!pending.length) return
  const remaining: PendingAgentActionResult[] = []
  for (const item of pending) if (await sendAgentActionResult(item) === 'retry') remaining.push(item)
  await extensionStorage.setPendingAgentActionResults(remaining)
}

async function sendAgentActionResult(input: PendingAgentActionResult) {
  const apiBaseUrl = (await extensionStorage.getApiBaseUrl()).replace(/\/$/, '')
  try {
    const response = await fetch(`${apiBaseUrl}/agent/action-result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (response.ok) return 'sent' as const
    // 4xx 表示 token/请求已经无效，继续重试只会制造永久队列；5xx 才保留等待恢复。
    if (response.status >= 400 && response.status < 500) return 'drop' as const
    throw new Error(`Agent action result HTTP ${response.status}`)
  } catch (error) {
    // 本地对话已经保存成功；调用方把回写放入持久待同步队列，连接恢复后重试。
    logError('conversation', 'agent_action_result_sync_failed', error, { requestId: input.exchangeId, exchangeId: input.exchangeId, agentRunId: input.runId })
    return 'retry' as const
  }
}

function compactTrack(track: MusicTrack | null | undefined) {
  return track ? { uri: track.uri, isrc: track.isrc, title: track.title, artist: track.artist, album: track.album, releaseDate: track.releaseDate } : null
}

export type MusicRequestAction = {
  type: 'music_request'
  contractVersion?: 2
  actionId?: string
  expiresAt?: number
  executeBefore?: number
  intent: 'SEARCH' | 'RECOMMEND'
  query: string
  excludeUris: string[]
  target?: MusicSearchTarget
  conditions?: MusicRecommendationConditions
  task?: MusicTask
  musicQuery?: MusicQuery
  preferredUris?: string[]
  effectiveConstraints?: SessionConstraints
  recommendationContext?: RecommendationContext
  profileVersion?: number | null
  recentUris?: string[]
  agentRunId?: string
  promptVersion?: string
  actionType?: 'MUSIC_SEARCH' | 'MUSIC_RECOMMEND'
  parameters?: { query: string; excludeUris: string[]; target?: MusicSearchTarget; conditions?: MusicRecommendationConditions; task?: MusicTask; musicQuery?: MusicQuery; preferredUris?: string[]; effectiveConstraints?: SessionConstraints; recommendationContext?: RecommendationContext; profileVersion?: number | null }
}
type PlaybackControlAction = { contractVersion?: 2; actionId?: string; expiresAt?: number; executeBefore?: number; type: 'playback_control'; command: 'PAUSE' | 'RESUME' | 'NEXT' | 'PREVIOUS'; effectiveConstraints?: SessionConstraints; agentRunId?: string; promptVersion?: string; actionType?: 'PLAYBACK_CONTROL'; parameters?: { command: 'PAUSE' | 'RESUME' | 'NEXT' | 'PREVIOUS'; effectiveConstraints?: SessionConstraints } }
export type AgentClientAction = MusicRequestAction | PlaybackControlAction
type AgentRunResponse = {
  statusCode?: number
  errorCode?: string
  success?: boolean
  finalResponse?: string
  error?: string
  action?: AgentClientAction
  conversationContext?: { targetTrack: MusicTrack | null; resolution: { source: string; resolved: boolean; confidence: number; referenceType: string | null }; conversationState?: ConversationState | null }
  exchangeId?: string
  actionResultToken?: string
  meta?: { runId?: string; version?: string }
}
export type AgentStreamEvent = { phase: 'started' | 'delta' | 'reset' | 'tool_start' | 'complete'; text?: string; toolName?: string }
type AgentStreamProgress = { type: 'delta' | 'reset' | 'tool_start'; text?: string; name?: string }

function validateV2Action(action: AgentClientAction) {
  if (action.contractVersion !== 2) return
  if (action.type === 'playback_control') {
    if (action.actionType !== 'PLAYBACK_CONTROL' || action.parameters?.command !== action.command || Object.keys(action.parameters ?? {}).some((key) => !['command', 'effectiveConstraints'].includes(key)) || JSON.stringify(action.parameters?.effectiveConstraints ?? null) !== JSON.stringify(action.effectiveConstraints ?? null)) throw new Error('播放控制 Action Contract 无效')
    return
  }
  const expected = action.intent === 'SEARCH' ? 'MUSIC_SEARCH' : 'MUSIC_RECOMMEND'
  if (action.actionType !== expected || action.parameters?.query !== action.query || !Array.isArray(action.parameters?.excludeUris)) throw new Error('音乐请求 Action Contract 无效')
  const allowed = action.intent === 'SEARCH' ? ['query', 'excludeUris', 'target', 'task', 'musicQuery', 'effectiveConstraints'] : ['query', 'excludeUris', 'conditions', 'task', 'musicQuery', 'preferredUris', 'effectiveConstraints', 'recommendationContext', 'profileVersion']
  if (JSON.stringify(action.parameters.effectiveConstraints ?? null) !== JSON.stringify(action.effectiveConstraints ?? null)) throw new Error('音乐请求 Action Contract 无效')
  if (JSON.stringify(action.parameters.recommendationContext ?? null) !== JSON.stringify(action.recommendationContext ?? null)) throw new Error('音乐请求 Action Contract 无效')
  if ((action.parameters.profileVersion ?? null) !== (action.profileVersion ?? null)) throw new Error('音乐请求 Action Contract 无效')
  if (Object.keys(action.parameters).some((key) => !allowed.includes(key))) throw new Error('音乐请求 Action 参数包含无效字段')
}

function greeting(now: Date): ConversationMessage {
  // 每个本地自然日都从同一个开放式问题开始，既建立稳定的陪伴仪式，也避免在用户
  // 尚未播放音乐时预设音乐话题。跨日过滤由 getCompanionData 负责。
  return { id: GREETING_ID, role: 'mori', text: '今天心情怎么样？', createdAt: now.toISOString() }
}

function isSameLocalDay(value: string | undefined, now: Date) {
  if (!value) return false
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return false
  return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
}

function localDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
