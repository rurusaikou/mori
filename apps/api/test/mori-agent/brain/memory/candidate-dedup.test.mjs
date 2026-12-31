import assert from 'node:assert/strict'
import test from 'node:test'
import { musicFactKey, normalizeFactKeyPart, oppositeMusicFactKey } from '../../../../src/mori-agent/memory/repository/fact-key.mjs'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'

test('fact key normalization: simplified/traditional, full/half width, trim and case merge', () => {
  const simplified = musicFactKey({ category: 'preference', dimension: 'artist', attribute: '徐佳莹' })
  assert.equal(musicFactKey({ category: 'preference', dimension: 'artist', attribute: '徐佳瑩' }), simplified)
  assert.equal(musicFactKey({ category: 'preference', dimension: 'artist', attribute: ' 徐佳莹 ' }), simplified)
  assert.equal(normalizeFactKeyPart('ＡＢＣ　１２３'), 'abc123')
  // 相反偏好键不同，保留冲突；无法解析的对象文本不同也不合并。
  assert.notEqual(oppositeMusicFactKey({ category: 'preference', dimension: 'artist', attribute: '徐佳莹' }), simplified)
  assert.notEqual(
    musicFactKey({ category: 'preference', dimension: 'artist', attribute: '那个唱民谣的' }),
    musicFactKey({ category: 'preference', dimension: 'artist', attribute: '那个唱民谣的女生' }))
  assert.equal(musicFactKey({ category: 'preference', dimension: null, attribute: '徐佳莹' }), null)
  // 一条消息多个偏好、喜欢歌手但不喜欢某首歌：维度/对象不同，键不同各自保存。
  assert.notEqual(simplified, musicFactKey({ category: 'preference', dimension: 'artist', attribute: '周杰伦' }))
  assert.notEqual(simplified, musicFactKey({ category: 'dislike', dimension: 'track', attribute: 'spotify:track:1' }))
})

/**
 * 内存假 DB：只实现 upsertMusicFact 用到的 SQL 形状，advisory lock 按键
 * 串行（事务提交/回滚释放），证据唯一约束按 (memory, source) 幂等。
 * 它验证的是仓库发出的锁与查询顺序，不冒充真实 Postgres。
 */
function createFakePool() {
  const memories = []
  const evidence = []
  const locks = new Map()
  const queries = []
  async function acquire(key) {
    while (locks.has(key)) await locks.get(key)
    let release
    locks.set(key, new Promise((resolve) => { release = resolve }))
    return () => { locks.delete(key); release() }
  }
  const pool = {
    query: async () => ({ rows: [] }),
    connect: async () => {
      let releaseLock = null
      return {
        release() {},
        async query(sql, values = []) {
          queries.push({ sql, values })
          if (/^BEGIN/.test(sql)) return { rows: [] }
          if (/^(COMMIT|ROLLBACK)/.test(sql)) { releaseLock?.(); releaseLock = null; return { rows: [] } }
          if (/pg_advisory_xact_lock/.test(sql)) { releaseLock = await acquire(values[0]); return { rows: [] } }
          if (/SELECT id,status,confidence,content FROM agent_memories/.test(sql)) {
            const [, content, , factKey, category] = values
            const found = memories.find((m) => m.tags.includes(category)
              && (m.content.toLowerCase() === content.toLowerCase() || (factKey && m.tags.includes(factKey))))
            return { rows: found ? [{ id: found.id, status: found.status, confidence: 0.9 }] : [] }
          }
          if (/SELECT id FROM agent_memories/.test(sql)) {
            const found = memories.find((m) => m.tags.includes(values[1]))
            return { rows: found ? [{ id: found.id }] : [] }
          }
          if (/UPDATE agent_memories SET confidence/.test(sql)) return { rows: [], rowCount: 1 }
          if (/INSERT INTO agent_memories/.test(sql)) {
            memories.push({ id: values[0], content: values[2], status: values[3], tags: values[8] })
            return { rows: [], rowCount: 1 }
          }
          if (/INSERT INTO memory_evidence/.test(sql)) {
            const [, , memoryId, , sourceId] = values
            if (evidence.some((e) => e.memoryId === memoryId && e.sourceId === sourceId)) return { rows: [] }
            evidence.push({ id: values[0], memoryId, sourceId })
            return { rows: [{ id: values[0] }] }
          }
          if (/SELECT count\(\*\)::integer AS count FROM memory_evidence/.test(sql)) {
            return { rows: [{ count: evidence.filter((e) => e.memoryId === values[1]).length }] }
          }
          if (/SELECT id FROM memory_evidence/.test(sql)) {
            const found = evidence.find((e) => e.memoryId === values[1] && e.sourceId === values[3])
            return { rows: found ? [{ id: found.id }] : [] }
          }
          if (/INSERT INTO memory_nodes/.test(sql)) return { rows: [{ id: `node-${values[2]}-${values[3]}` }], rowCount: 1 }
          return { rows: [], rowCount: 1 }
        },
      }
    },
  }
  return { pool, memories, evidence, queries }
}

