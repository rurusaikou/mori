import assert from 'node:assert/strict'
import test from 'node:test'
import { createMoriAgent } from '../../../src/mori-agent/agent/runtime/index.mjs'
import { DEFAULT_AGENT_DEADLINE_MS } from '../../../src/mori-agent/agent/runtime/unified-runtime.mjs'

const base = {
  userMessage: '最近我很喜欢这首歌',
  currentTrack: { uri: 'spotify:track:current', title: '当前歌曲', artist: '歌手' },
  playbackState: { status: 'playing', currentTrack: { uri: 'spotify:track:current', title: '当前歌曲', artist: '歌手' }, previousTrack: null },
  worldState: { timeZone: 'Asia/Tokyo' },
  conversationHistory: [],
}

test('langgraph runtime answers direct replies and is reusable across turns', async () => {
  let calls = 0
  const runtime = createMoriAgent(async () => {
    calls += 1
    return { content: '这首歌最近让你很有感觉吗？', toolCalls: [], model: 'langgraph-test', tokenUsage: null }
  }, { runtime: 'langgraph', persona: 'Mori 是自然、坦率的音乐伙伴。', musicSearchMode: 'library', logSource: 'test' })

  // 同一个 Agent 实例连续跑两轮：图只编译一次，逐轮依赖经 configurable 注入，
  // 第二轮不应串到第一轮的 logRun / 流式回调。
  const first = await runtime.execute(base)
  const second = await runtime.execute({ ...base, userMessage: '嗯，越听越喜欢' })

  assert.equal(first.success, true, first.error)
  assert.equal(second.success, true, second.error)
  assert.equal(first.finalResponse, '这首歌最近让你很有感觉吗？')
  assert.notEqual(first.meta.runId, second.meta.runId)
  assert.equal(calls, 2)
})

test('whole-turn deadline aborts a hung model call', async () => {
  const runtime = createMoriAgent(async (request) => {
    // 模拟尊重取消信号的 LLM transport：挂起直到 deadline 触发。
    await new Promise((resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
    })
    return { content: '不应该到达这里', toolCalls: [], model: 'langgraph-test', tokenUsage: null }
  }, { runtime: 'langgraph', persona: 'Mori Persona', musicSearchMode: 'library', logSource: 'test', deadlineMs: 50 })

  const started = Date.now()
  const result = await runtime.execute(base)

  assert.equal(result.success, false)
  assert.match(result.error, /deadline/)
  assert.ok(Date.now() - started < 5_000, 'deadline 应在远小于模型挂起时间时返回')
})

test('deadline defaults to a unified 25 seconds', () => {
  assert.equal(DEFAULT_AGENT_DEADLINE_MS, 25_000)
})
