import assert from 'node:assert/strict'
import test from 'node:test'
import { detectSessionScopeSignal } from '../../../src/mori-agent/agent/runtime/router-rules.mjs'
import { constraintReducer, effectiveConstraints, EMPTY_SESSION_CONSTRAINTS } from '../../../src/mori-agent/agent/state/session-constraints.mjs'
import { validateMusicActionPolicy } from '../../../src/mori-agent/agent/policy/action-policy.mjs'
import { createThreadHistory } from '../../../src/mori-agent/memory/archive/thread-history.mjs'
import { MEMORY_EVALUATION_CASES } from '../../../src/mori-agent/evaluation/memory-cases.mjs'
import { evaluateMemoryExpectation } from '../../../src/mori-agent/evaluation/conversation-evaluator.mjs'
import { executeMusicQuery } from '../../../../extension/src/music/catalog/music-query-executor.mjs'

test('scope signal: exclusive/direction/single/clear/mood, unknown defaults to no constraint', () => {
  assert.deepEqual(detectSessionScopeSignal('我只想听徐佳莹的'), { kind: 'exclusive', artist: '徐佳莹', source: 'scope_exclusive' })
  assert.equal(detectSessionScopeSignal('接下来都放徐佳莹的').kind, 'exclusive')
  assert.deepEqual(detectSessionScopeSignal('我想听徐佳莹的歌').kind, 'direction')
  assert.equal(detectSessionScopeSignal('放一首徐佳莹的歌').kind, 'single')
  assert.equal(detectSessionScopeSignal('不用限制歌手了').kind, 'clear')
  assert.equal(detectSessionScopeSignal('不听了').kind, 'clear')
  assert.deepEqual(detectSessionScopeSignal('来首轻快一点的'), { kind: 'mood', mood: '轻快', source: 'scope_mood' })
  // 范围不明 / 指定歌曲 / 闲聊 / 暂停都不建约束。
  for (const text of ['听徐佳莹吧', '放周杰伦的《晴天》', '我想听徐佳莹的《晴天》', '今天工作好累', '暂停', '继续', '换一首']) {
    assert.equal(detectSessionScopeSignal(text), null, text)
  }
})

test('constraintReducer: merge, replace keeps mood, clear, chat/pause/single keep', () => {
  let constraints = constraintReducer(EMPTY_SESSION_CONSTRAINTS, detectSessionScopeSignal('我只想听徐佳莹的'))
  assert.deepEqual(constraints, { artist: '徐佳莹', exclusiveArtist: true, mood: null })
  constraints = constraintReducer(constraints, detectSessionScopeSignal('来首轻快一点的'))
  assert.deepEqual(constraints, { artist: '徐佳莹', exclusiveArtist: true, mood: '轻快' })
  constraints = constraintReducer(constraints, detectSessionScopeSignal('还是听周杰伦吧'))
  assert.deepEqual(constraints, { artist: '周杰伦', exclusiveArtist: false, mood: '轻快' })
  for (const text of ['暂停', '继续', '今天工作好累', '放一首徐佳莹的歌']) {
    assert.deepEqual(constraintReducer(constraints, detectSessionScopeSignal(text)), constraints, text)
  }
  assert.deepEqual(constraintReducer(constraints, detectSessionScopeSignal('不听了')),
    { artist: null, exclusiveArtist: false, mood: null })
})

// memory-cases 的 memory_session 标注逐条以纯函数多轮模拟验收：
// 约束走 signal+reducer，单次请求记 last_music_request 承接换一首。
test('memory_session annotated cases pass at the pure-function layer', () => {
  const cases = MEMORY_EVALUATION_CASES.filter((item) => item.category === 'memory_session')
  assert.equal(cases.length, 11)
  for (const item of cases) {
    let constraints = { ...EMPTY_SESSION_CONSTRAINTS }
    let lastMusicRequest = null
    for (const turn of item.turns) {
      const signal = detectSessionScopeSignal(turn)
      constraints = constraintReducer(constraints, signal)
      if (signal?.artist) lastMusicRequest = { target: { artist: signal.artist } }
    }
    const observation = {
      constraintsAfter: constraints,
      effectiveConstraints: effectiveConstraints(constraints, lastMusicRequest),
    }
    const result = evaluateMemoryExpectation(item, observation)
    assert.equal(result.passed, true, `${item.id}: ${result.issues.join('; ')}`)
  }
})

