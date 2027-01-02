import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MEMORY_LIFECYCLE_POLICY, behaviorDecay, decayWeight, isQueryableStatus, recallDecay,
} from '../../../../src/mori-agent/memory/lifecycle/lifecycle-policy.mjs'
import { createMemoryMaintenance, memoryMaintenanceEnabled } from '../../../../src/mori-agent/memory/lifecycle/memory-maintenance.mjs'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'

// Phase 5：按类型衰减统一、归档流转、画像定期重算、删除传播复核。
// 此处检查发出的 SQL，实际约束与参数绑定由 postgres-chain.integration.mjs 验证。

test('lifecycle policy: confirmed/moment/association never auto-delete or decay away', () => {
  assert.equal(MEMORY_LIFECYCLE_POLICY.confirmed_preference.autoDelete, false)
  assert.equal(MEMORY_LIFECYCLE_POLICY.moment.decay, false)
  assert.equal(MEMORY_LIFECYCLE_POLICY.association.decay, false)
  assert.equal(MEMORY_LIFECYCLE_POLICY.candidate.action, 'archive_after_ttl')
  assert.equal(MEMORY_LIFECYCLE_POLICY.deleted.retainContent, false)
  // 半衰口径：召回 180 天、行为 30 天，到期权重减半。
  assert.equal(decayWeight(180, 180), 0.5)
  // 构造事件与计算年龄必须使用同一时刻，跨毫秒读钟会改变精确的半衰预期。
  const now = Date.UTC(2026, 11, 31)
  assert.equal(behaviorDecay(now - 30 * 86_400_000, now), 0.5)
  const updated = new Date(now - 180 * 86_400_000).toISOString()
  assert.equal(recallDecay(updated, now), 0.5)
  // 归档/删除/拒绝/superseded 在任何查询面都不可见。
  for (const status of ['archived', 'deleted', 'rejected', 'superseded']) {
    assert.equal(isQueryableStatus(status), false)
    assert.equal(isQueryableStatus(status, { includeCandidates: true }), false)
  }
  assert.equal(isQueryableStatus('candidate'), false)
  assert.equal(isQueryableStatus('candidate', { includeCandidates: true }), true)
})

test('maintenance runs TTL archive + taste/summary/snapshot refresh, step failures isolated', async () => {
  const calls = []
  const repository = {
    available: true,
    expireCandidates: async ({ days }) => { calls.push(['expire', days]); return 3 },
    refreshTasteProfile: async () => { calls.push(['taste']); return [{ dimension: 'artist' }] },
    refreshLongTermSummary: async () => { calls.push(['summary']); return { regenerated: false } },
  }
  const maintenance = createMemoryMaintenance({
    repository, userId: 'u1', candidateTtlDays: 30,
    refreshProfileSnapshot: async () => { calls.push(['snapshot']); return { profileVersion: 7 } },
  })
  const result = await maintenance.runOnce()
  assert.deepEqual(calls.map(([name]) => name), ['expire', 'taste', 'summary', 'snapshot'])
  assert.equal(result.expired, 3)
  assert.equal(result.profileVersion, 7)
  assert.deepEqual(result.errors, [])

  const flaky = createMemoryMaintenance({
    repository: { ...repository, refreshTasteProfile: async () => { throw new Error('boom') } },
    userId: 'u1', candidateTtlDays: 30,
  })
  const partial = await flaky.runOnce()
  assert.deepEqual(partial.errors, ['refresh_taste_profile'])
  assert.equal(partial.expired, 3)
  assert.equal(memoryMaintenanceEnabled({}), true)
  assert.equal(memoryMaintenanceEnabled({ MORI_MEMORY_MAINTENANCE: 'off' }), false)
})

function recordingPool(handler) {
  const queries = []
  async function query(sql, values = []) {
    queries.push({ sql, values })
    return handler(sql, values)
  }
  return { queries, query, connect: async () => ({ query, release() {} }) }
}

