import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'
import { resolveCandidateTtlDays } from '../../../../src/mori-agent/memory/lifecycle/consolidation.mjs'
import { createMemoryRoutes } from '../../../../src/routes/memory.mjs'

// 有状态假 DB：只模拟本刀涉及的 SQL 语义（tombstone 集合 + 记忆行），
// 真 Postgres 不在离线环境；重启不复活靠同 pool 新建 repository 实例验证。
function fakePool() {
  const state = { tombstones: new Set(), memories: new Map(), queries: [] }
  async function query(sql, values = []) {
    state.queries.push({ sql, values })
    if (/SELECT 1 FROM memory_tombstones/u.test(sql)) {
      return { rows: state.tombstones.has(`${values[0]}\u0000${values[1]}`) ? [{ '?column?': 1 }] : [] }
    }
    if (/INSERT INTO memory_tombstones/u.test(sql)) {
      state.tombstones.add(`${values[1]}\u0000${values[2]}`); return { rows: [], rowCount: 1 }
    }
    if (/FROM agent_memories WHERE user_id=\$1 AND id=\$2/u.test(sql)) {
      const memory = state.memories.get(values[1])
      if (!memory) return { rows: [] }
      if (/status='candidate'/u.test(sql) && memory.status !== 'candidate') return { rows: [] }
      if (/status<>'deleted'/u.test(sql) && memory.status === 'deleted') return { rows: [] }
      return { rows: [memory] }
    }
    if (/INSERT INTO agent_memories/u.test(sql)) {
      state.memories.set(values[0], { id: values[0], kind: 'preference', source: 'user_statement', status: values[3], content: values[2], tags: values[8] })
      return { rows: [], rowCount: 1 }
    }
    if (/INSERT INTO memory_nodes/u.test(sql)) return { rows: [{ id: `node-${state.queries.length}` }], rowCount: 1 }
    if (/UPDATE agent_memories SET content=/u.test(sql)) {
      const memory = state.memories.get(values[1])
      if (!memory || !['candidate', 'confirmed'].includes(memory.status)) return { rows: [], rowCount: 0 }
      memory.content = values[2]
      return { rows: [{ id: memory.id, kind: memory.kind, source: memory.source, status: memory.status, content: memory.content }], rowCount: 1 }
    }
    if (/UPDATE agent_memories SET status='(deleted|rejected|archived)'/u.test(sql)) {
      const memory = state.memories.get(values[1])
      if (memory) memory.status = sql.match(/status='(\w+)'/u)[1]
      return { rows: [], rowCount: memory ? 1 : 0 }
    }
    return { rows: [], rowCount: 1 }
  }
  return { state, query, connect: async () => ({ query, release() {} }) }
}

const factInput = {
  userId: 'u1', category: 'preference', dimension: 'artist', attribute: '徐佳莹',
  content: '用户喜欢徐佳莹', sourceMessageId: 'm1', evidence: '我喜欢徐佳莹',
  confidence: 0.9, createdAt: '2026-12-30T00:00:00.000Z',
}

test('M6 delete propagates and tombstone prevents resurrection after restart', async () => {
  const pool = fakePool()
  const repository = await createPostgresMemoryRepository({ pool })
  const stored = await repository.upsertMusicFact(factInput)
  assert.equal(stored.status, 'candidate')

  pool.state.queries.length = 0
  assert.equal(await repository.softDelete({ userId: 'u1', id: stored.id }), true)
  const sql = pool.state.queries.map(({ sql: text }) => text).join('\n')
  assert.match(sql, /status='deleted',content='',mood=NULL,track_uri=NULL,track_title=NULL,track_artist=NULL,embedding=NULL/u)
  assert.match(sql, /DELETE FROM memory_evidence/u)
  assert.match(sql, /UPDATE memory_edges SET status='deleted'/u)
  assert.match(sql, /UPDATE memory_nodes SET status='deleted'/u)
  assert.match(sql, /UPDATE daily_analyses SET summary=NULL/u)
  assert.match(sql, /INSERT INTO memory_tombstones/u)

  // 重启：新 repository 实例、同 DB 状态，抽取/巩固同键写入被拦截。
  const restarted = await createPostgresMemoryRepository({ pool })
  pool.state.queries.length = 0
  const resurrect = await restarted.upsertMusicFact({ ...factInput, sourceMessageId: 'm2' })
  assert.equal(resurrect.tombstoned, true)
  assert.equal(resurrect.dedupDecision, 'tombstone_blocked')
  assert.equal(pool.state.queries.some(({ sql: text }) => /INSERT INTO agent_memories/u.test(text)), false)

  // 用户当下显式反馈改主意可重新成候选。
  const explicit = await restarted.upsertMusicFact({ ...factInput, sourceMessageId: 'm3', bypassTombstone: true })
  assert.equal(explicit.tombstoned, undefined)
})

