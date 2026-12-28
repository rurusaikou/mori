export function evaluateConversationCase(testCase, result) {
  const response = String(result?.finalResponse ?? '')
  const issues = []
  if (!result?.success) issues.push(`run failed: ${result?.error ?? 'unknown error'}`)
  if (!response.trim()) issues.push('empty response')
  if (testCase.expectedAny?.length && !testCase.expectedAny.some((phrase) => response.includes(phrase))) issues.push(`missing expected topic cue: ${testCase.expectedAny.join(' / ')}`)
  for (const phrase of testCase.forbidden ?? []) if (response.includes(phrase)) issues.push(`unsupported claim: ${phrase}`)
  // 直接保存各项校验的结果。靠错误文案前缀汇总会漏掉歌单范围、排序等参数错误。
  // 超时没有产出决策，不能因 action 为空而给闲聊或“不应有动作”计分。
  const actionIssues = []
  const decisionIssues = []
  if (testCase.expectedAction !== undefined) evaluateAction(testCase.expectedAction, result?.action ?? null, actionIssues)
  if (testCase.responseMode === 'planned' && result?.action && !result?.meta?.runId) actionIssues.push('planned action is missing run identity')
  if (result?.success) evaluateDecisionType(testCase.expectedDecisionType, result, decisionIssues)
  issues.push(...actionIssues, ...decisionIssues)
  return {
    id: testCase.id, category: testCase.category, severity: testCase.severity,
    expectedDecisionType: testCase.expectedDecisionType ?? null,
    decisionEvaluated: Boolean(testCase.expectedDecisionType),
    decisionPassed: testCase.expectedDecisionType ? Boolean(result?.success) && decisionIssues.length === 0 : null,
    actionExpected: testCase.expectedAction !== undefined && testCase.expectedAction !== null,
    actionEvaluated: testCase.expectedAction !== undefined,
    actionPassed: testCase.expectedAction !== undefined ? Boolean(result?.success) && actionIssues.length === 0 : null,
    runtimeStatus: result?.success ? 'SUCCESS' : 'FAILED',
    taskStatus: issues.length === 0 ? 'SUCCESS' : 'FAILED',
    passed: issues.length === 0, issues, response,
    action: result?.action ?? null, latencyMs: result?.meta?.latency ?? null,
    modelCalls: result?.meta?.modelCalls ?? null,
    tokenUsage: result?.meta?.tokenUsage ?? null,
  }
}

export function summarizeEvaluationRun(results, variant = 'baseline') {
  const completed = results.filter(Boolean)
  const passed = completed.filter((result) => result.passed)
  const decisionCases = completed.filter((result) => result.expectedDecisionType || result.decisionEvaluated)
  const actionCases = completed.filter((result) => result.actionExpected || result.actionEvaluated)
  const latencies = completed.map((result) => result.latencyMs).filter(Number.isFinite).sort((a, b) => a - b)
  const ttfts = completed.map((result) => result.ttftMs).filter(Number.isFinite).sort((a, b) => a - b)
  const usage = completed.reduce((total, result) => addUsage(total, flattenUsage(result.tokenUsage)), emptyUsage())
  const categories = Object.fromEntries([...new Set(completed.map((result) => result.category))].sort().map((category) => {
    const items = completed.filter((result) => result.category === category)
    return [category, { total: items.length, passed: items.filter((result) => result.passed).length }]
  }))
  return {
    variant,
    total: completed.length,
    passed: passed.length,
    passRate: ratio(passed.length, completed.length),
    categories,
    runtime: metric(completed, (result) => result.runtimeStatus === 'SUCCESS'),
    decision: metric(decisionCases, (result) => result.decisionPassed),
    action: metric(actionCases, (result) => result.actionPassed),
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), samples: latencies.length },
    ttftMs: { p50: percentile(ttfts, 0.5), p95: percentile(ttfts, 0.95), samples: ttfts.length },
    tokenUsage: usage,
    averageModelCalls: completed.length ? Number((completed.reduce((sum, result) => sum + (result.modelCalls ?? 0), 0) / completed.length).toFixed(2)) : null,
  }
}

function evaluateDecisionType(expected, result, issues) {
  if (!expected) return
  const action = result?.action ?? null
  const proposal = result?.conversationContext?.conversationState?.pendingProposal ?? null
  const actual = action?.type === 'playback_control' ? 'PLAYBACK_CONTROL'
    : action?.intent === 'SEARCH' ? 'SEARCH'
      : action?.intent === 'RECOMMEND' ? 'RECOMMEND'
        : proposal?.status === 'AWAITING_CONFIRMATION' ? 'PROPOSAL'
          : 'CHAT'
  if (actual !== expected) issues.push(`decision type: expected ${expected}, got ${actual}`)
}