const fact = (overrides = {}) => ({
  userId: 'u1', category: 'preference', dimension: 'artist', attribute: '徐佳莹',
  content: '用户喜欢徐佳莹', evidence: '我一直很喜欢徐佳莹', confidence: 0.9,
  sourceMessageId: 'm1', createdAt: '2026-12-30T05:00:00.000Z', ...overrides,
})

test('same message reprocess is idempotent; second message merges evidence into one candidate', async () => {
  const { pool, memories, evidence } = createFakePool()
  const logs = []
  const repository = await createPostgresMemoryRepository({ pool, logInfo: (c, e, d) => logs.push([e, d]) })
  const first = await repository.upsertMusicFact(fact())
  const retry = await repository.upsertMusicFact(fact())
  assert.equal(retry.id, first.id)
  assert.equal(retry.deduplicated, true)
  assert.equal(retry.dedupDecision, 'merged_existing')
  assert.equal(memories.length, 1)
  assert.equal(evidence.length, 1)
  assert.equal(retry.evidenceCount, 1)

  const second = await repository.upsertMusicFact(fact({
    sourceMessageId: 'm2', evidence: '我真的很喜欢徐佳瑩', attribute: '徐佳瑩',
    content: '用户喜欢徐佳瑩',
  }))
  assert.equal(second.id, first.id)
  assert.equal(memories.length, 1)
  assert.equal(evidence.length, 2)
  assert.equal(second.evidenceCount, 2)
  const upsertLogs = logs.filter(([event]) => event === 'music_fact_upserted')
  assert.deepEqual(upsertLogs.map(([, d]) => d.dedupDecision),
    ['inserted_new', 'merged_existing', 'merged_existing'])
})

test('opposite preference stays as conflict candidate, never merged or overwriting', async () => {
  const { pool, memories } = createFakePool()
  const repository = await createPostgresMemoryRepository({ pool })
  const liked = await repository.upsertMusicFact(fact({ confirmed: true }))
  const disliked = await repository.upsertMusicFact(fact({
    category: 'dislike', content: '用户不喜欢徐佳莹', evidence: '我现在不喜欢徐佳莹了', sourceMessageId: 'm2',
  }))
  assert.notEqual(disliked.id, liked.id)
  assert.equal(disliked.deduplicated, false)
  assert.equal(disliked.dedupDecision, 'conflict_retained')
  assert.equal(memories.length, 2)
  // 已确认记录不被冲突候选静默覆盖，新候选仍是 candidate 待确认。
  assert.equal(memories[0].status, 'confirmed')
  assert.equal(memories[1].status, 'candidate')
})

test('unresolvable entities are not merged', async () => {
  const { pool, memories } = createFakePool()
  const repository = await createPostgresMemoryRepository({ pool })
  await repository.upsertMusicFact(fact({ attribute: '那个唱民谣的', content: '用户喜欢那个唱民谣的', evidence: '我喜欢那个唱民谣的' }))
  const second = await repository.upsertMusicFact(fact({
    attribute: '那个唱民谣的女生', content: '用户喜欢那个唱民谣的女生',
    evidence: '我喜欢那个唱民谣的女生', sourceMessageId: 'm2',
  }))
  assert.equal(second.deduplicated, false)
  assert.equal(memories.length, 2)
})

test('concurrent writes of the same candidate produce one record under the advisory lock', async () => {
  const { pool, memories, evidence, queries } = createFakePool()
  const repository = await createPostgresMemoryRepository({ pool })
  const [a, b] = await Promise.all([
    repository.upsertMusicFact(fact({ sourceMessageId: 'm1' })),
    repository.upsertMusicFact(fact({ sourceMessageId: 'm2', attribute: '徐佳瑩', content: '用户喜欢徐佳瑩' })),
  ])
  assert.equal(a.id, b.id)
  assert.equal(memories.length, 1)
  assert.equal(evidence.length, 2)
  const lockQueries = queries.filter(({ sql }) => /pg_advisory_xact_lock/.test(sql))
  assert.equal(lockQueries.length, 2)
  // 简繁归一后两把锁是同一把，串行化才成立。
  assert.equal(lockQueries[0].values[0], lockQueries[1].values[0])
})
