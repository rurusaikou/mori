import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import pg from 'pg'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'
import { createPostTurnMemoryProcessor } from '../../../../src/mori-agent/memory/lifecycle/post-turn-processor.mjs'
import { createDurablePostTurnProcessor, createMemoryJobRunner, postTurnJobHandler } from '../../../../src/mori-agent/memory/lifecycle/memory-jobs.mjs'
import { createMemoryCapability } from '../../../../src/mori-agent/memory/extraction/memory.service.mjs'
import { createCapabilityLlm } from '../../../../src/mori-agent/infrastructure/llm.mjs'
import { createMoriAgent } from '../../../../src/mori-agent/agent/runtime/index.mjs'
import { createAgentRoutes } from '../../../../src/routes/agent.mjs'
import { createMemoryRoutes } from '../../../../src/routes/memory.mjs'
import { prepareRelevantMemory } from '../../../../src/mori-agent/agent/runtime/runtime-support.mjs'
import { loadRecommendationContext } from '../../../../src/mori-agent/music/recommendation/recommendation-context.mjs'
import { createThreadHistory } from '../../../../src/mori-agent/memory/archive/thread-history.mjs'
import { createMemoryMaintenance } from '../../../../src/mori-agent/memory/lifecycle/memory-maintenance.mjs'