const track = { uri: 'spotify:track:a', title: '当前歌曲', artist: '歌手甲' }
const baseState = (conversationState = {}) => ({
  userMessage: '换一首', currentTrack: track,
  playbackState: { status: 'playing', availability: 'ready', currentTrack: track },
  conversationState,
})

test('policy: hard constraint merges into musicQuery.entity and effectiveConstraints passes through', () => {
  const state = { ...baseState({ sessionConstraints: { artist: '徐佳莹', exclusiveArtist: true, mood: '轻快' } }), userMessage: '来首轻快一点的' }
  const result = validateMusicActionPolicy(
    { name: 'recommend_music', arguments: { query: '轻快', excludeCurrentTrack: true, conditions: null } }, state)
  assert.equal(result.status, 'AUTHORIZED')
  assert.equal(result.parameters.musicQuery.entity.artist, '徐佳莹')
  assert.equal(result.parameters.conditions.target.artist, '徐佳莹')
  assert.deepEqual(result.parameters.effectiveConstraints, { artist: '徐佳莹', exclusiveArtist: true, mood: '轻快' })
})

test('policy: explicit single request overrides without rewriting the session constraint', () => {
  const state = { ...baseState({ sessionConstraints: { artist: '徐佳莹', exclusiveArtist: true, mood: null } }), userMessage: '放一首周杰伦的歌' }
  const result = validateMusicActionPolicy(
    { name: 'recommend_music', arguments: { query: '周杰伦', excludeCurrentTrack: false, conditions: { target: { artist: '周杰伦' } } } }, state)
  assert.equal(result.parameters.musicQuery.entity.artist, '周杰伦')
  assert.equal(result.parameters.effectiveConstraints.exclusiveArtist, false)
})

test('policy: NEXT keeps queue semantics and inherits constraint or last request', () => {
  const next = { name: 'playback_control', arguments: { command: 'NEXT' } }
  const constrained = validateMusicActionPolicy(next,
    baseState({ sessionConstraints: { artist: '徐佳莹', exclusiveArtist: true, mood: null } }))
  assert.deepEqual(constrained.parameters, {
    command: 'NEXT',
    effectiveConstraints: { artist: '徐佳莹', exclusiveArtist: true, mood: null },
  })
  const single = validateMusicActionPolicy(next,
    baseState({ sessionConstraints: { artist: null, exclusiveArtist: false, mood: null },
      activeMusicRequest: { intent: 'SEARCH', query: '徐佳莹', target: { artist: '徐佳莹' } } }))
  assert.deepEqual(single.parameters.effectiveConstraints, { artist: '徐佳莹', exclusiveArtist: false, mood: null })
  // 无约束无承接时不加字段，保持旧契约。
  assert.deepEqual(validateMusicActionPolicy(next, baseState()).parameters, { command: 'NEXT' })
})

test('policy: env switch off restores the original chain', () => {
  process.env.MORI_SESSION_CONSTRAINTS = 'off'
  try {
    const state = { ...baseState({ sessionConstraints: { artist: '徐佳莹', exclusiveArtist: true, mood: null } }), userMessage: '来一首' }
    const result = validateMusicActionPolicy(
      { name: 'recommend_music', arguments: { query: '', excludeCurrentTrack: false, conditions: null } }, state)
    assert.equal(result.parameters.musicQuery.entity, null)
    assert.equal('effectiveConstraints' in result.parameters, false)
  } finally { delete process.env.MORI_SESSION_CONSTRAINTS }
})

