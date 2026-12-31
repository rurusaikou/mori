import assert from 'node:assert/strict'
import test from 'node:test'
import { createPostTurnMemoryProcessor } from '../../../../src/mori-agent/memory/lifecycle/post-turn-processor.mjs'

test('确认偏好只可取代同场景记录，包括模型指定旧 ID 和显式歌曲反馈', async () => {
  const track = { uri: 'spotify:track:a', title: 'A', artist: '歌手' }
  const old = (id, scope) => ({ id, status: 'confirmed', track, content: '喜欢这首',
    tags: ['preference', 'dimension:track', 'attribute:' + track.uri, ...(scope ? ['scene:' + scope] : [])] })
  const existing = [old('night', 'night'), old('global', null), old('morning', 'morning')]
  const written = []
  const repository = {
    available: true, listActiveMusicFacts: async () => existing, refreshTasteProfile: async () => [],
    upsertMusicFact: async fact => { written.push(fact); return { id: 'new' } },
  }
  const content = '我不喜欢这首歌'
  const payload = { input: { userMessage: content, currentTrack: track }, userMessage: { id: 'u' }, assistantMessage: { id: 'a' } }
  const fact = { category: 'dislike', dimension: 'track', attribute: track.uri, content, evidence: content }
  for (const scene of ['commute', 'morning', null]) {
    const processor = createPostTurnMemoryProcessor({ repository, userId: 'user', extractor: async () => ({
      success: true, data: { facts: [{ ...fact, scene, supersedesId: scene === 'morning' ? 'night' : null }], moments: [] },
    }) })
    await processor.process(payload)
  }
  await createPostTurnMemoryProcessor({ repository, userId: 'user' }).process({
    ...payload, feedback: { scope: 'LONG_TERM', stance: 'DISLIKE', track, evidence: content },
  })
  assert.deepEqual(written.map(item => item.supersedesId), [null, 'morning', 'global', 'global'])
})

test('runs retrieval, Fact/Moment storage and taste refresh after a completed exchange', async () => {
  const calls = []
  const repository = {
    available: true,
    retrieveRelevant: async () => [{ id: 'old', kind: 'preference', source: 'user_statement', content: '喜欢强电子音', status: 'confirmed', confidence: 1, tags: ['preference'] }],
    upsertMusicFact: async (input) => { calls.push(['fact', input]); return { id: 'new' } },
    createMusicMoment: async (input) => { calls.push(['moment', input]); return { id: 'moment' } },
    refreshTasteProfile: async () => { calls.push(['profile']); return [{ dimension: 'arrangement' }] },
  }
  let extractorInput
  const logs = []
  const processor = createPostTurnMemoryProcessor({
    userId: 'u1', repository, logInfo: (category, event, data) => logs.push([category, event, data]),
    extractor: async (input) => {
      extractorInput = input
      return { success: true, data: {
        facts: [{ category: 'dislike', dimension: 'arrangement', attribute: 'heavy_electronic', content: '不喜欢强电子音', confidence: 1, evidence: '不喜欢强电子音', supersedesId: 'old' }],
        moments: [{ summary: '讨论当前歌曲的编曲', userReflection: '不喜欢强电子音', confidence: 0.9, evidence: '不喜欢强电子音' }],
      } }
    },
  })
  const result = await processor.process({
    input: { userMessage: '其实我不喜欢强电子音', currentTrack: { uri: 'spotify:track:1', title: '歌', artist: '歌手' }, conversationHistory: [] },
    userMessage: { id: 'user-message', exchangeId: 'exchange', createdAt: '2026-11-24T12:00:00.000Z' },
    assistantMessage: { id: 'assistant-message', content: '明白了。', createdAt: '2026-11-24T12:00:01.000Z' },
  })

  assert.equal(extractorInput.existingFacts[0].id, 'old')
  assert.equal(calls[0][1].supersedesId, 'old')
  assert.deepEqual(calls[1][1].sourceMessageIds, ['user-message', 'assistant-message'])
  assert.equal(calls[1][1].confirmed, false)
  assert.equal(result.processed, true)
  assert.equal(result.factCount, 1)
  assert.equal(result.momentCount, 1)
  assert.equal(result.tasteDimensionCount, 1)
  assert.equal(result.gateDecision, 'PASS')
  assert.equal(result.gateReason, 'statement_or_unknown')
  assert.deepEqual(result.candidateRecords, [
    { id: 'new', category: 'dislike', status: 'candidate', deduplicated: null, dedupDecision: null, evidenceMessageIds: ['user-message'] },
    { id: 'moment', category: 'moment', status: 'candidate', deduplicated: null, dedupDecision: null, evidenceMessageIds: ['user-message', 'assistant-message'] },
  ])
  assert.equal(calls[0][1].exchangeId, 'exchange')
  const completed = logs.find(([, event]) => event === 'post_turn_processing_completed')
  assert.equal(completed[2].gateDecision, 'PASS')
  assert.equal(completed[2].candidateRecords.length, 2)
})

test('isolates extraction failure from the completed conversation', async () => {
  const processor = createPostTurnMemoryProcessor({
    userId: 'u1', repository: { available: true, retrieveRelevant: async () => [] },
    extractor: async () => ({ success: false }),
  })
  const result = await processor.process({ input: { userMessage: '你好' }, userMessage: { id: 'u' }, assistantMessage: { id: 'a' } })
  assert.equal(result.processed, false)
  assert.equal(result.reason, 'extraction_failed')
})