// 显式运行。保留生产 SQL 的约束、索引和参数绑定，只把建表限定为本连接临时表。
// 用 savepoint 承接仓库的内部事务，避免 COMMIT 提前结束测试最外层的回滚边界。
test('PostgreSQL 记忆链路', async (t) => {
  const connectionString = process.env.MORI_MEMORY_DATABASE_URL
  assert.ok(connectionString && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname), '需要本机测试库')
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 4000 })
  await client.connect()
  try {
    await client.query("BEGIN; SET LOCAL search_path = pg_temp, public; SET LOCAL statement_timeout = '5s'")
    const tx = new Map([['BEGIN', 'SAVEPOINT repo'], ['COMMIT', 'RELEASE SAVEPOINT repo'], ['ROLLBACK', 'ROLLBACK TO SAVEPOINT repo']])
    const namespace = 'test_' + randomUUID().replaceAll('-', '')
    let queued = Promise.resolve()
    let schemaReady
    const execute = (sql, values) => {
      if (typeof sql !== 'string') {
        // Saver 对二进制 checkpoint 使用带自定义 types 的 QueryConfig。
        assert.match(sql.text, /"mori_threads"\./u)
        return client.query({ ...sql, text: sql.text.replaceAll('mori_threads', namespace) })
      }
      assert.doesNotMatch(sql, /public\./iu)
      // Saver 首次 setup 用捕获 42P01 判断版本，外层事务内预建空版本表，
      // 否则预期中的缺表探测也会令整个测试事务失效。
      if (sql.startsWith('CREATE SCHEMA')) {
        assert.equal(sql, 'CREATE SCHEMA IF NOT EXISTS "mori_threads"')
        schemaReady ??= client.query(`CREATE SCHEMA ${namespace}; CREATE TABLE ${namespace}.checkpoint_migrations(v integer PRIMARY KEY)`)
        return schemaReady
      }
      if (sql.includes('mori_threads')) return client.query(sql.replaceAll('mori_threads', namespace), values)
      const scoped = sql.replace(/^CREATE EXTENSION .*;$/gmu, '')
        .replaceAll('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE IF NOT EXISTS')
      // prune 使用 BEGIN ISOLATION LEVEL …，同样只能开嵌套保存点。
      return client.query(tx.get(sql.startsWith('BEGIN ') ? 'BEGIN' : sql) ?? scoped, values)
    }
    // 测试的连接池只有一条连接，按顺序模拟并发读取。
    const query = (sql, values) => {
      const pending = queued.then(() => execute(sql, values))
      queued = pending.catch(() => {})
      return pending
    }
    const pool = { query, connect: async () => ({ query, release() {} }) }
    const open = () => createPostgresMemoryRepository({ pool })
    const repository = await open()
    const userId = randomUUID()
    const other = randomUUID()
    const timeZone = 'Asia/Tokyo'
    const createdAt = new Date().toISOString()
    const content = '我喜欢徐佳莹'
    const message = { userId, exchangeId: randomUUID(), timeZone, createdAt, status: 'completed', role: 'user', content }
    const pending = await repository.appendConversationMessage({ ...message, status: 'pending' })
    const userMessage = await repository.appendConversationMessage(message)
    assert.equal(pending.id, userMessage.id)
    const assistantMessage = await repository.appendConversationMessage({ ...message, role: 'assistant', content: '嗯。' })
    const fact = { category: 'preference', dimension: 'artist', attribute: '徐佳莹', content, evidence: content, confidence: 0.9 }
    const errors = []
    const logError = (_, event, error) => errors.push(error)
    const processor = createPostTurnMemoryProcessor({
      repository, userId, logError,
      extractor: async () => ({ success: true, data: { facts: [fact], moments: [] } }),
    })
    const runner = createMemoryJobRunner({ repository, userId, logError, handlers: { post_turn_extraction: postTurnJobHandler(processor) } })
    const job = { jobType: 'post_turn_extraction', sourceRefs: { input: { userMessage: content }, userMessage, assistantMessage }, idempotencyKey: userMessage.id }
    await runner.enqueue(job)
    const result = await runner.runDue()
    if (errors.length) throw errors[0]
    assert.equal(result.completed, 1)
    assert.equal((await runner.enqueue(job)).job.deduplicated, true)
    const lookup = { userId, query: '徐佳莹' }
    assert.equal((await repository.searchConversations(lookup)).length, 1)
    assert.deepEqual(await repository.retrieveRelevant(lookup), [])
    const [candidate] = await repository.retrieveRelevant({ ...lookup, includeCandidates: true })
    assert.equal(candidate.status, 'candidate')
    assert.deepEqual((await loadRecommendationContext({ repository, userId })).context.preferences, [])
    const next = await repository.appendConversationMessage({ ...message, exchangeId: randomUUID() })
    const duplicate = { ...fact, userId, createdAt, sourceMessageId: next.id, attribute: '徐佳瑩', content: '我也喜欢徐佳瑩' }
    const merged = await repository.upsertMusicFact(duplicate)
    assert.equal(merged.id, candidate.id)
    assert.equal(merged.evidenceCount, 2)
    assert.equal((await repository.upsertMusicFact(duplicate)).evidenceCount, 2)
    const target = { userId, id: candidate.id }
    assert.equal(await repository.confirmMemory({ ...target, userId: other }), null)
    assert.equal((await repository.confirmMemory(target)).id, candidate.id)
    await repository.refreshTasteProfile({ userId })
    assert.equal((await repository.retrieveRelevant(lookup))[0].id, candidate.id)
    assert.deepEqual(await repository.retrieveRelevant({ ...lookup, userId: other }), [])
    const options = { memoryRepository: repository, memoryUserId: userId }
    for (const userMessage of ['徐佳莹', content]) await t.test('关键词召回 ' + userMessage, async () => {
      const recall = await prepareRelevantMemory({ userMessage, conversationHistory: [] }, options)
      assert.equal(recall.source, 'SERVER_MEMORY')
      assert.equal(recall.matches[0]?.id, candidate.id, JSON.stringify(recall.recallDecisions))
    })
    await t.test('pgvector 对照，区分向量缺失、相似度 0 和相似度 1', async () => {
      const keyword = (await query('SELECT similarity($1,$2) AS score', [content, lookup.query])).rows[0].score
      const score = async repo => (await repo.retrieveRelevant(lookup))[0].score
      const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} vs ${expected}`)
      near(await score(repository), keyword * fact.confidence)
      // 固定正交向量只验证 SQL 和分数传递，不测真实 embedding 模型质量。
      const axis = i => Array.from({ length: 768 }, (_, j) => Number(i === j))
      const hybrid = await createPostgresMemoryRepository({ pool, embeddingProvider: { model: 'fixture', dimensions: 768, embed: async () => axis(0) } })
      near(await score(hybrid), keyword * fact.confidence)
      const [archive] = await hybrid.searchConversations(lookup)
      near(archive.score, keyword)
      assert.equal(archive.mode, 'keyword')
      for (const i of [1, 0]) {
        await query('UPDATE agent_memories SET embedding=$2::vector WHERE id=$1', [candidate.id, JSON.stringify(axis(i))])
        near(await score(hybrid), (0.6 * (1 - i) + 0.4 * keyword) * fact.confidence)
        near(await score(repository), keyword * fact.confidence)
      }
      assert.deepEqual(await repository.retrieveRelevant({ userId, query: '完全无关的字符串' }), [])
    })
    const recommendation = await loadRecommendationContext({ repository, userId })
    assert.equal(recommendation.context.preferences[0]?.artist, '徐佳莹')
    const track = { uri: 'spotify:track:sample', title: '测试曲目', artist: '徐佳莹' }
    const actionId = randomUUID()
    const decision = { userId, actionId, recommendationId: actionId, selectedTrack: track, intent: 'RECOMMEND',
      profileVersion: recommendation.profileVersion, executionResult: { outcome: 'SUCCESS' } }
    assert.ok((await repository.recordRecommendationEvent(decision)).stored)
    assert.ok((await repository.recordRecommendationEvent(decision)).duplicate)
    const playback = { userId, actionId, recommendationId: actionId, idempotencyKey: actionId, type: 'started',
      source: 'agent_selected', timeZone, track, occurredAt: createdAt, positionMs: 0, durationMs: 120000 }
    assert.ok((await repository.appendListeningEvent(playback)).stored)
    assert.ok((await repository.appendListeningEvent(playback)).duplicate)
    const followup = await prepareRelevantMemory({ userMessage: '为什么推荐这首？', currentTrack: track, conversationHistory: [] }, options)
    assert.equal(followup.latestRecommendation?.actionId, actionId)
    assert.equal((await repository.listListeningEvents({ userId })).length, 1)
    const summary = await repository.refreshLongTermSummary({ userId })
    assert.ok(summary.content.includes(content))
    const reopened = await open()
    assert.equal((await reopened.getLongTermSummary({ userId })).id, summary.id)
    assert.equal(await reopened.softDelete(target), true)
    assert.equal(await reopened.getLongTermSummary({ userId }), null)
    assert.equal((await reopened.upsertMusicFact(duplicate)).tombstoned, true)
    assert.deepEqual(await reopened.retrieveRelevant(lookup), [])
    const manual = { userId, id: randomUUID(), track, mood: '平静', content: '下班路上', createdAt }
    const saved = await reopened.createMoment(manual)
    assert.equal((await reopened.createMoment(manual)).evidenceId, saved.evidenceId)
    assert.equal((await reopened.retrieveAssociations({ userId, trackUri: track.uri })).length, 1)
    assert.equal(await reopened.softDelete({ userId, id: manual.id }), true)
    assert.deepEqual(await reopened.retrieveAssociations({ userId, trackUri: track.uri }), [])
    const maintenance = createMemoryMaintenance({ repository: reopened, userId,
      refreshProfileSnapshot: () => loadRecommendationContext({ repository: reopened, userId }) })
    assert.deepEqual((await maintenance.runOnce()).errors, [])
    assert.ok(await reopened.memoryStats({ userId }))
    const threadId = randomUUID()
    const key = JSON.stringify([userId, threadId])
    const threads = createThreadHistory(await reopened.createThreadSaver())
    const constraints = { artist: '徐佳莹', exclusiveArtist: true, mood: null }
    await threads.save(key, content, '嗯。', createdAt, [], null, null, null, constraints)
    const restored = createThreadHistory(await reopened.createThreadSaver())
    const snapshot = await restored.read(key)
    assert.deepEqual(snapshot.history.map(turn => turn.content), [content, '嗯。'])
    assert.equal(snapshot.sessionConstraints.artist, constraints.artist)
    assert.ok(!(await restored.read(JSON.stringify([other, threadId]))))
    assert.ok(!(await restored.read(JSON.stringify([userId, randomUUID()]))))
    await t.test('HTTP 聊天 → 后台抽取 → 设置页确认 → 空历史新会话模型输入', () => checkRoutes(reopened, restored))
  } finally {
    try { await client.query('ROLLBACK') } finally { await client.end() }
  }
})

async function checkRoutes(repository, threads) {
  const userId = randomUUID()
  const content = '我喜欢徐佳莹'
  const live = process.env.MORI_TEST_LOCAL_EXTRACTION === '1'
  if (live) assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(process.env.MORI_LLM_ENDPOINT).hostname))
  // 默认固定模型输出，只测真实链路。显式开启后只有抽取使用本机模型，
  // 对话模型仍固定，便于直接核对确认前后实际拼入系统消息的证据。
  const structured = live ? createCapabilityLlm({ env: { ...process.env, MORI_LLM_SEND_API_KEY: 'false' } })
    : async () => ({ model: 'fixture', data: { facts: [{
      category: 'preference', dimension: 'artist', attribute: '徐佳莹', confidence: 0.9, content, evidence: content,
    }], moments: [] } })
  const capability = createMemoryCapability(structured)
  const processor = createPostTurnMemoryProcessor({ repository, userId, extractor: input => capability.execute(input) })
  const runner = createMemoryJobRunner({ repository, userId, maxAttempts: 1, handlers: { post_turn_extraction: postTurnJobHandler(processor) } })
  const jobs = createDurablePostTurnProcessor({ processor, runner })
  let system
  const options = { memoryRepository: repository, memoryUserId: userId, threads }
  const productAgent = createMoriAgent(async ({ messages }) => {
    system = messages[0].content
    return { content: '嗯。', model: 'fixture', toolCalls: [] }
  }, { ...options, runtime: 'langgraph', persona: 'Mori', musicSearchMode: 'library' })
  const done = Promise.withResolvers()
  const chat = createAgentRoutes({ ...options, productAgent, postTurnMemoryProcessor: {
    process: payload => jobs.process(payload).then(done.resolve, done.reject),
  } })
  const settings = createMemoryRoutes({ repository, userId })
  const server = createServer(async (req, res) => {
    if (!await chat(req, res) && !await settings(req, res)) res.writeHead(404).end()
  })
  const input = { playbackState: { status: 'none', currentTrack: null, availability: 'ready' }, currentTrack: null, conversationHistory: [] }
  const ask = async () => {
    const result = await productAgent.execute({ ...input, userMessage: '徐佳莹' })
    assert.ok(result.success, result.error)
    return system
  }
  let timer
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + server.address().port
    const response = await fetch(base + '/agent/run', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, threadId: randomUUID(), userMessage: content }) })
    assert.equal((await response.json()).finalResponse, '嗯。')
    await Promise.race([done.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('post-turn 超时')), live ? 60000 : 3000)
    })])
    const { memories } = await (await fetch(base + '/memory/memories')).json()
    const pending = memories.find(item => item.status === 'candidate' && item.kind === 'preference')
    assert.ok(pending?.content.includes('徐佳莹'))
    assert.ok(!(await ask()).includes(pending.content))
    const confirm = await fetch(base + '/memory/memories/' + pending.id + '/confirm', { method: 'POST' })
    assert.equal((await confirm.json()).confirmed, true)
    assert.ok((await ask()).includes(pending.content))
  } finally {
    clearTimeout(timer)
    await new Promise(resolve => server.close(resolve))
  }
}
