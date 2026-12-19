import assert from 'node:assert/strict'
import test from 'node:test'
import { completedActionResponse, failedActionResponse } from '../../../../extension/src/companion/action-response.mjs'

const track = { uri: 'spotify:track:new', title: '身骑白马', artist: '徐佳莹' }

test('P2 confirmed playback responses use real facts and Mori natural voice', () => {
  assert.equal(completedActionResponse({ type: 'playback_control', command: 'PAUSE' }, track), '好，先停在这里。')
  assert.equal(completedActionResponse({ type: 'playback_control', command: 'NEXT' }, track), '切好了，现在是《身骑白马》— 徐佳莹。')
  assert.equal(completedActionResponse({ type: 'playback_control', command: 'RESUME' }, track), '好，继续听《身骑白马》。')
})

test('exact search failure never claims another track was selected', () => {
  assert.match(completedActionResponse({ type: 'music_request', intent: 'SEARCH' }, null), /没有找到你想听的歌曲/)
})

test('failed action responses stay natural without claiming an unconfirmed result', () => {
  assert.match(failedActionResponse({ type: 'playback_control', command: 'NEXT' }, { outcome: 'TIMEOUT' }), /没有及时确认/)
  assert.match(failedActionResponse({ type: 'music_request', intent: 'SEARCH' }, { outcome: 'EXECUTION_FAILED' }), /不把播放器里的歌曲算作搜索结果/)
  assert.doesNotMatch(failedActionResponse({ type: 'music_request', intent: 'RECOMMEND' }, { outcome: 'EXECUTION_FAILED' }), /已经|正在播放/u)
})

test('selection timeout reports the selected song without claiming that playback started', () => {
  const text = failedActionResponse({ type: 'music_request', intent: 'SEARCH' }, { outcome: 'TIMEOUT', selectedTrack: track })
  assert.match(text, /身骑白马/)
  assert.match(text, /没有确认开始播放/)
})

test('execution failures explain the failed stage without replacing it with a generic provider error', () => {
  assert.match(failedActionResponse({ type: 'music_request', intent: 'SEARCH' }, { outcome: 'EXECUTION_FAILED', failedStage: 'LIBRARY_ACCESS' }), /读取你的音乐库/)
  assert.match(failedActionResponse({ type: 'music_request', intent: 'SEARCH' }, { outcome: 'EXECUTION_FAILED', failedStage: 'CATALOG_SEARCH' }), /查询 Spotify/)
  assert.match(failedActionResponse({ type: 'music_request', intent: 'SEARCH' }, { outcome: 'EXECUTION_FAILED', failedStage: 'PLAYBACK_REQUEST', selectedTrack: track }), /播放请求没有成功/)
})

test('partially satisfied or unverifiable catalog results never claim playback', () => {
  const action = { type: 'music_request', intent: 'SEARCH' }
  assert.match(completedActionResponse(action, null, { queryResult: { satisfaction: 'PARTIALLY_SATISFIED' } }), /部分条件/)
  assert.match(completedActionResponse(action, null, { queryResult: { satisfaction: 'UNVERIFIABLE' } }), /不能确认/)
})
