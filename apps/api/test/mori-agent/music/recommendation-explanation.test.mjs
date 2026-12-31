/** Phase 2：为什么推荐按 recommendation_events 决策记录解释。 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { buildMoriContext } from '../../../src/mori-agent/agent/context/context-builder.mjs'
import { createAgentState } from '../../../src/mori-agent/agent/state/state.mjs'
import { prepareRelevantMemory } from '../../../src/mori-agent/agent/runtime/runtime-support.mjs'
import { createMemoryRoutes } from '../../../src/routes/memory.mjs'

const track = { uri: 'spotify:track:a', title: '身骑白马', artist: '徐佳莹' }
const decision = {
  recommendationId: 'rec-1', actionId: 'rec-1', intent: 'RECOMMEND', query: '',
  candidateCount: 42, profileVersion: 5,
  scoringDetails: { evidence: { reasons: ['用户已确认喜欢该歌手', '近期主动播放行为信号为正'], exploration: false } },
  selectedTrack: track, executionResult: { outcome: 'SUCCESS' },
  occurredAt: '2026-12-30T00:00:00.000Z',
}

test('decision record enters context as explanation basis, not preference assertion', () => {
  const state = createAgentState({ userMessage: '为什么推荐这首歌', currentTrack: track })
  const { system } = buildMoriContext({ persona: 'Mori', state, relevantMemory: { matches: [], latestRecommendation: decision } })
  assert.match(system, /服务端推荐决策记录/u)
  assert.match(system, /候选数=42/u)
  assert.match(system, /用户已确认喜欢该歌手/u)
  assert.match(system, /画像版本=5/u)
  assert.match(system, /不得扩展成用户偏好断言/u)
  const without = buildMoriContext({ persona: 'Mori', state, relevantMemory: { matches: [] } }).system
  assert.doesNotMatch(without, /服务端推荐决策记录/u)
})

test('prepareRelevantMemory fetches the decision for the focus track only', async () => {
  const calls = []
  const repository = {
    available: true,
    retrieveRelevant: async () => [],
    listTasteProfile: async () => [],
    retrieveAssociations: async () => [],
    getLatestRecommendationEvent: async (args) => { calls.push(args); return decision },
  }
  const state = createAgentState({ userMessage: '为什么推荐这首歌', currentTrack: track })
  const memory = await prepareRelevantMemory(state, { memoryRepository: repository, memoryUserId: 'u1' })
  assert.equal(memory.latestRecommendation.recommendationId, 'rec-1')
  assert.deepEqual(calls, [{ userId: 'u1', trackUri: track.uri }])

  const noTrack = createAgentState({ userMessage: '你好' })
  const empty = await prepareRelevantMemory(noTrack, { memoryRepository: repository, memoryUserId: 'u1' })
  assert.equal(empty.latestRecommendation, null)
  assert.equal(calls.length, 1)
})

test('GET /memory/recommendations/latest returns the stored decision', async () => {
  const route = createMemoryRoutes({
    userId: 'u1',
    repository: {
      available: true,
      health: async () => ({ available: true }),
      getLatestRecommendationEvent: async ({ trackUri }) => trackUri === track.uri ? decision : null,
    },
  })
  async function get(url) {
    const request = Readable.from([])
    request.method = 'GET'; request.url = url; request.headers = {}
    const result = { status: null, body: null }
    const response = { writeHead(status) { result.status = status; return this }, end(value) { result.body = value ? JSON.parse(value) : null; return this } }
    assert.equal(await route(request, response), true)
    return result
  }
  const found = await get(`/memory/recommendations/latest?trackUri=${encodeURIComponent(track.uri)}`)
  assert.equal(found.status, 200)
  assert.equal(found.body.recommendation.recommendationId, 'rec-1')
  const missing = await get('/memory/recommendations/latest')
  assert.equal(missing.body.recommendation, null)
})
