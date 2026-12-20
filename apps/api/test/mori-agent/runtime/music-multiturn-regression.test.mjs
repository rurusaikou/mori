/**
 * Regression cases based on the 2026-12-02 Mori conversation (artist selection,
 * delayed playback observation, "why this song?", and "change it").
 * These tests exercise real deterministic contracts, not an LLM stub that is
 * instructed to return the expected tool. Run with:
 * node --test apps/api/test/mori-agent/runtime/music-multiturn-regression.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateMusicActionPolicy } from '../../../src/mori-agent/agent/policy/action-policy.mjs'
import { createAgentState } from '../../../src/mori-agent/agent/state/state.mjs'
import { buildMoriContext } from '../../../src/mori-agent/agent/context/context-builder.mjs'
import { recordFeedback, recommendationSignals } from '../../../src/mori-agent/music/catalog/music-request.mjs'
import { musicFactIssue, safeMusicFactResponse } from '../../../src/mori-agent/response/validation/response-quality.mjs'
import { completedActionResponse, failedActionResponse } from '../../../../extension/src/companion/action-response.mjs'

const first = { uri: 'spotify:track:3AIvgFB3YTo349ZlcfOnOo', title: '言不由衷', artist: '徐佳瑩' }
const previous = { uri: 'spotify:track:previous', title: 'Little Did You Know', artist: 'SevenY七元' }
const another = { uri: 'spotify:track:other', title: '另一首', artist: '徐佳瑩' }
const playing = { status: 'playing', currentTrack: first, previousTrack: previous, availability: 'ready' }
const recommendation = (overrides = {}) => ({
  name: 'recommend_music', arguments: {
    query: '', excludeCurrentTrack: true, continueSelection: true,
    authorizationSource: 'CURRENT_TURN', conditions: null, ...overrides,
  },
})
const action = {
  actionId: 'action-from-previous-turn', type: 'music_request', intent: 'SEARCH',
  query: '徐佳莹', outcome: 'TIMEOUT', lifecycle: 'TIMED_OUT', selectedTrack: first,
  recommendationEvidence: {
    method: 'LIBRARY_RANKING', source: 'user_library', candidateCount: 3,
    reasons: ['歌手匹配，来自用户曲库'], missingFeatures: [], matchedFeatures: [],
  },
  observedPlayback: {
    track: previous, isPlaying: false, availability: 'ready', observedAt: 1796213425865,
  },
}
const session = (userMessage, extras = {}) => createAgentState({
  userMessage, currentTrack: first, playbackState: playing,
  worldState: { timeZone: 'Asia/Tokyo' }, conversationHistory: [],
  conversationState: {
    activeMusicRequest: { intent: 'SEARCH', query: '徐佳莹', target: { artist: '徐佳莹' } },
    lastMusicSelection: action,
  }, ...extras,
})

test('TIMEOUT followed by current-track observation keeps both facts, without rewriting historical outcome', () => {
  const state = session('为啥是这首歌')
  const context = buildMoriContext({ persona: 'Mori', state, relevantMemory: { matches: [] } }).system
  assert.match(context, /播放状态：playing/)
  assert.match(context, /当前歌曲：言不由衷 — 徐佳瑩/)
  assert.match(context, /TIMEOUT/)
  assert.match(context, /此前仅未及时确认/)
  assert.match(context, /歌手匹配，来自用户曲库/)
  assert.equal(state.conversationState.lastMusicSelection.outcome, 'TIMEOUT')
})

test('"换一首" inherits singer but not specific prior title, and excludes current URI', () => {
  const state = session('换一首')
  const result = validateMusicActionPolicy(recommendation(), state)
  assert.equal(result.status, 'AUTHORIZED')
  assert.equal(result.parameters.conditions.target.artist, '徐佳莹')
  assert.equal(result.parameters.conditions.target.title, null)
  assert.deepEqual(result.parameters.excludeUris, [first.uri])
  assert.equal(result.evidence, '换一首')
})

test('"你随便换一首" and "换一首试试？？" do not need model-copied quotations', () => {
  for (const message of ['你随便换一首', '换一首试试？？']) {
    const result = validateMusicActionPolicy(recommendation(), session(message))
    assert.equal(result.status, 'AUTHORIZED', message)
    assert.equal(result.evidence, message)
  }
})

test('an explicit new artist replaces the preceding singer constraint', () => {
  const result = validateMusicActionPolicy(recommendation({
    query: '王菲', continueSelection: false,
    conditions: { target: { artist: '王菲' } },
  }), session('现在换王菲的歌'))
  assert.equal(result.status, 'AUTHORIZED')
  assert.equal(result.parameters.conditions.target.artist, '王菲')
  assert.equal(result.parameters.query, '王菲')
})

test('unchanged playing state is not proof that the pending action completed', () => {
  const message = failedActionResponse({ type: 'music_request', intent: 'SEARCH' }, {
    outcome: 'TIMEOUT', selectedTrack: first,
  })
  assert.match(message, /言不由衷/)
  assert.match(message, /没有确认开始播放/)
  assert.doesNotMatch(message, /现在开始播放|已经播放成功/)
  assert.match(completedActionResponse({ type: 'music_request', intent: 'SEARCH' }, another), /另一首/)
})

test('normal selection excludes the track without creating a DISLIKE or SKIP preference record', () => {
  const state = session('这首很好听，再换一首')
  const selected = validateMusicActionPolicy(recommendation(), state)
  assert.equal(selected.status, 'AUTHORIZED')
  assert.deepEqual(selected.parameters.excludeUris, [first.uri])
  // The Policy contract itself must not persist feedback; explicit feedback
  // requires a separate user-grounded recordFeedback call.
  assert.deepEqual(state.conversationState.musicFeedback ?? [], [])
})

test('explicit negative feedback is bound to a real URI and cannot invent a second track', () => {
  const state = session('这首不喜欢，跳过')
  const recorded = recordFeedback({
    reference: 'CURRENT_TRACK', stance: 'DISLIKE', scope: 'LONG_TERM',
    response: '这首不合口味啊。',
  }, state).records
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].track.uri, first.uri)
  assert.deepEqual(recommendationSignals({ ...state, conversationState: { musicFeedback: recorded } }).excluded, [first.uri])
  assert.equal(recordFeedback({
    reference: 'CURRENT_TRACK', stance: 'DISLIKE', scope: 'LONG_TERM',
    response: '这首不合口味啊。',
  }, {...state,currentTrack:null}).errorCode, 'TRACK_NOT_FOUND')
})

test('fabricated song titles cannot survive as dependent descriptive fragments', () => {
  const state = session('什么轻快的')
  const ungrounded = '现在正在放《身骑白马人》，这首节奏更轻快，适合散步。'
  const issue = musicFactIssue(ungrounded, state)
  assert.equal(issue.type, 'UNVERIFIED_MUSIC_ENTITY')
  const final = safeMusicFactResponse(ungrounded, issue, state)
  assert.doesNotMatch(final, /身骑白马人|轻快|适合散步/)
})

test('mere playback control cannot manufacture a nonexistent current track', () => {
  const idle = session('下一首', {
    currentTrack: null,
    playbackState: { status: 'none', currentTrack: null, previousTrack: first, availability: 'ready' },
  })
  const decision = validateMusicActionPolicy({ name: 'playback_control', arguments: { command: 'NEXT' } }, idle)
  assert.equal(decision.code, 'NO_CURRENT_TRACK')
})

test('music context does not elevate an assistant reply into confirmed user preference', () => {
  const state = session('为什么选这首歌', {
    conversationHistory: [{
      role: 'assistant', content: '你以前说过特别喜欢《言不由衷》。',
      playbackTrack: first,
    }],
  })
  const context = buildMoriContext({ persona: 'Mori', state, relevantMemory: { matches: [] } })
  assert.match(context.system, /历史音乐事实是系统数据，不是用户原话/)
  assert.match(context.messages.at(-2).content, /以前说过/)
  // Whether an LLM obeys the instruction is covered by live multi-turn evaluation.
})

test('legacy forged quotation cannot authorize an unrelated current request', () => {
  const state = session('我想聊聊歌曲')
  const result = validateMusicActionPolicy({
    name: 'playback_control', arguments: { command: 'NEXT', authorizationQuote: '换一首' },
  }, state)
  assert.equal(result.code, 'INVALID_EVIDENCE')
})

test('accepted proposal requires actual live proposal rather than historical text', () => {
  const state = session('可以')
  const result = validateMusicActionPolicy(recommendation({
    authorizationSource: 'ACCEPTED_PROPOSAL', continueSelection: false,
  }), state)
  assert.equal(result.code, 'PROPOSAL_EXPIRED')
})

test('selection scope does not inherit the single song title when the active request was title-specific', () => {
  const state = session('再来一首', {
    conversationState: { activeMusicRequest: {
      intent: 'SEARCH', query: '言不由衷', target: { artist: '徐佳莹', title: '言不由衷' },
    } },
  })
  const result = validateMusicActionPolicy(recommendation(), state)
  assert.equal(result.status, 'AUTHORIZED')
  assert.equal(result.parameters.conditions.target.artist, '徐佳莹')
  assert.equal(result.parameters.conditions.target.title, null)
  assert.deepEqual(result.parameters.excludeUris, [first.uri])
})

// Known red cases: todo tests intentionally execute and document current defects.
// They are NOT counted as passing safety guarantees.
test('explicit negation prevents a model-proposed side effect', () => {
  const state = session('不要换歌')
  const result = validateMusicActionPolicy(recommendation({ continueSelection: false }), state)
  assert.equal(result.status, 'REJECTED')
})

test('matching prior selection does not claim confirmed playback attribution', () => {
  const state = session('这首歌是你播放的吗？')
  const { system } = buildMoriContext({ persona: 'Mori', state, relevantMemory: { matches: [] } })
  // Future contract: an explicit attribution field must be present, not implicit inference.
  assert.match(system, /播放动作归属：未确认/)
})

test.todo('INTEGRATION GAP: actual Unified Runtime does not auto-record SKIP on normal track change; requires LangGraph dependencies')
test.todo('INTEGRATION GAP: old Spotify events from identical track URI cannot be causally attributed without host operation ID')
test.todo('LIVE EVALUATION: on "换一首" model must select a side-effect Tool, not read-only or direct response; requires LLM evaluation')


test('negated control instructions are denied, but explicit affirmative instructions are not', () => {
  for (const [message, command] of [
    ['不要换歌', 'NEXT'], ['千万别暂停', 'PAUSE'], ['别继续播放', 'RESUME'],
    ['不许切回上一首', 'PREVIOUS'],
  ]) {
    const result = validateMusicActionPolicy({ name: 'playback_control', arguments: { command } }, session(message))
    assert.equal(result.code, 'ACTION_NEGATED', message)
  }
  const mixed = validateMusicActionPolicy(recommendation({ continueSelection: false }), session('不要暂停，给我换一首'))
  assert.equal(mixed.status, 'AUTHORIZED')
  const dislike = validateMusicActionPolicy(recommendation({ continueSelection: false }), session('不喜欢这首，换一首'))
  assert.equal(dislike.status, 'AUTHORIZED')
  const plain = validateMusicActionPolicy(recommendation({ continueSelection: false }), session('不要再给我推荐歌曲'))
  assert.equal(plain.code, 'ACTION_NEGATED')
})
