import { normalizeRecommendationEvidence } from '../mori-agent/music/catalog/music-request.mjs'
/** API terminal result contract: correlate to the token-bound plan and validate observed facts, never infer playback from HTTP completion. */
const OUTCOMES = new Set(['SUCCESS', 'NO_MATCH', 'EXECUTION_FAILED', 'TIMEOUT', 'CANCELLED'])
const FAILURE_STAGES = new Set(['AUTHORIZATION', 'LIBRARY_ACCESS', 'CATALOG_SEARCH', 'TRACK_SELECTION', 'PLAYBACK_REQUEST', 'PLAYBACK_CONFIRMATION'])
const trackValid = (track) => track === null || (track && typeof track.uri === 'string' && track.uri && typeof track.title === 'string' && track.title.trim() && typeof track.artist === 'string' && track.artist.trim())

const observationValid = (value) => value === null || Boolean(value && trackValid(value.track) && typeof value.isPlaying === 'boolean' && (!value.isPlaying || value.track) && Number.isFinite(value.observedAt))

export function actionResultSignature(input) {
  return JSON.stringify(canonical({
    actionId: input?.actionId, exchangeId: input?.exchangeId, runId: input?.runId,
    resultVersion: input?.resultVersion ?? 1, lifecycle: input?.lifecycle,
    outcome: input?.outcome, selectedTrack: input?.selectedTrack ?? null,
    observedPlayback: input?.observedPlayback ?? null, observedBefore: input?.observedBefore ?? null,
    recommendationEvidence: input?.recommendationEvidence ?? null, errorCode: input?.errorCode ?? null,
    failedStage: input?.failedStage ?? null, diagnostics: input?.diagnostics ?? null,
    queryResult: input?.queryResult ?? null,
    finalResponse: input?.finalResponse, settledAt: input?.settledAt,
  }))
}

/** Classify transport/lifecycle conflicts before validating the business result payload. */
export function classifyActionResult(input, pending, now = Date.now()) {
  if (!pending) return { kind: 'INVALID', statusCode: 400, error: 'Unknown action result token' }
  if (pending.exchangeId !== input?.exchangeId || pending.runId !== input?.runId || pending.action.actionId !== input?.actionId) {
    return { kind: 'CONFLICT', statusCode: 409, error: 'Action result identity mismatch' }
  }
  const signature = actionResultSignature(input)
  if (pending.lifecycle === 'SETTLED') {
    return pending.resultSignature === signature
      ? { kind: 'DUPLICATE', statusCode: 200, signature }
      : { kind: 'CONFLICT', statusCode: 409, error: 'Action already settled with a different result' }
  }
  if (pending.lifecycle === 'PROCESSING_RESULT') return { kind: 'CONFLICT', statusCode: 409, error: 'Action result is already being processed' }
  if (pending.expiresAt <= now) return { kind: 'EXPIRED', statusCode: 410, error: 'Action result token expired' }
  if (pending.lifecycle !== 'DISPATCHED') return { kind: 'CONFLICT', statusCode: 409, error: 'Action is not awaiting a result' }
  return { kind: 'ACCEPT', statusCode: 200, signature }
}

