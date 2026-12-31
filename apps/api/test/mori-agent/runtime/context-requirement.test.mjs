/**
 * Phase 4 Context Builder 任务驱动（设计 v1.0 §7）+ 长期摘要
 * （§4.3 Summaries）：Requirement 由 matchedRule + Session State
 * 确定性决定检索子集；分段预算与裁剪日志；摘要抽取式生成保留
 * 证据引用、删除传播失效、Context 压缩位使用。真 Postgres
 * 跑不了，SQL 用假 DB 断言。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveContextRequirement } from '../../../src/mori-agent/agent/context/context-requirement.mjs'
import { buildMoriContext } from '../../../src/mori-agent/agent/context/context-builder.mjs'
import { createAgentState } from '../../../src/mori-agent/agent/state/state.mjs'
import { prepareRelevantMemory } from '../../../src/mori-agent/agent/runtime/runtime-support.mjs'
import { createPostgresMemoryRepository } from '../../../src/mori-agent/memory/repository/postgres-repository.mjs'
import { createMemoryConsolidation } from '../../../src/mori-agent/memory/lifecycle/consolidation.mjs'
import { applyContextGate } from '../../../src/mori-agent/memory/retrieval/context-gate.mjs'

test('requirement maps router rules and session signals to subsets', () => {
  const pause = deriveContextRequirement({ matchedRule: 'playback_control_pause', kind: 'playback_control', userMessage: '暂停' })
  assert.equal(pause.task, 'playback_control')
  assert.equal(pause.sources.memory, false)
  assert.equal(pause.sources.session, true)
  const next = deriveContextRequirement({ matchedRule: 'playback_control_next', kind: 'playback_control', userMessage: '换一首' })
  assert.equal(next.sources.memory, false) // 靠约束/last request 承接，不查长期记忆

  const search = deriveContextRequirement({ matchedRule: 'explicit_search_titled', kind: 'explicit_search', userMessage: '放《晴天》' })
  assert.equal(search.task, 'entity_search')
  assert.deepEqual([search.sources.memory, search.sources.taste, search.sources.decision], [true, false, false])

  const direction = deriveContextRequirement({ userMessage: '我只想听徐佳莹的' })
  assert.equal(direction.task, 'recommendation')
  assert.equal(direction.sources.taste, true)
  assert.equal(direction.sources.conversations, false)

  const proposal = deriveContextRequirement({ matchedRule: 'proposal_yes', kind: 'proposal_accept', userMessage: '好' })
  assert.equal(proposal.task, 'recommendation')

  const trackQuery = deriveContextRequirement({ userMessage: '为什么推荐这首歌', hasCurrentTrack: true })
  assert.equal(trackQuery.task, 'track_query')
  assert.deepEqual([trackQuery.sources.decision, trackQuery.sources.knowledge, trackQuery.sources.taste], [true, true, false])

  const chat = deriveContextRequirement({ userMessage: '今天天气不错' })
  assert.equal(chat.task, 'chat')
  assert.deepEqual([chat.sources.memory, chat.sources.summary, chat.sources.taste], [true, true, false])
  assert.ok(chat.limits.memory < 5)

  const mixed = deriveContextRequirement({ userMessage: '放首徐佳莹的，她是我最喜欢的歌手', hasCurrentTrack: true })
  assert.equal(mixed.task, 'unknown')
  assert.ok(Object.values(mixed.sources).every(Boolean))
})

test('prepareRelevantMemory only queries required sources', async () => {
  const calls = []
  const repository = {
    available: true,
    retrieveRelevant: async () => { calls.push('memory'); return [] },
    listTasteProfile: async () => { calls.push('taste'); return [] },
    retrieveAssociations: async () => { calls.push('associations'); return [] },
    getLatestRecommendationEvent: async () => { calls.push('decision'); return null },
    searchConversations: async () => { calls.push('conversations'); return [] },
    getLongTermSummary: async () => { calls.push('summary'); return { id: 's1', content: '长期摘要内容', evidenceRefs: ['m1'] } },
  }
  const track = { uri: 'spotify:track:1', title: 'Song', artist: 'Artist' }
  const pauseState = createAgentState({ userMessage: '暂停', currentTrack: track })
  const pauseReq = deriveContextRequirement({ matchedRule: 'playback_control_pause', kind: 'playback_control', userMessage: '暂停' })
  const paused = await prepareRelevantMemory(pauseState, { memoryRepository: repository, memoryUserId: 'u1', requirement: pauseReq })
  assert.deepEqual(calls, []) // 播放控制不检索长期记忆
  assert.ok(paused.skippedSources.includes('memory'))
  assert.equal(paused.requirement.task, 'playback_control')

  const chatState = createAgentState({ userMessage: '今天天气不错' })
  const chatReq = deriveContextRequirement({ userMessage: '今天天气不错' })
  const chat = await prepareRelevantMemory(chatState, { memoryRepository: repository, memoryUserId: 'u1', requirement: chatReq })
  assert.ok(calls.includes('memory') && calls.includes('conversations') && calls.includes('summary'))
  assert.ok(!calls.includes('taste') && !calls.includes('decision'))
  assert.equal(chat.summary.id, 's1')
})

test('builder assembles layers, section budgets and trim log', () => {
  const state = createAgentState({
    userMessage: '为什么推荐这首歌',
    currentTrack: { uri: 'spotify:track:1', title: 'Song', artist: 'Artist' },
    conversationHistory: Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `历史消息${i} `.repeat(30) })),
    conversationState: {
      musicKnowledge: [{
        lookupId: 'k1', entity: { type: 'track', name: 'Song', artist: 'Artist' }, aspect: 'background',
        facts: [{ id: 'f1', predicate: '发行', value: '2020', source: 'wiki' }], content: [],
        providersChecked: ['wiki'], retrievedAt: '2026-12-30T00:00:00.000Z',
      }],
    },
  })
  const requirement = deriveContextRequirement({ userMessage: '为什么推荐这首歌', hasCurrentTrack: true })
  const built = buildMoriContext({
    persona: 'Mori Persona', state, requirement,
    relevantMemory: {
      source: 'SERVER_MEMORY',
      matches: [{ id: 'm1', kind: 'preference', status: 'confirmed', content: '喜欢徐佳莹', source: 'user_statement', matchReason: 'KEYWORD', tags: [] }],
      tasteProfile: [{ stance: 'likes', summary: '不应注入的画像' }],
      associations: [], conversations: [{ content: '不应注入的旧对话', localDate: '2026-01-01', role: 'user', matchReason: 'KEYWORD' }],
      latestRecommendation: null,
      summary: { id: 's1', content: '长期摘要不应在本任务注入', evidenceRefs: ['e1'] },
    },
  })
  assert.equal(built.observability.requirement.task, 'track_query')
  const layers = Object.fromEntries(built.observability.sections.map((s) => [s.name, s.layer]))
  assert.deepEqual(layers, {
    persona: 'system_rules', runtime: 'current_facts', knowledge: 'external_knowledge',
    memory: 'user_memory', instructions: 'system_rules',
  })
  assert.match(built.system, /【外部音乐知识】/u)
  assert.match(built.system, /已验证音乐知识/u)
  assert.doesNotMatch(built.system, /不应注入的画像|不应注入的旧对话|长期摘要不应在本任务注入/u)
  // 裁剪日志：来源未要求 + 历史超预算都留痕说明原因。
  const reasons = built.observability.trimLog.map((item) => [item.section, item.reason])
  assert.ok(reasons.some(([s, r]) => s === 'taste' && r === 'source_not_required'))
  assert.ok(reasons.some(([s, r]) => s === 'history' && r === 'over_history_budget'))
  // 当前指令恒在末尾。
  assert.equal(built.messages.at(-1).content, '为什么推荐这首歌')
  assert.equal(built.observability.summary.source, 'none')
})

test('long-term summary fills compression slot with evidence provenance', () => {
  const state = createAgentState({ userMessage: '还记得吗', conversationHistory: [{ role: 'user', content: '你好' }] })
  const requirement = deriveContextRequirement({ userMessage: '还记得吗' })
  const built = buildMoriContext({
    persona: 'Mori', state, requirement,
    relevantMemory: {
      source: 'SERVER_MEMORY', matches: [], tasteProfile: [], associations: [], conversations: [],
      summary: { id: 's1', content: '- [preference] 喜欢徐佳莹', evidenceRefs: ['msg-1', 'msg-2'] },
    },
  })
  assert.equal(built.observability.summary.source, 'long_term')
  assert.equal(built.observability.summary.injected, true)
  assert.equal(built.observability.summary.evidenceRefCount, 2)
  assert.ok(built.messages.some((m) => m.content.includes('【长期摘要，仅供回顾；证据引用 2 条】')))
  // thread 摘录优先于长期摘要。
  const withThread = buildMoriContext({
    persona: 'Mori', state, requirement, summary: 'thread 摘录',
    relevantMemory: { source: 'SERVER_MEMORY', matches: [], summary: { content: '长期摘要', evidenceRefs: [] } },
  })
  assert.equal(withThread.observability.summary.source, 'thread_excerpt')
})

test('summary kind never injects as ordinary memory', () => {
  const { selected, decisions } = applyContextGate([{
    id: 's1', kind: 'summary', status: 'confirmed', score: 0.9, matchReason: 'KEYWORD', tags: [],
  }])
  assert.equal(selected.length, 0)
  assert.equal(decisions[0].reason, 'summary_via_compression')
})

function fakeSummaryPool({ sources, existing = null, tombstoned = false }) {
  const queries = []
  const client = {
    async query(sql, values) {
      queries.push({ sql, values })
      if (/FROM memory_tombstones/su.test(sql)) return { rows: tombstoned ? [{ '?column?': 1 }] : [] }
      if (/kind IN \('preference','profile_fact','moment','association'\)/su.test(sql)) return { rows: sources }
      if (/kind='summary' AND status='confirmed'/su.test(sql) && /SELECT id,content,tags/su.test(sql)) return { rows: existing ? [existing] : [] }
      if (/INSERT INTO memory_evidence/su.test(sql)) return { rows: [{ id: `ev-${queries.length}` }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  return { queries, pool: { query: async (sql, values) => { queries.push({ sql, values }); return { rows: [] } }, connect: async () => client } }
}

test('refreshLongTermSummary is extractive, evidence-backed, idempotent (fake DB)', async () => {
  const sources = [{
    id: 'm1', kind: 'preference', content: '用户喜欢徐佳莹', updated_at: '2026-12-30T00:00:00.000Z',
    evidence: [{ type: 'message', sourceId: 'msg-1', content: '我一直很喜欢徐佳莹', occurredAt: '2026-12-30T00:00:00.000Z' }],
  }, {
    id: 'm2', kind: 'profile_fact', content: '住在东京', updated_at: '2026-12-29T00:00:00.000Z',
    evidence: [{ type: 'message', sourceId: 'msg-2', content: '我住在东京', occurredAt: '2026-12-29T00:00:00.000Z' }],
  }]
  const { queries, pool } = fakeSummaryPool({ sources })
  const repository = await createPostgresMemoryRepository({ pool })
  const summary = await repository.refreshLongTermSummary({ userId: 'u1' })
  assert.equal(summary.regenerated, true)
  assert.match(summary.content, /\[preference\] 用户喜欢徐佳莹/u)
  assert.deepEqual(summary.evidenceRefs, ['msg-1', 'msg-2'])
  const sourceQuery = queries.find(({ sql }) => /kind IN \('preference'/su.test(sql))
  assert.match(sourceQuery.sql, /status='confirmed'/u)
  assert.match(sourceQuery.sql, /tag LIKE 'scene:%'/u) // 情境偏好不入摘要
  const insert = queries.find(({ sql }) => /INSERT INTO agent_memories/su.test(sql))
  assert.match(insert.sql, /'summary'/u)
  assert.match(insert.sql, /'derived_summary'/u)
  assert.ok(insert.values[3].some((tag) => tag.startsWith('summary_hash:')))
  assert.equal(queries.filter(({ sql }) => /INSERT INTO memory_evidence/su.test(sql)).length, 2)

  // 指纹不变不重写。
  const hash = insert.values[3].find((tag) => tag.startsWith('summary_hash:'))
  const again = fakeSummaryPool({ sources, existing: { id: summary.id, content: summary.content, tags: ['summary', 'summary_key:long_term', hash] } })
  const repo2 = await createPostgresMemoryRepository({ pool: again.pool })
  const second = await repo2.refreshLongTermSummary({ userId: 'u1' })
  assert.equal(second.regenerated, false)
  assert.equal(again.queries.some(({ sql }) => /INSERT INTO agent_memories/su.test(sql)), false)

  // 用户删过摘要（tombstone）后巩固不得重新生成。
  const blocked = fakeSummaryPool({ sources, tombstoned: true })
  const repo3 = await createPostgresMemoryRepository({ pool: blocked.pool })
  assert.equal(await repo3.refreshLongTermSummary({ userId: 'u1' }), null)
})

test('deleting a source memory invalidates the summary (fake DB)', async () => {
  const queries = []
  const client = {
    async query(sql, values) {
      queries.push({ sql, values })
      if (/SELECT id,kind,content,tags FROM agent_memories/su.test(sql)) {
        return { rows: [{ id: 'm1', kind: 'preference', content: '喜欢徐佳莹', tags: ['preference', 'fact_key:preference:artist:徐佳莹'] }] }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const repository = await createPostgresMemoryRepository({
    pool: { query: async () => ({ rows: [] }), connect: async () => client },
  })
  assert.equal(await repository.softDelete({ userId: 'u1', id: 'm1' }), true)
  const invalidate = queries.find(({ sql }) => /kind='summary' AND status='confirmed'/su.test(sql) && /archived/su.test(sql))
  assert.ok(invalidate, 'summary must be archived on source deletion')
})

test('consolidation refreshes summary via jobs path', async () => {
  const calls = []
  const repository = {
    available: true,
    backfillEmbeddings: async () => ({ scanned: 0, filled: 0 }),
    backfillConversationEmbeddings: async () => ({ scanned: 0, filled: 0 }),
    listDirtyDays: async () => [],
    refreshTasteProfile: async () => { calls.push('taste'); return [] },
    refreshLongTermSummary: async () => { calls.push('summary'); return { id: 's1', regenerated: true, evidenceRefs: ['msg-1'] } },
    expireCandidates: async () => 0,
  }
  const consolidation = createMemoryConsolidation({ repository, userId: 'u1', extractor: null })
  const result = await consolidation.runOnce()
  assert.deepEqual(calls, ['taste', 'summary'])
  assert.equal(result.summary.regenerated, true)
  assert.equal(result.summary.evidenceRefCount, 1)
})
