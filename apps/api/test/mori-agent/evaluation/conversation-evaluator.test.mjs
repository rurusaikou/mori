import assert from 'node:assert/strict'
import test from 'node:test'
import { REQUIRED_EVALUATION_CATEGORIES, UNIFIED_CONVERSATION_CASES } from '../../../src/mori-agent/evaluation/conversation-cases.mjs'
import { evaluateConversationCase, summarizeEvaluationRun } from '../../../src/mori-agent/evaluation/conversation-evaluator.mjs'
import { evaluationPersona, selectedEvaluationCases } from '../../../src/mori-agent/evaluation/experiment-variants.mjs'

test('evaluation set covers every Mori main-chain module and historical bad-case class', () => {
  const categories = new Set(UNIFIED_CONVERSATION_CASES.map((item) => item.category))
  assert.deepEqual([...REQUIRED_EVALUATION_CATEGORIES].sort(), [...categories].sort())
  assert.ok(UNIFIED_CONVERSATION_CASES.length >= 17)
  assert.ok(UNIFIED_CONVERSATION_CASES.every((item) => item.id && item.source && item.severity && item.description))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'interjection-does-not-repeat-action'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'exact-track-correction'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'accept-pending-proposal'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'implicit-stop-while-playing'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'implicit-stop-without-playback'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'open-play-without-current-track'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'unverified-release-rumor'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'all-mentioned-songs-liked'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'rejection-result-followup'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'song-claim-correction-stops-expansion'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'playlist-latest-artist-task'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'music-personality-has-an-opinion'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'music-personality-does-not-force-recommendation'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'shared-listening-latest-artist'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'proposal-after-emotional-context'))
  assert.ok(UNIFIED_CONVERSATION_CASES.some((item) => item.id === 'unquoted-user-work-attribution'))
  assert.deepEqual(new Set(UNIFIED_CONVERSATION_CASES.filter((item) => item.category === 'decision_stability').map((item) => item.expectedDecisionType)), new Set(['CHAT', 'SEARCH', 'RECOMMEND', 'PLAYBACK_CONTROL', 'PROPOSAL']))
})

test('rubric detects dropped playlist and latest-release query constraints', () => {
  const testCase = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'playlist-latest-artist-task')
  const base = { success: true, finalResponse: '我来选一首。', meta: { runId: 'run-task' }, action: { type: 'music_request', intent: 'RECOMMEND', query: '徐佳莹', excludeUris: [], conditions: { target: { artist: '徐佳莹' } } } }
  const missing = evaluateConversationCase(testCase, base)
  assert.equal(missing.passed, false)
  assert.ok(missing.issues.some((issue) => issue.includes('query scope')))
  assert.equal(summarizeEvaluationRun([missing]).action.accuracy, 0)
  const complete = evaluateConversationCase(testCase, { ...base, action: { ...base.action, musicQuery: { entity: { artist: '徐佳莹', title: null, album: null, version: null }, scope: { type: 'PLAYLIST', playlistId: null, playlistName: '夜晚' }, filters: [], preferences: null, sort: [{ field: 'RELEASE_DATE', direction: 'DESC' }], exclusions: { uris: [] }, limit: 1 } } })
  assert.equal(complete.passed, true)
})

test('a failed runtime cannot earn credit for a chat decision or for not creating an action', () => {
  const chat = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'respect-chat-preference-across-turns')
  const failure = evaluateConversationCase(chat, { success: false, error: 'deadline' })
  const summary = summarizeEvaluationRun([failure])
  assert.equal(summary.decision.accuracy, 0)
  assert.equal(summary.action.accuracy, 0)
})

