import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateIngestionGate } from '../../../../src/mori-agent/memory/lifecycle/ingestion-gate.mjs'
import { createPostTurnMemoryProcessor } from '../../../../src/mori-agent/memory/lifecycle/post-turn-processor.mjs'
import { createMemoryConsolidation } from '../../../../src/mori-agent/memory/lifecycle/consolidation.mjs'
import { MEMORY_EVALUATION_CASES } from '../../../../src/mori-agent/evaluation/memory-cases.mjs'

// memory-cases 标注验收：错误放行（应 SKIP 却放行）与错误拦截
// （应 PASS/PASS_MIXED 却 SKIP）分别计数，两者都必须为 0。
test('memory_ingestion annotated cases: zero false-pass and zero false-block', () => {
  const cases = MEMORY_EVALUATION_CASES.filter((item) => item.category === 'memory_ingestion')
  assert.equal(cases.length, 11)
  let falsePass = 0
  let falseBlock = 0
  for (const item of cases) {
    const gate = evaluateIngestionGate(item.turns[0])
    assert.equal(gate.decision, item.expectedMemory.gateDecision, `${item.id}: ${item.turns[0]}`)
    assert.ok(gate.reason, item.id)
    if (item.expectedMemory.gateDecision === 'SKIP' && gate.decision !== 'SKIP') falsePass++
    if (item.expectedMemory.gateDecision !== 'SKIP' && gate.decision === 'SKIP') falseBlock++
  }
  assert.equal(falsePass, 0)
  assert.equal(falseBlock, 0)
})

test('gate is conservative: unknown and statement-like text passes, env switch disables', () => {
  assert.equal(evaluateIngestionGate('今天天气不错').decision, 'PASS')
  assert.equal(evaluateIngestionGate('我不知道为什么喜欢她').decision, 'PASS_MIXED')
  assert.equal(evaluateIngestionGate('随便放一首').decision, 'SKIP')
  assert.deepEqual(evaluateIngestionGate('暂停', { MORI_INGESTION_GATE: 'off' }),
    { decision: 'PASS', reason: 'gate_disabled' })
})

test('post-turn: SKIP never reaches extractor or fact lookup; feedback bypasses gate', async () => {
  let extractorCalls = 0
  let factLookups = 0
  const logs = []
  const repository = {
    available: true,
    listActiveMusicFacts: async () => { factLookups++; return [] },
    upsertMusicFact: async () => ({ id: 'fact-1', status: 'candidate' }),
    refreshTasteProfile: async () => [],
  }
  const processor = createPostTurnMemoryProcessor({
    userId: 'u1', repository,
    logInfo: (category, event, data) => logs.push([event, data]),
    extractor: async () => { extractorCalls++; return { success: true, data: { facts: [], moments: [] } } },
  })
  const skipped = await processor.process({
    input: { userMessage: '我只想听徐佳莹的', conversationHistory: [] },
    userMessage: { id: 'm1', exchangeId: 'e1' },
    assistantMessage: { id: 'a1', content: '好。' },
  })
  assert.equal(skipped.gateDecision, 'SKIP')
  assert.equal(skipped.gateReason, 'session_constraint')
  assert.equal(extractorCalls, 0)
  assert.equal(factLookups, 0)
  assert.equal(logs.find(([event]) => event === 'ingestion_gate_skipped')?.[1].messageId, 'm1')

  const feedback = await processor.process({
    input: { userMessage: '暂停', conversationHistory: [] },
    userMessage: { id: 'm2', exchangeId: 'e2' },
    assistantMessage: { id: 'a2', content: '好。' },
    feedback: { scope: 'LONG_TERM', stance: 'LIKE', evidence: '我一直喜欢这首', track: { uri: 'spotify:track:1', title: '歌', artist: '歌手' } },
  })
  assert.equal(feedback.processed, true)
  assert.equal(feedback.gateReason, 'explicit_feedback_bypass')
})

test('consolidation: gate filters pure instructions before grouping/extraction', async () => {
  const extractedTexts = []
  const writes = []
  const logs = []
  const messages = [
    { id: '1', role: 'user', content: '暂停', track_uri: null, created_at: new Date() },
    { id: '2', role: 'user', content: '我只想听徐佳莹的', track_uri: null, created_at: new Date() },
    { id: '3', role: 'user', content: '我一直很喜欢徐佳莹', track_uri: null, created_at: new Date() },
  ]
  const repository = {
    available: true,
    backfillEmbeddings: async () => ({ scanned: 0, filled: 0 }),
    listDirtyDays: async () => [{ localDate: '2026-12-30', revision: 'v1' }],
    listDayMessages: async () => messages,
    upsertMusicFact: async (value) => writes.push(value),
    createMusicMoment: async (value) => writes.push(value),
    markDayAnalyzed: async () => true,
    refreshTasteProfile: async () => [],
  }
  const job = createMemoryConsolidation({
    repository, userId: 'u1',
    logInfo: (category, event, data) => logs.push([event, data]),
    extractor: async (input) => {
      extractedTexts.push(input.userMessage)
      return { success: true, data: { facts: [{ category: 'preference', dimension: 'artist', attribute: '徐佳莹', content: '喜欢徐佳莹', evidence: '我一直很喜欢徐佳莹' }], moments: [] } }
    },
  })
  const result = await job.runOnce()
  assert.equal(result.gateSkipped, 2)
  assert.deepEqual(extractedTexts, ['我一直很喜欢徐佳莹'])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].sourceMessageId, '3')
  assert.equal(logs.filter(([event]) => event === 'ingestion_gate_skipped').length, 2)
})
