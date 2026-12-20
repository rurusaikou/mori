import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createAgentRoutes } from '../../src/routes/agent.mjs'
import { createSearchMusicTool } from '../../src/mori-agent/music/index.mjs'
import { createAgentActionExecutor } from '../../../extension/src/music/playback/agent-action-executor.mjs'
import { executeMusicQuery } from '../../../extension/src/music/catalog/music-query-executor.mjs'
import { completedActionResponse, failedActionResponse } from '../../../extension/src/companion/action-response.mjs'

const track = { uri: 'spotify:track:a', title: '纯友谊', artist: '徐佳瑩' }
async function call(route, url, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'; req.url = url; req.headers = {}
  const result = {}
  await route(req, { writeHead(status) { result.status = status; return this }, end(value) { result.body = JSON.parse(value) } })
  return result
}
for (const scenario of ['confirmed', 'wrong-track', 'no-match', 'expired']) {
  test(`input to action settlement: ${scenario}`, async () => {
    const writes = []; let plays = 0
    const query = { entity: { title: track.title, artist: track.artist }, scope: { type: 'ALL_ACCESSIBLE' }, filters: [], sort: [], exclusions: { uris: [] }, limit: 1 }
    // Model decision is a fixture; the actual domain tool and HTTP route run below.
    const agent = { execute: async (input) => {
      assert.equal(input.userMessage, '播放徐佳瑩的纯友谊')
      const plan = await createSearchMusicTool().execute({ query: track.title, musicQuery: query })
      return { success: true, finalResponse: '正在查找。', action: { type: 'music_request', intent: 'SEARCH', query: plan.query, excludeUris: plan.excludeUris, musicQuery: plan.musicQuery }, meta: { runId: 'test-run' } }
    } }
    const route = createAgentRoutes({ productAgent: agent, playgroundAgent: agent, memoryUserId: 'u', memoryRepository: { available: true, appendConversationMessage: async value => writes.push(value) } })
    const initial = await call(route, '/agent/run', { userMessage: '播放徐佳瑩的纯友谊' })
    assert.equal(initial.status, 200)
    assert.equal(writes.at(-1).status, 'pending')
    const action = initial.body.action
    const observation = { track: scenario === 'wrong-track' ? { ...track, uri: 'spotify:track:b' } : track, isPlaying: true, observedAt: Date.now() }
    const execute = createAgentActionExecutor({ music: { playUri: async uri => { assert.equal(uri, track.uri); plays++ }, observePlayback: async () => observation, confirmPlaybackObservation: async () => observation }, findMusicCandidates: async () => { const result = executeMusicQuery({ candidates: scenario === 'no-match' ? [] : [track], query, sourcesSearched: ['USER_LIBRARY'], completeness: 'COMPLETE' }); return { candidates: result.tracks, queryResult: result.result, evidence: null, diagnostics: { candidateCount: result.tracks.length } } }, actionFailure: error => { throw error }, logInfo() {}, logError() {} })
    const execution = await execute(scenario === 'expired' ? { ...action, executeBefore: 0 } : action)
    assert.equal(execution.outcome, { confirmed: 'SUCCESS', 'wrong-track': 'TIMEOUT', 'no-match': 'NO_MATCH', expired: 'TIMEOUT' }[scenario])
    assert.equal(plays, ['confirmed','wrong-track'].includes(scenario) ? 1 : 0)
    const finalResponse = ['SUCCESS','NO_MATCH'].includes(execution.outcome) ? completedActionResponse(action, execution.outcome === 'SUCCESS' ? execution.observedPlayback.track : null, execution) : failedActionResponse(action, execution)
    const result = await call(route, '/agent/action-result', { ...execution, exchangeId: initial.body.exchangeId, runId: 'test-run', actionId: action.actionId, actionResultToken: initial.body.actionResultToken, resultVersion: 1, lifecycle: execution.outcome === 'TIMEOUT' ? 'TIMED_OUT' : 'SETTLED', settledAt: Date.now(), finalResponse })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(writes.at(-1).content, finalResponse)
  })
}
