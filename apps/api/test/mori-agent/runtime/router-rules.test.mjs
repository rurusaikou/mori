import assert from 'node:assert/strict'
import test from 'node:test'
import { routeByRules } from '../../../src/mori-agent/agent/runtime/router-rules.mjs'
import { createMoriAgent } from '../../../src/mori-agent/agent/runtime/index.mjs'
import { adaptPlayMusic } from '../../../src/mori-agent/agent/tools/contracts.mjs'
import { recentCapabilityLogs } from '../../../src/mori-agent/infrastructure/logger.mjs'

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

test('emphasis preserves only existing shortcuts and keeps the original evidence', async () => {
  for (const text of ['不想听了！！', '暂停!!', '暂停！!！']) {
    assert.equal(routeByRules({ ...withTrack, userMessage: text })?.action.command, 'PAUSE')
  }
  for (const text of ['不想听了！！', '不要暂停！！', '你可以暂停吗！！', '不想听这首了！！', '暂停！？！']) {
    assert.equal(routeByRules({ ...(text === '不想听了！！' ? {} : withTrack), userMessage: text }), null)
  }
  assert.equal(routeByRules({ userMessage: '播放《好！！》' }).action.query, '好！！')
  const result = await shortcutAgent().execute({ ...withTrack, userMessage: '不想听了！！' })
  assert.equal(result.action?.command, 'PAUSE')
  const entries = recentCapabilityLogs().filter(e => e.runId === result.meta.runId)
  assert.equal(entries.find(e => e.stage === 'agent_action_authorized')?.authorizationQuote, '不想听了！！')
})

function shortcutAgent(options = {}) {
  return createMoriAgent(async () => { throw new Error('unexpected model call') },
    { musicSearchMode: 'library', logSource: 'test', ...options })
}

const pending = { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION', conditions: { target: { artist: '歌手' } } }

test('shortcuts share policy rejection and consume the adjacent proposal without a plan', async () => {
  for (const userMessage of ['行', '暂停', '播放《晴天》']) {
    const events = []
    const result = await shortcutAgent().execute({ ...withTrack, playbackState: { ...withTrack.playbackState, availability: 'needs-auth' },
      userMessage, conversationState: { pendingProposal: pending } }, { onStreamEvent: e => events.push(e) })
    assert.equal(result.success, true, result.error)
    assert.equal(result.action, undefined)
    assert.equal(result.meta.modelCalls, 0)
    assert.equal(result.conversationContext.conversationState.pendingProposal, null)
    assert.equal(result.conversationContext.conversationState.lastActionResult.errorCode, 'PLAYBACK_UNAVAILABLE')
    assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), result.finalResponse)
  }
  const expired = await shortcutAgent().execute({ userMessage: '行', conversationState: { pendingProposal: { ...pending, status: 'EXPIRED' } } })
  assert.equal(expired.action, undefined)
  assert.equal(expired.conversationContext.conversationState.lastActionResult.errorCode, 'PROPOSAL_EXPIRED')
  const disabled = await shortcutAgent({ musicSearchMode: 'none' }).execute({ userMessage: '播放《晴天》' })
  assert.equal(disabled.action, undefined)
  assert.equal(disabled.conversationContext.conversationState.lastActionResult.errorCode, 'TOOL_DISABLED')
})

test('short and model acceptance keep identical proposal constraints, exclusions and active selection', async () => {
  const conversationState = { pendingProposal: pending, musicFeedback: [
    { track, stance: 'DISLIKE', scope: 'SESSION', evidence: '这首不喜欢', recordedAt: 1000 },
  ] }
  const fast = await shortcutAgent().execute({ ...withTrack, userMessage: '行', conversationState })
  const normal = await createMoriAgent(async () => ({
    content: '', model: 'test', toolCalls: [{ name: 'play_music', arguments: { acceptProposal: true } }],
  }), { musicSearchMode: 'library', logSource: 'test' }).execute({ ...withTrack, userMessage: '行啊 你试试', conversationState })
  assert.equal(fast.action?.query, '轻快')
  assert.equal(fast.action.musicQuery?.entity.artist, '歌手')
  assert.deepEqual(fast.action.musicQuery.exclusions.uris, [track.uri])
  assert.deepEqual(fast.action.excludeUris, [track.uri])
  assert.deepEqual(fast.conversationContext.conversationState.activeMusicRequest, normal.conversationContext.conversationState.activeMusicRequest)
  assert.deepEqual({ ...fast.action, actionId: null }, { ...normal.action, actionId: null })
})