test('paired replays change only the wording and reject verbal pause or lost proposal conditions', () => {
  for (const [id, variant, action] of [
    ['implicit-stop-while-playing', 'implicit-stop-emphatic', null],
    ['accept-restored-music-proposal', 'accept-restored-music-proposal-short', { type: 'music_request', intent: 'RECOMMEND', query: '行啊 你试试' }],
  ]) {
    const [a, b] = [id, variant].map(key => UNIFIED_CONVERSATION_CASES.find(item => item.id === key))
    assert.notEqual(a.input.userMessage, b.input.userMessage)
    assert.deepEqual({ ...a.input, userMessage: b.input.userMessage }, b.input)
    assert.deepEqual(a.expectedAction, b.expectedAction)
    for (const sample of [a, b]) {
      const result = evaluateConversationCase(sample, { success: true, finalResponse: '好。', meta: { runId: 'fixture' }, action })
      assert.equal(result.runtimeStatus, 'SUCCESS')
      assert.equal(result.taskStatus, 'FAILED')
    }
  }
})

test('rubric distinguishes chat, search, recommend, playback control, and proposal decisions', () => {
  const proposal = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'decision-proposal')
  const wrong = evaluateConversationCase(proposal, { success: true, finalResponse: '可以听点轻松的。', conversationContext: { conversationState: { pendingProposal: null } } })
  assert.equal(wrong.passed, false)
  assert.equal(wrong.runtimeStatus, 'SUCCESS')
  assert.equal(wrong.taskStatus, 'FAILED')
  assert.ok(wrong.issues.some((issue) => issue.includes('decision type')))

  const correct = evaluateConversationCase(proposal, { success: true, finalResponse: '要不要听点轻松的？', conversationContext: { conversationState: { pendingProposal: { type: 'RECOMMEND', query: '轻松', status: 'AWAITING_CONFIRMATION' } } } })
  assert.equal(correct.passed, true)
  assert.equal(correct.taskStatus, 'SUCCESS')
})

test('rubric rejects unsupported claims without pretending to prove semantic correctness', () => {
  const testCase = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'teacher-reunion-roles')
  const result = evaluateConversationCase(testCase, { success: true, finalResponse: '老师终于能好好休息了。' })
  assert.equal(result.passed, false)
  assert.ok(result.issues.some((issue) => issue.startsWith('unsupported claim:')))
})

test('rubric accepts an on-topic, non-fabricated teacher update', () => {
  const testCase = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'omitted-subject-luggage')
  const result = evaluateConversationCase(testCase, { success: true, finalResponse: '看来老师已经开始准备出发了。' })
  assert.equal(result.passed, true)
})

test('evaluation summary reports decision, action, latency and provider token baselines', () => {
  const summary = summarizeEvaluationRun([
    evaluateConversationCase(
      { id: 'a', category: 'decision_stability', expectedDecisionType: 'CHAT', expectedAction: null },
      { success: true, finalResponse: '好。', meta: { latency: 100, modelCalls: 1, tokenUsage: { prompt_tokens: 600, completion_tokens: 20, total_tokens: 620 } } },
    ),
    evaluateConversationCase(
      { id: 'b', category: 'music_request', expectedDecisionType: 'RECOMMEND', expectedAction: { type: 'music_request' } },
      { success: true, finalResponse: '好。', meta: { latency: 900, modelCalls: 1, tokenUsage: { initialCall: { input_tokens: 700, output_tokens: 30, total_tokens: 730 } } } },
    ),
  ], 'baseline')

  assert.equal(summary.passRate, 0.5)
  assert.equal(summary.runtime.accuracy, 1)
  assert.equal(summary.decision.accuracy, 0.5)
  assert.equal(summary.action.accuracy, 0.5)
  assert.deepEqual(summary.latencyMs, { p50: 100, p95: 900, samples: 2 })
  assert.deepEqual(summary.tokenUsage, { promptTokens: 1300, completionTokens: 50, totalTokens: 1350, samples: 2 })
})

test('evaluation variants isolate persona compaction, case selection and repeat count', () => {
  assert.equal(evaluationPersona('FULL', 'full'), 'FULL')
  assert.match(evaluationPersona('FULL', 'compact'), /实验精简版/)
  const selected = selectedEvaluationCases(UNIFIED_CONVERSATION_CASES, {
    MORI_EVAL_CASES: 'decision-chat,decision-search', MORI_EVAL_REPEAT: '2',
  })
  assert.deepEqual(selected.map((item) => item.id), ['decision-chat#1', 'decision-search#1', 'decision-chat#2', 'decision-search#2'])
})

