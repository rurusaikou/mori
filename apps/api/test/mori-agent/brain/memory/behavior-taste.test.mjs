import assert from 'node:assert/strict'
import test from 'node:test'
import { BEHAVIOR_WEIGHTS, aggregateBehaviorSignals, classifyBehavior } from '../../../../src/mori-agent/memory/profile/behavior-signals.mjs'
import { deriveTasteProfile } from '../../../../src/mori-agent/memory/profile/taste-distribution.mjs'
import { createPostgresMemoryRepository } from '../../../../src/mori-agent/memory/repository/postgres-repository.mjs'

const NOW = Date.parse('2026-12-30T12:00:00.000Z')
const event = (overrides = {}) => ({
  type: 'started', source: 'unknown', positionMs: 0, durationMs: 200_000,
  track: { uri: 'spotify:track:a', title: 'A', artist: '歌手甲', isrc: 'TWA000000001' },
  occurredAt: new Date(NOW).toISOString(), ...overrides,
})

test('behavior weights match the design initial parameter table', () => {
  assert.equal(BEHAVIOR_WEIGHTS.favorite, 3.0)
  assert.equal(BEHAVIOR_WEIGHTS.repeat_request, 2.5)
  assert.equal(BEHAVIOR_WEIGHTS.user_search_play, 2.0)
  assert.equal(BEHAVIOR_WEIGHTS.candidate_selected, 1.5)
  assert.equal(BEHAVIOR_WEIGHTS.recommendation_completed, 0.5)
  assert.equal(BEHAVIOR_WEIGHTS.autoplay_completed, 0.1)
  assert.equal(BEHAVIOR_WEIGHTS.paused, 0)
  assert.equal(BEHAVIOR_WEIGHTS.quick_skip, -0.5)
})

test('classifyBehavior only uses determinable signals, unknown otherwise', () => {
  assert.equal(classifyBehavior(event({ source: 'user_selected' })), 'user_search_play')
  assert.equal(classifyBehavior(event({ source: 'agent_selected' })), 'recommendation_started')
  assert.equal(classifyBehavior(event({ type: 'completed', source: 'agent_selected' })), 'recommendation_completed')
  assert.equal(classifyBehavior(event({ type: 'completed', source: 'autoplay' })), 'autoplay_completed')
  assert.equal(classifyBehavior(event({ type: 'completed', source: 'user_selected' })), 'completed')
  assert.equal(classifyBehavior(event({ type: 'paused', source: 'agent_selected' })), 'paused')
  assert.equal(classifyBehavior(event({ type: 'skipped', source: 'agent_selected', positionMs: 5_000 })), 'quick_skip')
  // 跳过位置不短只能确认没听完，不能编造快速拒绝。
  assert.equal(classifyBehavior(event({ type: 'skipped', source: 'agent_selected', positionMs: 120_000 })), 'skipped')
  assert.equal(classifyBehavior(event({ type: 'completed', source: 'unknown' })), 'unknown')
  assert.equal(classifyBehavior(event({ behaviorKind: 'user_search_play', source: 'agent_selected' })), 'user_search_play')
  assert.equal(classifyBehavior(event({ behaviorKind: 'made_up_kind' })), 'unknown')
  assert.equal(classifyBehavior(null), 'unknown')
})

test('aggregation decays, diminishes repeats, and never asserts preference', () => {
  const signals = aggregateBehaviorSignals([
    event({ source: 'user_selected' }),
    event({ source: 'user_selected', occurredAt: new Date(NOW - 30 * 86_400_000).toISOString() }),
    event({ type: 'completed', source: 'agent_selected', track: { uri: 'spotify:track:b', title: 'B', artist: '歌手乙' } }),
    event({ type: 'skipped', source: 'agent_selected', positionMs: 3_000, track: { uri: 'spotify:track:c', title: 'C', artist: '歌手丙' } }),
    event({ type: 'paused', source: 'agent_selected', track: { uri: 'spotify:track:d', title: 'D', artist: '歌手丁' } }),
  ], { now: NOW })
  const a = signals.tracks.find((item) => item.uri === 'spotify:track:a')
  // 最新 +2 全额，30 天前一次衰减 0.5 且重复曝光再 ×1/1.5。
  assert.ok(Math.abs(a.score - (2 + 2 * 0.5 / 1.5)) < 0.01, `score=${a.score}`)
  assert.equal(signals.tracks.find((item) => item.uri.endsWith(':b')).score, 0.5)
  assert.equal(signals.tracks.find((item) => item.uri.endsWith(':c')).score, -0.5)
  assert.equal(signals.tracks.some((item) => item.uri.endsWith(':d')), false)
  assert.equal(signals.sampleSize, 5)
  assert.equal(signals.kindCounts.paused, 1)
  // 信号层只有分数，没有偏好断言字段。
  assert.deepEqual(Object.keys(a).sort(), ['artist', 'eventCount', 'lastAt', 'score', 'title', 'uri'])
})

