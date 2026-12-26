import assert from 'node:assert/strict'
import test from 'node:test'
import { createMoriAgent } from '../../../src/mori-agent/agent/runtime/index.mjs'
import { createPostTurnMemoryProcessor } from '../../../src/mori-agent/memory/lifecycle/post-turn-processor.mjs'

// 记忆全链路：post-turn 抽取 -> candidate 落库 -> 设置页确认 -> 下一轮召回进 Context。
// 用内存假仓储验证接线与状态流转；真实 Postgres/Embedding 由本地环境验证。
function fakeRepository() {
  const facts = []
  return {
    available: true, backend: 'fake', facts,
    async listActiveMusicFacts() { return facts },
    async upsertMusicFact(input) { const fact = { id: `fact-${facts.length + 1}`, status: input.confirmed ? 'confirmed' : 'candidate', kind: 'preference', source: 'user_statement', tags: [], ...input }; facts.push(fact); return fact },
    async createMusicMoment(input) { return { id: 'moment-1', ...input } },
    async refreshTasteProfile() { return [] },
    async confirmMemory(id) { const fact = facts.find((f) => f.id === id); if (fact) fact.status = 'confirmed'; return fact },
    async retrieveRelevant({ includeCandidates = false } = {}) {
      return facts.filter((f) => includeCandidates || f.status === 'confirmed')
        .map((f) => ({ ...f, score: 0.9, matchReason: 'semantic' }))
    },
    async listTasteProfile() { return [] },
    async retrieveAssociations() { return [] },
    async search() { return [] },
  }
}

test('memory chain: extract candidate, confirm in settings, recall next turn', async () => {
  const repository = fakeRepository()
  const processor = createPostTurnMemoryProcessor({
    repository, userId: 'u1',
    extractor: async () => ({ success: true, data: { facts: [{ category: 'preference', dimension: 'artist', attribute: '徐佳莹', content: '用户喜欢徐佳莹', evidence: '我喜欢徐佳莹', confidence: 0.95 }], moments: [] } }),
  })
  const processed = await processor.process({
    input: { userMessage: '我喜欢徐佳莹', conversationHistory: [], currentTrack: null },
    userMessage: { id: 'm1', exchangeId: 'e1', createdAt: new Date().toISOString() },
    assistantMessage: { id: 'm2', content: '记下了', createdAt: new Date().toISOString() },
  })
  assert.equal(processed.processed, true)
  assert.equal(repository.facts[0].status, 'candidate', '抽取事实必须是 candidate，不自动确认')
  assert.ok(Number.isFinite(Date.parse(repository.facts[0].createdAt)))

  // candidate 阶段不进 Context
  let seenSystem = ''
  const llm = async ({ messages }) => { seenSystem = messages[0].content; return { content: '好', model: 'test', tokenUsage: null, toolCalls: [] } }
  const agent = createMoriAgent(llm, { runtime: 'langgraph', persona: 'Mori', memoryRepository: repository, memoryUserId: 'u1', musicSearchMode: 'library' })
  const base = { currentTrack: null, playbackState: { status: 'none', currentTrack: null, availability: 'ready' }, conversationHistory: [] }
  await agent.execute({ ...base, userMessage: '来首歌' })
  assert.doesNotMatch(seenSystem, /用户喜欢徐佳莹/)

  // 设置页确认后下一轮召回
  await repository.confirmMemory(repository.facts[0].id)
  await agent.execute({ ...base, userMessage: '来首歌' })
  assert.match(seenSystem, /用户喜欢徐佳莹/)
  assert.doesNotMatch(seenSystem, /置信度=|证据 ID=/)
})

test('action repair: fake-play reply is retried into a real play_music call', async () => {
  let calls = 0
  const llm = async () => {
    calls += 1
    return calls === 1
      ? { content: '来，我放歌！🎵 徐佳莹《纯友谊》这回是真的播了，你听听看？', model: 'test', tokenUsage: null, toolCalls: [] }
      : { content: '', model: 'test', tokenUsage: null, toolCalls: [{ id: 'c1', name: 'play_music', arguments: { title: '纯友谊', artist: '徐佳莹' } }] }
  }
  const agent = createMoriAgent(llm, { runtime: 'langgraph', persona: 'Mori', musicSearchMode: 'library' })
  const result = await agent.execute({
    userMessage: '怎么不播放？？？',
    conversationHistory: [
      { role: 'user', content: '我想听纯友谊' },
      { role: 'assistant', content: '好呀，那咱就一起听这首。' },
    ],
    currentTrack: null,
    playbackState: { status: 'none', currentTrack: null, availability: 'ready' },
  })
  assert.equal(calls, 2)
  assert.equal(result.action?.type, 'music_request')
})

test('action repair never changes the requested title or turns a discussion or veto into playback', async () => {
  for (const [previous, userMessage, expectedCalls] of [
    ['我想听纯友谊', '怎么不播放？', 2],
    ['我喜欢纯友谊', '接着聊聊', 1],
    ['我想听纯友谊', '别播放了', 1],
  ]) {
    let calls = 0
    const agent = createMoriAgent(async request => {
      if (++calls === 1) return { content: '已经帮你播放了《纯友谊》。', toolCalls: [], model: 'test' }
      assert.equal(request.toolChoice, 'auto')
      assert.equal(request.messages.at(-1).content, userMessage)
      return { content: '', model: 'test', toolCalls: [{ id: 'other', name: 'play_music', arguments: { title: '另一首歌' } }] }
    }, { runtime: 'langgraph', persona: 'Mori', musicSearchMode: 'library' })
    const result = await agent.execute({
      userMessage, currentTrack: null,
      conversationHistory: [{ role: 'user', content: previous }, { role: 'assistant', content: '好呀。' }],
      playbackState: { status: 'none', currentTrack: null, availability: 'ready' },
    })
    assert.ok(result.success, result.error)
    assert.equal(calls, expectedCalls)
    assert.ok(!result.action)
    assert.doesNotMatch(result.finalResponse, /已经帮你播放/)
  }
})
