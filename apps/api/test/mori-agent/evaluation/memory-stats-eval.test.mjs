import assert from 'node:assert/strict'
import test from 'node:test'
import { runMemoryEvaluation } from '../../../src/mori-agent/evaluation/run-memory-evaluation.mjs'
import { summarizeMemoryStats } from '../../../src/mori-agent/memory/lifecycle/memory-stats.mjs'
import { createPostgresMemoryRepository } from '../../../src/mori-agent/memory/repository/postgres-repository.mjs'

// Phase 5：评估常态化离线脚本与可观测性汇总。
test('offline memory evaluation passes gate/session annotation scoring', () => {
  const summary = runMemoryEvaluation()
  assert.equal(summary.passed, true, JSON.stringify(summary.failures))
  assert.equal(summary.gate.passed, summary.gate.total)
  assert.equal(summary.session.passed, summary.session.total)
  assert.ok(summary.caseCount >= 31)
})

test('memory stats rates use honest denominators and null when unmeasured', () => {
  const stats = summarizeMemoryStats({
    statusCounts: { candidate: 4, confirmed: 6, rejected: 2, archived: 3, deleted: 1 },
    kindCounts: { preference: 10, moment: 3, association: 3 },
    jobCounts: { completed: 9, failed: 1, pending: 2 },
    tombstoneCount: 3, profileVersion: 5,
    gate: { skipped: 3, passed: 7 },
    recall: { searches: 10, hits: 4 },
    cache: { hits: 8, misses: 2 },
  })
  assert.equal(stats.candidateBacklog, 4)
  assert.equal(stats.confirmationRate, 6 / 8)
  assert.equal(stats.archiveRate, 3 / 16)
  assert.equal(stats.jobs.failureRate, 0.1)
  assert.equal(stats.gateSkipRate, 0.3)
  assert.equal(stats.recallHitRate, 0.4)
  assert.equal(stats.semanticCacheHitRate, 0.8)
  const empty = summarizeMemoryStats()
  assert.equal(empty.confirmationRate, null)
  assert.equal(empty.gateSkipRate, null)
  assert.equal(empty.semanticCacheHitRate, null)
})

test('repository memoryStats aggregates status/kind/job counts from DB', async () => {
  const queries = []
  const pool = {
    async query(sql) {
      queries.push(sql)
      if (/GROUP BY status/u.test(sql) && /agent_memories/u.test(sql)) return { rows: [{ status: 'candidate', count: 4 }, { status: 'confirmed', count: 6 }] }
      if (/GROUP BY kind/u.test(sql)) return { rows: [{ kind: 'preference', count: 10 }] }
      if (/memory_jobs/u.test(sql)) return { rows: [{ status: 'completed', count: 9 }] }
      return { rows: [{ tombstones: 3, profile_version: 5, conversations: 20, listening_events: 30, recommendation_events: 7 }] }
    },
  }
  const repository = await createPostgresMemoryRepository({ pool, initializeSchema: false })
  const raw = await repository.memoryStats({ userId: 'u1' })
  for (const sql of queries) {
    assert.match(sql, /^\s*SELECT\s/iu, '统计路径只能读取')
    assert.doesNotMatch(sql, /\b(?:CREATE|ALTER|DROP|DELETE|UPDATE|INSERT)\b/iu)
  }
  assert.deepEqual(raw.statusCounts, { candidate: 4, confirmed: 6 })
  assert.equal(raw.profileVersion, 5)
  assert.equal(summarizeMemoryStats(raw).candidateBacklog, 4)
})
