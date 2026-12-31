import assert from 'node:assert/strict'
import test from 'node:test'
import { MEMORY_EVALUATION_CASES, REQUIRED_MEMORY_EVALUATION_CATEGORIES } from '../../../src/mori-agent/evaluation/memory-cases.mjs'
import { evaluateConversationCase, evaluateMemoryExpectation, summarizeEvaluationRun } from '../../../src/mori-agent/evaluation/conversation-evaluator.mjs'

// Phase 0（M0）：用例是标注，离线测试只验证评估器本身能按契约判对判错，
// 不声称 M1–M3 业务逻辑已实现。
test('memory evaluation set covers ingestion, session and dedup with unique annotated cases', () => {
  const categories = new Set(MEMORY_EVALUATION_CASES.map((item) => item.category))
  assert.deepEqual([...REQUIRED_MEMORY_EVALUATION_CATEGORIES].sort(), [...categories].sort())
  assert.equal(new Set(MEMORY_EVALUATION_CASES.map((item) => item.id)).size, MEMORY_EVALUATION_CASES.length)
  assert.ok(MEMORY_EVALUATION_CASES.every((item) => item.source && item.severity && item.description))
  assert.ok(MEMORY_EVALUATION_CASES.every((item) => Array.isArray(item.turns) && item.turns.length > 0))
  assert.ok(MEMORY_EVALUATION_CASES.every((item) => item.expectedMemory && Object.keys(item.expectedMemory).length > 0))
  for (const id of ['ingestion-exclusive-artist-skip', 'ingestion-mixed-play-and-favorite', 'session-next-retains-constraint', 'session-stop-clears-constraint', 'dedup-repeat-like-merges-evidence', 'dedup-simplified-traditional-merge']) {
    assert.ok(MEMORY_EVALUATION_CASES.some((item) => item.id === id), id)
  }
})

test('memory expectation checks gate decision and candidate isolation', () => {
  const skip = MEMORY_EVALUATION_CASES.find((item) => item.id === 'ingestion-exclusive-artist-skip')
  assert.equal(evaluateMemoryExpectation(skip.expectedMemory, { gateDecision: 'SKIP', candidateRecords: [] }).passed, true)
  const polluted = evaluateMemoryExpectation(skip.expectedMemory, {
    gateDecision: 'PASS',
    candidateRecords: [{ id: 'c1', category: 'preference', status: 'candidate', deduplicated: false, evidenceMessageIds: ['m1'] }],
  })
  assert.equal(polluted.passed, false)
  assert.ok(polluted.issues.some((issue) => issue.includes('gateDecision')))
  assert.ok(polluted.issues.some((issue) => issue.includes('candidateCount')))

  const pass = MEMORY_EVALUATION_CASES.find((item) => item.id === 'ingestion-always-like-pass')
  assert.equal(evaluateMemoryExpectation(pass.expectedMemory, {
    gateDecision: 'PASS',
    candidateRecords: [{ id: 'c1', category: 'preference', status: 'candidate', deduplicated: false, evidenceMessageIds: ['m1'] }],
  }).passed, true)
  const leaked = evaluateMemoryExpectation(pass.expectedMemory, {
    gateDecision: 'PASS',
    candidateRecords: [{ id: 'c1', category: 'preference', status: 'confirmed', deduplicated: false, evidenceMessageIds: ['m1'] }],
  })
  assert.equal(leaked.passed, false)
  assert.ok(leaked.issues.some((issue) => issue.includes('candidate status')))
})

test('memory expectation checks session constraint retention and clearing', () => {
  const retain = MEMORY_EVALUATION_CASES.find((item) => item.id === 'session-next-retains-constraint')
  assert.equal(evaluateMemoryExpectation(retain.expectedMemory, {
    constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true, mood: null },
    effectiveConstraints: { artist: '徐佳莹', exclusiveArtist: true },
  }).passed, true)
  const forgotten = evaluateMemoryExpectation(retain.expectedMemory, {
    constraintsAfter: { artist: null, exclusiveArtist: false, mood: null },
    effectiveConstraints: { artist: null, exclusiveArtist: false },
  })
  assert.equal(forgotten.passed, false)
  assert.ok(forgotten.issues.some((issue) => issue.includes('constraintsAfter.artist')))

  const cleared = MEMORY_EVALUATION_CASES.find((item) => item.id === 'session-stop-clears-constraint')
  assert.equal(evaluateMemoryExpectation(cleared.expectedMemory, {
    constraintsAfter: { artist: null, exclusiveArtist: false, mood: null },
  }).passed, true)
  assert.equal(evaluateMemoryExpectation(cleared.expectedMemory, {
    constraintsAfter: { artist: '徐佳莹', exclusiveArtist: true, mood: null },
  }).passed, false)
})

test('memory expectation checks dedup evidence merging and idempotence', () => {
  const merged = MEMORY_EVALUATION_CASES.find((item) => item.id === 'dedup-repeat-like-merges-evidence')
  assert.equal(evaluateMemoryExpectation(merged.expectedMemory, {
    candidateRecords: [{ id: 'c1', category: 'preference', status: 'candidate', deduplicated: true, evidenceMessageIds: ['m1', 'm2'] }],
  }).passed, true)
  const duplicated = evaluateMemoryExpectation(merged.expectedMemory, {
    candidateRecords: [
      { id: 'c1', category: 'preference', status: 'candidate', deduplicated: false, evidenceMessageIds: ['m1'] },
      { id: 'c2', category: 'preference', status: 'candidate', deduplicated: false, evidenceMessageIds: ['m2'] },
    ],
  })
  assert.equal(duplicated.passed, false)
  assert.ok(duplicated.issues.some((issue) => issue.includes('uniqueCandidateCount')))
  assert.ok(duplicated.issues.some((issue) => issue.includes('deduplicated')))

  const idempotent = MEMORY_EVALUATION_CASES.find((item) => item.id === 'dedup-same-message-reprocess-idempotent')
  assert.equal(evaluateMemoryExpectation(idempotent.expectedMemory, {
    candidateRecords: [{ id: 'c1', category: 'preference', status: 'candidate', deduplicated: true, evidenceMessageIds: ['m1'] }],
  }).passed, true)
})

test('expectedMemory annotation without observation is not scored, with observation it is', () => {
  const testCase = {
    id: 'annotated', category: 'memory_ingestion', severity: 'P0', expectedAction: null,
    expectedMemory: { gateDecision: 'SKIP', candidateCount: 0 },
  }
  const unobserved = evaluateConversationCase(testCase, { success: true, finalResponse: '好。' })
  assert.equal(unobserved.passed, true)
  assert.equal(unobserved.memoryAnnotated, true)
  assert.equal(unobserved.memoryEvaluated, false)
  assert.equal(unobserved.memoryPassed, null)

  const observed = evaluateConversationCase(testCase, {
    success: true, finalResponse: '好。',
    memoryObservation: { gateDecision: 'PASS', candidateRecords: [{ id: 'c1', category: 'preference', status: 'candidate', evidenceMessageIds: ['m1'] }] },
  })
  assert.equal(observed.passed, false)
  assert.equal(observed.memoryEvaluated, true)
  assert.equal(observed.memoryPassed, false)

  const summary = summarizeEvaluationRun([unobserved, observed])
  assert.deepEqual(summary.memory, { annotated: 2, total: 1, passed: 0, accuracy: 0 })
})
