import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createMoriAgent } from '../../../src/mori-agent/agent/runtime/index.mjs'
import { createAgentRoutes } from '../../../src/routes/agent.mjs'

test('full chain: stream chat, router control, action result, search, recommend, proposal', async () => {
  const track = { uri: 'spotify:track:current', title: '当前歌曲', artist: '歌手' }
  let llmCalls = 0
  const llm = async () => { throw new Error('stream expected') }
  llm.stream = async (request, onEvent) => {
    llmCalls += 1
    const last = request.messages.at(-1)?.content ?? ''
    if (last.includes('适合下雨天')) {
      return { content: '', model: 'e2e', tokenUsage: null, toolCalls: [{ id: 'c1', name: 'play_music', arguments: { artist: '徐佳莹' } }] }
    }
    onEvent({ type: 'text_delta', delta: '我在，' })
    onEvent({ type: 'text_delta', delta: '陪你听。' })
    return { content: '我在，陪你听。', model: 'e2e', tokenUsage: null, toolCalls: [] }
  }
  const agent = createMoriAgent(llm, { runtime: 'langgraph', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'e2e' })
  const handle = createAgentRoutes({ productAgent: agent, playgroundAgent: agent }, { NODE_ENV: 'production' })
  const server = createServer(async (req, res) => { if (!await handle(req, res)) { res.writeHead(404); res.end() } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const input = (userMessage, extra = {}) => ({
    userMessage, currentTrack: track,
    playbackState: { status: 'playing', currentTrack: track, previousTrack: null },
    worldState: { timeZone: 'Asia/Tokyo' }, conversationHistory: [], ...extra,
  })
  async function streamChat(body) {
    const res = await fetch(`${base}/agent/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const text = await res.text()
    const events = text.split('\n\n').filter(Boolean).map((b) => JSON.parse(b.replace(/^data: /u, '')))
    return events
  }

  // 1. 闲聊真流式
  let events = await streamChat(input('你好'))
  assert.ok(events.some((e) => e.type === 'progress' && e.event.type === 'delta'), 'delta streamed')
  assert.equal(events.at(-1).result.finalResponse, '我在，陪你听。')
  console.log('1. 闲聊流式 OK, LLM calls =', llmCalls)

  // 2. router 控制零 LLM
  const before = llmCalls
  events = await streamChat(input('下一首'))
  assert.equal(llmCalls, before, 'router zero LLM')
  let result = events.at(-1).result
  assert.equal(result.action.command, 'NEXT')
  assert.ok(result.actionResultToken)
  console.log('2. router 下一首 OK, action =', result.action.actionType)

  // 3. action-result 回写
  let res = await fetch(`${base}/agent/action-result`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      actionResultToken: result.actionResultToken, actionId: result.action.actionId,
      exchangeId: result.exchangeId, runId: result.meta.runId,
      lifecycle: 'FINISHED', outcome: 'SUCCESS', status: 'COMPLETED',
      finalResponse: '切好了。', selectedTrack: null,
      observedPlayback: { track: { uri: 'spotify:track:next', title: '下一首歌', artist: '歌手' }, isPlaying: true, observedAt: Date.now() },
    }),
  })
  assert.equal(res.status, 200, await res.text())
  console.log('3. action-result 回写 OK')

  // 4. 明确搜歌 router
  events = await streamChat(input('播放《晴天》'))
  result = events.at(-1).result
  assert.equal(result.action.intent, 'SEARCH')
  assert.equal(result.action.query, '晴天')
  console.log('4. 明确搜歌 OK, query =', result.action.query)

  // 5. 条件推荐走 LLM play_music
  events = await streamChat(input('来首适合下雨天的歌'))
  result = events.at(-1).result
  assert.equal(result.success, true, result.error)
  assert.ok(result.action, 'recommend action created')
  console.log('5. 条件推荐 OK, action intent =', result.action.intent)

  // 6. 提议答复 router
  events = await streamChat(input('好', { conversationState: { pendingProposal: { type: 'RECOMMEND', query: '轻快', status: 'AWAITING_CONFIRMATION' } } }))
  result = events.at(-1).result
  assert.equal(result.action.intent, 'RECOMMEND')
  assert.equal(result.conversationContext.conversationState.pendingProposal, null)
  console.log('6. 提议答复 OK')

  server.close()
})
