/**
 * Phase 4 Contextual Preference（设计 v1.0 §4.1/§12）：
 * scene 存 tags 最小 schema、结构化场景派生、抽取校验接受
 * contextual scope（Prompt 未改，生产者休眠）、Context Gate 场景
 * 命中才注入、Recommendation Context 带 scene 且 Extension 只在
 * 场景命中时消费。真 Postgres 跑不了，SQL 用假 DB 断言。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveSceneSignal, memoryScene, normalizeSceneName, sceneMatches } from '../../../../src/mori-agent/memory/retrieval/scene-signal.mjs'
import { applyContextGate } from '../../../../src/mori-agent/memory/retrieval/context-gate.mjs'
import { validateFactCandidate } from '../../../../src/mori-agent/memory/lifecycle/validation.mjs'
import { musicFactKey, oppositeMusicFactKey } from '../../../../src/mori-agent/memory/repository/fact-key.mjs'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'
import { buildRecommendationContext, loadRecommendationContext, preferencesFromFacts } from '../../../../src/mori-agent/music/recommendation/recommendation-context.mjs'
import { rankRecommendations } from '../../../../../extension/src/music/recommendation/music-recommendation-ranking.mjs'
import { buildMoriContext } from '../../../../src/mori-agent/agent/context/context-builder.mjs'
import { createAgentState } from '../../../../src/mori-agent/agent/state/state.mjs'
import { prepareRelevantMemory } from '../../../../src/mori-agent/agent/runtime/runtime-support.mjs'
import { createMemoryCapability } from '../../../../src/mori-agent/memory/extraction/memory.service.mjs'
import { MEMORY_PROMPT } from '../../../../src/mori-agent/memory/extraction/memory.prompt.mjs'

test('scene signal derives only from structured sources', () => {
  // 2026-12-30 是周三；JST 08:00 = UTC 前一日 23:00。
  const morning = deriveSceneSignal({ now: Date.parse('2026-12-29T23:00:00.000Z'), timeZone: 'Asia/Tokyo' })
  assert.deepEqual(morning.scenes, ['morning', 'weekday'])
  assert.equal(morning.sources.morning, 'time_band')
  const night = deriveSceneSignal({
    now: Date.parse('2026-01-03T15:30:00.000Z'), timeZone: 'Asia/Tokyo', // JST 周日 00:30
    sessionConstraints: { artist: null, exclusiveArtist: false, mood: '轻快' },
    explicitScene: 'Commute',
  })
  assert.deepEqual(night.scenes, ['commute', 'night', 'weekend', 'mood:轻快'])
  assert.equal(night.sources.commute, 'explicit')
  assert.equal(night.sources['mood:轻快'], 'session_mood')
  // 非法显式场景与坏时区不猜：只剩可派生部分或为空。
  assert.equal(normalizeSceneName('通勤 路上'), null)
  assert.deepEqual(deriveSceneSignal({ now: Date.parse('2026-12-30T00:00:00.000Z'), timeZone: 'Bad/Zone' }).scenes, [])
  assert.equal(sceneMatches({ tags: [] }, []), true)
  assert.equal(sceneMatches({ tags: ['scene:commute'] }, ['morning']), false)
  assert.equal(sceneMatches({ scene: 'commute' }, ['commute']), true)
  assert.equal(memoryScene({ tags: ['scene:night'] }), 'night')
})

const fact = (overrides = {}) => ({
  category: 'preference', dimension: 'tempo', attribute: 'fast',
  content: '通勤时喜欢快歌', confidence: 0.9, evidence: '通勤时我喜欢听快歌', ...overrides,
})
const ctx = { userMessage: '通勤时我喜欢听快歌', existingFacts: [], currentTrack: null }

test('validation accepts contextual scope and rejects inconsistent scene', () => {
  assert.equal(validateFactCandidate(fact({ scope: 'contextual', scene: 'commute' }), ctx).validationDecision, 'ACCEPT')
  assert.equal(validateFactCandidate(fact({ scene: 'commute' }), ctx).validationDecision, 'ACCEPT')
  assert.equal(validateFactCandidate(fact({ scope: 'contextual' }), ctx).reason, 'scene_missing')
  assert.equal(validateFactCandidate(fact({ scope: 'long_term', scene: 'commute' }), ctx).reason, 'scene_scope_conflict')
  assert.equal(validateFactCandidate(fact({ scope: 'sometimes', scene: 'commute' }), ctx).reason, 'scope_not_allowed')
  assert.equal(validateFactCandidate(fact({ scene: 'bad scene!' }), ctx).reason, 'scene_invalid')
  assert.equal(validateFactCandidate(fact({ category: 'profile_fact', attribute: 'city', scene: 'commute' }), ctx).reason, 'scene_category_not_allowed')
  // 同场景相反偏好才冲突；不同场景可共存。
  const opposite = [{ id: 'o1', status: 'confirmed', tags: ['dislike', 'dimension:tempo', 'attribute:fast', 'scene:night'] }]
  assert.equal(validateFactCandidate(fact({ scene: 'commute' }), { ...ctx, existingFacts: opposite }).reason, 'valid')
  const sameScene = [{ id: 'o2', status: 'confirmed', tags: ['dislike', 'dimension:tempo', 'attribute:fast', 'scene:commute'] }]
  assert.equal(validateFactCandidate(fact({ scene: 'commute' }), { ...ctx, existingFacts: sameScene }).reason, 'conflict_retained')
})

test('dedup key includes scene, global key unchanged', () => {
  assert.equal(musicFactKey(fact()), 'fact_key:preference:tempo:fast')
  assert.equal(musicFactKey(fact({ scene: 'commute' })), 'fact_key:preference:tempo:fast:scene:commute')
  assert.equal(oppositeMusicFactKey(fact({ scene: 'commute' })), 'fact_key:dislike:tempo:fast:scene:commute')
})

test('context gate injects contextual memory only on scene-set match', () => {
  const candidate = {
    id: 'm1', kind: 'preference', status: 'confirmed', score: 0.8, matchReason: 'KEYWORD',
    content: '通勤时喜欢快歌', tags: ['preference', 'scene:commute'],
  }
  assert.equal(applyContextGate([candidate], { scenes: ['morning', 'weekday'] }).decisions[0].reason, 'scene_mismatch')
  const matched = applyContextGate([candidate], { scenes: ['commute', 'morning'] })
  assert.equal(matched.selected.length, 1)
  assert.equal(matched.decisions[0].reason, 'scene_match')
  assert.equal(matched.decisions[0].scene, 'commute')
  // 旧单值 scene 调用兼容。
  assert.equal(applyContextGate([candidate], { scene: 'commute' }).selected.length, 1)
})

test('runtime derives scenes and labels contextual memory in context', async () => {
  const repository = {
    available: true,
    retrieveRelevant: async () => [{
      id: 'm1', kind: 'preference', status: 'confirmed', score: 0.9, matchReason: 'KEYWORD',
      content: '早上喜欢轻快歌', source: 'user_statement', tags: ['preference', 'scene:morning'], evidence: [],
    }, {
      id: 'm2', kind: 'preference', status: 'confirmed', score: 0.9, matchReason: 'KEYWORD',
      content: '通勤喜欢快歌', source: 'user_statement', tags: ['preference', 'scene:commute'], evidence: [],
    }],
    listTasteProfile: async () => [],
    retrieveAssociations: async () => [],
    getLatestRecommendationEvent: async () => null,
    searchConversations: async () => [],
  }
  const state = createAgentState({ userMessage: '早上好', timeZone: 'Asia/Tokyo' })
  const memory = await prepareRelevantMemory(state, {
    memoryRepository: repository, memoryUserId: 'u1',
    now: Date.parse('2026-12-29T23:00:00.000Z'), // JST 周三 08:00
  })
  assert.deepEqual(memory.sceneSignal.scenes, ['morning', 'weekday'])
  assert.deepEqual(memory.matches.map((item) => item.id), ['m1'])
  assert.equal(memory.recallDecisions.find((d) => d.id === 'm2').reason, 'scene_mismatch')
  const { system } = buildMoriContext({ persona: 'Mori', state, relevantMemory: memory })
  assert.match(system, /场景=morning（仅该场景成立）/u)
  assert.doesNotMatch(system, /通勤喜欢快歌/u)
})

test('recommendation context carries scene; extension consumes only on match', async () => {
  const facts = [
    { id: 'f1', status: 'confirmed', kind: 'preference', tags: ['preference', 'dimension:artist', 'attribute:徐佳莹', 'scene:commute'] },
    { id: 'f2', status: 'confirmed', kind: 'preference', tags: ['preference', 'dimension:artist', 'attribute:周杰伦'] },
    { id: 'f3', status: 'confirmed', kind: 'preference', tags: ['dislike', 'dimension:artist', 'attribute:王菲', 'scene:night'] },
  ]
  const { preferences, negativePreferences } = preferencesFromFacts(facts)
  assert.deepEqual(preferences[0], { kind: 'artist', artist: '徐佳莹', scene: 'commute' })
  assert.deepEqual(preferences[1], { kind: 'artist', artist: '周杰伦' })
  assert.equal(negativePreferences[0].scene, 'night')

  const built = buildRecommendationContext({ facts, scenes: ['morning'] })
  assert.deepEqual(built.scenes, ['morning'])

  const tracks = [
    { uri: 'a', title: 'A', artist: '徐佳莹', catalogSource: 'user_library' },
    { uri: 'b', title: 'B', artist: '王菲', catalogSource: 'user_library' },
    { uri: 'c', title: 'C', artist: '周杰伦', catalogSource: 'user_library' },
  ]
  const rank = (scenes) => rankRecommendations({
    candidates: tracks, library: tracks, random: () => 0,
    recommendationContext: { ...built, scenes, exploration_policy: { rate: 0, seed: 's' } },
  })
  // morning：通勤偏好不加分、night 负向不滤除，王菲仍在候选。
  const morning = rank(['morning'])
  assert.ok(morning.some((item) => item.track.uri === 'b'))
  assert.equal(morning.find((item) => item.track.uri === 'a').breakdown.explicit, 0)
  assert.ok(morning.find((item) => item.track.uri === 'c').breakdown.explicit > 0)
  // commute：徐佳莹情境偏好生效。night：王菲被负向过滤。
  assert.ok(rank(['commute']).find((item) => item.track.uri === 'a').breakdown.explicit > 0)
  assert.ok(!rank(['night']).some((item) => item.track.uri === 'b'))

  const loaded = await loadRecommendationContext({
    repository: {
      listActiveMusicFacts: async () => facts,
      listListeningEvents: async () => [],
      getOrUpdateProfileSnapshot: async () => ({ version: 1 }),
    },
    userId: 'u1', seed: 's', now: Date.parse('2026-12-29T23:00:00.000Z'), timeZone: 'Asia/Tokyo',
    constraints: { artist: null, exclusiveArtist: false, mood: '轻快' },
  })
  assert.deepEqual(loaded.context.scenes, ['morning', 'weekday', 'mood:轻快'])
  assert.equal(loaded.summary.contextualPreferenceCount, 2)
})

test('postgres stores scene tag, guards dedup by scene, excludes taste (fake DB)', async () => {
  const queries = []
  const client = {
    async query(sql, values) {
      queries.push({ sql, values })
      if (/INSERT INTO memory_nodes/su.test(sql)) return { rows: [{ id: `node-${queries.length}` }], rowCount: 1 }
      if (/INSERT INTO memory_evidence/su.test(sql)) return { rows: [{ id: 'ev-1' }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const pool = { query: async (sql, values) => { queries.push({ sql, values }); return { rows: [] } }, connect: async () => client }
  const repository = await createPostgresMemoryRepository({ pool })
  const stored = await repository.upsertMusicFact({
    userId: 'u1', category: 'preference', dimension: 'tempo', attribute: 'fast',
    content: '通勤时喜欢快歌', scope: 'contextual', scene: 'Commute',
    sourceMessageId: 'msg-1', evidence: '通勤时我喜欢听快歌', confidence: 0.9,
    createdAt: '2026-12-30T00:00:00.000Z',
  })
  assert.equal(stored.scope, 'contextual')
  assert.equal(stored.scene, 'commute')
  const duplicate = queries.find(({ sql }) => /SELECT id,status,confidence,content FROM agent_memories/su.test(sql))
  assert.match(duplicate.sql, /tag LIKE 'scene:%'/u)
  assert.equal(duplicate.values[6], 'scene:commute')
  assert.equal(duplicate.values[3], 'fact_key:preference:tempo:fast:scene:commute')
  const insert = queries.find(({ sql }) => /INSERT INTO agent_memories/su.test(sql))
  assert.ok(insert.values[8].includes('scene:commute'))

  await assert.rejects(repository.upsertMusicFact({
    userId: 'u1', category: 'preference', dimension: 'tempo', attribute: 'fast',
    content: 'x', scope: 'contextual', sourceMessageId: 'msg-2', evidence: 'x',
    createdAt: '2026-12-30T00:00:00.000Z',
  }), /scene/u)

  queries.length = 0
  await repository.refreshTasteProfile({ userId: 'u1' })
  const tasteQuery = queries.find(({ sql }) => /source='user_statement'/u.test(sql))
  assert.match(tasteQuery.sql, /NOT EXISTS \(SELECT 1 FROM unnest\(tags\) AS tag WHERE tag LIKE 'scene:%'\)/u)
})

test('extraction schema accepts scope/scene while prompt stays dormant', async () => {
  // Prompt 文本不提 scope/scene：生产者休眠，但 Schema+Validation
  // 链路完整，模型一旦产出即可落候选（同 Phase 3 profile_fact 口径）。
  assert.doesNotMatch(MEMORY_PROMPT, /scope|scene|contextual/u)
  const run = createMemoryCapability(async () => ({
    data: { facts: [fact({ scope: 'contextual', scene: 'commute', supersedesId: null })], moments: [] },
    model: 'test', tokenUsage: null,
  }))
  const result = await run.execute({ userMessage: '通勤时我喜欢听快歌', currentTrack: null })
  assert.equal(result.success, true)
  assert.equal(result.data.facts[0].scene, 'commute')
  assert.equal(result.data.validationDecisions[0].scope, 'contextual')
})
