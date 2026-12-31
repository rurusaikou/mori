import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createDurablePostTurnProcessor, createMemoryJobRunner, postTurnJobHandler, shouldFlushJobs,
} from '../../../../src/mori-agent/memory/lifecycle/memory-jobs.mjs'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'

test('失败后即使用户不再聊天，也按到期时间重试，无需下一次手动 flush', async () => {
  const repository = fakeJobRepository()
  let attempts = 0
  const runner = createMemoryJobRunner({
    repository, userId: 'u', baseRetryMs: 10,
    handlers: { post_turn_extraction: async () => { if (++attempts === 1) throw Error('temporary') } },
  })
  await runner.enqueue({ jobType: 'post_turn_extraction', idempotencyKey: 'm1' })
  assert.equal((await runner.runDue()).retried, 1)
  for (let i = 0; i < 30 && attempts < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(repository.jobs.get('m1').status, 'completed')
  assert.equal(attempts, 2)
})

// 假 durable repository：实现 jobs API 的状态语义（真 Postgres 离线跑不了）。
function fakeJobRepository() {
  const jobs = new Map()
  return {
    available: true, jobs,
    async enqueueMemoryJob({ jobType, sourceRefs, idempotencyKey }) {
      const existing = jobs.get(idempotencyKey)
      if (existing) return { ...existing, deduplicated: true }
      const job = { id: `job-${jobs.size + 1}`, jobType, sourceRefs, status: 'pending', attempts: 0, idempotencyKey, nextRetryAt: null }
      jobs.set(idempotencyKey, job)
      return { ...job }
    },
    async claimMemoryJobs({ limit, now }) {
      const claimed = []
      for (const job of jobs.values()) {
        if (claimed.length >= limit) break
        if (job.status !== 'pending' || (job.nextRetryAt && job.nextRetryAt > now)) continue
        job.status = 'running'; job.attempts++
        claimed.push({ ...job })
      }
      return claimed
    },
    async completeMemoryJob({ id }) {
      const job = [...jobs.values()].find((item) => item.id === id)
      if (job) { job.status = 'completed'; job.sourceRefs = {} }
      return Boolean(job)
    },
    async failMemoryJob({ id, error, nextRetryAt, dead }) {
      const job = [...jobs.values()].find((item) => item.id === id)
      if (job) { job.status = dead ? 'failed' : 'pending'; job.nextRetryAt = nextRetryAt; job.lastError = error }
      return Boolean(job)
    },
    async recoverStaleMemoryJobs() {
      let recovered = 0
      for (const job of jobs.values()) if (job.status === 'running') { job.status = 'pending'; job.nextRetryAt = null; recovered++ }
      return recovered
    },
  }
}

test('M7 enqueue is idempotent and job completes with payload cleared', async () => {
  const repository = fakeJobRepository()
  const handled = []
  const runner = createMemoryJobRunner({
    repository, userId: 'u1', handlers: { post_turn_extraction: async (refs) => handled.push(refs) },
  })
  const first = await runner.enqueue({ jobType: 'post_turn_extraction', sourceRefs: { userMessage: { id: 'm1' } }, idempotencyKey: 'post_turn:m1' })
  const second = await runner.enqueue({ jobType: 'post_turn_extraction', sourceRefs: { userMessage: { id: 'm1' } }, idempotencyKey: 'post_turn:m1' })
  assert.equal(first.job.deduplicated, undefined)
  assert.equal(second.job.deduplicated, true)
  const result = await runner.runDue()
  assert.equal(result.completed, 1)
  assert.equal(handled.length, 1)
  assert.deepEqual(repository.jobs.get('post_turn:m1').sourceRefs, {})
})

test('M7 failed jobs retry with backoff then dead-letter', async () => {
  const repository = fakeJobRepository()
  let clock = Date.parse('2026-12-30T00:00:00.000Z')
  let calls = 0
  const runner = createMemoryJobRunner({
    repository, userId: 'u1', maxAttempts: 2, baseRetryMs: 1000, now: () => clock,
    handlers: { consolidation: async () => { calls++; throw new Error('llm down') } },
  })
  await runner.enqueue({ jobType: 'consolidation', sourceRefs: {}, idempotencyKey: 'consolidation:x' })
  assert.deepEqual(await runner.runDue(), { ran: true, completed: 0, failed: 0, retried: 1 })
  // 未到 next_retry_at 不重跑。
  assert.equal((await runner.runDue()).completed + calls, 1)
  clock += 1000
  assert.deepEqual(await runner.runDue(), { ran: true, completed: 0, failed: 1, retried: 0 })
  assert.equal(repository.jobs.get('consolidation:x').status, 'failed')
  assert.equal(repository.jobs.get('consolidation:x').lastError, 'llm down')
})

test('M7 startup recovery requeues crashed running jobs', async () => {
  const repository = fakeJobRepository()
  const runner = createMemoryJobRunner({
    repository, userId: 'u1', handlers: { consolidation: async () => {} },
  })
  await runner.enqueue({ jobType: 'consolidation', sourceRefs: {}, idempotencyKey: 'consolidation:crash' })
  repository.jobs.get('consolidation:crash').status = 'running' // 模拟崩溃遗留
  assert.deepEqual(await runner.recover(), { recovered: 1 })
  assert.equal((await runner.runDue()).completed, 1)
})

test('M7 in-memory fallback without DB keeps idempotency and retry semantics', async () => {
  let calls = 0
  const runner = createMemoryJobRunner({
    repository: { available: false }, userId: 'u1', maxAttempts: 1,
    handlers: { consolidation: async () => { calls++; throw new Error('nope') } },
  })
  assert.equal(runner.durable, false)
  await runner.enqueue({ jobType: 'consolidation', sourceRefs: {}, idempotencyKey: 'k1' })
  const dup = await runner.enqueue({ jobType: 'consolidation', sourceRefs: {}, idempotencyKey: 'k1' })
  assert.equal(dup.job.deduplicated, true)
  assert.deepEqual(await runner.runDue(), { ran: true, completed: 0, failed: 1, retried: 0 })
  assert.equal(calls, 1)
})

test('M7 combined trigger policy: batch, max wait, session end', () => {
  assert.equal(shouldFlushJobs({ pendingCount: 3, batchSize: 3 }).reason, 'batch_threshold')
  assert.equal(shouldFlushJobs({ pendingCount: 1, batchSize: 3, oldestAgeMs: 60_000, maxWaitMs: 60_000 }).reason, 'max_wait')
  assert.equal(shouldFlushJobs({ pendingCount: 1, batchSize: 3, sessionEnded: true }).reason, 'session_end')
  assert.equal(shouldFlushJobs({ pendingCount: 1, batchSize: 3 }).flush, false)
})

test('M7 durable post-turn facade queues extraction and retries failures', async () => {
  const repository = fakeJobRepository()
  let attempts = 0
  const processor = {
    async process() {
      attempts++
      return attempts === 1 ? { processed: false, reason: 'extraction_failed' } : { processed: true }
    },
  }
  let clock = Date.parse('2026-12-30T00:00:00.000Z')
  const runner = createMemoryJobRunner({
    repository, userId: 'u1', baseRetryMs: 1000, now: () => clock,
    handlers: { post_turn_extraction: postTurnJobHandler(processor) },
  })
  const durable = createDurablePostTurnProcessor({ processor, runner })
  const queued = await durable.process({ userMessage: { id: 'm1' }, assistantMessage: { id: 'm2' }, input: {} })
  assert.equal(queued.queued, true)
  assert.equal(attempts, 1)
  clock += 1000
  await runner.runDue()
  assert.equal(attempts, 2)
  assert.equal(repository.jobs.get('post_turn:m1').status, 'completed')
  // 重复投递同一消息不重复抽取。
  const again = await durable.process({ userMessage: { id: 'm1' }, assistantMessage: { id: 'm2' }, input: {} })
  assert.equal(again.reason, 'already_processed')
  assert.equal(attempts, 2)
})

test('M7 repository job SQL uses idempotency key and SKIP LOCKED claim', async () => {
  const queries = []
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values })
      if (/INSERT INTO memory_jobs/u.test(sql)) return { rows: [{ id: 'job-1', job_type: values[2], status: 'pending', attempts: 0, idempotency_key: values[4] }] }
      if (/UPDATE memory_jobs SET status='running'/u.test(sql)) return { rows: [{ id: 'job-1', job_type: 'consolidation', source_refs: {}, status: 'running', attempts: 1, idempotency_key: 'k' }] }
      return { rows: [], rowCount: 1 }
    },
    connect: async () => ({ query: pool.query, release() {} }),
  }
  const repository = await createPostgresMemoryRepository({ pool })
  const job = await repository.enqueueMemoryJob({ userId: 'u1', jobType: 'consolidation', sourceRefs: {}, idempotencyKey: 'k' })
  assert.equal(job.id, 'job-1')
  assert.match(queries.at(-1).sql, /ON CONFLICT \(user_id,idempotency_key\) DO NOTHING/u)
  const claimed = await repository.claimMemoryJobs({ userId: 'u1', limit: 1 })
  assert.equal(claimed[0].attempts, 1)
  assert.match(queries.at(-1).sql, /FOR UPDATE SKIP LOCKED/u)
  await repository.completeMemoryJob({ userId: 'u1', id: 'job-1' })
  assert.match(queries.at(-1).sql, /source_refs='\{\}'/u)
  await repository.recoverStaleMemoryJobs({ userId: 'u1', staleBefore: '2026-12-30T00:00:00.000Z' })
  assert.match(queries.at(-1).sql, /status='running'/u)
})
