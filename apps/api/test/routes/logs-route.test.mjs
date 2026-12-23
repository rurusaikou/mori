import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { handleLogsRoute } from '../../src/routes/logs.mjs'
import { recentCapabilityLogs } from '../../src/mori-agent/infrastructure/logger.mjs'

test('mirrors search_music and recommend_music client steps into their original Agent runs', async () => {
  for (const [tool, event, runId] of [
    ['search_music', 'music_local_catalog_matched', 'run-search-flow'],
    ['recommend_music', 'music_recommendation_ranking_completed', 'run-recommend-flow'],
  ]) {
    const result = await postLog({
      timestamp: new Date().toISOString(), level: 'info', category: 'conversation', event,
      tool, actionId: `action-${tool}`, agentRunId: runId, promptVersion: 'mori-agent-v1.6',
      candidateCount: 3, constraintMatchedCount: 1,
    })
    assert.equal(result.status, 202)
    const mirrored = recentCapabilityLogs().findLast((entry) => entry.runId === runId && entry.stage === 'agent_music_tool_flow')
    assert.equal(mirrored.tool, tool)
    assert.equal(mirrored.actionId, `action-${tool}`)
    assert.equal(mirrored.clientEvent, event)
    assert.ok(mirrored.step)
  }
})

async function postLog(body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.headers = {}
  const result = { status: null, body: null }
  const response = {
    writeHead(status) { result.status = status; return this },
    end(value) { result.body = value ? JSON.parse(value) : null; return this },
  }
  await handleLogsRoute(request, response)
  return result
}