export function validateActionResult(input, pending, now = Date.now()) {
  if (!pending || pending.lifecycle !== 'DISPATCHED' || pending.expiresAt <= now) return 'Action expired, unknown or already being processed'
  if (pending.exchangeId !== input?.exchangeId || pending.runId !== input?.runId || pending.action.actionId !== input?.actionId) return 'Action result identity mismatch'
  const v2 = input.resultVersion === 1
  const expectedLifecycle = input.outcome === 'TIMEOUT' ? 'TIMED_OUT' : input.outcome === 'CANCELLED' ? 'CANCELLED' : 'SETTLED'
  const lifecycleValid = v2 ? input.lifecycle === expectedLifecycle : input.lifecycle === 'FINISHED'
  const legacyStatusValid = input.status === undefined || input.status === (input.outcome === 'SUCCESS' ? 'COMPLETED' : 'FAILED')
  if (!lifecycleValid || !OUTCOMES.has(input.outcome) || !legacyStatusValid || typeof input.finalResponse !== 'string' || !input.finalResponse.trim()) return 'Invalid action terminal status'
  if (v2 && (!Number.isFinite(input.settledAt) || input.settledAt > now + 30_000)) return 'Invalid action settlement time'
  if (v2 && ['SUCCESS', 'NO_MATCH', 'EXECUTION_FAILED'].includes(input.outcome)
    && Number.isFinite(pending.action.executeBefore) && input.settledAt > pending.action.executeBefore + 30_000) return 'Action result arrived after its execution deadline'
  if (!trackValid(input.selectedTrack)) return 'Invalid selected track'
  if (input.failedStage !== undefined && !FAILURE_STAGES.has(input.failedStage)) return 'Invalid action failure stage'
  if (input.diagnostics !== undefined) {
    const diagnostics = input.diagnostics
    if (!diagnostics || typeof diagnostics !== 'object' || Array.isArray(diagnostics)
      || Object.keys(diagnostics).some((key) => !['candidateCount', 'matchedCount', 'retryable', 'retrievalLatencyMs'].includes(key))
      || (diagnostics.candidateCount !== undefined && (!Number.isInteger(diagnostics.candidateCount) || diagnostics.candidateCount < 0))
      || (diagnostics.matchedCount !== undefined && (!Number.isInteger(diagnostics.matchedCount) || diagnostics.matchedCount < 0))
      || (diagnostics.retrievalLatencyMs !== undefined && (!Number.isInteger(diagnostics.retrievalLatencyMs) || diagnostics.retrievalLatencyMs < 0))
      || (diagnostics.retryable !== undefined && typeof diagnostics.retryable !== 'boolean')) return 'Invalid action diagnostics'
  }
  if (input.queryResult !== undefined && !queryResultValid(input.queryResult)) return 'Invalid music query result'
  if (input.queryResult && pending.action.type !== 'music_request') return 'Playback control cannot return a music query result'
  if (input.queryResult && input.outcome === 'SUCCESS' && input.queryResult.satisfaction !== 'SATISFIED') return 'Successful playback did not satisfy the music query'
  if (input.queryResult && input.outcome === 'NO_MATCH' && input.queryResult.satisfaction === 'SATISFIED') return 'No-match result cannot satisfy the music query'
  const observed = input.observedPlayback
  if (!observationValid(observed) || (input.observedBefore !== undefined && !observationValid(input.observedBefore))) return 'Invalid playback observation'
  if (observed && input.observedBefore && observed.observedAt < input.observedBefore.observedAt) return 'Playback observations out of order'
  if (observed && (observed.observedAt > now + 30_000 || (pending.issuedAt && observed.observedAt < pending.issuedAt - 30_000))) return 'Playback observation outside action window'
  const action = pending.action
  if (input.recommendationEvidence != null && (action.type !== 'music_request' || !input.selectedTrack || !normalizeRecommendationEvidence(input.recommendationEvidence))) return 'Invalid recommendation evidence'
  if (action.type === 'playback_control') {
    if (input.selectedTrack !== null || input.outcome === 'NO_MATCH') return 'Invalid control outcome'
    if (input.outcome === 'SUCCESS') {
      if (!observed?.track) return 'Control success requires observed playback'
      if ((action.command === 'PAUSE' && observed.isPlaying) || (action.command === 'RESUME' && !observed.isPlaying)) return 'Control outcome conflicts with playback'
      const previousUri = input.observedBefore?.track?.uri ?? pending.input?.playbackState?.currentTrack?.uri ?? pending.input?.currentTrack?.uri
      if (['NEXT', 'PREVIOUS'].includes(action.command) && previousUri === observed.track.uri) return 'Track change not observed'
    }
  } else if (action.type === 'music_request') {
    if (input.outcome === 'NO_MATCH' && input.selectedTrack !== null) return 'No-match cannot select a track'
    if (input.selectedTrack && (action.excludeUris ?? []).includes(input.selectedTrack.uri)) return 'Selected an excluded track'
    if (input.outcome === 'SUCCESS' && (!input.selectedTrack || !observed?.isPlaying || observed.track?.uri !== input.selectedTrack.uri)) return 'Music success requires confirmed selected track playback'
  } else return 'Unknown action type'
  return null
}

function queryResultValid(value) {
  if (!value || typeof value !== 'object' || !['SATISFIED','PARTIALLY_SATISFIED','UNSATISFIED','UNVERIFIABLE'].includes(value.satisfaction)
    || !value.coverage || !Array.isArray(value.coverage.sourcesSearched) || value.coverage.sourcesSearched.some((source) => !['USER_LIBRARY','SPOTIFY_CATALOG'].includes(source))
    || !['COMPLETE','PARTIAL','UNKNOWN'].includes(value.coverage.completeness) || !value.evidence
    || !['matchedConditions','unmetConditions','unverifiedConditions'].every((key) => Array.isArray(value.evidence[key]) && value.evidence[key].every((item) => typeof item === 'string'))
    || !Number.isInteger(value.resultCount) || value.resultCount < 0) return false
  return true
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
}