test('M6 reject candidate and update content', async () => {
  const pool = fakePool()
  const repository = await createPostgresMemoryRepository({ pool })
  const stored = await repository.upsertMusicFact(factInput)
  const updated = await repository.updateMemory({ userId: 'u1', id: stored.id, content: '用户非常喜欢徐佳莹' })
  assert.equal(updated.content, '用户非常喜欢徐佳莹')

  const rejected = await repository.rejectMemory({ userId: 'u1', id: stored.id })
  assert.equal(rejected.status, 'rejected')
  const again = await repository.upsertMusicFact({ ...factInput, sourceMessageId: 'm9' })
  assert.equal(again.tombstoned, true)
  // 已拒绝的不能再改、不能重复拒绝。
  assert.equal(await repository.updateMemory({ userId: 'u1', id: stored.id, content: 'x' }), null)
  assert.equal(await repository.rejectMemory({ userId: 'u1', id: stored.id }), null)
})

test('M6 candidate TTL defaults on and expiry archives', async () => {
  assert.equal(resolveCandidateTtlDays({}), 30)
  assert.equal(resolveCandidateTtlDays({ MORI_MEMORY_CANDIDATE_TTL_DAYS: '7' }), 7)
  assert.equal(resolveCandidateTtlDays({ MORI_MEMORY_CANDIDATE_TTL_DAYS: 'off' }), 0)
  assert.equal(resolveCandidateTtlDays({ MORI_MEMORY_CANDIDATE_TTL_DAYS: 'bad' }), 30)
  const pool = fakePool()
  const repository = await createPostgresMemoryRepository({ pool })
  await repository.expireCandidates({ userId: 'u1', days: 30 })
  assert.ok(pool.state.queries.some(({ sql }) => /status='archived'/u.test(sql)))
})

test('M6 reject and update routes', async () => {
  const calls = []
  const repository = {
    available: true,
    rejectMemory: async (input) => { calls.push(['reject', input]); return { id: input.id, kind: 'preference', status: 'rejected' } },
    updateMemory: async (input) => { calls.push(['update', input]); return { id: input.id, kind: 'preference', status: 'candidate', content: input.content } },
    refreshTasteProfile: async () => [],
  }
  const route = createMemoryRoutes({ repository, userId: 'trusted-user' })
  const id = '123e4567-e89b-42d3-a456-426614174000'
  const rejected = await call(route, 'POST', `/memory/memories/${id}/reject`, {})
  assert.equal(rejected.status, 200)
  assert.equal(rejected.body.rejected, true)
  const updated = await call(route, 'PATCH', `/memory/memories/${id}`, { content: '改过的内容' })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.memory.content, '改过的内容')
  assert.equal(calls[0][1].userId, 'trusted-user')
  assert.equal(calls[1][1].userId, 'trusted-user')
})

async function call(route, method, url, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = method; request.url = url; request.headers = {}
  const result = { status: null, body: null }
  const response = {
    writeHead(status) { result.status = status; return this },
    end(value) { result.body = value ? JSON.parse(value) : null; return this },
  }
  assert.equal(await route(request, response), true)
  return result
}
