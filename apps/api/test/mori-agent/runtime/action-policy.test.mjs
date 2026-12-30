import test from 'node:test'
import assert from 'node:assert/strict'
import { validateMusicActionPolicy, rejectedMusicActionResponse } from '../../../src/mori-agent/agent/policy/action-policy.mjs'
import { musicQueryFromLegacy } from '../../../src/mori-agent/music/catalog/music-request.mjs'

const state = { userMessage: '换到刚才那首', currentTrack: { uri: 'spotify:track:a' }, playbackState: { status: 'playing', availability: 'ready', currentTrack: { uri: 'spotify:track:a' } } }
const control = (command, authorizationQuote = state.userMessage) => ({ name: 'playback_control', arguments: { command, authorizationQuote } })
const recommendation = (args = {}) => ({ name: 'recommend_music', arguments: { query: '', authorizationQuote: state.userMessage, excludeCurrentTrack: true, authorizationSource: 'CURRENT_TURN', ...args } })

test('policy uses the one semantic decision; no regex mapping of the phrase to a command', () => {
  for (const command of ['PAUSE', 'RESUME', 'NEXT', 'PREVIOUS']) {
    const result = validateMusicActionPolicy(control(command), state)
    assert.equal(result.status, 'AUTHORIZED')
    assert.deepEqual(result.parameters, { command })
  }
})
test('policy rejects missing, stale or hallucinated evidence and invalid schemas', () => {
  for (const quote of ['', '历史原文', null, '   ']) assert.equal(validateMusicActionPolicy(control('PAUSE', quote), state).code, 'INVALID_EVIDENCE')
  assert.equal(validateMusicActionPolicy(control('SHUTDOWN'), state).status, 'REJECTED')
  assert.equal(validateMusicActionPolicy({ ...control('PAUSE'), arguments: { ...control('PAUSE').arguments, query: 'x' } }, state).status, 'REJECTED')
  assert.equal(validateMusicActionPolicy(control('PAUSE'), state, { enabled: false }).code, 'TOOL_DISABLED')
})
test('policy rejects unavailable authorization and missing playback target; recoverable device states stay delegated', () => {
  for (const availability of ['needs-auth', 'needs-premium']) assert.equal(validateMusicActionPolicy(control('PAUSE'), { ...state, playbackState: { ...state.playbackState, availability } }).code, 'PLAYBACK_UNAVAILABLE')
  assert.equal(validateMusicActionPolicy(control('PAUSE'), { ...state, currentTrack: null, playbackState: { status: 'none', currentTrack: null } }).code, 'NO_CURRENT_TRACK')
  assert.equal(validateMusicActionPolicy(control('PAUSE'), { ...state, playbackState: { ...state.playbackState, availability: 'needs-device' } }).status, 'AUTHORIZED')
})
test('recommendation preserves exclusions from the actual state and not arbitrary model URIs', () => {
  const parameters = validateMusicActionPolicy(recommendation(), state).parameters
  assert.equal(parameters.query, '')
  assert.deepEqual(parameters.excludeUris, ['spotify:track:a'])
  assert.deepEqual(parameters.musicQuery.exclusions.uris, ['spotify:track:a'])
  assert.equal(validateMusicActionPolicy(recommendation({ excludeUris: ['spotify:track:invented'] }), state).status, 'REJECTED')
})
test('open recommendation can start playback without a current track while NEXT cannot', () => {
  const idle = { ...state, userMessage: '随便放一首', currentTrack: null, playbackState: { status: 'none', availability: 'ready', currentTrack: null } }
  const recommend = recommendation({ authorizationQuote: idle.userMessage, excludeCurrentTrack: false })
  const parameters = validateMusicActionPolicy(recommend, idle).parameters
  assert.equal(parameters.query, '')
  assert.deepEqual(parameters.excludeUris, [])
  assert.deepEqual(parameters.musicQuery.exclusions.uris, [])
  assert.equal(validateMusicActionPolicy(control('NEXT', idle.userMessage), idle).code, 'NO_CURRENT_TRACK')
})
test('accepted proposal must still exist and preserves its original query', () => {
  const call = recommendation({ authorizationSource: 'ACCEPTED_PROPOSAL', query: '模型另造的条件', authorizationQuote: '行' })
  const input = { ...state, userMessage: '行' }
  assert.equal(validateMusicActionPolicy(call, input).code, 'PROPOSAL_EXPIRED')
  const result = validateMusicActionPolicy(call, { ...input, conversationState: { pendingProposal: { type: 'RECOMMEND', status: 'AWAITING_CONFIRMATION', query: '轻快' } } })
  assert.equal(result.status, 'AUTHORIZED')
  assert.equal(result.parameters.query, '轻快')
})
test('accepted proposal keeps its actual catalog target even if a legacy call supplies another structured query', () => {
  const pendingProposal = { type: 'RECOMMEND', status: 'AWAITING_CONFIRMATION', query: '原提议', conditions: { target: { artist: '原歌手' } } }
  const result = validateMusicActionPolicy(recommendation({
    authorizationSource: 'ACCEPTED_PROPOSAL', authorizationQuote: '行',
    musicQuery: musicQueryFromLegacy({ target: { artist: '新歌手' } }),
  }), { ...state, userMessage: '行', conversationState: { pendingProposal } })
  assert.equal(result.parameters.query, '原提议')
  assert.equal(result.parameters.musicQuery.entity.artist, '原歌手')
})
test('search requires a non-empty target and cannot accept a recommendation proposal', () => {
  const call = { name: 'search_music', arguments: { query: '', authorizationQuote: state.userMessage, excludeCurrentTrack: false } }
  assert.equal(validateMusicActionPolicy(call, state).code, 'MISSING_QUERY')
  assert.equal(validateMusicActionPolicy({ ...call, arguments: { ...call.arguments, query: '歌手', authorizationSource: 'ACCEPTED_PROPOSAL' } }, state).status, 'REJECTED')
})
test('rejected response is not an execution promise', () => {
  assert.match(rejectedMusicActionResponse('INVALID_EVIDENCE'), /没有发出音乐操作/)
  assert.match(rejectedMusicActionResponse('PLAYBACK_UNAVAILABLE'), /不能播放/)
})

