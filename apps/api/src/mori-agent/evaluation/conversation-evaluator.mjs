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
  // Phase 0（M0）记忆标注：只有运行器真的产出 memoryObservation 才计分。
  // 标注先行、观测未接时不扣分，避免把“还没测”误报成“测了没过”。
  const memoryObservation = result?.memoryObservation ?? null
  const memory = testCase.expectedMemory && memoryObservation
    ? evaluateMemoryExpectation(testCase.expectedMemory, memoryObservation) : null
  if (memory) issues.push(...memory.issues)
  issues.push(...actionIssues, ...decisionIssues)
  // misaction 指“做了不该做的动作”：不该有动作却有，或有动作但类型/参数不对。
  // 该有动作却没有是漏动作（inaction），不混进 misaction 单列。
  const misaction = Boolean(result?.action) && testCase.expectedAction !== undefined
    && (testCase.expectedAction === null || actionIssues.length > 0)
  return {
    id: testCase.id, baseId: testCase.baseId ?? testCase.id, category: testCase.category, severity: testCase.severity,
    misaction,
    expectedMemory: testCase.expectedMemory ?? null,
    memoryAnnotated: Boolean(testCase.expectedMemory),
    memoryEvaluated: Boolean(memory),
    memoryPassed: memory ? memory.passed : null,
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
  const failures = completed.filter((result) => !result.passed).map((result) => ({
    id: result.id, baseId: result.baseId ?? result.id, category: result.category,
    severity: result.severity ?? null, issues: result.issues ?? [],
  }))
  const misactionCases = completed.filter((result) => result.misaction)
  const memoryCases = completed.filter((result) => result.memoryEvaluated)
  return {
    variant,
    failures,
    // misaction 单列：分母为全部用例，ids 保留 repeat 后缀并可经 baseId 还原。
    misaction: { total: completed.length, count: misactionCases.length, rate: ratio(misactionCases.length, completed.length), ids: misactionCases.map((result) => result.id) },
    memory: {
      annotated: completed.filter((result) => result.memoryAnnotated).length,
      ...metric(memoryCases, (result) => result.memoryPassed),
    },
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

/**
 * 记忆专项纯函数校验（Phase 0 预埋，M1–M3 复用同一契约）。
 * expectedMemory 字段均为可选，写了才验：
 * - gateDecision: 'SKIP' | 'PASS' | 'PASS_MIXED'（M2 入口分类预期）
 * - candidateCount / maxCandidateCount: 本轮候选记录数
 * - candidateCategories: 候选 category 必须覆盖的集合
 * - forbiddenCandidateCategories: 候选 category 不得出现的集合
 * - candidateStatus: 全部候选应处于的状态（如 candidate 隔离）
 * - uniqueCandidateCount: 去重后不同候选 id 数（M3）
 * - evidenceCount: 全部候选证据条数合计（M3 证据合并/幂等）
 * - deduplicated: 是否至少一条候选被去重合并
 * - constraintsAfter: Session 约束子集匹配（M1），null 表示该字段应为空
 * - effectiveConstraints: 实际下发约束子集匹配（M1）
 * observed 形如 { gateDecision, candidateRecords: [{id,category,status,deduplicated,evidenceMessageIds}],
 *   constraintsAfter, effectiveConstraints }，与 Phase 0 日志字段同名。
 */
export function evaluateMemoryExpectation(expectedMemory, observed = {}) {
  const issues = []
  const records = Array.isArray(observed.candidateRecords) ? observed.candidateRecords : []
  if (expectedMemory.gateDecision !== undefined && observed.gateDecision !== expectedMemory.gateDecision) {
    issues.push(`memory gateDecision: expected ${expectedMemory.gateDecision}, got ${observed.gateDecision ?? 'null'}`)
  }
  if (expectedMemory.candidateCount !== undefined && records.length !== expectedMemory.candidateCount) {
    issues.push(`memory candidateCount: expected ${expectedMemory.candidateCount}, got ${records.length}`)
  }
  if (expectedMemory.maxCandidateCount !== undefined && records.length > expectedMemory.maxCandidateCount) {
    issues.push(`memory candidateCount: expected at most ${expectedMemory.maxCandidateCount}, got ${records.length}`)
  }
  for (const category of expectedMemory.candidateCategories ?? []) {
    if (!records.some((record) => record.category === category)) issues.push(`memory candidate category is missing: ${category}`)
  }
  for (const category of expectedMemory.forbiddenCandidateCategories ?? []) {
    if (records.some((record) => record.category === category)) issues.push(`memory candidate category is forbidden: ${category}`)
  }
  if (expectedMemory.candidateStatus !== undefined) {
    for (const record of records) {
      if (record.status !== expectedMemory.candidateStatus) issues.push(`memory candidate status: expected ${expectedMemory.candidateStatus}, got ${record.status ?? 'null'} (${record.id ?? 'unknown'})`)
    }
  }
  if (expectedMemory.uniqueCandidateCount !== undefined) {
    const unique = new Set(records.map((record) => record.id).filter(Boolean)).size
    if (unique !== expectedMemory.uniqueCandidateCount) issues.push(`memory uniqueCandidateCount: expected ${expectedMemory.uniqueCandidateCount}, got ${unique}`)
  }
  if (expectedMemory.evidenceCount !== undefined) {
    const evidence = records.reduce((sum, record) => sum + (Array.isArray(record.evidenceMessageIds) ? record.evidenceMessageIds.length : 0), 0)
    if (evidence !== expectedMemory.evidenceCount) issues.push(`memory evidenceCount: expected ${expectedMemory.evidenceCount}, got ${evidence}`)
  }
  if (expectedMemory.deduplicated !== undefined) {
    const deduplicated = records.some((record) => record.deduplicated === true)
    if (deduplicated !== expectedMemory.deduplicated) issues.push(`memory deduplicated: expected ${expectedMemory.deduplicated}, got ${deduplicated}`)
  }
  matchConstraintSubset('constraintsAfter', expectedMemory.constraintsAfter, observed.constraintsAfter, issues)
  matchConstraintSubset('effectiveConstraints', expectedMemory.effectiveConstraints, observed.effectiveConstraints, issues)
  return { passed: issues.length === 0, issues }
}

function matchConstraintSubset(label, expected, actual, issues) {
  if (expected === undefined) return
  for (const [key, value] of Object.entries(expected)) {
    const actualValue = actual?.[key] ?? null
    if (actualValue !== value) issues.push(`memory ${label}.${key}: expected ${value ?? 'null'}, got ${actualValue ?? 'null'}`)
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