test('expireCandidates archives candidates + linked associations + graph, never confirmed', async () => {
  const pool = recordingPool((sql) => {
    if (/UPDATE agent_memories SET status='archived'.*RETURNING id,kind/su.test(sql)) {
      return { rows: [{ id: 'moment-1', kind: 'moment' }, { id: 'fact-1', kind: 'preference' }], rowCount: 2 }
    }
    return { rows: [], rowCount: 1 }
  })
  const repository = await createPostgresMemoryRepository({ pool })
  assert.equal(await repository.expireCandidates({ userId: 'u1', days: 30 }), 2)
  const sql = pool.queries.map(({ sql: text }) => text).join('\n')
  // 只归档 candidate（confirmed/moment 已确认记录不被 TTL 触碰）。
  assert.match(sql, /status='candidate' AND updated_at < now\(\)-make_interval/u)
  assert.match(sql, /kind='association' AND status='candidate' AND \$2=ANY\(tags\)/u)
  assert.match(sql, /UPDATE memory_edges SET status='superseded'/u)
  assert.match(sql, /UPDATE memory_nodes SET status='superseded'/u)
  assert.doesNotMatch(sql, /INSERT INTO memory_tombstones/u)
})

test('delete scrubs content and invalidates derived profile snapshot', async () => {
  const pool = recordingPool((sql) => {
    if (/FROM agent_memories WHERE user_id=\$1 AND id=\$2/u.test(sql)) {
      return { rows: [{ id: 'fact-1', kind: 'preference', content: '用户喜欢徐佳莹', tags: ['preference', 'fact_key:preference:artist:x'] }] }
    }
    return { rows: [], rowCount: 1 }
  })
  const repository = await createPostgresMemoryRepository({ pool })
  assert.equal(await repository.softDelete({ userId: 'u1', id: 'fact-1' }), true)
  const sql = pool.queries.map(({ sql: text }) => text).join('\n')
  assert.match(sql, /status='deleted',content='',mood=NULL,track_uri=NULL/u)
  assert.match(sql, /UPDATE profile_snapshots SET profile='\{\}',fingerprint='invalidated'/u)
  assert.match(sql, /kind='summary' AND status='confirmed'/u) // 摘要失效
})

test('confirm invalidates summary and profile snapshot; maintenance job type accepted', async () => {
  const pool = recordingPool((sql) => {
    if (/WITH accepted AS/u.test(sql)) return { rows: [{ id: 'fact-1', kind: 'preference', source: 'user_statement' }], rowCount: 1 }
    if (/INSERT INTO memory_jobs/u.test(sql)) return { rows: [{ id: 'job-1', job_type: 'memory_maintenance', status: 'pending', attempts: 0, idempotency_key: 'k' }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  })
  const repository = await createPostgresMemoryRepository({ pool })
  const confirmed = await repository.confirmMemory({ userId: 'u1', id: 'fact-1' })
  assert.equal(confirmed.id, 'fact-1')
  const sql = pool.queries.map(({ sql: text }) => text).join('\n')
  assert.match(sql, /kind='summary' AND status='confirmed'/u)
  assert.match(sql, /UPDATE profile_snapshots/u)
  const job = await repository.enqueueMemoryJob({ userId: 'u1', jobType: 'memory_maintenance', idempotencyKey: 'memory_maintenance:2026-12-30T14' })
  assert.equal(job.jobType, 'memory_maintenance')
})

test('deleteAll covers every Phase 3/4 table including conversation embeddings and snapshots', async () => {
  const pool = recordingPool(() => ({ rows: [{ checkpoints: null }], rowCount: 1 }))
  const repository = await createPostgresMemoryRepository({ pool })
  await repository.deleteAllForUser({ userId: 'u1' })
  const sql = pool.queries.map(({ sql: text }) => text).join('\n')
  for (const table of ['memory_evidence', 'memory_edges', 'memory_nodes', 'agent_memories',
    'memory_tombstones', 'memory_jobs', 'conversation_messages', 'listening_events',
    'recommendation_events', 'profile_snapshots', 'daily_analyses']) {
    assert.match(sql, new RegExp(`DELETE FROM ${table} WHERE user_id=\\$1`, 'u'), table)
  }
})