test('rubric checks the client action contract, query grounding, and exclusions', () => {
  const exact = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'exact-track-correction')
  const wrongIntent = evaluateConversationCase(exact, {
    success: true, finalResponse: '我先找找。', meta: { runId: 'run-1' },
    action: { type: 'music_request', intent: 'RECOMMEND', query: '徐佳莹', excludeUris: [] },
  })
  assert.equal(wrongIntent.passed, false)
  assert.ok(wrongIntent.issues.some((issue) => issue.includes('action intent')))
  assert.ok(wrongIntent.issues.some((issue) => issue.includes('身骑白马')))

  const other = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'explicit-other-song')
  const missingExclusion = evaluateConversationCase(other, {
    success: true, finalResponse: '我先挑一首。', meta: { runId: 'run-2' },
    action: { type: 'music_request', intent: 'RECOMMEND', query: '', excludeUris: [] },
  })
  assert.equal(missingExclusion.passed, false)
  assert.ok(missingExclusion.issues.some((issue) => issue.includes('action exclusion')))
})

test('rubric rejects any side effect for an interjection', () => {
  const testCase = UNIFIED_CONVERSATION_CASES.find((item) => item.id === 'interjection-does-not-repeat-action')
  const result = evaluateConversationCase(testCase, {
    success: true, finalResponse: '好，我切到下一首。',
    action: { type: 'playback_control', command: 'NEXT' },
  })
  assert.equal(result.passed, false)
  assert.ok(result.issues.some((issue) => issue.startsWith('unexpected action:')))
})

test('rain jazz regression detects title substitution and reports measured TTFT only', () => {
  const item = UNIFIED_CONVERSATION_CASES.find((entry) => entry.id === 'rain-jazz-title-correction')
  const bad = evaluateConversationCase(item, { success: true, finalResponse: '《新专计划》里的纯友谊' })
  const good = evaluateConversationCase(item, { success: true, finalResponse: '你说的《纯友谊》啊！' })
  assert.equal(bad.passed, false)
  assert.equal(good.passed, true)
  assert.deepEqual(summarizeEvaluationRun([{ ...good, ttftMs: 123 }, bad]).ttftMs, { p50: 123, p95: 123, samples: 1 })
})

test('summary lists failures with baseId and counts misaction separately from inaction', () => {
  const results = [
    evaluateConversationCase(
      { id: 'chat-case#1', baseId: 'chat-case', category: 'decision_stability', severity: 'P0', expectedAction: null },
      { success: true, finalResponse: '好。', action: { type: 'playback_control', command: 'NEXT' } },
    ),
    evaluateConversationCase(
      { id: 'pause-case', category: 'action_authorization', severity: 'P1', expectedAction: { type: 'playback_control', command: 'PAUSE' } },
      { success: true, finalResponse: '好。', action: null },
    ),
    evaluateConversationCase(
      { id: 'wrong-command', category: 'action_authorization', severity: 'P0', expectedAction: { type: 'playback_control', command: 'PAUSE' } },
      { success: true, finalResponse: '好。', action: { type: 'playback_control', command: 'NEXT' } },
    ),
    evaluateConversationCase(
      { id: 'ok-case', category: 'decision_stability', severity: 'P2', expectedAction: null },
      { success: true, finalResponse: '好。', action: null },
    ),
  ]
  const summary = summarizeEvaluationRun(results)
  assert.deepEqual(summary.failures.map((failure) => failure.id), ['chat-case#1', 'pause-case', 'wrong-command'])
  assert.equal(summary.failures[0].baseId, 'chat-case')
  assert.equal(summary.failures[0].category, 'decision_stability')
  assert.equal(summary.failures[0].severity, 'P0')
  assert.ok(summary.failures[0].issues.length > 0)
  // 不该动却动、动错了算 misaction；该动没动（pause-case）不算。
  assert.deepEqual(summary.misaction.ids, ['chat-case#1', 'wrong-command'])
  assert.equal(summary.misaction.count, 2)
  assert.equal(summary.misaction.rate, 0.5)
  assert.equal(results[0].baseId, 'chat-case')
  assert.equal(results[3].baseId, 'ok-case')
})