test('new shortcut search carries title and artist and expires a different pending proposal', async () => {
  const search = await shortcutAgent().execute({ userMessage: '播放徐佳莹的《言不由衷》', conversationState: { pendingProposal: pending } })
  assert.equal(search.action?.musicQuery?.entity?.title, '言不由衷')
  assert.equal(search.action.musicQuery.entity.artist, '徐佳莹')
  assert.equal(search.conversationContext.conversationState.pendingProposal, null)
  assert.equal(search.meta.modelCalls, 0)
  assert.ok(search.action.actionId)
})

test('confirmed dislikes reach catalog filtering and result validation on both routes', async () => {
  const memoryRepository = { available: true, retrieveRelevant: async () => [
    { id: 'confirmed', kind: 'preference', status: 'confirmed', score: 0.9, matchReason: 'KEYWORD', tags: ['dimension:track', 'dislike'], track },
    { id: 'candidate', kind: 'preference', status: 'candidate', score: 0.9, matchReason: 'KEYWORD', tags: ['dimension:track', 'dislike'], track: { ...track, uri: 'other' } },
  ] }
  const agent = createMoriAgent(async () => ({
    content: '', model: 'test', toolCalls: [{ name: 'play_music', arguments: { acceptProposal: true } }],
  }), { memoryRepository, memoryUserId: 'test', musicSearchMode: 'library', logSource: 'test' })
  for (const userMessage of ['行', '行啊 你试试']) {
    const result = await agent.execute({ ...withTrack, userMessage, conversationState: { pendingProposal: pending } })
    assert.deepEqual(result.action?.excludeUris, [track.uri])
    assert.deepEqual(result.action.musicQuery.exclusions.uris, result.action.excludeUris)
  }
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

test('router: matchedRule names the rule for logs without entering the action', () => {
  assert.equal(routeByRules({ userMessage: '暂停', ...withTrack }).matchedRule, 'playback_control_pause')
  assert.equal(routeByRules({ userMessage: '下一首', ...withTrack }).matchedRule, 'playback_control_next')
  assert.equal(routeByRules({ userMessage: '播放《晴天》' }).matchedRule, 'explicit_search_titled')
  assert.equal(routeByRules({ userMessage: '放周杰伦的晴天' }).matchedRule, 'explicit_search_artist_title')
  const pending = { conversationState: { pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } } }
  assert.equal(routeByRules({ userMessage: '好', ...pending }).matchedRule, 'proposal_yes')
  assert.equal(routeByRules({ userMessage: '算了', ...pending }).matchedRule, 'proposal_no')
  assert.equal('matchedRule' in routeByRules({ userMessage: '播放《晴天》' }).action, false)
})

test('router: miss and direct are both logged with matchedRule', async () => {
  const direct = await shortcutAgent().execute({ ...withTrack, userMessage: '暂停' })
  const directEntries = recentCapabilityLogs().filter(e => e.runId === direct.meta.runId)
  assert.equal(directEntries.find(e => e.stage === 'agent_router_direct')?.matchedRule, 'playback_control_pause')
  assert.equal(directEntries.some(e => e.stage === 'agent_router_miss'), false)

  const agent = createMoriAgent(async () => ({ content: '好，聊聊。', toolCalls: [], model: 'test', tokenUsage: null }), { runtime: 'langgraph' })
  const miss = await agent.execute({ userMessage: '今天天气不错', currentTrack: null, playbackState: { status: 'none', currentTrack: null, previousTrack: null, availability: 'ready' } })
  const missEntries = recentCapabilityLogs().filter(e => e.runId === miss.meta.runId)
  const missEntry = missEntries.find(e => e.stage === 'agent_router_miss')
  assert.equal(missEntry?.matchedRule, null)
  assert.equal(missEntry?.reason, 'no_rule_matched')
})
