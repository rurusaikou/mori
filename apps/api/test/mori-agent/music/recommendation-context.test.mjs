import assert from 'node:assert/strict'
import test from 'node:test'
import { buildRecommendationContext, loadRecommendationContext, preferencesFromFacts } from '../../../src/mori-agent/music/recommendation/recommendation-context.mjs'
import { rankRecommendations, seededRandom } from '../../../../extension/src/music/recommendation/music-recommendation-ranking.mjs'

const fact = (overrides = {}) => ({
  id: 'f1', status: 'confirmed', tags: ['preference', 'dimension:artist', 'attribute:徐佳莹'], ...overrides,
})

test('preferences only carry confirmed facts, split by polarity', () => {
  const { preferences, negativePreferences } = preferencesFromFacts([
    fact(),
    fact({ id: 'f2', status: 'candidate', tags: ['preference', 'dimension:artist', 'attribute:周杰伦'] }),
    fact({ id: 'f3', tags: ['dislike', 'dimension:track', 'attribute:spotify:track:x'], track: { uri: 'spotify:track:x', title: 'X', artist: '某人' } }),
    fact({ id: 'f4', tags: ['dislike', 'dimension:artist', 'attribute:王菲'] }),
    fact({ id: 'f5', status: 'deleted', tags: ['preference', 'dimension:artist', 'attribute:蔡依林'] }),
  ])
  assert.deepEqual(preferences, [{ kind: 'artist', artist: '徐佳莹' }])
  assert.equal(negativePreferences.length, 2)
  assert.equal(negativePreferences[0].kind, 'track')
  assert.equal(negativePreferences[1].artist, '王菲')
})

test('loadRecommendationContext aggregates signals/taste and versions by fingerprint', async () => {
  const now = Date.parse('2026-12-30T12:00:00.000Z')
  const events = [
    { eventId: 'e2', type: 'started', source: 'user_selected', behaviorKind: 'user_search_play', track: { uri: 'spotify:track:a', title: 'A', artist: '徐佳莹', isrc: 'TWA000000001' }, occurredAt: new Date(now).toISOString() },
    { eventId: 'e1', type: 'completed', source: 'agent_selected', behaviorKind: 'recommendation_completed', track: { uri: 'spotify:track:b', title: 'B', artist: '徐佳莹' }, occurredAt: new Date(now - 86_400_000).toISOString() },
  ]
  let version = 0
  let lastFingerprint = null
  const repository = {
    listActiveMusicFacts: async () => [fact(), fact({ id: 'f9', status: 'candidate' })],
    listListeningEvents: async () => events,
    getOrUpdateProfileSnapshot: async ({ fingerprint }) => {
      if (fingerprint !== lastFingerprint) { version += 1; lastFingerprint = fingerprint }
      return { version }
    },
  }
  const featureStore = { get: (isrc) => isrc === 'TWA000000001' ? { energy: 0.3 } : undefined }
  const first = await loadRecommendationContext({ repository, userId: 'u1', constraints: { artist: '徐佳莹', exclusiveArtist: true, mood: null }, seed: 'action-1', featureStore, now })
  assert.equal(first.profileVersion, 1)
  assert.equal(first.context.constraints.artist, '徐佳莹')
  assert.deepEqual(first.context.preferences, [{ kind: 'artist', artist: '徐佳莹' }])
  assert.equal(first.context.exploration_policy.rate, 0.1)
  assert.equal(first.context.exploration_policy.seed, 'action-1')
  assert.equal(first.context.recent_tracks[0].uri, 'spotify:track:a')
  assert.ok(first.context.taste_profile.behavior_signals.tracks.some((item) => item.uri === 'spotify:track:a' && item.score > 0))
  assert.equal(first.context.taste_profile.feature_means.energy, 0.3)
  // 同一批数据重复下发版本不变；新事件使版本递增。
  const second = await loadRecommendationContext({ repository, userId: 'u1', seed: 'action-2', featureStore, now })
  assert.equal(second.profileVersion, 1)
  events.unshift({ eventId: 'e3', type: 'started', source: 'user_selected', behaviorKind: 'user_search_play', track: { uri: 'spotify:track:c', title: 'C', artist: '周杰伦' }, occurredAt: new Date(now).toISOString() })
  const third = await loadRecommendationContext({ repository, userId: 'u1', seed: 'action-3', featureStore, now })
  assert.equal(third.profileVersion, 2)
})

