import test from 'node:test'
import assert from 'node:assert/strict'
import { actionResultSignature, classifyActionResult, validateActionResult } from '../../src/routes/action-result-contract.mjs'
const a = { uri: 'spotify:track:a', title: 'A', artist: 'Singer' }
const b = { uri: 'spotify:track:b', title: 'B', artist: 'Singer' }
const pending = { exchangeId: 'exchange', runId: 'run', expiresAt: 2000, lifecycle: 'DISPATCHED', action: { actionId: 'action', type: 'music_request', intent: 'SEARCH', excludeUris: [a.uri] }, input: { currentTrack: a } }
const observed = { track: a, isPlaying: true, observedAt: 1000 }
const noMatch = { actionId: 'action', exchangeId: 'exchange', runId: 'run', lifecycle: 'FINISHED', outcome: 'NO_MATCH', status: 'FAILED', finalResponse: '没找到。', selectedTrack: null, observedPlayback: observed }
const validate = (input, plan = pending) => validateActionResult(input, plan, 1500)
test('no match is a finished negative business outcome; original playback remains separate', () => {
  assert.equal(validate(noMatch), null)
  assert.ok(validate({ ...noMatch, status: 'COMPLETED' }))
  assert.ok(validate({ ...noMatch, selectedTrack: a }))
})
test('music success requires selected, non-excluded URI and confirmed playback', () => {
  const success = { ...noMatch, outcome: 'SUCCESS', status: 'COMPLETED', selectedTrack: b, observedPlayback: { ...observed, track: b } }
  assert.equal(validate(success), null)
  assert.ok(validate({ ...success, observedPlayback: observed }))
  assert.ok(validate({ ...success, selectedTrack: a, observedPlayback: observed }))
  assert.ok(validate({ ...success, observedPlayback: null }))
})
test('reject expired, duplicate/in-flight, wrong action, wrong exchange and wrong run', () => {
  assert.ok(validate(noMatch, { ...pending, lifecycle: 'PROCESSING_RESULT' }))
  assert.ok(validate(noMatch, { ...pending, expiresAt: 1500 }))
  for (const key of ['actionId','exchangeId','runId']) assert.ok(validate({ ...noMatch, [key]: 'wrong' }))
})
test('failure and timeout do not claim playback without a new observation', () => {
  assert.equal(validate({ ...noMatch, outcome: 'TIMEOUT', observedPlayback: null, failedStage: 'PLAYBACK_CONFIRMATION', diagnostics: { retryable: true } }), null)
  assert.equal(validate({ ...noMatch, outcome: 'EXECUTION_FAILED', selectedTrack: b, observedPlayback: null, failedStage: 'PLAYBACK_REQUEST', diagnostics: { candidateCount: 8, matchedCount: 1, retryable: true } }), null)
  assert.ok(validate({ ...noMatch, outcome: 'EXECUTION_FAILED', failedStage: 'UNKNOWN' }))
  assert.ok(validate({ ...noMatch, outcome: 'EXECUTION_FAILED', diagnostics: { candidateCount: -1 } }))
  assert.ok(validate({ ...noMatch, outcome: 'EXECUTION_FAILED', diagnostics: { secret: true } }))
})
test('query satisfaction is independent from lifecycle and gates playback success', () => {
  const queryResult = { satisfaction: 'SATISFIED', coverage: { sourcesSearched: ['USER_LIBRARY'], completeness: 'COMPLETE' }, evidence: { matchedConditions: ['artist=Singer'], unmetConditions: [], unverifiedConditions: [] }, resultCount: 1 }
  const success = { ...noMatch, outcome: 'SUCCESS', status: 'COMPLETED', selectedTrack: b, observedPlayback: { ...observed, track: b }, queryResult }
  assert.equal(validate(success), null)
  assert.ok(validate({ ...success, queryResult: { ...queryResult, satisfaction: 'PARTIALLY_SATISFIED' } }))
  assert.ok(validate({ ...noMatch, queryResult }))
})
test('control success validates observed state and track change', () => {
  const control = (command) => ({ ...pending, action: { actionId: 'action', type: 'playback_control', command } })
  const result = { ...noMatch, outcome: 'SUCCESS', status: 'COMPLETED' }
  assert.ok(validate(result, control('PAUSE')))
  assert.equal(validate({ ...result, observedPlayback: { ...observed, isPlaying: false } }, control('PAUSE')), null)
  assert.ok(validate(result, control('NEXT')))
  assert.equal(validate({ ...result, observedPlayback: { ...observed, track: b } }, control('NEXT')), null)
})

test('terminal action results are idempotent while conflicting, expired and cross-run results are distinct', () => {
  const terminal = { ...noMatch, resultVersion: 1, lifecycle: 'SETTLED', settledAt: 1400 }
  const settled = { ...pending, lifecycle: 'SETTLED', resultSignature: actionResultSignature(terminal) }
  assert.equal(classifyActionResult(terminal, settled, 1500).kind, 'DUPLICATE')
  assert.notEqual(actionResultSignature({ ...terminal, failedStage: 'PLAYBACK_REQUEST' }), actionResultSignature({ ...terminal, failedStage: 'PLAYBACK_CONFIRMATION' }))
  assert.equal(classifyActionResult({ ...terminal, finalResponse: '另一个结果' }, settled, 1500).statusCode, 409)
  assert.equal(classifyActionResult(terminal, { ...pending, expiresAt: 1400 }, 1500).statusCode, 410)
  assert.equal(classifyActionResult({ ...terminal, runId: 'other' }, pending, 1500).statusCode, 409)
})

test('v2 lifecycle and execution deadline are validated independently from token expiry', () => {
  const v2 = { ...noMatch, resultVersion: 1, lifecycle: 'SETTLED', settledAt: 1400 }
  assert.equal(validate(v2, { ...pending, action: { ...pending.action, executeBefore: 1450 } }), null)
  assert.ok(validate({ ...v2, settledAt: 32_000 }, { ...pending, action: { ...pending.action, executeBefore: 1500 } }))
  assert.equal(validate({ ...v2, outcome: 'TIMEOUT', lifecycle: 'TIMED_OUT', settledAt: 1600 }, { ...pending, action: { ...pending.action, executeBefore: 1500 } }), null)
})

test('search selection may return actual ranking evidence but control may not', () => {
  const result = { ...noMatch, outcome: 'SUCCESS', status: 'COMPLETED', selectedTrack: b, observedPlayback: { ...observed, track: b }, recommendationEvidence: { method: 'LIBRARY_RANKING', source: 'user_library', candidateCount: 1, reasons: ['按目录匹配排序'], missingFeatures: [], matchedFeatures: [] } }
  assert.equal(validate(result), null)
  assert.ok(validate(result, { ...pending, action: { actionId: 'action', type: 'playback_control', command: 'NEXT' } }))
  assert.ok(validate({ ...result, recommendationEvidence: { ...result.recommendationEvidence, candidateCount: 0 } }))
})