test('taste derivation reports distribution, coverage, recent change, degradation', () => {
  const events = [
    event({ source: 'user_selected' }),
    event({ source: 'user_selected', track: { uri: 'spotify:track:b', title: 'B', artist: '歌手乙', isrc: 'TWA000000002' } }),
    event({ source: 'user_selected', occurredAt: new Date(NOW - 45 * 86_400_000).toISOString(), track: { uri: 'spotify:track:e', title: 'E', artist: '歌手乙', isrc: 'TWA000000003' } }),
  ]
  const noFeatures = deriveTasteProfile(events, { now: NOW })
  assert.equal(noFeatures.featureCoverage, 0)
  assert.equal(noFeatures.degraded, true)
  assert.deepEqual(noFeatures.featureDistributions, {})
  assert.ok(noFeatures.artistDistribution.length >= 2)
  assert.ok(Math.abs(noFeatures.artistDistribution.reduce((sum, item) => sum + item.share, 0) - 1) < 0.01)
  assert.ok(noFeatures.recentChanges.some((item) => item.artist === '歌手甲' && item.delta > 0))

  const withFeatures = deriveTasteProfile(events, {
    now: NOW,
    featuresByIsrc: {
      TWA000000001: { energy: 0.2, bpm: 80 },
      TWA000000002: { energy: 0.4, bpm: 100 },
      TWA000000003: { energy: 0.6, bpm: 120 },
    },
  })
  assert.equal(withFeatures.featureCoverage, 1)
  assert.equal(withFeatures.degraded, false)
  assert.equal(withFeatures.featureDistributions.energy.sampleSize, 3)
  assert.equal(withFeatures.featureDistributions.energy.mean, 0.4)
  assert.equal(withFeatures.sampleSize, 3)
})

test('repository records recommendation/listening events idempotently and versions snapshots', async () => {
  const queries = []
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values })
      if (/INSERT INTO recommendation_events/u.test(sql)) return { rows: [{ recommendation_id: values[0] }], rowCount: queries.filter((q) => /INSERT INTO recommendation_events/u.test(q.sql)).length === 1 ? 1 : 0 }
      if (/INSERT INTO listening_events/u.test(sql)) return { rows: [], rowCount: values[16] === 'dup-key' && queries.filter((q) => /INSERT INTO listening_events/u.test(q.sql)).length > 1 ? 0 : 1 }
      if (/INSERT INTO profile_snapshots/u.test(sql)) return { rows: [{ version: values[1] === 'fp-1' ? 1 : 2 }], rowCount: 1 }
      if (/FROM recommendation_events/u.test(sql)) return { rows: [{ recommendation_id: 'rec-1', action_id: 'rec-1', intent: 'RECOMMEND', query: '', scoring_details: { evidence: { reasons: ['r'] } }, selected_track: { uri: 'spotify:track:a', title: 'A', artist: '歌手甲' }, execution_result: { outcome: 'SUCCESS' }, occurred_at: '2026-12-30T00:00:00.000Z' }] }
      return { rows: [], rowCount: 1 }
    },
  }
  const repository = await createPostgresMemoryRepository({ pool })
  const input = {
    recommendationId: 'rec-1', userId: 'u1', actionId: 'rec-1', intent: 'RECOMMEND', query: '随便',
    effectiveConstraints: { artist: '歌手甲', exclusiveArtist: true }, profileVersion: 3, candidateCount: 12,
    scoringDetails: { evidence: { reasons: ['r'] } },
    selectedTrack: { uri: 'spotify:track:a', title: 'A', artist: '歌手甲' },
    executionResult: { outcome: 'SUCCESS' }, occurredAt: '2026-12-30T00:00:00.000Z',
  }
  assert.equal((await repository.recordRecommendationEvent(input)).stored, true)
  const duplicate = await repository.recordRecommendationEvent(input)
  assert.equal(duplicate.stored, false)
  assert.equal(duplicate.duplicate, true)
  assert.match(queries.find((q) => /INSERT INTO recommendation_events/u.test(q.sql)).sql, /ON CONFLICT \(user_id, recommendation_id\) DO NOTHING/u)

  const listening = {
    userId: 'u1', type: 'started', source: 'agent_selected', behaviorKind: 'recommendation_started',
    recommendationId: 'rec-1', actionId: 'rec-1', idempotencyKey: 'dup-key',
    track: { uri: 'spotify:track:a', title: 'A', artist: '歌手甲' },
    positionMs: 0, durationMs: 0, timeZone: 'Asia/Tokyo', occurredAt: '2026-12-30T00:00:00.000Z',
  }
  assert.equal((await repository.appendListeningEvent(listening)).stored, true)
  assert.equal((await repository.appendListeningEvent(listening)).duplicate, true)

  const latest = await repository.getLatestRecommendationEvent({ userId: 'u1', trackUri: 'spotify:track:a' })
  assert.equal(latest.recommendationId, 'rec-1')
  assert.equal(latest.scoringDetails.evidence.reasons[0], 'r')

  assert.equal((await repository.getOrUpdateProfileSnapshot({ userId: 'u1', fingerprint: 'fp-1', profile: {} })).version, 1)
  assert.equal((await repository.getOrUpdateProfileSnapshot({ userId: 'u1', fingerprint: 'fp-2', profile: {} })).version, 2)
  const snapshotSql = queries.find((q) => /INSERT INTO profile_snapshots/u.test(q.sql)).sql
  assert.match(snapshotSql, /fingerprint = EXCLUDED\.fingerprint/u)
})
