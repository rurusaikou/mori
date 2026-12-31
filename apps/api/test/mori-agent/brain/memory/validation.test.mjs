import assert from 'node:assert/strict'
import test from 'node:test'
import { validateExtractionCandidates, validateFactCandidate, validateMomentCandidate } from '../../../../src/mori-agent/memory/lifecycle/validation.mjs'
import { createMemoryCapability } from '../../../../src/mori-agent/memory/extraction/memory.service.mjs'

const fact = (overrides = {}) => ({
  category: 'preference', dimension: 'artist', attribute: '徐佳莹',
  content: '用户喜欢徐佳莹', confidence: 0.9, evidence: '我一直很喜欢徐佳莹', supersedesId: null, ...overrides,
})
const ctx = { userMessage: '我一直很喜欢徐佳莹', existingFacts: [], currentTrack: null }

test('M4 accepts a well-formed candidate and rejects by reason', () => {
  assert.deepEqual(validateFactCandidate(fact(), ctx), { validationDecision: 'ACCEPT', reason: 'valid' })
  assert.equal(validateFactCandidate(fact({ dimension: 'singer' }), ctx).reason, 'dimension_not_allowed')
  assert.equal(validateFactCandidate(fact({ dimension: null }), ctx).reason, 'dimension_missing')
  assert.equal(validateFactCandidate(fact({ attribute: null }), ctx).reason, 'entity_unresolved')
  assert.equal(validateFactCandidate(fact({ evidence: '模型改写的证据' }), ctx).reason, 'evidence_not_locatable')
  assert.equal(validateFactCandidate(fact({ supersedesId: 'invented' }), ctx).reason, 'supersedes_unresolved')
})

test('M4 rejects temporary session constraints from long-term candidates', () => {
  const scopeCtx = { userMessage: '今天只想听徐佳莹', existingFacts: [], currentTrack: null }
  assert.equal(validateFactCandidate(fact({ evidence: '今天只想听徐佳莹' }), scopeCtx).reason, 'temporary_scope')
  // 混合表达中的长期陈述不被 scope 信号误伤。
  const mixed = { userMessage: '放首徐佳莹的，她是我最喜欢的歌手', existingFacts: [], currentTrack: null }
  assert.equal(validateFactCandidate(fact({ evidence: '她是我最喜欢的歌手' }), mixed).validationDecision, 'ACCEPT')
})

test('M4 does not bind unverified entity ids', () => {
  const trackFact = fact({ dimension: 'track', attribute: 'spotify:track:fake', evidence: '我一直很喜欢徐佳莹' })
  assert.equal(validateFactCandidate(trackFact, ctx).reason, 'entity_unresolved_no_track')
  const withTrack = { ...ctx, currentTrack: { uri: 'spotify:track:real', title: '歌', artist: '徐佳莹' } }
  assert.equal(validateFactCandidate(trackFact, withTrack).reason, 'entity_id_unverified')
  assert.equal(validateFactCandidate({ ...trackFact, attribute: 'spotify:track:real' }, withTrack).validationDecision, 'ACCEPT')
  assert.equal(validateFactCandidate(fact({ attribute: 'spotify:artist:fake' }), ctx).reason, 'entity_id_unverified')
})

test('M4 retains conflict candidates without overwriting confirmed', () => {
  const existingFacts = [{ id: 'old', status: 'confirmed', tags: ['dislike', 'dimension:artist', 'attribute:徐佳莹'] }]
  assert.deepEqual(validateFactCandidate(fact(), { ...ctx, existingFacts }),
    { validationDecision: 'ACCEPT', reason: 'conflict_retained' })
})

test('M4 moment evidence failure drops only the moment, not the facts', async () => {
  const run = (output, input) => createMemoryCapability(async () => ({ data: output, model: 'test', tokenUsage: null })).execute(input)
  const result = await run({
    facts: [fact()],
    moments: [{ summary: '编造的经历', userReflection: null, confidence: 0.9, evidence: '不存在的原话' }],
  }, { userMessage: '我一直很喜欢徐佳莹', currentTrack: { uri: 'spotify:track:1', title: '歌', artist: '徐佳莹' } })
  assert.equal(result.success, true)
  assert.equal(result.data.facts.length, 1)
  assert.equal(result.data.moments.length, 0)
  assert.deepEqual(result.data.validationDecisions.map((d) => [d.kind, d.validationDecision, d.reason]), [
    ['fact', 'ACCEPT', 'valid'],
    ['moment', 'REJECT', 'evidence_not_locatable'],
  ])
  // 无确定歌曲时 moment 单条拒绝。
  assert.equal(validateMomentCandidate({ evidence: '我一直很喜欢徐佳莹' }, ctx).reason, 'entity_unresolved_no_track')
})

test('M4 validation can be switched off', () => {
  const bad = fact({ dimension: 'singer', evidence: '不存在' })
  assert.deepEqual(validateFactCandidate(bad, ctx, { MORI_MEMORY_VALIDATION: 'off' }),
    { validationDecision: 'ACCEPT', reason: 'validation_disabled' })
  const batch = validateExtractionCandidates({ facts: [bad], moments: [] }, ctx, { MORI_MEMORY_VALIDATION: 'off' })
  assert.equal(batch.facts.length, 1)
})
