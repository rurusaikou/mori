import assert from 'node:assert/strict'
import test from 'node:test'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'
import { musicFactKey } from '../../../../src/mori-agent/memory/repository/fact-key.mjs'
import { validateFactCandidate } from '../../../../src/mori-agent/memory/lifecycle/validation.mjs'
import { applyContextGate } from '../../../../src/mori-agent/memory/retrieval/context-gate.mjs'
import { preferencesFromFacts } from '../../../../src/mori-agent/music/recommendation/recommendation-context.mjs'
import { prepareRelevantMemory } from '../../../../src/mori-agent/agent/runtime/runtime-support.mjs'
import { buildMoriContext } from '../../../../src/mori-agent/agent/context/context-builder.mjs'
import { createAgentState } from '../../../../src/mori-agent/agent/state/state.mjs'

// Phase 3 长期陪伴：Personal Profile / Moments / Associations
// candidate→确认→按需召回。真 Postgres 不可用，假 DB 验 SQL 形状与
// 参数（与既有 postgres-repository.test 同口径）。

const track = { uri: 'spotify:track:1', title: 'Song', artist: 'Artist' }

function fakePool(handler) {
  const queries = []
  const client = {
    async query(sql, values) {
      queries.push({ sql, values })
      return handler(sql, values) ?? { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values })
      return handler(sql, values) ?? { rows: [], rowCount: 1 }
    },
    connect: async () => client,
  }
  return { pool, queries }
}

test('Phase3 profile_fact validation requires locatable evidence and a profile key', () => {
  const base = { category: 'profile_fact', dimension: null, attribute: 'city', content: '用户住在东京', evidence: '我住在东京' }
  assert.equal(validateFactCandidate(base, { userMessage: '我住在东京，通勤很久' }).validationDecision, 'ACCEPT')
  assert.equal(validateFactCandidate({ ...base, evidence: '我住在大阪' }, { userMessage: '我住在东京' }).reason, 'evidence_not_locatable')
  assert.equal(validateFactCandidate({ ...base, attribute: null }, { userMessage: '我住在东京' }).reason, 'profile_key_missing')
  assert.equal(validateFactCandidate({ ...base, attribute: 'spotify:track:x' }, { userMessage: '我住在东京' }).reason, 'entity_id_unverified')
  // 去重键按 Profile Key 归一（简繁/空白），不依赖 dimension。
  assert.equal(musicFactKey({ category: 'profile_fact', attribute: 'City ' }), 'fact_key:profile_fact:city')
})

test('Phase3 profile only injects on clear relevance, capped at one, with DB cooldown', () => {
  const now = 10_000_000
  const profile = (overrides = {}) => ({
    id: 'p1', kind: 'profile_fact', status: 'confirmed', score: 0.5, matchReason: 'KEYWORD', tags: ['profile_fact'], ...overrides,
  })
  const low = applyContextGate([profile({ score: 0.15 })], { now })
  assert.equal(low.selected.length, 0)
  assert.equal(low.decisions[0].reason, 'below_profile_threshold')
  const relevant = applyContextGate([profile(), profile({ id: 'p2', score: 0.9 })], { now })
  assert.equal(relevant.selected.length, 1)
  assert.equal(relevant.selected[0].id, 'p2')
  assert.equal(relevant.decisions.find((d) => d.id === 'p2').reason, 'profile_relevant')
  // DB last_mentioned_at 冷却：无进程内记录也生效（跨重启）。
  const cooled = applyContextGate(
    [profile({ lastMentionedAt: new Date(now - 60_000).toISOString() })],
    { now, cooldownMs: 30 * 60_000 })
  assert.equal(cooled.selected.length, 0)
  assert.equal(cooled.decisions[0].reason, 'mention_cooldown')
  const momentCooled = applyContextGate(
    [{ id: 'm1', kind: 'moment', status: 'confirmed', score: 0.8, matchReason: 'KEYWORD', tags: [], lastMentionedAt: new Date(now - 60_000).toISOString() }],
    { now, cooldownMs: 30 * 60_000 })
  assert.equal(momentCooled.decisions[0].reason, 'mention_cooldown')
})

