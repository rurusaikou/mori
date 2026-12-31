/** Phase 2：action-result 终态落推荐决策 + 播放行为，重复回写不重复记。 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createAgentRoutes } from '../../src/routes/agent.mjs'
import { createThreadHistory } from '../../src/mori-agent/memory/archive/thread-history.mjs'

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

function setup(action) {
  const recorded = { recommendations: [], listening: [] }
  const repository = {
    available: true,
    appendConversationMessage: async (value) => value,
    recordRecommendationEvent: async (value) => { recorded.recommendations.push(value); return { stored: true } },
    appendListeningEvent: async (value) => { recorded.listening.push(value); return { stored: true } },
  }
  const productAgent = { execute: async () => ({
    success: true, finalResponse: '好。', action,
    meta: { runId: 'run-1', version: 'v', model: 'm' },
    conversationContext: { conversationState: { sessionConstraints: null } },
  }) }
  const route = createAgentRoutes({ threads: createThreadHistory(), productAgent, playgroundAgent: productAgent, memoryRepository: repository, memoryUserId: 'user-1' })
  return { route, recorded }
}

test('RECOMMEND success records decision and exposure listening event once', async () => {
  const { route, recorded } = setup({ type: 'music_request', intent: 'RECOMMEND', query: '随便放一首', excludeUris: [], effectiveConstraints: { artist: '徐佳莹', exclusiveArtist: true, mood: null } })
  const threadId = crypto.randomUUID()
  const initial = await call(route, '/agent/run', { threadId, userMessage: '随便放一首', timeZone: 'Asia/Tokyo' })
  const track = { uri: 'spotify:track:a', title: '身骑白马', artist: '徐佳莹' }
  const payload = {
    exchangeId: initial.body.exchangeId, runId: 'run-1', actionResultToken: initial.body.actionResultToken,
    actionId: initial.body.action.actionId, resultVersion: 1, lifecycle: 'SETTLED', outcome: 'SUCCESS',
    selectedTrack: track,
    observedPlayback: { track, isPlaying: true, observedAt: Date.now() },
    recommendationEvidence: { method: 'LIBRARY_RANKING', source: 'user_library', candidateCount: 42, reasons: ['来自个人曲库'], missingFeatures: [], matchedFeatures: [] },
    diagnostics: { candidateCount: 42, matchedCount: 5, retryable: false },
    settledAt: Date.now(), finalResponse: '放《身骑白马》。', status: 'COMPLETED', timeZone: 'Asia/Tokyo',
  }
  assert.equal((await call(route, '/agent/action-result', payload)).status, 200)
  const duplicate = await call(route, '/agent/action-result', payload)
  assert.equal(duplicate.body.duplicate, true)
  assert.equal(recorded.recommendations.length, 1)
  assert.equal(recorded.listening.length, 1)
  const decision = recorded.recommendations[0]
  assert.equal(decision.recommendationId, initial.body.action.actionId)
  assert.equal(decision.intent, 'RECOMMEND')
  assert.equal(decision.sessionId, threadId)
  assert.equal(decision.candidateCount, 42)
  assert.equal(decision.effectiveConstraints.artist, '徐佳莹')
  assert.equal(decision.scoringDetails.evidence.reasons[0], '来自个人曲库')
  assert.equal(decision.executionResult.outcome, 'SUCCESS')
  const listening = recorded.listening[0]
  assert.equal(listening.behaviorKind, 'recommendation_started')
  assert.equal(listening.recommendationId, decision.recommendationId)
  assert.equal(listening.idempotencyKey, `action:${decision.recommendationId}:started`)
})

test('SEARCH success is user_search_play; playback control records no decision', async () => {
  const search = setup({ type: 'music_request', intent: 'SEARCH', query: '晴天 周杰伦', excludeUris: [] })
  const initial = await call(search.route, '/agent/run', { threadId: crypto.randomUUID(), userMessage: '放晴天', timeZone: 'Asia/Tokyo' })
  const track = { uri: 'spotify:track:b', title: '晴天', artist: '周杰伦' }
  await call(search.route, '/agent/action-result', {
    exchangeId: initial.body.exchangeId, runId: 'run-1', actionResultToken: initial.body.actionResultToken,
    actionId: initial.body.action.actionId, resultVersion: 1, lifecycle: 'SETTLED', outcome: 'SUCCESS',
    selectedTrack: track, observedPlayback: { track, isPlaying: true, observedAt: Date.now() },
    settledAt: Date.now(), finalResponse: '放《晴天》。', status: 'COMPLETED', timeZone: 'Asia/Tokyo',
  })
  assert.equal(search.recorded.recommendations[0].intent, 'SEARCH')
  assert.equal(search.recorded.listening[0].behaviorKind, 'user_search_play')

  const control = setup({ type: 'playback_control', command: 'PAUSE' })
  const controlInitial = await call(control.route, '/agent/run', { threadId: crypto.randomUUID(), userMessage: '暂停', currentTrack: track, timeZone: 'Asia/Tokyo' })
  await call(control.route, '/agent/action-result', {
    exchangeId: controlInitial.body.exchangeId, runId: 'run-1', actionResultToken: controlInitial.body.actionResultToken,
    actionId: controlInitial.body.action.actionId, resultVersion: 1, lifecycle: 'SETTLED', outcome: 'SUCCESS',
    selectedTrack: null, observedPlayback: { track, isPlaying: false, observedAt: Date.now() },
    settledAt: Date.now(), finalResponse: '暂停了。', status: 'COMPLETED', timeZone: 'Asia/Tokyo',
  })
  assert.equal(control.recorded.recommendations.length, 0)
  assert.equal(control.recorded.listening.length, 0)
})

test('NO_MATCH records the decision without a listening event', async () => {
  const { route, recorded } = setup({ type: 'music_request', intent: 'RECOMMEND', query: '冷门', excludeUris: [] })
  const initial = await call(route, '/agent/run', { threadId: crypto.randomUUID(), userMessage: '放冷门的', timeZone: 'Asia/Tokyo' })
  await call(route, '/agent/action-result', {
    exchangeId: initial.body.exchangeId, runId: 'run-1', actionResultToken: initial.body.actionResultToken,
    actionId: initial.body.action.actionId, resultVersion: 1, lifecycle: 'SETTLED', outcome: 'NO_MATCH',
    selectedTrack: null, observedPlayback: null, diagnostics: { candidateCount: 0, matchedCount: 0, retryable: false },
    settledAt: Date.now(), finalResponse: '没找到。', status: 'FAILED', timeZone: 'Asia/Tokyo',
  })
  assert.equal(recorded.recommendations.length, 1)
  assert.equal(recorded.recommendations[0].executionResult.outcome, 'NO_MATCH')
  assert.equal(recorded.recommendations[0].candidateCount, 0)
  assert.equal(recorded.listening.length, 0)
})

test('RECOMMEND dispatch carries recommendation context in both whitelist layers', async () => {
  const recorded = { recommendations: [], listening: [] }
  const repository = {
    available: true,
    appendConversationMessage: async (value) => value,
    recordRecommendationEvent: async (value) => { recorded.recommendations.push(value); return { stored: true } },
    appendListeningEvent: async (value) => { recorded.listening.push(value); return { stored: true } },
    listActiveMusicFacts: async () => [{ id: 'f1', status: 'confirmed', tags: ['preference', 'dimension:artist', 'attribute:徐佳莹'] }],
    listListeningEvents: async () => [],
    getOrUpdateProfileSnapshot: async () => ({ version: 5 }),
  }
  const productAgent = { execute: async () => ({
    success: true, finalResponse: '好。',
    action: { type: 'music_request', intent: 'RECOMMEND', query: '', excludeUris: [] },
    meta: { runId: 'run-1', version: 'v', model: 'm' },
    conversationContext: { conversationState: { sessionConstraints: null } },
  }) }
  const route = createAgentRoutes({ threads: createThreadHistory(), productAgent, playgroundAgent: productAgent, memoryRepository: repository, memoryUserId: 'user-1' })
  const initial = await call(route, '/agent/run', { threadId: crypto.randomUUID(), userMessage: '随便放一首', timeZone: 'Asia/Tokyo' })
  assert.equal(initial.body.action.profileVersion, 5)
  assert.equal(initial.body.action.parameters.profileVersion, 5)
  assert.deepEqual(initial.body.action.recommendationContext.preferences, [{ kind: 'artist', artist: '徐佳莹' }])
  assert.deepEqual(initial.body.action.parameters.recommendationContext, initial.body.action.recommendationContext)
  assert.equal(initial.body.action.recommendationContext.exploration_policy.seed, initial.body.action.actionId)
  // 决策记录带上当时 profile_version。
  const track = { uri: 'spotify:track:a', title: 'A', artist: '徐佳莹' }
  await call(route, '/agent/action-result', {
    exchangeId: initial.body.exchangeId, runId: 'run-1', actionResultToken: initial.body.actionResultToken,
    actionId: initial.body.action.actionId, resultVersion: 1, lifecycle: 'SETTLED', outcome: 'SUCCESS',
    selectedTrack: track, observedPlayback: { track, isPlaying: true, observedAt: Date.now() },
    settledAt: Date.now(), finalResponse: '放 A。', status: 'COMPLETED', timeZone: 'Asia/Tokyo',
  })
  assert.equal(recorded.recommendations[0].profileVersion, 5)
})
