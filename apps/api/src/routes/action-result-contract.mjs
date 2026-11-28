import { normalizeRecommendationEvidence } from '../mori-agent/shared/music-request.mjs'
/** API terminal result contract: correlate to the token-bound plan and validate observed facts, never infer playback from HTTP completion. */
const OUTCOMES = new Set(['SUCCESS', 'NO_MATCH', 'EXECUTION_FAILED', 'TIMEOUT', 'CANCELLED'])
const trackValid = (track) => track === null || (track && typeof track.uri === 'string' && track.uri && typeof track.title === 'string' && track.title.trim() && typeof track.artist === 'string' && track.artist.trim())

const observationValid = (value) => value === null || Boolean(value && trackValid(value.track) && typeof value.isPlaying === 'boolean' && (!value.isPlaying || value.track) && Number.isFinite(value.observedAt))

export function validateActionResult(input, pending, now = Date.now()) {
  if (!pending || pending.lifecycle !== 'DISPATCHED' || pending.expiresAt <= now) return 'Action expired, unknown or already being processed'
  if (pending.exchangeId !== input?.exchangeId || pending.runId !== input?.runId || pending.action.actionId !== input?.actionId) return 'Action result identity mismatch'
  if (input.lifecycle !== 'FINISHED' || !OUTCOMES.has(input.outcome) || input.status !== (input.outcome === 'SUCCESS' ? 'COMPLETED' : 'FAILED') || typeof input.finalResponse !== 'string' || !input.finalResponse.trim()) return 'Invalid action terminal status'
  if (!trackValid(input.selectedTrack)) return 'Invalid selected track'
  const observed = input.observedPlayback
  if (!observationValid(observed) || (input.observedBefore !== undefined && !observationValid(input.observedBefore))) return 'Invalid playback observation'
  if (observed && input.observedBefore && observed.observedAt < input.observedBefore.observedAt) return 'Playback observations out of order'
  if (observed && (observed.observedAt > now + 30_000 || (pending.issuedAt && observed.observedAt < pending.issuedAt - 30_000))) return 'Playback observation outside action window'
  const action = pending.action
  if (input.recommendationEvidence != null && (action.type !== 'music_request' || action.intent !== 'RECOMMEND' || !input.selectedTrack || !normalizeRecommendationEvidence(input.recommendationEvidence))) return 'Invalid recommendation evidence'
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