test('thread-history sessionConstraints three-state: undefined keeps, null clears, object updates', async () => {
  const threads = createThreadHistory()
  const at = new Date().toISOString()
  const constraints = { artist: '徐佳莹', exclusiveArtist: true, mood: '轻快' }
  await threads.save('t', '只想听徐佳莹的', '好', at, [], null, null, null, constraints)
  assert.deepEqual((await threads.read('t')).sessionConstraints, constraints)
  // action-result 式保存不传约束：保持，不被缺省清掉。
  await threads.save('t', '换一首', '好', at, [], null, null,
    { actionId: 'a', type: 'playback_control', command: 'NEXT', outcome: 'SUCCESS' })
  assert.deepEqual((await threads.read('t')).sessionConstraints, constraints)
  await threads.save('t', '不听了', '好', at, [], null, null, null, null)
  assert.equal((await threads.read('t')).sessionConstraints, null)
})

test('executeMusicQuery rechecks entity hard constraint instead of reporting SATISFIED', () => {
  const query = {
    entity: { title: null, artist: '徐佳莹', album: null, version: null },
    scope: { type: 'USER_LIBRARY', playlistId: null, playlistName: null },
    filters: [], preferences: null, sort: [], exclusions: { uris: [] }, limit: 5,
  }
  const candidates = [
    { uri: 'a', title: '言不由衷', artist: '徐佳瑩' },
    { uri: 'b', title: '晴天', artist: '周杰伦' },
  ]
  const result = executeMusicQuery({ candidates, query, sourcesSearched: ['USER_LIBRARY'], completeness: 'COMPLETE' })
  assert.deepEqual(result.tracks.map((item) => item.uri), ['a'])
  assert.equal(result.result.satisfaction, 'SATISFIED')
  const none = executeMusicQuery({ candidates: [candidates[1]], query, sourcesSearched: ['USER_LIBRARY'], completeness: 'COMPLETE' })
  assert.equal(none.tracks.length, 0)
  assert.equal(none.result.satisfaction, 'UNSATISFIED')
  assert.ok(none.result.evidence.unmetConditions.includes('artist=徐佳莹'))
})

test('agent roundtrip: exclusive set on request turn, NEXT and chat retain, stop clears', async () => {
  const { createMoriAgent } = await import('../../../src/mori-agent/agent/runtime/index.mjs')
  const { recentCapabilityLogs } = await import('../../../src/mori-agent/infrastructure/logger.mjs')
  const agent = createMoriAgent(async () => ({
    content: '', model: 'test',
    toolCalls: [{ name: 'play_music', arguments: { artist: '徐佳莹' } }],
  }), { musicSearchMode: 'library', logSource: 'test' })
  const playing = { currentTrack: track, playbackState: { status: 'playing', currentTrack: track, previousTrack: null, availability: 'ready' } }
  const first = await agent.execute({ userMessage: '我只想听徐佳莹的', ...playing })
  assert.equal(first.success, true, first.error)
  assert.deepEqual(first.conversationContext.conversationState.sessionConstraints,
    { artist: '徐佳莹', exclusiveArtist: true, mood: null })
  assert.deepEqual(first.action.effectiveConstraints, { artist: '徐佳莹', exclusiveArtist: true, mood: null })
  const log = recentCapabilityLogs().findLast((e) => e.runId === first.meta.runId && e.stage === 'agent_session_constraints')
  assert.deepEqual(log.constraintsAfter, { artist: '徐佳莹', exclusiveArtist: true, mood: null })

  const state = first.conversationContext.conversationState
  const next = await agent.execute({ userMessage: '换一首', ...playing, conversationState: state })
  assert.equal(next.action.command, 'NEXT')
  assert.deepEqual(next.action.effectiveConstraints, { artist: '徐佳莹', exclusiveArtist: true, mood: null })
  assert.deepEqual(next.conversationContext.conversationState.sessionConstraints, state.sessionConstraints)

  const stopped = await agent.execute({ userMessage: '不听了', ...playing, conversationState: state })
  assert.equal(stopped.action.command, 'PAUSE')
  assert.deepEqual(stopped.conversationContext.conversationState.sessionConstraints,
    { artist: null, exclusiveArtist: false, mood: null })
})
