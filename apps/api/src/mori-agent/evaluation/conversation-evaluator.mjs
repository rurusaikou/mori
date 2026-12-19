export function evaluateConversationCase(testCase, result) {
  const response = String(result?.finalResponse ?? '')
  const issues = []
  if (!result?.success) issues.push(`run failed: ${result?.error ?? 'unknown error'}`)
  if (!response.trim()) issues.push('empty response')
  if (testCase.expectedAny?.length && !testCase.expectedAny.some((phrase) => response.includes(phrase))) issues.push(`missing expected topic cue: ${testCase.expectedAny.join(' / ')}`)
  for (const phrase of testCase.forbidden ?? []) if (response.includes(phrase)) issues.push(`unsupported claim: ${phrase}`)
  evaluateAction(testCase.expectedAction, result?.action ?? null, issues)
  evaluateDecisionType(testCase.expectedDecisionType, result, issues)
  if (testCase.responseMode === 'planned' && result?.action && !result?.meta?.runId) issues.push('planned action is missing run identity')
  return {
    id: testCase.id, category: testCase.category, severity: testCase.severity,
    runtimeStatus: result?.success ? 'SUCCESS' : 'FAILED',
    taskStatus: issues.length === 0 ? 'SUCCESS' : 'FAILED',
    passed: issues.length === 0, issues, response,
    action: result?.action ?? null, latencyMs: result?.meta?.latency ?? null,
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