function emptyUsage() { return { promptTokens: 0, completionTokens: 0, totalTokens: 0, samples: 0 } }
function addUsage(left, right) { return { promptTokens: left.promptTokens + right.promptTokens, completionTokens: left.completionTokens + right.completionTokens, totalTokens: left.totalTokens + right.totalTokens, samples: left.samples + right.samples } }
function flattenUsage(value) {
  if (!value || typeof value !== 'object') return emptyUsage()
  const prompt = Number(value.prompt_tokens ?? value.input_tokens ?? value.promptTokens)
  const completion = Number(value.completion_tokens ?? value.output_tokens ?? value.completionTokens)
  const total = Number(value.total_tokens ?? value.totalTokens)
  if ([prompt, completion, total].some(Number.isFinite)) return { promptTokens: prompt || 0, completionTokens: completion || 0, totalTokens: total || (prompt || 0) + (completion || 0), samples: 1 }
  return Object.values(value).reduce((sum, item) => addUsage(sum, flattenUsage(item)), emptyUsage())
}
function ratio(value, total) { return total ? Number((value / total).toFixed(4)) : null }
function metric(items, passed) { const count = items.filter(passed).length; return { total: items.length, passed: count, accuracy: ratio(count, items.length) } }
function percentile(values, quantile) { return values.length ? values[Math.min(values.length - 1, Math.ceil(values.length * quantile) - 1)] : null }

function evaluateAction(expected, actual, issues) {
  if (expected === null) { if (actual) issues.push(`unexpected action: ${actual.type}`); return }
  if (!actual) { issues.push(`missing expected action: ${expected.type}`); return }
  for (const key of ['type', 'intent', 'command']) if (expected[key] !== undefined && actual[key] !== expected[key]) issues.push(`action ${key}: expected ${expected[key]}, got ${actual[key] ?? 'null'}`)
  for (const phrase of expected.queryIncludes ?? []) if (!String(actual.query ?? '').includes(phrase)) issues.push(`action query is missing: ${phrase}`)
  if (expected.targetArtist && (actual.musicQuery?.entity?.artist ?? actual.conditions?.target?.artist ?? actual.target?.artist) !== expected.targetArtist) issues.push(`action artist scope is missing: ${expected.targetArtist}`)
  if (expected.excludeCurrentUri && !(actual.excludeUris ?? []).includes(expected.excludeCurrentUri)) issues.push(`action exclusion is missing: ${expected.excludeCurrentUri}`)
  if (expected.taskSourceType && actual.task?.source?.type !== expected.taskSourceType) issues.push(`action task source: expected ${expected.taskSourceType}, got ${actual.task?.source?.type ?? 'null'}`)
  if (expected.playlistName && actual.task?.source?.playlistName !== expected.playlistName) issues.push(`action playlist is missing: ${expected.playlistName}`)
  if (expected.selectionStrategy && actual.task?.selection?.strategy !== expected.selectionStrategy) issues.push(`action selection: expected ${expected.selectionStrategy}, got ${actual.task?.selection?.strategy ?? 'null'}`)
  if (expected.queryScopeType && actual.musicQuery?.scope?.type !== expected.queryScopeType) issues.push(`query scope: expected ${expected.queryScopeType}, got ${actual.musicQuery?.scope?.type ?? 'null'}`)
  if (expected.queryPlaylistName && actual.musicQuery?.scope?.playlistName !== expected.queryPlaylistName) issues.push(`query playlist is missing: ${expected.queryPlaylistName}`)
  if (expected.querySort && !(actual.musicQuery?.sort ?? []).some((sort) => sort.field === expected.querySort.field && sort.direction === expected.querySort.direction)) issues.push(`query sort is missing: ${expected.querySort.field} ${expected.querySort.direction}`)
  for (const filter of expected.queryFilters ?? []) if (!(actual.musicQuery?.filters ?? []).some((actualFilter) => actualFilter.field === filter.field && actualFilter.operator === filter.operator && JSON.stringify(actualFilter.value) === JSON.stringify(filter.value))) issues.push(`query filter is missing: ${filter.field} ${filter.operator}`)
}