const tracks = [
  { uri: 'a', title: '身骑白马', artist: '徐佳莹', catalogSource: 'user_library' },
  { uri: 'b', title: '失落沙洲', artist: '徐佳莹', catalogSource: 'user_library' },
  { uri: 'c', title: '晴天', artist: '周杰伦', catalogSource: 'user_library' },
  { uri: 'd', title: '红豆', artist: '王菲', catalogSource: 'user_library' },
  { uri: 'e', title: '夜曲', artist: '周杰伦', catalogSource: 'user_library' },
]
const context = (overrides = {}) => ({
  constraints: {}, preferences: [], negative_preferences: [],
  taste_profile: { artist_distribution: [], feature_means: {}, feature_coverage: 0, degraded: true, sample_size: 0, recent_changes: [], behavior_signals: { tracks: [], artists: [] } },
  recent_tracks: [], exploration_policy: { rate: 0, seed: 'seed-1' },
  ...overrides,
})
const noRandom = () => 0

test('ranking applies hard constraint and negative filters before scoring', () => {
  const hard = rankRecommendations({ candidates: tracks, library: tracks, random: noRandom, recommendationContext: context({ constraints: { artist: '徐佳莹', exclusiveArtist: true } }) })
  assert.deepEqual(hard.map((item) => item.track.uri).sort(), ['a', 'b'])
  const negative = rankRecommendations({ candidates: tracks, library: tracks, random: noRandom, recommendationContext: context({ negative_preferences: [{ kind: 'artist', artist: '王菲' }, { kind: 'track', uri: 'a' }] }) })
  assert.deepEqual(negative.map((item) => item.track.uri).sort(), ['b', 'c', 'e'])
})

test('ranking scores explicit, behavior, taste and recency with breakdown', () => {
  const ranked = rankRecommendations({
    candidates: tracks, library: tracks, random: noRandom, profileVersion: 7,
    recommendationContext: context({
      preferences: [{ kind: 'artist', artist: '周杰伦' }],
      recent_tracks: [{ uri: 'c', title: '晴天', artist: '周杰伦', occurredAt: '2026-12-30T00:00:00.000Z' }],
      taste_profile: {
        artist_distribution: [{ artist: '王菲', share: 0.8, score: 4, eventCount: 3 }],
        feature_means: {}, feature_coverage: 0, degraded: true, sample_size: 3, recent_changes: [],
        behavior_signals: { tracks: [{ uri: 'd', score: 2 }], artists: [] },
      },
    }),
  })
  assert.equal(ranked[0].track.uri, 'd')
  assert.ok(ranked[0].evidence.scoreBreakdown.behavior > 0)
  assert.ok(ranked[0].evidence.scoreBreakdown.taste > 0)
  assert.equal(ranked[0].evidence.profileVersion, 7)
  const c = ranked.find((item) => item.track.uri === 'c')
  assert.ok(c.evidence.scoreBreakdown.explicit > 0)
  assert.ok(c.evidence.scoreBreakdown.recency < 0)
  // 多样性重排：同歌手不连续霸占队列头部（首选后下一位换歌手或有惩罚记录）。
  const artists = ranked.map((item) => item.track.artist)
  assert.notEqual(artists[1], artists[2] === artists[1] ? artists[1] : null)
})

test('exploration is seeded-deterministic and stays inside filtered candidates', () => {
  const exploreContext = context({
    negative_preferences: [{ kind: 'artist', artist: '王菲' }],
    exploration_policy: { rate: 1, seed: 'fixed-seed' },
  })
  const first = rankRecommendations({ candidates: tracks, library: tracks, random: seededRandom('fixed-seed'), recommendationContext: exploreContext })
  const second = rankRecommendations({ candidates: tracks, library: tracks, random: seededRandom('fixed-seed'), recommendationContext: exploreContext })
  assert.deepEqual(first.map((item) => item.track.uri), second.map((item) => item.track.uri))
  assert.equal(first[0].evidence.exploration, true)
  assert.notEqual(first[0].track.artist, '王菲')
  // rate=0 永不探索；seededRandom 同 seed 同序列。
  const none = rankRecommendations({ candidates: tracks, library: tracks, random: noRandom, recommendationContext: context() })
  assert.ok(none.every((item) => !item.evidence.exploration))
  assert.equal(seededRandom('x')(), seededRandom('x')())
  assert.notEqual(seededRandom('x')(), seededRandom('y')())
})

test('buildRecommendationContext keeps the section 8.2 contract shape', () => {
  const built = buildRecommendationContext({ seed: 's' })
  assert.deepEqual(Object.keys(built), ['constraints', 'scenes', 'preferences', 'negative_preferences', 'taste_profile', 'recent_tracks', 'exploration_policy'])
  assert.equal(built.taste_profile.degraded, true)
})