test('Phase3 profile/moment/association never enter recommendation preferences', () => {
  const facts = [
    { status: 'confirmed', kind: 'profile_fact', tags: ['profile_fact', 'dimension:artist', 'attribute:Artist'] },
    { status: 'confirmed', kind: 'moment', tags: ['dimension:track'], track },
    { status: 'confirmed', kind: 'association', tags: ['dimension:track'], track },
    { status: 'confirmed', kind: 'preference', tags: ['preference', 'dimension:artist', 'attribute:Artist'] },
  ]
  const { preferences, negativePreferences } = preferencesFromFacts(facts)
  assert.deepEqual(preferences, [{ kind: 'artist', artist: 'Artist' }])
  assert.deepEqual(negativePreferences, [])
})

test('Phase3 validated moment creates candidate association; user-saved moment confirmed association', async () => {
  const { pool, queries } = fakePool((sql) => {
    if (/INSERT INTO memory_nodes/su.test(sql)) return { rows: [{ id: `node-${queries.length}` }], rowCount: 1 }
    if (/INSERT INTO memory_evidence/su.test(sql)) return { rows: [{ id: 'evidence-1' }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  })
  const repository = await createPostgresMemoryRepository({ pool })
  const stored = await repository.createMusicMoment({
    id: 'moment-1', userId: 'u1', summary: '毕业那天一起听这首歌', sourceMessageIds: ['msg-1'],
    track, confirmed: false, occurredAt: '2026-12-01T10:00:00.000Z',
  })
  assert.equal(stored.status, 'candidate')
  assert.ok(stored.associationId)
  const assocInsert = queries.find(({ sql }) => /INSERT INTO agent_memories/su.test(sql) && sql.includes("'association'"))
  assert.ok(assocInsert, 'association record inserted')
  assert.equal(assocInsert.values[3], 'candidate')
  assert.ok(assocInsert.values[8].includes('moment:moment-1'))
  assert.ok(assocInsert.values[8].some((tag) => tag.startsWith('assoc_key:moment-1:spotify:track:1')))

  queries.length = 0
  const saved = await repository.createMoment({
    id: 'moment-2', userId: 'u1', content: '深夜加班时听', mood: 'calm', tags: [], track,
    createdAt: '2026-12-02T10:00:00.000Z',
  })
  assert.ok(saved.associationId)
  const confirmedInsert = queries.find(({ sql }) => /INSERT INTO agent_memories/su.test(sql) && sql.includes("'association'"))
  assert.equal(confirmedInsert.values[3], 'confirmed')
})

test('Phase3 profile_fact upsert stores profile kind without graph indexing; value change supersedes', async () => {
  const { pool, queries } = fakePool((sql) => {
    if (/SELECT id,status,confidence,content FROM agent_memories/su.test(sql)) return { rows: [], rowCount: 0 }
    if (/INSERT INTO memory_nodes/su.test(sql)) return { rows: [{ id: 'node-1' }], rowCount: 1 }
    if (/INSERT INTO memory_evidence/su.test(sql)) return { rows: [{ id: 'evidence-1' }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  })
  const repository = await createPostgresMemoryRepository({ pool })
  const stored = await repository.upsertMusicFact({
    userId: 'u1', category: 'profile_fact', dimension: null, attribute: 'city', content: '用户住在东京',
    sourceMessageId: 'msg-1', evidence: '我住在东京', confidence: 1, confirmed: false,
    track, createdAt: '2026-12-01T10:00:00.000Z',
  })
  assert.equal(stored.kind, 'profile_fact')
  assert.equal(stored.track, null)
  const insert = queries.find(({ sql }) => /INSERT INTO agent_memories/su.test(sql))
  assert.equal(insert.values.at(-1), 'profile_fact')
  assert.ok(insert.values[8].includes('fact_key:profile_fact:city'))
  assert.equal(queries.some(({ sql }) => /INSERT INTO memory_nodes/su.test(sql)), false)

  // 已确认 profile 同 key 内容变化 → 新 candidate supersedes 旧值，不静默覆盖。
  const changed = fakePool((sql) => {
    if (/SELECT id,status,confidence,content FROM agent_memories/su.test(sql)) {
      return { rows: [{ id: 'profile-1', status: 'confirmed', confidence: 1, content: '用户住在东京' }], rowCount: 1 }
    }
    if (/INSERT INTO memory_evidence/su.test(sql)) return { rows: [{ id: 'evidence-2' }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  })
  const repository2 = await createPostgresMemoryRepository({ pool: changed.pool })
  const next = await repository2.upsertMusicFact({
    userId: 'u1', category: 'profile_fact', dimension: null, attribute: 'city', content: '用户搬到大阪了',
    sourceMessageId: 'msg-2', evidence: '我搬到大阪了', confidence: 1, confirmed: false,
    createdAt: '2026-12-03T10:00:00.000Z',
  })
  assert.equal(next.status, 'candidate')
  assert.equal(next.supersedesId, 'profile-1')
  assert.notEqual(next.id, 'profile-1')
})

test('Phase3 associations are explicit-only, confirmed-only, bidirectional with provenance', async () => {
  const rows = [
    {
      relation: 'ABOUT_TRACK', weight: 1, properties: {},
      source_type: 'MOMENT', source_key: 'moment-1', source_label: '毕业那天',
      target_type: 'CATALOG_TRACK', target_key: track.uri, target_label: 'Song',
      memory_id: 'moment-1', memory_kind: 'moment', memory_status: 'confirmed',
      memory_source: 'user_moment', memory_content: '毕业那天一起听', memory_tags: ['music_moment'],
      evidence_id: 'ev-1', evidence_content: '毕业那天我们一起听这首歌', evidence_occurred_at: '2026-12-01T10:00:00.000Z',
    },
    {
      relation: 'ABOUT_TRACK', weight: 1, properties: { explicit: true },
      source_type: 'ASSOCIATION', source_key: 'assoc-1', source_label: '关联',
      target_type: 'CATALOG_TRACK', target_key: track.uri, target_label: 'Song',
      memory_id: 'assoc-1', memory_kind: 'association', memory_status: 'confirmed',
      memory_source: 'user_moment', memory_content: '《Song》— Artist 与经历关联：毕业那天一起听',
      memory_tags: ['association', 'moment:moment-1'],
      evidence_id: 'ev-2', evidence_content: '毕业那天我们一起听这首歌', evidence_occurred_at: '2026-12-01T10:00:00.000Z',
    },
  ]
  const { pool, queries } = fakePool((sql) => (/WITH seed AS/su.test(sql) ? { rows, rowCount: rows.length } : { rows: [], rowCount: 1 }))
  const repository = await createPostgresMemoryRepository({ pool })
  const byTrack = await repository.retrieveAssociations({ userId: 'u1', trackUri: track.uri })
  // Moment 边与 Association 边同对去重，保留 Association 记录。
  assert.equal(byTrack.length, 1)
  assert.equal(byTrack[0].kind, 'association')
  assert.equal(byTrack[0].direction, 'track_to_moment')
  assert.equal(byTrack[0].evidence[0].content, '毕业那天我们一起听这首歌')
  const sql = queries.find(({ sql: text }) => /WITH seed AS/su.test(text)).sql
  assert.match(sql, /e\.relation='ABOUT_TRACK'/u)
  assert.match(sql, /memory\.status='confirmed'/u)
  assert.match(sql, /node_type IN \('MOMENT','ASSOCIATION'\)/u)
  const byMoment = await repository.retrieveAssociations({ userId: 'u1', memoryId: 'assoc-1' })
  assert.equal(byMoment[0].direction, 'moment_to_track')
})

test('Phase3 confirming a moment confirms its association; mention marking is DB-persisted', async () => {
  const { pool, queries } = fakePool((sql) => {
    if (/WITH accepted AS/su.test(sql)) return { rows: [{ id: 'moment-1', kind: 'moment', source: 'user_moment' }], rowCount: 1 }
    return { rows: [], rowCount: 2 }
  })
  const repository = await createPostgresMemoryRepository({ pool })
  const confirmed = await repository.confirmMemory({ userId: 'u1', id: 'moment-1' })
  assert.equal(confirmed.kind, 'moment')
  const cascade = queries.find(({ sql }) => /kind='association' AND status='candidate'/su.test(sql))
  assert.ok(cascade)
  assert.equal(cascade.values[1], 'moment:moment-1')

  const updated = await repository.markMemoriesMentioned({
    userId: 'u1', ids: ['moment-1', 'moment-1', 'profile-1'], mentionedAt: '2026-12-04T10:00:00.000Z',
  })
  assert.equal(updated, 2)
  const mark = queries.find(({ sql }) => /last_mentioned_at=\$3/su.test(sql))
  assert.match(mark.sql, /kind IN \('moment','profile_fact'\)/u)
  assert.match(mark.sql, /status='confirmed'/u)
  assert.deepEqual(mark.values[1], ['moment-1', 'profile-1'])
})

test('Phase3 runtime recalls associations both ways and marks mentions', async () => {
  const calls = []
  const repository = {
    available: true,
    async retrieveRelevant() {
      return [{
        id: 'moment-1', kind: 'moment', status: 'confirmed', score: 0.9, matchReason: 'KEYWORD',
        content: '毕业那天一起听', source: 'user_moment', tags: [], evidence: [],
      }]
    },
    async listTasteProfile() { return [] },
    async retrieveAssociations(args) {
      calls.push(args)
      return [{
        relation: 'ABOUT_TRACK', memoryId: 'assoc-1', kind: 'association', status: 'confirmed',
        memorySource: 'user_moment', content: '《Song》与经历关联', direction: args.memoryId ? 'moment_to_track' : 'track_to_moment',
        source: { type: 'ASSOCIATION', key: 'assoc-1', label: '关联' },
        target: { type: 'CATALOG_TRACK', key: track.uri, label: 'Song' }, evidence: [],
      }]
    },
    async getLatestRecommendationEvent() { return null },
    async markMemoriesMentioned(args) { calls.push({ mark: args }); return 1 },
  }
  const state = createAgentState({ userMessage: '还记得毕业那天吗', currentTrack: track })
  const memory = await prepareRelevantMemory(state, { memoryRepository: repository, memoryUserId: 'u1' })
  assert.equal(memory.matches.length, 1)
  // 放歌种子 + 聊经历种子各查一次，同对去重后 1 条。
  assert.equal(calls.filter((call) => call.trackUri === track.uri).length, 1)
  assert.equal(calls.filter((call) => call.memoryId === 'moment-1').length, 1)
  assert.equal(memory.associations.length, 1)
  assert.deepEqual(calls.find((call) => call.mark).mark.ids, ['moment-1'])
})

test('Phase3 context injects confirmed association with provenance, skips candidate', () => {
  const state = createAgentState({ userMessage: '这首歌有什么故事', currentTrack: track })
  const built = buildMoriContext({
    persona: 'Mori', state,
    relevantMemory: {
      source: 'SERVER_MEMORY', matches: [], tasteProfile: [],
      associations: [
        {
          status: 'confirmed', memorySource: 'user_moment', direction: 'track_to_moment',
          content: '《Song》— Artist 与经历关联：毕业那天一起听', target: { label: 'Song' },
          evidence: [{ content: '毕业那天我们一起听这首歌' }],
        },
        { status: 'candidate', content: '未确认关联不应出现', target: { label: 'Song' }, evidence: [] },
      ],
    },
  })
  assert.match(built.system, /已确认歌曲-经历关联；来源=user_moment/u)
  assert.match(built.system, /证据=毕业那天我们一起听这首歌/u)
  assert.doesNotMatch(built.system, /未确认关联不应出现/u)
})
