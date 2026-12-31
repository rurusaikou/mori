import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createMemoryRoutes } from '../../src/routes/memory.mjs'

test('direct music-facts/music-moments writes are removed (no caller, bypassed the ingestion gate)', async () => {
  let writes = 0
  const repository = {
    available: true,
    upsertMusicFact: async () => { writes++; return { id: 'fact-1' } },
    createMusicMoment: async () => { writes++; return { id: 'moment-1' } },
  }
  const route = createMemoryRoutes({ repository, userId: 'trusted-user' })
  for (const url of ['/memory/music-facts', '/memory/music-moments']) {
    const request = Readable.from([Buffer.from(JSON.stringify({ content: '喜欢钢琴' }))])
    request.method = 'POST'; request.url = url; request.headers = {}
    const response = { writeHead() { return this }, end() { return this } }
    assert.equal(await route(request, response), false, url)
  }
  assert.equal(writes, 0)
})

test('confirms a candidate and refreshes the derived taste profile', async () => {
  const calls = []
  const repository = {
    available: true,
    confirmMemory: async (input) => { calls.push(['confirm', input]); return { id: input.id, kind: 'preference', source: 'user_statement' } },
    refreshTasteProfile: async (input) => { calls.push(['profile', input]); return [] },
  }
  const route = createMemoryRoutes({ repository, userId: 'trusted-user' })
  const result = await call(route, '/memory/memories/123e4567-e89b-42d3-a456-426614174000/confirm', {})

  assert.equal(result.status, 200)
  assert.equal(calls[0][1].userId, 'trusted-user')
  assert.equal(calls[1][0], 'profile')
  assert.equal(result.body.confirmed, true)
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
