import assert from 'node:assert/strict'
import test from 'node:test'
import { routeByRules } from '../../../src/mori-agent/agent/runtime/router-rules.mjs'
import { createMoriAgent } from '../../../src/mori-agent/agent/runtime/index.mjs'
import { adaptPlayMusic } from '../../../src/mori-agent/agent/tools/contracts.mjs'

const track = { uri: 'spotify:track:current', title: '当前歌曲', artist: '歌手' }
const withTrack = { currentTrack: track, playbackState: { status: 'playing', currentTrack: track } }

test('router: playback control exact phrases', () => {
  assert.equal(routeByRules({ userMessage: '暂停', ...withTrack }).action.command, 'PAUSE')
  assert.equal(routeByRules({ userMessage: '不想听了', ...withTrack }).action.command, 'PAUSE')
  assert.equal(routeByRules({ userMessage: '不听了', ...withTrack }).action.command, 'PAUSE')
  assert.equal(routeByRules({ userMessage: '不想听这首了', ...withTrack }), null)
  assert.equal(routeByRules({ userMessage: '下一首', ...withTrack }).action.command, 'NEXT')
  assert.equal(routeByRules({ userMessage: '继续播放', ...withTrack }).action.command, 'RESUME')
  assert.equal(routeByRules({ userMessage: '上一首', ...withTrack }).action.command, 'PREVIOUS')
})

test('router: control without current track falls back to companion', () => {
  assert.equal(routeByRules({ userMessage: '暂停' }), null)
})

test('router: explicit search with title or artist', () => {
  assert.equal(routeByRules({ userMessage: '播放《晴天》' }).action.query, '晴天')
  assert.equal(routeByRules({ userMessage: '放周杰伦的晴天' }).action.query, '周杰伦 晴天')
})

test('router: conditional or vague requests never hit search rules', () => {
  assert.equal(routeByRules({ userMessage: '放一首适合下雨天的歌' }), null)
  assert.equal(routeByRules({ userMessage: '来首轻快的' }), null)
  assert.equal(routeByRules({ userMessage: '推荐一首类似这种风格的' }), null)
  assert.equal(routeByRules({ userMessage: '播放周杰伦的歌' }), null)
  assert.equal(routeByRules({ userMessage: '这首歌叫什么名字？' }), null)
})

test('router: proposal accept and reject', () => {
  const pending = { conversationState: { pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } } }
  const accepted = routeByRules({ userMessage: '好', ...pending })
  assert.equal(accepted.action.intent, 'RECOMMEND')
  assert.equal(accepted.action.query, '轻快')
  assert.equal(routeByRules({ userMessage: '算了', ...pending }).action, null)
  assert.equal(routeByRules({ userMessage: '好' }), null)
})

test('router: control intent completes with zero LLM calls', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => { calls += 1; throw new Error('LLM should not be called') },
    { runtime: 'langgraph', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test' })
  const result = await runtime.execute({
    userMessage: '下一首', currentTrack: track,
    playbackState: { status: 'playing', currentTrack: track, previousTrack: null },
    worldState: { timeZone: 'Asia/Tokyo' }, conversationHistory: [],
  })
  assert.equal(result.success, true, result.error)
  assert.equal(calls, 0)
  assert.equal(result.action.type, 'playback_control')
  assert.equal(result.action.command, 'NEXT')
})

test('play_music title evidence gate drops hallucinated titles', () => {
  const state = { userMessage: '徐佳莹最近出新歌了', conversationHistory: [], currentTrack: null }
  const adapted = adaptPlayMusic({ title: '新事宜', artist: '徐佳莹' }, state)
  assert.equal(adapted.name, 'recommend_music')
  assert.equal(adapted.arguments.musicQuery.entity.title, null)
  assert.deepEqual(adapted.arguments.musicQuery.sort, [{ field: 'RELEASE_DATE', direction: 'DESC' }])
  const evidenced = adaptPlayMusic({ title: '晴天', artist: '周杰伦' }, { ...state, userMessage: '放周杰伦的晴天' })
  assert.equal(evidenced.name, 'search_music')
  assert.equal(evidenced.arguments.musicQuery.entity.title, '晴天')
})