test('new tool schema binds current evidence without requiring the model to copy the user message', () => {
  const call = { name: 'recommend_music', arguments: { query: '', excludeCurrentTrack: false, continueSelection: true, authorizationSource: 'CURRENT_TURN', conditions: null } }
  const input = { ...state, userMessage: '再来一首吧', conversationState: { activeMusicRequest: { intent: 'SEARCH', query: '歌手甲', target: { artist: '歌手甲', title: '歌曲甲' } } } }
  const result = validateMusicActionPolicy(call, input)
  assert.equal(result.status, 'AUTHORIZED')
  assert.equal(result.evidence, input.userMessage)
  assert.equal(result.parameters.conditions.target.artist, '歌手甲')
  assert.equal(result.parameters.conditions.target.title, null)
  assert.deepEqual(result.parameters.excludeUris, ['spotify:track:a'])
  assert.equal(validateMusicActionPolicy(call, { ...input, userMessage: '' }).code, 'INVALID_EVIDENCE')
  assert.equal(validateMusicActionPolicy({ ...call, arguments: { ...call.arguments, authorizationSource: 'ACCEPTED_PROPOSAL' } }, input).status, 'REJECTED')
})

test('new selection replaces the previous artist range rather than inheriting it', () => {
  const call = { name: 'recommend_music', arguments: { query: '歌手乙', excludeCurrentTrack: true, continueSelection: false, conditions: { target: { artist: '歌手乙' } } } }
  const result = validateMusicActionPolicy(call, { ...state, conversationState: { activeMusicRequest: { intent: 'SEARCH', query: '歌手甲', target: { artist: '歌手甲' } } } })
  assert.equal(result.parameters.conditions.target.artist, '歌手乙')
})

test('follow-up selection inherits the structured task but drops the previous recording title', () => {
  const previousQuery = {
    entity: { artist: '歌手甲', title: '歌曲甲', album: null, version: null },
    scope: { type: 'USER_LIBRARY', playlistId: null, playlistName: null }, filters: [], preferences: null,
    sort: [{ field: 'RELEVANCE', direction: 'DESC' }], exclusions: { uris: ['spotify:track:old'] }, limit: 1,
  }
  const input = { ...state, userMessage: '再来一首', conversationState: { activeMusicRequest: {
    taskId: 'task-1', intent: 'RECOMMEND', queryText: '歌手甲的歌', query: previousQuery,
    selectedUris: ['spotify:track:old'], rejectedUris: [], lastResult: null, status: 'SATISFIED', updatedAt: 1,
  } } }
  const result = validateMusicActionPolicy(recommendation({ continueSelection: true, authorizationQuote: '再来一首' }), input)
  assert.equal(result.status, 'AUTHORIZED')
  assert.equal(result.parameters.musicQuery.entity.artist, '歌手甲')
  assert.equal(result.parameters.musicQuery.entity.title, null)
  assert.deepEqual(result.parameters.musicQuery.exclusions.uris.sort(), ['spotify:track:a', 'spotify:track:old'])
})
