/** 验证客户端动作使用同一 exchangeId 将 planned 归档收敛为用户实际看到的最终回复。 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createAgentRoutes } from '../../src/routes/agent.mjs'
import { createMoriAgent } from '../../src/mori-agent/agent/runtime/index.mjs'
import { createThreadHistory } from '../../src/mori-agent/memory/archive/thread-history.mjs'
import { recentCapabilityLogs } from '../../src/mori-agent/infrastructure/logger.mjs'

test('archives a client action as pending and replaces it with the confirmed final response', async () => {
  const writes = []
  const processed = []
  const repository = { available: true, appendConversationMessage: async (value) => { writes.push(value); return value } }
  const productAgent = { execute: async () => ({
    success: true,
    finalResponse: '正在切换。',
    action: { type: 'playback_control', command: 'NEXT' },
    meta: { runId: 'run-1', version: 'mori-agent-v1.1', model: 'decision-model' },
  }) }
  const threads = createThreadHistory()
  const threadId = crypto.randomUUID()
  const key = JSON.stringify(['user-1', threadId])
  const prefetched = []
  const route = createAgentRoutes({ threads, musicKnowledgeLookup: { prefetchBackground: track => prefetched.push(track.uri) }, productAgent, playgroundAgent: productAgent, memoryRepository: repository, memoryUserId: 'user-1', postTurnMemoryProcessor: { process: async (value) => { processed.push(value) } } })
  const initial = await call(route, '/agent/run', { threadId, userMessage: '切歌', currentTrack: { uri: 'spotify:track:a', title: 'A', artist: '歌手 A' }, timeZone: 'Asia/Tokyo' })
  assert.equal(await threads.read(key), undefined)

  assert.equal(initial.status, 200)
  assert.match(initial.body.exchangeId, /^[0-9a-f-]{36}$/u)
  assert.match(initial.body.actionResultToken, /^[0-9a-f-]{36}$/u)
  assert.match(initial.body.action.actionId, /^[0-9a-f-]{36}$/u)
  assert.equal(initial.body.action.contractVersion, 2)
  assert.equal(initial.body.action.actionType, 'PLAYBACK_CONTROL')
  assert.deepEqual(initial.body.action.parameters, { command: 'NEXT' })
  assert.equal(initial.body.action.lifecycle, 'DISPATCHED')
  assert.equal(writes.find((item) => item.role === 'assistant').status, 'pending')
  assert.equal(writes.find((item) => item.role === 'assistant').content, '正在切换。')

  const rejected = await call(route, '/agent/action-result', {
    exchangeId: initial.body.exchangeId,
    runId: 'run-1',
    actionResultToken: '00000000-0000-4000-8000-000000000000',
    finalResponse: '伪造结果', status: 'COMPLETED', currentTrack: null, timeZone: 'Asia/Tokyo',
  })
  assert.equal(rejected.status, 400)

  const confirmedPayload = {
    exchangeId: initial.body.exchangeId,
    runId: 'run-1',
    actionResultToken: initial.body.actionResultToken,
    actionId: initial.body.action.actionId, resultVersion: 1, lifecycle: 'SETTLED', outcome: 'SUCCESS', selectedTrack: null,
    observedPlayback: { track: { uri: 'spotify:track:b', title: 'B', artist: '歌手 B' }, isPlaying: true, observedAt: Date.now() },
    settledAt: Date.now(),
    finalResponse: '切到下一首。',
    status: 'COMPLETED',
    currentTrack: { uri: 'spotify:track:b', title: 'B', artist: '歌手 B' },
    timeZone: 'Asia/Tokyo',
  }
  const confirmed = await call(route, '/agent/action-result', confirmedPayload)
  assert.equal(confirmed.status, 200)
  const duplicate = await call(route, '/agent/action-result', confirmedPayload)
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.body.duplicate, true)
  assert.deepEqual(prefetched, ['spotify:track:b'])
  assert.deepEqual((await threads.read(key)).history.map(t => t.content), ['切歌', '切到下一首。'])
  const conflict = await call(route, '/agent/action-result', { ...confirmedPayload, finalResponse: '冲突结果' })
  assert.equal(conflict.status, 409)
  const final = writes.at(-1)
  assert.equal(final.exchangeId, initial.body.exchangeId)
  assert.equal(final.role, 'assistant')
  assert.equal(final.status, 'completed')
  assert.equal(final.content, '切到下一首。')
  assert.equal(final.track.uri, 'spotify:track:b')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(processed.length, 1)
  assert.equal(processed[0].assistantMessage.content, '切到下一首。')
  assert.equal(processed[0].input.currentTrack.uri, 'spotify:track:a')
  const actionResultLog = recentCapabilityLogs().findLast((entry) => entry.runId === 'run-1' && entry.stage === 'agent_action_result_received')
  assert.equal(actionResultLog.promptVersion, 'mori-agent-v1.1')
  assert.equal(actionResultLog.model, 'decision-model')
  assert.equal(actionResultLog.exchangeId, initial.body.exchangeId)
  const visibleResponseLog = recentCapabilityLogs().findLast((entry) => entry.runId === 'run-1' && entry.stage === 'agent_user_visible_response')
  assert.equal(visibleResponseLog.response, '切到下一首。')
  assert.equal(visibleResponseLog.lifecycle, 'SETTLED')
  assert.equal(visibleResponseLog.outcome, 'SUCCESS')
})

test('same thread restores turns before execution, new thread starts clean, archive never blocks', async () => {
  const seen = []
  const route = createAgentRoutes({
    threads: createThreadHistory(), memoryUserId: 'u', memoryRepository: { available: true, appendConversationMessage: () => new Promise(() => {}) },
    productAgent: { execute: async input => {
      seen.push(input.conversationHistory?.map(t => t.content))
      return { success: true, finalResponse: '好呀' }
    } },
  })
  const threadId = crypto.randomUUID()
  await call(route, '/agent/run', { threadId, userMessage: '聊音乐', conversationHistory: [{ role: 'assistant', content: '你好' }] })
  await call(route, '/agent/run', { threadId, userMessage: '接着聊', conversationHistory: [] })
  await call(route, '/agent/run', { threadId: crypto.randomUUID(), userMessage: '新话题', conversationHistory: [] })
  assert.deepEqual(seen, [['你好'], ['你好', '聊音乐', '好呀'], []])
})

test('starts post-turn memory only after a direct final response is archived', async () => {
  const writes = []; const processed = []
  const repository = { available: true, appendConversationMessage: async (value) => { writes.push(value); return value } }
  const productAgent = { execute: async () => ({ success: true, finalResponse: '我记住你说的重点了。', meta: { runId: 'run-direct' } }) }
  const route = createAgentRoutes({
    productAgent, playgroundAgent: productAgent, memoryRepository: repository, memoryUserId: 'user-1',
    postTurnMemoryProcessor: { process: async (value) => { processed.push(value) } },
  })
  const result = await call(route, '/agent/run', { userMessage: '我一直喜欢克制的编曲', currentTrack: null, timeZone: 'Asia/Tokyo' })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(result.status, 200)
  assert.equal(processed.length, 1)
  assert.equal(processed[0].userMessage.status, 'completed')
  assert.equal(processed[0].assistantMessage.status, 'completed')
  assert.equal(writes.at(-1).content, '我记住你说的重点了。')
})

test('v2 dispatch exposes independent search and recommendation parameter contracts', async () => {
  const actions = [
    { type: 'music_request', intent: 'SEARCH', query: '歌名', excludeUris: ['old'], target: { title: '歌名', artist: null, album: null, version: null } },
    { type: 'music_request', intent: 'RECOMMEND', query: '适合通勤', excludeUris: ['old'], conditions: { target: null, features: null }, preferredUris: ['liked'] },
  ]
  const productAgent = { execute: async () => ({ success: true, finalResponse: '交给播放器确认。', action: actions.shift(), meta: { runId: `run-${actions.length}` } }) }
  const route = createAgentRoutes({ productAgent, playgroundAgent: productAgent })
  const search = await call(route, '/agent/run', { userMessage: '找歌' })
  const recommend = await call(route, '/agent/run', { userMessage: '推荐' })
  assert.equal(search.body.action.actionType, 'MUSIC_SEARCH')
  assert.deepEqual(Object.keys(search.body.action.parameters).sort(), ['excludeUris', 'query', 'target'])
  assert.equal(recommend.body.action.actionType, 'MUSIC_RECOMMEND')
  assert.deepEqual(Object.keys(recommend.body.action.parameters).sort(), ['conditions', 'excludeUris', 'preferredUris', 'query'])
})

test('streams Agent progress and then sends the ordinary final result event', async () => {
  const productAgent = {
    execute: async (_input, correlation) => {
      correlation.onStreamEvent({ type: 'delta', text: '你好，' })
      return { success: true, finalResponse: '你好，我在。', meta: { runId: 'stream-run', version: 'mori-agent-v1.1' } }
    },
  }
  const route = createAgentRoutes({ productAgent, playgroundAgent: productAgent }, { NODE_ENV: 'test' })
  const request = Readable.from([Buffer.from(JSON.stringify({ userMessage: '你好' }))])
  request.method = 'POST'; request.url = '/agent/stream'; request.headers = { 'x-mori-request-id': 'stream-request' }
  const chunks = []
  const response = {
    status: null, headers: null, headersSent: false, destroyed: false, writableEnded: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; return this },
    flushHeaders() {},
    write(value) { chunks.push(value); return true },
    end(value) { if (value) chunks.push(value); this.writableEnded = true; return this },
    on() {},
  }

  assert.equal(await route(request, response), true)
  assert.equal(response.status, 200)
  assert.match(response.headers['Content-Type'], /text\/event-stream/u)
  const payload = chunks.join('')
  assert.match(payload, /"type":"started"/u)
  assert.match(payload, /"type":"progress"/u)
  assert.match(payload, /"text":"你好，"/u)
  assert.match(payload, /"type":"result"/u)
  assert.match(payload, /"finalResponse":"你好，我在。"/u)
})

test('a restored proposal, confirmation and settled recommendation survive a client refresh', async () => {
  const requests = []
  const productAgent = createMoriAgent(async request => {
    requests.push(request)
    return requests.length === 1 ? { content: '', toolCalls: [
      { name: 'propose_music', arguments: { query: '轻快', response: '要不要听点轻快的？' } },
    ] } : { content: '按刚才说的方向挑的。', toolCalls: [] }
  }, { musicSearchMode: 'library', logSource: 'test' })
  const threads = createThreadHistory()
  const route = createAgentRoutes({ productAgent, threads })
  const threadId = crypto.randomUUID()
  const key = JSON.stringify([null, threadId])
  const run = (userMessage, extra) => call(route, '/agent/run', { threadId, userMessage, ...extra })
  const proposed = await run('先给个建议')
  assert.equal(proposed.body.action, undefined)
  assert.equal(proposed.body.conversationContext.conversationState.pendingProposal.query, '轻快')
  const { body: plan } = await run('行')
  assert.equal(plan.action.query, '轻快')
  assert.equal(requests.length, 1)
  const waiting = await threads.read(key)
  assert.equal(waiting.pendingProposal, null)
  assert.equal(waiting.history.length, 2, 'only the original proposal is committed while waiting for confirmation')
  const selectedTrack = { title: '歌曲A', artist: '歌手A', uri: 'spotify:track:a', other: 'not stored' }
  const terminal = {
    actionId: plan.action.actionId, actionResultToken: plan.actionResultToken, runId: plan.meta.runId, exchangeId: plan.exchangeId,
    lifecycle: 'SETTLED', resultVersion: 1, settledAt: Date.now(), outcome: 'SUCCESS', selectedTrack,
    observedPlayback: { isPlaying: true, track: selectedTrack, observedAt: Date.now() },
    finalResponse: '就听这首吧。', recommendationEvidence: {
      method: 'LIBRARY_RANKING', source: 'user_library', candidateCount: 2, reasons: ['来自收藏歌单'],
      missingFeatures: [], matchedFeatures: [],
    },
  }
  assert.equal((await call(route, '/agent/action-result', terminal)).status, 200)
  assert.equal((await call(route, '/agent/action-result', terminal)).body.duplicate, true)
  const saved = await threads.read(key)
  assert.equal(saved.history.length, 4)
  assert.equal(saved.pendingProposal, null)
  assert.equal(saved.history.at(-1).musicAction?.selectedTrack?.uri, selectedTrack.uri)
  assert.equal(saved.history.at(-1).musicAction.selectedTrack.other, undefined)
  assert.ok(!JSON.stringify(saved).includes(terminal.actionResultToken))
  const next = await run('为什么选它？', { conversationHistory: [{ role: 'assistant', content: terminal.finalResponse }],
    playbackState: { status: 'none', currentTrack: null, availability: 'ready' } })
  assert.equal(next.body.action, undefined)
  const system = requests.at(-1).messages[0].content
  assert.match(system, /来自收藏歌单/u)
  assert.match(system, /歌曲A/u)
  assert.match(system, /该动作搜索\/选歌条件：轻快/u)
  assert.ok(!system.includes('待用户确认的音乐建议'))
})

test('concurrent confirmation of one checkpoint issues only one client action', async () => {
  const threads = createThreadHistory()
  const threadId = crypto.randomUUID()
  const key = JSON.stringify([null, threadId])
  const pendingProposal = { type: 'RECOMMEND', query: '爵士', status: 'AWAITING_CONFIRMATION' }
  await threads.save(key, '听什么', '来点爵士？', new Date().toISOString(), [], null, pendingProposal)
  const agent = createMoriAgent(async () => ({ content: '好。', toolCalls: [] }), { musicSearchMode: 'library', logSource: 'test' })
  let arrivals = 0
  const both = Promise.withResolvers()
  const route = createAgentRoutes({ threads, productAgent: { async execute(input, config) {
    // 让两个请求同时读到旧提议，验证发放令牌的边界，不依赖网络快慢。
    if (++arrivals === 2) both.resolve()
    await both.promise
    return agent.execute(input, config)
  } } })
  const confirm = () => call(route, '/agent/run', { threadId, userMessage: '好', conversationState: { pendingProposal } })
  const results = await Promise.all([confirm(), confirm()])
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
  assert.equal(results.filter(r => r.body.actionResultToken).length, 1)
  const again = await confirm()
  assert.equal(again.body.action, undefined)
  assert.equal(again.body.actionResultToken, undefined)
})

test('no match remains distinct from a track already playing when the client history is absent', async () => {
  const threadId = crypto.randomUUID()
  const threads = createThreadHistory()
  const currentTrack = { uri: 'spotify:track:old', title: '旧歌', artist: '歌手' }
  let system
  const productAgent = createMoriAgent(async ({ messages }) => {
    system = messages[0].content
    return { content: '没有匹配到。', toolCalls: [] }
  }, { musicSearchMode: 'library', logSource: 'test' })
  const route = createAgentRoutes({ threads, productAgent })
  const { body: plan } = await call(route, '/agent/run', { threadId, userMessage: '播放《目标歌曲》', currentTrack })
  const reported = await call(route, '/agent/action-result', {
    actionId: plan.action.actionId, actionResultToken: plan.actionResultToken, runId: plan.meta.runId, exchangeId: plan.exchangeId,
    lifecycle: 'SETTLED', resultVersion: 1, settledAt: Date.now(), outcome: 'NO_MATCH', selectedTrack: null,
    observedPlayback: { isPlaying: true, track: currentTrack, observedAt: Date.now() }, finalResponse: '这次没找到。',
  })
  assert.equal(reported.status, 200)
  const snapshot = await threads.read(JSON.stringify([null, threadId]))
  const action = snapshot.history.at(-1).musicAction
  assert.equal(action.selectedTrack, null)
  assert.equal(action.observedPlayback.track.uri, currentTrack.uri)
  assert.equal(action.outcome, 'NO_MATCH')
  assert.equal(action.query, '目标歌曲')
  await call(route, '/agent/run', { threadId, userMessage: '找到没有？', currentTrack: null })
  assert.match(system, /业务结果=NO_MATCH/u)
  assert.doesNotMatch(system, /选中=.*旧歌/u)
})

async function call(route, url, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = 'POST'; request.url = url; request.headers = {}
  const result = { status: null, body: null }
  const response = {
    writeHead(status) { result.status = status; return this },
    end(value) { result.body = value ? JSON.parse(value) : null; return this },
  }
  assert.equal(await route(request, response), true)
  return result
}

test('model failures retain their result status even when the SSE headers are already sent', async () => {
  for (const statusCode of [502, 504]) {
    const productAgent = { execute: async () => ({ success: false, statusCode, errorCode: 'MODEL_HTTP_ERROR', error: 'upstream failed' }) }
    const route = createAgentRoutes({ productAgent })
    const json = await call(route, '/agent/run', { userMessage: '你好' })
    assert.equal(json.status, statusCode)
    const request = Readable.from([Buffer.from(JSON.stringify({ userMessage: '你好' }))])
    request.method = 'POST'; request.url = '/agent/stream'; request.headers = {}
    const chunks = []
    const response = {
      writeHead(status) { assert.equal(status, 200); this.headersSent = true },
      write(value) { chunks.push(value) }, end() {}, on() {},
    }
    await route(request, response)
    const frame = JSON.parse(chunks.at(-1).slice(6))
    assert.equal(frame.result.statusCode, statusCode)
    assert.equal(frame.result.success, false)
    assert.ok(!frame.result.actionResultToken)
  }
})

test('a stored proposal survives a failed turn, explicit cancellation cannot resurrect it', async () => {
  const threadId = crypto.randomUUID()
  const proposal = { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' }
  const seen = []
  const route = createAgentRoutes({
    threads: createThreadHistory(), memoryUserId: 'u',
    productAgent: { execute: async input => {
      seen.push(input.conversationState?.pendingProposal)
      if (seen.length === 2) return { success: false, statusCode: 502, error: 'model unavailable' }
      return { success: true, finalResponse: '好', conversationContext: { conversationState: { pendingProposal: seen.length === 1 ? proposal : null } } }
    } },
  })
  await call(route, '/agent/run', { threadId, userMessage: '提个建议' })
  await call(route, '/agent/run', { threadId, userMessage: '行啊 你试试' })
  await call(route, '/agent/run', { threadId, userMessage: '不用了', conversationState: { pendingProposal: null } })
  await call(route, '/agent/run', { threadId, userMessage: '聊聊天' })
  assert.deepEqual(seen, [undefined, proposal, null, undefined])
})
