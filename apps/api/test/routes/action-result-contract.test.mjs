import test from 'node:test'
import assert from 'node:assert/strict'
import { validateActionResult } from '../../src/routes/action-result-contract.mjs'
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
  assert.equal(validate({ ...noMatch, outcome: 'TIMEOUT', observedPlayback: null }), null)
  assert.equal(validate({ ...noMatch, outcome: 'EXECUTION_FAILED', selectedTrack: b, observedPlayback: null }), null)
})
test('control success validates observed state and track change', () => {
  const control = (command) => ({ ...pending, action: { actionId: 'action', type: 'playback_control', command } })
  const result = { ...noMatch, outcome: 'SUCCESS', status: 'COMPLETED' }
  assert.ok(validate(result, control('PAUSE')))
  assert.equal(validate({ ...result, observedPlayback: { ...observed, isPlaying: false } }, control('PAUSE')), null)
  assert.ok(validate(result, control('NEXT')))
  assert.equal(validate({ ...result, observedPlayback: { ...observed, track: b } }, control('NEXT')), null)
})
