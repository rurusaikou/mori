import assert from 'node:assert/strict'
import test from 'node:test'
import { MemorySaver } from '@langchain/langgraph'
import { createThreadHistory } from '../../../../src/mori-agent/memory/archive/thread-history.mjs'
import { createMemoryConsolidation } from '../../../../src/mori-agent/memory/lifecycle/consolidation.mjs'
import { validateMemoryInput } from '../../../../src/mori-agent/memory/extraction/memory.types.mjs'
import { fitHistoryToBudget } from '../../../../src/mori-agent/agent/context/context-budget.mjs'

test('history bytes bound even multilingual input and keep complete code points', () => {
  const messages = Array.from({ length: 40 }, () => ({ role: 'user', content: '🎵你'.repeat(500) }))
  const history = fitHistoryToBudget(messages)
  const text = history.map(item => item.content).join('')
  assert.ok(text.length > 0 && Buffer.byteLength(text) <= 7200)
  assert.ok(text.isWellFormed())
})

test('only compact observations and the current proposal survive a save', async () => {
  const threads = createThreadHistory()
  const proposal = { type: 'RECOMMEND', query: '爵士', status: 'AWAITING_CONFIRMATION' }
  const at = new Date().toISOString()
  await threads.save('t', '周末了', '听点爵士？', at, [], { status: 'playing', currentTrack: { title: 'A', artist: 'B', uri: 'track:a', privateField: 'hidden' } }, proposal)
  const snapshot = await threads.read('t')
  assert.deepEqual(snapshot.pendingProposal, proposal)
  assert.equal(snapshot.lastPlayback.track.title, 'A')
  assert.ok(!JSON.stringify(snapshot).includes('hidden'))
  await threads.save('t', '不用了', '好', at)
  assert.equal((await threads.read('t')).pendingProposal, null)
})

test('delayed action settlement cannot overwrite a newer proposal or reorder working history', async () => {
  const threads = createThreadHistory()
  const pending = { type: 'RECOMMEND', query: '爵士', status: 'AWAITING_CONFIRMATION' }
  await threads.save('t', '换个方向', '听点爵士？', '2026-12-30T01:05:00.000Z', [], null, pending)
  const newer = await threads.read('t')
  await threads.save('t', '切歌', '切好了', '2026-12-30T01:04:00.000Z', [], null, null,
    { actionId: 'old', type: 'playback_control', command: 'NEXT', outcome: 'SUCCESS' })
  assert.deepEqual(await threads.read('t'), newer)
})

test('same saver restores bounded text without re-running an Agent', async () => {
  const saver = new MemorySaver()
  const threads = createThreadHistory(saver)
  await Promise.all(Array.from({ length: 21 }, (_, i) => threads.save('a', '话题' + i, '模型' + i, new Date().toISOString())))
  const { history, summary } = await createThreadHistory(saver).read('a')
  assert.equal(history.length, 24)
  assert.equal(history.at(-1).content, '模型20')
  assert.deepEqual(Object.keys(history[0]).sort(), ['at', 'content', 'role'])
  assert.match(summary, /话题0/)
  assert.doesNotMatch(summary, /模型/)
  assert.ok(summary.length <= 600)
  assert.equal(await threads.read('b'), undefined)
})

test('dirty day retries failed extraction and uses exact evidence from the correct track', async () => {
  const writes = []
  const repository = {
    available: true, backfillEmbeddings: async () => ({ filled: 0 }),
    listDirtyDays: async () => [{ localDate: '2026-12-24', revision: 'v1' }],
    listDayMessages: async () => ['你好', '我喜欢这个版本'].map((content, id) =>
      ({ id: String(id), content, role: 'user', track_title: '歌', track_artist: '歌手', track_uri: 'uri', created_at: new Date() })),
    upsertMusicFact: async value => writes.push(value),
    createMusicMoment: async value => writes.push(value),
    markDayAnalyzed: async value => { writes.push(value); return true },
  }
  let retry = false
  const job = createMemoryConsolidation({ repository, userId: 'u', extractor: async input => {
    validateMemoryInput(input)
    if (!retry) return { success: false }
    return { success: true, data: { facts: [{ evidence: '喜欢这个版本' }], moments: [{ evidence: '这个版本', summary: '讨论版本' }] } }
  } })
  assert.equal((await job.runOnce()).completed, 0)
  assert.equal(writes.length, 0)
  retry = true
  assert.equal((await job.runOnce()).completed, 1)
  assert.equal(writes[0].sourceMessageId, '1')
  assert.deepEqual(writes[1].sourceMessageIds, ['1'])
  assert.equal(writes[1].track.uri, 'uri')
  assert.ok(writes.slice(0, 2).every(item => item.confirmed === false))
  assert.equal(writes[2].revision, 'v1')
})
