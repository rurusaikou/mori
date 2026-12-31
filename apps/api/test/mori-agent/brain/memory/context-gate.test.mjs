import assert from 'node:assert/strict'
import test from 'node:test'
import { applyContextGate } from '../../../../src/mori-agent/memory/retrieval/context-gate.mjs'

const candidate = (overrides = {}) => ({
  id: 'm1', kind: 'preference', status: 'confirmed', score: 0.8, matchReason: 'KEYWORD', tags: [], ...overrides,
})

test('M5 only confirmed memories are injected, others traced as not_confirmed', () => {
  const { selected, decisions } = applyContextGate([
    candidate(),
    candidate({ id: 'm2', status: 'candidate' }),
    candidate({ id: 'm3', status: 'deleted' }),
    candidate({ id: 'm4', status: 'superseded' }),
  ])
  assert.deepEqual(selected.map((item) => item.id), ['m1'])
  assert.deepEqual(decisions.filter((d) => d.decision === 'SKIP').map((d) => [d.id, d.reason]), [
    ['m2', 'not_confirmed'], ['m3', 'not_confirmed'], ['m4', 'not_confirmed'],
  ])
})

test('M5 relevance threshold applies except exact track matches', () => {
  const { selected, decisions } = applyContextGate([
    candidate({ id: 'low', score: 0.05 }),
    candidate({ id: 'track', kind: 'moment', score: 0.01, matchReason: 'TRACK_URI' }),
  ])
  assert.deepEqual(selected.map((item) => item.id), ['track'])
  assert.equal(decisions.find((d) => d.id === 'low').reason, 'below_relevance_threshold')
  assert.equal(decisions.find((d) => d.id === 'track').reason, 'track_match')
})

test('M5 contextual scene memories only inject on scene match', () => {
  const scoped = candidate({ tags: ['scene:commute'] })
  assert.equal(applyContextGate([scoped]).decisions[0].reason, 'scene_mismatch')
  assert.equal(applyContextGate([scoped], { scene: 'workout' }).selected.length, 0)
  const matched = applyContextGate([scoped], { scene: 'commute' })
  assert.equal(matched.selected.length, 1)
  assert.equal(matched.decisions[0].reason, 'scene_match')
})

test('M5 mention cooldown suppresses repeats but not current-track matches', () => {
  const now = 1_000_000
  const mentionedAt = new Map([['m1', now - 60_000], ['track', now - 60_000]])
  const { selected, decisions } = applyContextGate([
    candidate({ kind: 'moment' }),
    candidate({ id: 'track', kind: 'moment', matchReason: 'TRACK_URI' }),
  ], { now, mentionedAt, cooldownMs: 30 * 60_000 })
  assert.deepEqual(selected.map((item) => item.id), ['track'])
  assert.equal(decisions.find((d) => d.id === 'm1').reason, 'mention_cooldown')
  // 冷却过期后恢复注入。
  const later = applyContextGate([candidate({ kind: 'moment' })], { now: now + 31 * 60_000, mentionedAt, cooldownMs: 30 * 60_000 })
  // 已确认偏好是功能性数据，不受提及冷却压制。
  assert.equal(applyContextGate([candidate()], { now, mentionedAt, cooldownMs: 30 * 60_000 }).selected.length, 1)
  assert.equal(later.selected.length, 1)
})

test('M5 budget overflow is traced and gate can be switched off', () => {
  const many = Array.from({ length: 7 }, (_, index) => candidate({ id: `m${index}`, score: 0.9 - index * 0.01 }))
  const { selected, decisions } = applyContextGate(many, { limit: 5, factLimit: 2, momentLimit: 2 })
  assert.equal(selected.length, 5)
  assert.equal(decisions.filter((d) => d.reason === 'over_context_budget').length, 2)

  const off = applyContextGate([candidate({ score: 0.01, tags: ['scene:commute'] })], { env: { MORI_MEMORY_CONTEXT_GATE: 'off' } })
  assert.equal(off.selected.length, 1)
  assert.equal(off.decisions[0].reason, 'gate_disabled')
  // 关门不放行 candidate：confirmed 隔离不在开关范围内。
  const offCandidate = applyContextGate([candidate({ status: 'candidate' })], { env: { MORI_MEMORY_CONTEXT_GATE: 'off' } })
  assert.equal(offCandidate.selected.length, 0)
})
