import assert from 'node:assert/strict'
import test from 'node:test'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'
import { applyConversationGate } from '../../../../src/mori-agent/memory/retrieval/context-gate.mjs'
import { prepareRelevantMemory } from '../../../../src/mori-agent/agent/runtime/runtime-support.mjs'
import { buildMoriContext } from '../../../../src/mori-agent/agent/context/context-builder.mjs'
import { createAgentState } from '../../../../src/mori-agent/agent/state/state.mjs'

// Phase 3 历史对话检索：关键词+语义混合、无 embedding 关键词降级、
// 相关性门+预算注入、溯源日志。真 Postgres 不可用，假 DB 验 SQL。

const row = (overrides = {}) => ({
  id: 'msg-1', role: 'user', content: '毕业那天我们一起听这首歌', local_date: '2026-11-01',
  exchange_id: 'ex-1', track_uri: 'spotify:track:1', track_title: 'Song', track_artist: 'Artist',
  created_at: '2026-11-01T10:00:00.000Z', semantic_score: 0.8, keyword_score: 0.5, ...overrides,
})

test('Phase3 conversation search is hybrid with embedding, keyword-only without', async () => {
  const queries = []
  const logs = []
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values })
      if (/FROM conversation_messages/su.test(sql) && /semantic_score/su.test(sql)) return { rows: [row()], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
  }
  const embeddingProvider = { model: 'test-embed', dimensions: 3, embed: async () => [0.1, 0.2, 0.3] }
  const hybrid = await createPostgresMemoryRepository({
    pool, embeddingProvider, logInfo: (scope, event, data) => logs.push({ scope, event, data }),
  })
  const matches = await hybrid.searchConversations({ userId: 'u1', query: '毕业那天听的歌', limit: 5 })
  assert.equal(matches[0].mode, 'hybrid')
  assert.equal(matches[0].matchReason, 'HYBRID')
  assert.equal(matches[0].localDate, '2026-11-01')
  assert.equal(matches[0].track.title, 'Song')
  assert.ok(Math.abs(matches[0].score - (0.6 * 0.8 + 0.4 * 0.5)) < 1e-9)
  const hybridSql = queries.find(({ sql }) => /FROM conversation_messages/su.test(sql) && /semantic_score/su.test(sql)).sql
  assert.match(hybridSql, /status='completed'/u)
  assert.match(hybridSql, /embedding <=> \$2::vector/u)
  assert.match(hybridSql, /similarity\(content,\$3\)/u)
  assert.equal(logs.find((log) => log.event === 'conversation_search_completed').data.mode, 'hybrid')

  queries.length = 0
  const keyword = await createPostgresMemoryRepository({ pool })
  const degraded = await keyword.searchConversations({ userId: 'u1', query: '毕业' })
  assert.equal(degraded[0].mode, 'keyword')
  assert.equal(degraded[0].matchReason, 'KEYWORD')
  const keywordSql = queries.find(({ sql }) => /FROM conversation_messages/su.test(sql) && /semantic_score/su.test(sql)).sql
  assert.doesNotMatch(keywordSql, /embedding <=>/u)
  assert.match(keywordSql, /content % \$2 OR content ILIKE/u)
})

test('Phase3 completed conversation messages get embeddings, pending do not', async () => {
  const queries = []
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values })
      if (/INSERT INTO conversation_messages/su.test(sql)) return { rows: [{ id: 'msg-1' }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    },
  }
  let embeds = 0
  const repository = await createPostgresMemoryRepository({
    pool,
    embeddingProvider: { model: 'test-embed', dimensions: 3, embed: async () => { embeds++; return [0.1, 0.2, 0.3] } },
  })
  const base = {
    id: 'msg-1', userId: 'u1', exchangeId: 'ex-1', role: 'user', content: '毕业那天',
    timeZone: 'Asia/Tokyo', createdAt: '2026-11-01T10:00:00.000Z',
  }
  await repository.appendConversationMessage({ ...base, status: 'pending' })
  assert.equal(embeds, 0)
  await repository.appendConversationMessage({ ...base, status: 'completed' })
  assert.equal(embeds, 1)
  const insert = queries.filter(({ sql }) => /INSERT INTO conversation_messages/su.test(sql)).at(-1)
  assert.match(insert.sql, /embedding, embedding_model/u)
  assert.equal(insert.values.at(-1), 'test-embed')
})

test('Phase3 conversation gate: relevance threshold, history dedupe, budget', () => {
  const candidate = (overrides = {}) => ({
    id: 'c1', role: 'user', content: '毕业那天我们一起听这首歌', score: 0.68,
    matchReason: 'HYBRID', mode: 'hybrid', localDate: '2026-11-01', ...overrides,
  })
  const low = applyConversationGate([candidate({ score: 0.1 })])
  assert.equal(low.selected.length, 0)
  assert.equal(low.decisions[0].reason, 'below_conversation_threshold')
  const inHistory = applyConversationGate([candidate()], { historyContents: ['毕业那天我们一起听这首歌'] })
  assert.equal(inHistory.decisions[0].reason, 'already_in_history')
  const many = applyConversationGate([
    candidate(), candidate({ id: 'c2', content: '另一段过去' }), candidate({ id: 'c3', content: '第三段过去' }),
  ])
  assert.equal(many.selected.length, 2)
  assert.equal(many.decisions.at(-1).reason, 'over_context_budget')
  assert.equal(many.decisions[0].reason, 'conversation_relevant')
})

test('Phase3 runtime injects relevant past conversation with provenance only', async () => {
  const repository = {
    available: true,
    async retrieveRelevant() { return [] },
    async listTasteProfile() { return [] },
    async retrieveAssociations() { return [] },
    async getLatestRecommendationEvent() { return null },
    async searchConversations() {
      return [
        {
          id: 'c1', role: 'user', content: '毕业那天我们一起听这首歌', localDate: '2026-11-01',
          score: 0.68, matchReason: 'HYBRID', mode: 'hybrid',
          track: { uri: 'spotify:track:1', title: 'Song', artist: 'Artist' },
        },
        { id: 'c2', role: 'user', content: '无关的旧消息', localDate: '2026-10-01', score: 0.05, matchReason: 'KEYWORD', mode: 'keyword' },
      ]
    },
  }
  const state = createAgentState({ userMessage: '还记得毕业那天听的歌吗', currentTrack: null })
  const memory = await prepareRelevantMemory(state, { memoryRepository: repository, memoryUserId: 'u1' })
  assert.equal(memory.conversations.length, 1)
  assert.deepEqual(memory.conversationDecisions.map((d) => d.reason), ['conversation_relevant', 'below_conversation_threshold'])
  const built = buildMoriContext({ persona: 'Mori', state, relevantMemory: memory })
  assert.match(built.system, /历史对话原文；日期=2026-11-01；角色=user；匹配=HYBRID/u)
  assert.match(built.system, /毕业那天我们一起听这首歌/u)
  assert.doesNotMatch(built.system, /无关的旧消息/u)
})
