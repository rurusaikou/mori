import test from 'node:test'
import assert from 'node:assert/strict'
import { recoverMusicGrounding } from '../../../src/mori-agent/response/recovery/grounding-recovery.mjs'
test('does not retrieve an invented title', async () => {
  let calls = 0
  const result = await recoverMusicGrounding({ issue: { titles: ['虚构作品'] }, state: { userMessage: '你好' }, lookup: async () => { calls++ } })
  assert.equal(result, null)
  assert.equal(calls, 0)
})
test('recovers a user supplied entity once using typed evidence', async () => {
  let calls = 0
  const result = await recoverMusicGrounding({ issue: { type: 'UNVERIFIED_PERFORMER_RELATION' }, state: { userMessage: '《作品》是谁唱的？' }, lookup: async () => { calls++; return { outcome: 'found', entityMatched: true, entity: { type: 'track', name: '作品' }, requestedFact: { supported: true }, facts: [{ predicate: 'performed_by', value: '歌手甲' }] } } })
  assert.match(result, /歌手甲/)
  assert.equal(calls, 1)
})
